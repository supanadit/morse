import {
  FileSessionStore,
  UNTITLED_SESSION,
  appendAssistantStepSegment,
  appendAssistantTextSegment,
  deriveSessionId,
  isInternalHandoffTitle,
  morseDataDir,
  morseSessionsDir,
  reconcileSessions,
  recordSegments,
  trailingThoughtStep,
  type EngineEvent,
  type EngineInteractionRequest,
  type EnginePromptMedia,
  type EnginePromptMention,
  type EngineSession,
  type MorseSessionRecord,
  type SessionHandoffTier,
  type SessionSegmentRecord,
  type SessionStore,
} from '@morse/core';
import {
  DEFAULT_ENGINE_IDENTITY_NORMALIZERS,
  extractLegacyPiUuid,
} from '@morse/engines';
import type {
  CreateSessionRequest,
  EditMessageRequest,
  EditMessageResponse,
  EnqueuePromptRequest,
  ForkMessageRequest,
  ForkMessageResponse,
  PendingInteraction,
  PrepareSwitchEngineRequest,
  PrepareSwitchEngineResponse,
  PromptAttachment,
  QueuePauseReason,
  QueuedPromptItem,
  ReconcileEngineSummary,
  ReconcileSessionsResponse,
  RenameSessionRequest,
  ResolveInteractionRequest,
  SendPromptRequest,
  SessionActivity,
  SessionDetail,
  SessionMessage,
  SessionMessagesPage,
  SessionQueueState,
  SessionSegmentSummary,
  SessionSummary,
  SessionTraceStep,
  SessionTurnSummary,
  SessionUsage,
  SetSessionModeRequest,
  SetSessionModelRequest,
  SetSessionThinkingRequest,
  SwitchEngineContextMode,
  SwitchEngineRequest,
  SwitchEngineResponse,
  TraceStepStatus,
} from '@morse/protocol';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { EnginesRuntime } from './engines-runtime.js';
import {
  BadRequestError,
  EventChannel,
  NotFoundError,
  defaultRuntimeLogger,
  type RuntimeEvent,
  type RuntimeLogger,
} from './errors.js';
import {
  buildCompactDigest,
  buildCompactionPlusDigest,
  buildFullTranscriptHandoff,
  buildHandoffRequestPrompt,
  createHandoffDividerMessage,
  decorateSegmentMessages,
  estimateTokens,
  handoffTierLabel,
  isHighCostHandoff,
  namespaceSegmentMessageId,
  scanCompactions,
  wrapPromptWithHandoff,
} from './session-handoff.js';
import { resolvePromptMentions } from './workspace-mentions.js';

export interface SessionsRuntimeOptions {
  store?: SessionStore;
  queuesFile?: string;
  logger?: RuntimeLogger;
  defaultCwd?: () => string;
}

interface SavedUserAttachmentEntry {
  userIndex: number;
  text: string;
  attachments: PromptAttachment[];
}

export interface ListSessionsFilter {
  q?: string;
  cwd?: string;
  engine?: string;
  includeSubagents?: boolean;
}

interface PendingInteractionEntry {
  interaction: PendingInteraction;
  resolve: (resolution: ResolveInteractionRequest) => void;
}

interface ManagedSession {
  record: MorseSessionRecord;
  engineSession?: EngineSession;
  messages: SessionMessage[];
  /** Index of the earliest segment currently loaded into `messages`. */
  loadedFromSegment: number;
  /** Index inside `messages` where the active (last) segment begins. */
  activeSegmentStartIndex: number;
  /** Estimated message counts per segment for unloaded archived segments. */
  segmentEstimatedCounts: number[];
  events$: EventChannel<RuntimeEvent>;
  unsubscribe: () => void;
  streaming: boolean;
  externalStreaming?: boolean;
  currentActivity?: SessionActivity;
  diskWatchRefCount?: number;
  diskWatchTimer?: ReturnType<typeof setInterval>;
  diskSyncInFlight?: boolean;
  currentModelId?: string;
  currentModeId?: string;
  currentThinkingLevel?: string;
  usage?: Partial<SessionUsage>;
  activeAssistantMessageId?: string;
  activeUserMessageId?: string;
  turnSeq?: number;
  turnStartedAtMs?: number;
  turnStartOutputTokens?: number;
  speedTokensTotal?: number;
  speedSecondsTotal?: number;
  sawContextUsedInTurn?: boolean;
  pendingInteractions?: Map<string, PendingInteractionEntry>;
  /** Captures hidden assistant output during switch-engine handoff generation. */
  handoffCapture?: { text: string };
}

export class SessionsRuntime {
  private readonly logger: RuntimeLogger;
  private readonly store: SessionStore;
  private readonly defaultCwd: () => string;
  private readonly sessions = new Map<string, ManagedSession>();
  private readonly resuming = new Map<string, Promise<ManagedSession>>();
  private readonly attachingLive = new Map<string, Promise<EngineSession>>();
  private readonly globalEvents$ = new EventChannel<RuntimeEvent>();
  private readonly attachmentsDir?: string;
  private readonly memoryAttachments = new Map<
    string,
    SavedUserAttachmentEntry[]
  >();
  private readonly queueStates = new Map<
    string,
    { queue: QueuedPromptItem[]; paused?: QueuePauseReason }
  >();
  private readonly queueStopRequested = new Set<string>();
  private readonly queueDispatching = new Set<string>();
  private readonly compactingSessions = new Set<string>();
  private readonly queuesFilePath?: string;
  private persistQueueChain: Promise<void> = Promise.resolve();
  private shuttingDown = false;
  private reconcileInFlight?: Promise<ReconcileSessionsResponse>;

  constructor(
    private readonly enginesService: EnginesRuntime,
    options?: SessionsRuntimeOptions,
  ) {
    this.logger = options?.logger ?? defaultRuntimeLogger;
    this.defaultCwd = options?.defaultCwd ?? (() => process.cwd());
    const store = options?.store;
    const queuesFile = options?.queuesFile;
    this.store = store ?? new FileSessionStore(morseSessionsDir());
    if (queuesFile) {
      this.queuesFilePath = queuesFile;
      this.loadQueuesSync();
    } else if (!store) {
      this.attachmentsDir = join(morseDataDir(), 'attachments');
      this.queuesFilePath = join(morseDataDir(), 'composer-queues.json');
      this.loadQueuesSync();
    }
    this.enginesService.setInteractionHandler?.((request) =>
      this.handleEngineInteraction(request),
    );
  }

  init(): void {
    void this.reconcileAllSessions().catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.warn(`Initial session reconciliation failed: ${message}`);
    });
  }

  async listSessions(
    filter: ListSessionsFilter = {},
  ): Promise<SessionSummary[]> {
    const records = await this.store.list();
    const continuations = await this.store.continuations?.();
    const ownedNonRootIds = new Set<string>();
    const recordList: MorseSessionRecord[] = [...records];
    for (const managed of this.sessions.values()) {
      recordList.push(managed.record);
    }
    for (const record of recordList) {
      if (!record.segments || record.segments.length <= 1) continue;
      for (const seg of record.segments) {
        const segId = deriveSessionId({
          engine: seg.engine,
          sessionId: seg.sessionId,
        });
        if (segId !== record.id) {
          ownedNonRootIds.add(segId);
        }
      }
    }

    const summariesById = new Map<string, SessionSummary>();

    for (const record of records) {
      summariesById.set(record.id, this.toSummary(record));
    }

    for (const [id, managed] of this.sessions.entries()) {
      summariesById.set(id, this.toSummary(managed.record, managed));
    }

    const query = filter.q?.trim().toLowerCase();
    const cwdFilterKey = canonicalCwdKey(filter.cwd);
    const engineFilter = filter.engine?.trim();

    return [...summariesById.values()]
      .filter((item) => {
        const isMultiSegmentRoot = (item.segmentCount ?? 1) > 1;
        if (!isMultiSegmentRoot) {
          const continuationParent = continuations?.get(item.id);
          if (
            (continuationParent && continuationParent !== item.id) ||
            ownedNonRootIds.has(item.id) ||
            isInternalHandoffTitle(item.title)
          ) {
            return false;
          }
        }
        if (!filter.includeSubagents && item.subagent === true) {
          return false;
        }
        if (cwdFilterKey && canonicalCwdKey(item.cwd) !== cwdFilterKey) {
          return false;
        }
        if (engineFilter && item.engineId !== engineFilter) {
          return false;
        }
        if (query) {
          const inTitle = item.title.toLowerCase().includes(query);
          const inCwd = item.cwd.toLowerCase().includes(query);
          if (!inTitle && !inCwd) {
            return false;
          }
        }
        return true;
      })
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  async getSession(
    id: string,
    options?: { limit?: number; before?: number; beforeId?: string },
  ): Promise<SessionDetail> {
    const managed = await this.ensureHotSession(id);
    await this.refreshHotSessionFromDisk(managed);
    await this.ensureSegmentsLoadedForPage(managed, options);
    const qState = this.queueStates.get(id);
    if (
      qState &&
      qState.queue.length > 0 &&
      !qState.paused &&
      !managed.streaming &&
      !managed.externalStreaming &&
      !this.compactingSessions.has(id)
    ) {
      void this.drainQueue(id);
    }
    return this.toDetail(managed, options);
  }

  async getSessionMessages(
    id: string,
    options: { limit?: number; before?: number; beforeId?: string } = {},
  ): Promise<SessionMessagesPage> {
    const managed = await this.ensureHotSession(id);
    await this.refreshHotSessionFromDisk(managed);
    await this.ensureSegmentsLoadedForPage(managed, options);
    return this.sliceManagedMessages(managed, options);
  }

  async createSession(dto: CreateSessionRequest): Promise<SessionDetail> {
    if (!dto.engineId?.trim()) {
      throw new BadRequestError('engineId is required');
    }

    const cwd = normalizeDisplayCwd(dto.cwd) || normalizeDisplayCwd(this.defaultCwd());
    const engine = await this.enginesService.getOrStartEngine(dto.engineId);
    const engineSession = await engine.createSession({ cwd });

    const nowMs = Date.now();
    const engineRef = {
      engine: engine.id,
      sessionId: engineSession.id,
    };
    const id = deriveSessionId(engineRef);
    const customTitle = dto.title?.trim();
    const record: MorseSessionRecord = {
      version: 2,
      id,
      title: customTitle || UNTITLED_SESSION,
      ...(customTitle ? { titlePinned: true as const } : {}),
      cwd,
      engineRef,
      createdAt: nowMs,
      updatedAt: nowMs,
      messageCount: 0,
    };

    await this.store.write(record);
    const managed = this.attachHotSession(record, engineSession);
    this.emitSessionUpsert(managed);
    return this.toDetail(managed);
  }

  async renameSession(
    id: string,
    dto: RenameSessionRequest,
  ): Promise<SessionSummary> {
    const title = dto.title?.trim();
    if (!title) {
      throw new BadRequestError('title is required');
    }

    const existing =
      this.sessions.get(id)?.record ?? (await this.store.read(id));
    if (!existing) {
      throw new NotFoundError(`Session not found: ${id}`);
    }

    const updated: MorseSessionRecord = {
      ...existing,
      title,
      titlePinned: true,
    };

    await this.store.write(updated);
    const managed = this.sessions.get(id);
    if (managed) {
      managed.record = updated;
    }

    const summary = this.toSummary(updated, managed);
    this.globalEvents$.next({
      type: 'session/upsert',
      data: summary,
    });
    return summary;
  }

  async forkMessage(
    id: string,
    dto: ForkMessageRequest,
    origin: 'fork' | 'edit' = 'fork',
  ): Promise<ForkMessageResponse> {
    const messageId = dto.messageId?.trim();
    if (!messageId) {
      throw new BadRequestError('messageId is required');
    }

    const managed = await this.ensureHotSession(id);
    await this.refreshHotSessionFromDisk(managed);
    if (managed.streaming || managed.externalStreaming) {
      throw new BadRequestError(
        'Cannot fork while a turn is running in this session.',
      );
    }

    const targetIndex = managed.messages.findIndex(
      (msg) => msg.id === messageId && msg.role === 'user',
    );
    if (targetIndex === -1) {
      throw new NotFoundError(`User message not found: ${messageId}`);
    }
    if (targetIndex < managed.activeSegmentStartIndex) {
      throw new BadRequestError(
        'Only messages in the current engine segment can be forked.',
      );
    }

    const target = managed.messages[targetIndex]!;
    const activeRelativeIndex = targetIndex - managed.activeSegmentStartIndex;
    const prefixMessages = managed.messages.slice(0, targetIndex);
    const engine = await this.enginesService.getOrStartEngine(
      managed.record.engineRef.engine,
    );
    const cwd = managed.record.cwd || this.defaultCwd();

    let forkedEngineSession: EngineSession;
    if (activeRelativeIndex === 0) {
      forkedEngineSession = await engine.createSession({ cwd });
    } else {
      if (
        !engine.capabilities.messageFork ||
        typeof engine.forkSession !== 'function'
      ) {
        throw new BadRequestError(
          `${engine.name} does not support forking messages.`,
        );
      }
      const nativeMessageId = stripSegmentIdPrefix(messageId);
      try {
        forkedEngineSession = await engine.forkSession(
          managed.record.engineRef.sessionId,
          cwd,
          { messageId: nativeMessageId },
        );
      } catch (error: unknown) {
        const msg = error instanceof Error ? error.message : String(error);
        throw new BadRequestError(`Failed to fork session: ${msg}`);
      }
    }

    const desiredModel = managed.currentModelId;
    if (
      desiredModel &&
      desiredModel !== 'default' &&
      forkedEngineSession.setModel &&
      (forkedEngineSession.models.length === 0 ||
        forkedEngineSession.models.some((m) => m.id === desiredModel))
    ) {
      await forkedEngineSession.setModel(desiredModel).catch(() => {});
    }

    const desiredMode = managed.currentModeId;
    if (
      desiredMode &&
      forkedEngineSession.setMode &&
      forkedEngineSession.modes.some((m) => m.id === desiredMode)
    ) {
      await forkedEngineSession.setMode(desiredMode).catch(() => {});
    }

    const desiredThinking = managed.currentThinkingLevel;
    if (
      desiredThinking &&
      forkedEngineSession.setThinkingLevel &&
      forkedEngineSession.thinkingLevels.some((t) => t.id === desiredThinking)
    ) {
      await forkedEngineSession
        .setThinkingLevel(desiredThinking)
        .catch(() => {});
    }

    const nowMs = Date.now();
    const engineRef = {
      engine: engine.id,
      sessionId: forkedEngineSession.id,
    };
    const forkedId = deriveSessionId(engineRef);
    const record: MorseSessionRecord = {
      version: 2,
      id: forkedId,
      title: managed.record.title,
      ...(managed.record.titlePinned ? { titlePinned: true as const } : {}),
      cwd,
      parentId: managed.record.id,
      origin,
      engineRef,
      createdAt: nowMs,
      updatedAt: nowMs,
      messageCount: prefixMessages.length,
    };

    await this.store.write(record);
    const forkedManaged = this.attachHotSession(record, forkedEngineSession);
    forkedManaged.messages.push(...structuredClone(prefixMessages));
    if (desiredModel) forkedManaged.currentModelId = desiredModel;
    if (desiredMode) forkedManaged.currentModeId = desiredMode;
    if (desiredThinking) {
      forkedManaged.currentThinkingLevel = desiredThinking;
    }
    this.emitSessionUpsert(forkedManaged);

    return {
      session: this.toDetail(forkedManaged),
      seedText: target.text,
      ...(target.attachments?.length
        ? { seedAttachments: structuredClone(target.attachments) }
        : {}),
    };
  }

  async editMessage(
    id: string,
    dto: EditMessageRequest,
  ): Promise<EditMessageResponse> {
    const messageId = dto.messageId?.trim();
    if (!messageId) {
      throw new BadRequestError('messageId is required');
    }
    const text = dto.text?.trim() ?? '';

    const managed = await this.ensureHotSession(id);
    if (managed.record.subagent === true) {
      throw new BadRequestError('Subagent sessions are read-only.');
    }
    if (managed.streaming) {
      throw new BadRequestError(
        'A turn is already running in this session.',
      );
    }

    const engine = await this.enginesService.getOrStartEngine(
      managed.record.engineRef.engine,
    );
    if (
      !engine.capabilities.messageEdit ||
      typeof engine.revertSession !== 'function'
    ) {
      throw new BadRequestError(
        `${engine.name} does not support in-place message editing.`,
      );
    }

    const preRefreshIdx = managed.messages.findIndex(
      (msg) => msg.id === messageId && msg.role === 'user',
    );
    const userOrdinal =
      preRefreshIdx >= 0
        ? managed.messages
            .slice(0, preRefreshIdx + 1)
            .filter((m) => m.role === 'user').length - 1
        : -1;

    await this.refreshHotSessionFromDisk(managed);

    let targetIndex = managed.messages.findIndex(
      (msg) => msg.id === messageId && msg.role === 'user',
    );
    if (targetIndex === -1 && userOrdinal >= 0) {
      let seenUsers = 0;
      targetIndex = managed.messages.findIndex((msg) => {
        if (msg.role !== 'user') return false;
        const match = seenUsers === userOrdinal;
        seenUsers += 1;
        return match;
      });
    }
    if (targetIndex === -1) {
      throw new NotFoundError(`User message not found: ${messageId}`);
    }
    if (targetIndex < managed.activeSegmentStartIndex) {
      throw new BadRequestError(
        'Only messages in the current engine segment can be edited.',
      );
    }

    const target = managed.messages[targetIndex]!;
    if (!text && !(target.attachments?.length)) {
      throw new BadRequestError('text is required');
    }

    const cwd = managed.record.cwd || this.defaultCwd();
    const nativeTargetId = stripSegmentIdPrefix(target.id);
    let engineMessageId = nativeTargetId;
    if (typeof engine.readHistory === 'function') {
      const history = await engine
        .readHistory(managed.record.engineRef.sessionId, {
          ...(managed.record.engineRef.file
            ? { file: managed.record.engineRef.file }
            : {}),
          cwd,
        })
        .catch(() => undefined);
      if (history?.messages?.length) {
        const byId = history.messages.find(
          (msg) => msg.id === nativeTargetId && msg.role === 'user',
        );
        if (byId) {
          engineMessageId = byId.id;
        } else {
          const targetOrdinal =
            managed.messages
              .slice(managed.activeSegmentStartIndex, targetIndex + 1)
              .filter((m) => m.role === 'user').length - 1;
          const historyUsers = history.messages.filter((m) => m.role === 'user');
          const byOrdinal = historyUsers[targetOrdinal];
          if (byOrdinal) {
            engineMessageId = byOrdinal.id;
          }
        }
      }
    }

    try {
      await engine.revertSession(
        managed.record.engineRef.sessionId,
        engineMessageId,
        cwd,
      );
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error);
      throw new BadRequestError(`Failed to edit message: ${msg}`);
    }

    managed.messages.splice(targetIndex);
    managed.record.messageCount = managed.messages.length;
    managed.record.updatedAt = Date.now();
    await this.store.write(managed.record);

    managed.unsubscribe();
    managed.unsubscribe = () => {};
    if (managed.engineSession) {
      await managed.engineSession.close().catch(() => {});
      managed.engineSession = undefined;
    }

    await this.sendPrompt(id, {
      text,
      ...(target.attachments?.length
        ? { attachments: structuredClone(target.attachments) }
        : {}),
    });
    return {
      session: this.toDetail(managed),
    };
  }

  async reconcileAllSessions(): Promise<ReconcileSessionsResponse> {
    if (this.reconcileInFlight) {
      return this.reconcileInFlight;
    }

    const task = this.runReconcileAll().finally(() => {
      this.reconcileInFlight = undefined;
    });
    this.reconcileInFlight = task;
    return task;
  }

  async setModel(
    id: string,
    dto: SetSessionModelRequest,
  ): Promise<SessionDetail> {
    const modelId = dto.modelId?.trim();
    if (!modelId) {
      throw new BadRequestError('modelId is required');
    }

    const managed = await this.ensureHotSession(id);
    managed.currentModelId = modelId;
    if (managed.engineSession?.setModel) {
      await managed.engineSession.setModel(modelId);
    }
    return this.toDetail(managed);
  }

  async setMode(
    id: string,
    dto: SetSessionModeRequest,
  ): Promise<SessionDetail> {
    const modeId = dto.modeId?.trim();
    if (!modeId) {
      throw new BadRequestError('modeId is required');
    }

    const managed = await this.ensureHotSession(id);
    managed.currentModeId = modeId;
    if (managed.engineSession?.setMode) {
      await managed.engineSession.setMode(modeId);
    }
    return this.toDetail(managed);
  }

  async setThinkingLevel(
    id: string,
    dto: SetSessionThinkingRequest,
  ): Promise<SessionDetail> {
    const level = dto.level?.trim();
    if (!level) {
      throw new BadRequestError('level is required');
    }

    const managed = await this.ensureHotSession(id);
    managed.currentThinkingLevel = level;
    if (managed.engineSession?.setThinkingLevel) {
      await managed.engineSession.setThinkingLevel(level);
    }
    return this.toDetail(managed);
  }

  async sendPrompt(
    id: string,
    dto: SendPromptRequest,
  ): Promise<SessionMessage> {
    const rawText = dto.text?.trim() ?? '';
    const attachments = dto.attachments ?? [];
    if (!rawText && attachments.length === 0) {
      throw new BadRequestError('text or attachments is required');
    }

    const displayText = formatDisplayPrompt(rawText, attachments);
    const engineMedia = extractEnginePromptMedia(attachments);
    let enginePromptText = formatEnginePrompt(rawText, attachments);

    const managed = await this.ensureHotSession(id);
    if (managed.record.subagent === true) {
      throw new BadRequestError('Subagent sessions are read-only.');
    }
    if (managed.streaming) {
      throw new BadRequestError(
        'A turn is already running in this session.',
      );
    }

    const activeSeg = managed.record.segments?.at(-1);
    const pendingHandoffSummary = activeSeg?.pendingHandoff?.trim();
    if (pendingHandoffSummary) {
      enginePromptText = wrapPromptWithHandoff(
        enginePromptText,
        pendingHandoffSummary,
        activeSeg?.handoffFromEngine ?? 'previous engine',
      );
    }

    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const activeSegIdx = this.activeSegmentIndex(managed);
    const storedAttachments = attachments.filter(
      (a) => a.mimeType.startsWith('image/') && Boolean(a.dataUrl),
    );
    const userMessage: SessionMessage = {
      id: namespaceSegmentMessageId(randomUUID(), activeSegIdx),
      role: 'user',
      text: displayText,
      engineId: managed.record.engineRef.engine,
      segmentIndex: activeSegIdx,
      ...(storedAttachments.length > 0
        ? { attachments: storedAttachments }
        : {}),
      createdAt: nowIso,
    };

    managed.messages.push(userMessage);
    if (storedAttachments.length > 0) {
      const userIndex =
        managed.messages.filter((m) => m.role === 'user').length - 1;
      await this.appendSavedUserAttachments(id, {
        userIndex,
        text: userMessage.text,
        attachments: storedAttachments,
      });
    }
    managed.record.updatedAt = nowMs;
    this.syncRecordMessageCounts(managed);
    if (
      !managed.record.titlePinned &&
      (managed.record.title === UNTITLED_SESSION ||
        managed.record.title === 'New Session')
    ) {
      managed.record.title = (rawText || attachments[0]?.name || UNTITLED_SESSION).slice(0, 64);
    }
    managed.activeAssistantMessageId = undefined;
    managed.activeUserMessageId = undefined;
    managed.streaming = true;
    const myTurn = (managed.turnSeq ?? 0) + 1;
    managed.turnSeq = myTurn;
    managed.turnStartedAtMs = nowMs;
    managed.turnStartOutputTokens = managed.usage?.outputTokens ?? 0;
    managed.sawContextUsedInTurn = false;

    await this.store.write(managed.record);
    this.emitSessionUpsert(managed);

    managed.events$.next({
      type: 'session/message',
      data: userMessage,
    });
    this.emitUsage(managed);
    const wasCold = !managed.engineSession;
    this.emitActivity(managed, {
      sessionId: id,
      status: 'thinking',
      detail: wasCold ? 'Attaching session...' : 'Waiting for response...',
    });

    let engineSession: EngineSession;
    try {
      engineSession = await this.ensureLiveEngineSession(managed);
      const promptMediaCaps = engineSession.engine.capabilities.promptMedia;
      if (promptMediaCaps && engineMedia.length > 0) {
        for (const item of engineMedia) {
          if (promptMediaCaps[item.kind] === false) {
            throw new BadRequestError(
              `${engineSession.engine.name} ACP agent does not support ${item.kind} input.`,
            );
          }
        }
      }
      if (wasCold && managed.streaming) {
        this.emitActivity(managed, {
          sessionId: id,
          status: 'thinking',
          detail: 'Waiting for response...',
        });
      }

      const desiredModel = dto.model ?? managed.currentModelId;
      if (
        desiredModel &&
        desiredModel !== 'default' &&
        desiredModel !== engineSession.currentModelId &&
        engineSession.setModel &&
        (engineSession.models.length === 0 ||
          engineSession.models.some((m) => m.id === desiredModel))
      ) {
        await engineSession.setModel(desiredModel);
      }

      const desiredMode = dto.mode ?? managed.currentModeId;
      if (
        desiredMode &&
        desiredMode !== engineSession.currentModeId &&
        engineSession.setMode &&
        engineSession.modes.some((m) => m.id === desiredMode)
      ) {
        await engineSession.setMode(desiredMode);
      }

      const desiredThinking = dto.thinkingLevel ?? managed.currentThinkingLevel;
      if (
        desiredThinking &&
        desiredThinking !== engineSession.currentThinkingLevel &&
        engineSession.setThinkingLevel &&
        engineSession.thinkingLevels.some((t) => t.id === desiredThinking)
      ) {
        await engineSession.setThinkingLevel(desiredThinking);
      }

      if (pendingHandoffSummary && activeSeg) {
        delete activeSeg.pendingHandoff;
        activeSeg.handoffInjected = true;
        await this.store.write(managed.record);
      }
    } catch (error: unknown) {
      if (managed.turnSeq === myTurn) {
        managed.activeAssistantMessageId = undefined;
        managed.streaming = false;
        this.emitActivity(managed, { sessionId: id, status: 'idle' });
        this.emitSessionUpsert(managed);
        if (this.queueStopRequested.delete(id)) {
          this.pauseQueue(id, 'stopped');
        } else {
          this.pauseQueue(id, 'failed');
        }
      }
      throw error;
    }

    const engineMentions = await resolvePromptMentions(
      managed.record.cwd,
      rawText,
    );

    void this.runEnginePromptWithRetry(
      engineSession,
      enginePromptText,
      engineMedia,
      engineMentions,
    )
      .then(async () => {
        if (managed.turnSeq !== myTurn) {
          return;
        }
        managed.activeAssistantMessageId = undefined;
        managed.streaming = false;
        this.recordTurnSpeed(managed);
        const lastMsg = managed.messages[managed.messages.length - 1];
        if (lastMsg?.role === 'assistant' && lastMsg.steps) {
          let changed = false;
          const nowMs = Date.now();
          for (const step of lastMsg.steps) {
            if (step.status === 'running') {
              step.status = 'completed';
              if (
                step.startedAt !== undefined &&
                step.durationMs === undefined
              ) {
                step.durationMs = Math.max(0, nowMs - step.startedAt);
              }
              changed = true;
            }
          }
          if (changed) {
            managed.events$.next({
              type: 'session/message',
              data: cloneMessage(lastMsg),
            });
          }
        }
        managed.record.updatedAt = Date.now();
        if (rawText.trimStart().startsWith('/compact')) {
          const local = await this.enginesService.readSessionHistory?.(
            managed.record.engineRef.engine,
            managed.record.engineRef.sessionId,
            { file: managed.record.engineRef.file, cwd: managed.record.cwd },
          );
          if (local) {
            const knownIds = new Set(managed.messages.map((m) => m.id));
            for (const msg of local.messages) {
              if (msg.role === 'compaction' && !knownIds.has(msg.id)) {
                managed.messages.push(msg);
                managed.events$.next({
                  type: 'session/message',
                  data: cloneMessage(msg),
                });
              }
            }
            if (local.usage) {
              managed.usage = { ...managed.usage, ...local.usage };
            }
          }
        }
        this.syncRecordMessageCounts(managed);
        await this.store.write(managed.record);
        this.emitUsage(managed);
        this.emitActivity(managed, { sessionId: id, status: 'idle' });
        this.emitSessionUpsert(managed);
        managed.events$.next({
          type: 'turn/done',
          data: { sessionId: id },
        });
        this.globalEvents$.next({
          type: 'turn/done',
          data: { sessionId: id },
        });
        this.queueStopRequested.delete(id);
        if (!this.queueStates.get(id)?.paused) {
          void this.drainQueue(id);
        }
      })
      .catch((error: unknown) => {
        if (this.shuttingDown || managed.turnSeq !== myTurn) {
          return;
        }
        managed.activeAssistantMessageId = undefined;
        managed.streaming = false;
        this.finalizeRunningSteps(managed, 'failed');
        this.emitActivity(managed, { sessionId: id, status: 'idle' });
        this.emitSessionUpsert(managed);
        const message =
          error instanceof Error ? error.message : 'Prompt failed';
        managed.events$.next({
          type: 'turn/error',
          data: { sessionId: id, message },
        });
        this.globalEvents$.next({
          type: 'turn/error',
          data: { sessionId: id, message },
        });
        if (this.queueStopRequested.delete(id)) {
          this.pauseQueue(id, 'stopped');
        } else {
          this.pauseQueue(id, 'failed');
        }
      });

    return userMessage;
  }

  async compactSession(
    id: string,
    instructions?: string,
  ): Promise<{ started: boolean }> {
    const managed = await this.ensureHotSession(id);
    if (managed.record.subagent === true) {
      throw new BadRequestError('Subagent sessions are read-only.');
    }
    if (managed.streaming || managed.externalStreaming) {
      throw new BadRequestError(
        'Cannot compact while a turn is currently running.',
      );
    }

    const myTurn = (managed.turnSeq ?? 0) + 1;
    managed.turnSeq = myTurn;
    managed.streaming = true;
    this.compactingSessions.add(id);
    managed.activeAssistantMessageId = undefined;
    managed.activeUserMessageId = undefined;
    managed.turnStartedAtMs = Date.now();
    this.emitActivity(managed, {
      sessionId: id,
      status: 'thinking',
      detail: 'Compacting context',
    });
    this.emitSessionUpsert(managed);

    void this.runTieredCompaction(managed, myTurn, instructions)
      .then(async () => {
        if (managed.turnSeq !== myTurn) return;
        managed.activeAssistantMessageId = undefined;
        managed.streaming = false;
        managed.record.updatedAt = Date.now();
        this.syncRecordMessageCounts(managed);
        await this.store.write(managed.record);
        this.emitUsage(managed);
        this.emitActivity(managed, { sessionId: id, status: 'idle' });
        this.emitSessionUpsert(managed);
        managed.events$.next({
          type: 'turn/done',
          data: { sessionId: id },
        });
        this.globalEvents$.next({
          type: 'turn/done',
          data: { sessionId: id },
        });
        this.compactingSessions.delete(id);
        this.queueStopRequested.delete(id);
        if (!this.queueStates.get(id)?.paused) {
          void this.drainQueue(id);
        }
      })
      .catch((error: unknown) => {
        if (this.shuttingDown || managed.turnSeq !== myTurn) return;
        managed.activeAssistantMessageId = undefined;
        managed.streaming = false;
        this.compactingSessions.delete(id);
        this.emitActivity(managed, { sessionId: id, status: 'idle' });
        this.emitSessionUpsert(managed);
        const message =
          error instanceof Error ? error.message : 'Compaction failed';
        managed.events$.next({
          type: 'turn/error',
          data: { sessionId: id, message },
        });
        this.globalEvents$.next({
          type: 'turn/error',
          data: { sessionId: id, message },
        });
        if (this.queueStopRequested.delete(id)) {
          this.pauseQueue(id, 'stopped');
        } else {
          this.pauseQueue(id, 'failed');
        }
      });

    return { started: true };
  }

  /**
   * 3-Tier Compaction Pipeline:
   * - Tier 1: ACP native `/compact` when the engine exposes it over ACP.
   * - Tier 2: Engine-native non-ACP CLI hook (`engine.compactSession`) after
   *   detaching the live ACP session to avoid file locks / stale state.
   * - Tier 3: Universal Morse same-engine fresh session relay (summarizes
   *   context and appends a new clean segment on the same engine).
   */
  private async runTieredCompaction(
    managed: ManagedSession,
    myTurn: number,
    instructions?: string,
  ): Promise<void> {
    const id = managed.record.id;
    const engineId = managed.record.engineRef.engine;
    const cwd = managed.record.cwd || this.defaultCwd();
    const trimmed = instructions?.trim();
    const engine = await this.enginesService.getOrStartEngine(engineId);

    const activeCommands =
      managed.engineSession && managed.engineSession.commands.length > 0
        ? managed.engineSession.commands
        : (this.enginesService.getCachedCommands?.(engineId) ?? []);
    const acpSupportsCompact =
      engineId !== 'pi' &&
      (engineId === 'opencode' ||
        activeCommands.some((cmd) => cmd.name === 'compact'));

    let lastFailureReason: string | undefined;

    // Tier 1: ACP native `/compact`
    if (acpSupportsCompact) {
      try {
        const engineSession = await this.ensureLiveEngineSession(managed);
        if (managed.turnSeq !== myTurn) return;
        const promptText = trimmed ? `/compact ${trimmed}` : '/compact';
        await engineSession.prompt(promptText);
        if (managed.turnSeq !== myTurn) return;
        await this.finalizeInPlaceCompaction(managed, {
          fallbackText: `Context compacted via ACP (${engine.name}).`,
        });
        return;
      } catch (error: unknown) {
        if (managed.turnSeq !== myTurn) return;
        lastFailureReason =
          error instanceof Error ? error.message : 'ACP compaction failed';
        this.logger.warn(
          `Tier 1 ACP compaction failed for ${engineId} (${id}), trying fallback: ${lastFailureReason}`,
        );
        // Drop any half-streamed assistant bubble from the failed ACP attempt.
        if (managed.activeAssistantMessageId) {
          const idx = managed.messages.findIndex(
            (m) => m.id === managed.activeAssistantMessageId,
          );
          if (idx !== -1) {
            managed.messages.splice(idx, 1);
          }
          managed.activeAssistantMessageId = undefined;
        }
      }
    }

    // Tier 2: Engine-native non-ACP compaction hook (`engine.compactSession`)
    if (typeof engine.compactSession === 'function') {
      try {
        this.emitActivity(managed, {
          sessionId: id,
          status: 'thinking',
          detail: `Compacting via native ${engine.name} CLI...`,
        });

        // Detach live ACP session before mutating session state via native CLI.
        const prevModelId =
          managed.engineSession?.currentModelId ?? managed.currentModelId;
        if (managed.engineSession) {
          managed.unsubscribe();
          managed.unsubscribe = () => {};
          const oldSession = managed.engineSession;
          managed.engineSession = undefined;
          await oldSession.close().catch(() => {});
        }
        if (managed.turnSeq !== myTurn) return;

        const nativeResult = await engine.compactSession(
          managed.record.engineRef.sessionId,
          cwd,
          {
            ...(trimmed ? { instructions: trimmed } : {}),
            ...(managed.record.engineRef.file
              ? { file: managed.record.engineRef.file }
              : {}),
            ...(prevModelId ? { modelId: prevModelId } : {}),
          },
        );
        if (managed.turnSeq !== myTurn) return;

        await this.finalizeInPlaceCompaction(managed, {
          summary: nativeResult?.summary,
          tokensBefore: nativeResult?.tokensBefore,
          fallbackText: `Context compacted via native ${engine.name} CLI.`,
        });
        return;
      } catch (error: unknown) {
        if (managed.turnSeq !== myTurn) return;
        lastFailureReason =
          error instanceof Error
            ? error.message
            : 'Native CLI compaction failed';
        this.logger.warn(
          `Tier 2 native compaction failed for ${engineId} (${id}), falling back to fresh session relay: ${lastFailureReason}`,
        );
      }
    }

    // Tier 3: Universal Morse same-engine fresh session relay
    this.emitActivity(managed, {
      sessionId: id,
      status: 'thinking',
      detail: 'Compacting context (fresh session relay)...',
    });

    const digestOptions = {
      title: managed.record.title,
      cwd: managed.record.cwd,
      instructions: trimmed,
    };
    const compactionScan = scanCompactions(managed.messages);

    let summary = '';
    let tier: SessionHandoffTier = 'transcript-digest';
    let fallbackReason = lastFailureReason;

    if (compactionScan.isAtTip && compactionScan.latest) {
      summary = compactionScan.latest.text.trim();
      tier = 'existing-compaction';
    } else {
      try {
        const generated = await this.runHiddenHandoffPrompt(
          managed,
          engineId,
          trimmed,
          { reuseTurn: true },
        );
        if (managed.turnSeq !== myTurn) return;
        if (generated.trim().length > 0) {
          summary = generated.trim();
          tier = 'handoff-prompt';
        }
      } catch (error: unknown) {
        if (managed.turnSeq !== myTurn) return;
        const reason =
          error instanceof Error ? error.message : 'Summary prompt failed';
        fallbackReason = fallbackReason
          ? `${fallbackReason}; ${reason}`
          : reason;
      }

      if (!summary) {
        if (compactionScan.latest) {
          summary = buildCompactionPlusDigest(
            compactionScan.latest.text,
            compactionScan.afterLatest,
            digestOptions,
          );
          tier = 'compaction-plus-digest';
        } else {
          summary = buildCompactDigest(managed.messages, digestOptions);
          tier = 'transcript-digest';
        }
      }
    }

    if (managed.turnSeq !== myTurn) return;

    await this.relayToEngineSegment(managed, {
      targetEngineId: engineId,
      summary,
      tier,
      fallbackReason,
      model: managed.currentModelId,
      mode: managed.currentModeId,
      thinkingLevel: managed.currentThinkingLevel,
    });
  }

  private async finalizeInPlaceCompaction(
    managed: ManagedSession,
    nativeResult?: {
      summary?: string;
      tokensBefore?: number;
      fallbackText?: string;
    },
  ): Promise<void> {
    const assistantId = managed.activeAssistantMessageId;
    managed.activeAssistantMessageId = undefined;
    const activeSegIdx = this.activeSegmentIndex(managed);
    const engineId = managed.record.engineRef.engine;

    let emittedCompaction = false;
    const local = await this.enginesService.readSessionHistory?.(
      engineId,
      managed.record.engineRef.sessionId,
      { file: managed.record.engineRef.file, cwd: managed.record.cwd },
    );
    if (local) {
      const decorated = decorateSegmentMessages(
        local.messages,
        activeSegIdx,
        engineId,
      );
      const knownIds = new Set(managed.messages.map((m) => m.id));
      for (const msg of decorated) {
        if (msg.role === 'compaction' && !knownIds.has(msg.id)) {
          managed.messages.push(msg);
          managed.events$.next({
            type: 'session/message',
            data: cloneMessage(msg),
          });
          emittedCompaction = true;
        }
      }
      if (local.usage) {
        managed.usage = { ...managed.usage, ...local.usage };
      }
    }

    if (!emittedCompaction && assistantId) {
      const idx = managed.messages.findIndex((m) => m.id === assistantId);
      if (idx !== -1) {
        const existing = managed.messages[idx];
        if (existing) {
          const compacted: SessionMessage = {
            id: existing.id,
            role: 'compaction',
            text: existing.text,
            engineId,
            segmentIndex: activeSegIdx,
            createdAt: existing.createdAt,
          };
          managed.messages[idx] = compacted;
          managed.events$.next({
            type: 'session/message',
            data: cloneMessage(compacted),
          });
          emittedCompaction = true;
        }
      }
    }

    if (!emittedCompaction && nativeResult) {
      const text =
        nativeResult.summary?.trim() || nativeResult.fallbackText || '';
      const compacted: SessionMessage = {
        id: namespaceSegmentMessageId(randomUUID(), activeSegIdx),
        role: 'compaction',
        text,
        engineId,
        segmentIndex: activeSegIdx,
        ...(nativeResult.tokensBefore !== undefined
          ? { tokensBefore: nativeResult.tokensBefore }
          : {}),
        createdAt: new Date().toISOString(),
      };
      managed.messages.push(compacted);
      managed.events$.next({
        type: 'session/message',
        data: cloneMessage(compacted),
      });
    }
  }

  async prepareSwitchEngine(
    id: string,
    dto: PrepareSwitchEngineRequest,
  ): Promise<PrepareSwitchEngineResponse> {
    const targetEngineId = dto.targetEngineId?.trim();
    if (!targetEngineId) {
      throw new BadRequestError('targetEngineId is required');
    }

    const managed = await this.ensureHotSession(id);
    await this.refreshHotSessionFromDisk(managed);
    if (managed.record.subagent === true) {
      throw new BadRequestError('Subagent sessions are read-only.');
    }
    if (managed.streaming || managed.externalStreaming) {
      throw new BadRequestError(
        'Cannot switch engine while a turn is currently running.',
      );
    }

    const contextMode: SwitchEngineContextMode = dto.contextMode ?? 'auto';
    const fromEngineId = managed.record.engineRef.engine;

    // Ensure full transcript is loaded when building full-transcript or when
    // the active segment has no turns yet (e.g., consecutive switches).
    const activeSegmentHasTurns = managed.messages
      .slice(managed.activeSegmentStartIndex)
      .some((m) => m.role === 'user' || m.role === 'assistant');
    if (
      contextMode === 'full-transcript' ||
      (!activeSegmentHasTurns && managed.loadedFromSegment > 0)
    ) {
      await this.loadAllRemainingSegments(managed);
    }

    const digestOptions = {
      title: managed.record.title,
      cwd: managed.record.cwd,
      instructions: dto.instructions,
    };

    const fullTranscriptText = buildFullTranscriptHandoff(
      managed.messages,
      digestOptions,
    );
    const fullTranscriptTokens = estimateTokens(fullTranscriptText);
    const compactionScan = scanCompactions(managed.messages);
    const hasExistingCompaction = Boolean(compactionScan.latest);

    const buildResponse = (
      tier: SessionHandoffTier,
      summary: string,
      fallbackReason?: string,
    ): PrepareSwitchEngineResponse => {
      const estimatedTokens = estimateTokens(summary);
      return {
        fromEngineId,
        toEngineId: targetEngineId,
        contextMode,
        tier,
        tierLabel: handoffTierLabel(tier),
        summary,
        estimatedTokens,
        fullTranscriptTokens,
        hasExistingCompaction,
        ...(fallbackReason ? { fallbackReason } : {}),
        ...(isHighCostHandoff(estimatedTokens) ||
        (tier === 'full-transcript' && estimatedTokens >= 2_000)
          ? { highCostWarning: true }
          : {}),
      };
    };

    if (contextMode === 'none' || managed.messages.length === 0) {
      return buildResponse('none', '');
    }

    if (contextMode === 'full-transcript') {
      return buildResponse('full-transcript', fullTranscriptText);
    }

    const buildOfflineDigestFallback = (
      fallbackReason?: string,
    ): PrepareSwitchEngineResponse => {
      if (compactionScan.latest) {
        if (compactionScan.isAtTip) {
          return buildResponse(
            'existing-compaction',
            compactionScan.latest.text.trim(),
            fallbackReason,
          );
        }
        const combined = buildCompactionPlusDigest(
          compactionScan.latest.text,
          compactionScan.afterLatest,
          digestOptions,
        );
        return buildResponse('compaction-plus-digest', combined, fallbackReason);
      }
      const digest = buildCompactDigest(managed.messages, digestOptions);
      return buildResponse('transcript-digest', digest, fallbackReason);
    };

    if (contextMode === 'digest') {
      return buildOfflineDigestFallback();
    }

    // Tier 1 (Auto only): reuse an existing compaction at the tip of the transcript
    if (
      contextMode === 'auto' &&
      compactionScan.isAtTip &&
      compactionScan.latest
    ) {
      return buildResponse(
        'existing-compaction',
        compactionScan.latest.text.trim(),
      );
    }

    // Tier 2: ask the outgoing engine for a structured compact handoff summary
    try {
      const summary = await this.runHiddenHandoffPrompt(
        managed,
        targetEngineId,
        dto.instructions,
      );
      if (summary.trim().length > 0) {
        return buildResponse('handoff-prompt', summary.trim());
      }
      return buildOfflineDigestFallback(
        `${fromEngineId} returned an empty handoff summary`,
      );
    } catch (error: unknown) {
      const reason =
        error instanceof Error ? error.message : 'Outgoing engine unavailable';
      this.logger.warn(
        `Switch-engine Tier 2 handoff failed for ${fromEngineId} -> ${targetEngineId}: ${reason}`,
      );
      return buildOfflineDigestFallback(reason);
    }
  }

  async switchEngine(
    id: string,
    dto: SwitchEngineRequest,
  ): Promise<SwitchEngineResponse> {
    const targetEngineId = dto.targetEngineId?.trim();
    if (!targetEngineId) {
      throw new BadRequestError('targetEngineId is required');
    }

    const managed = await this.ensureHotSession(id);
    await this.refreshHotSessionFromDisk(managed);
    if (managed.record.subagent === true) {
      throw new BadRequestError('Subagent sessions are read-only.');
    }
    if (managed.streaming || managed.externalStreaming) {
      throw new BadRequestError(
        'Cannot switch engine while a turn is currently running.',
      );
    }

    const handoffMessage = await this.relayToEngineSegment(managed, {
      ...dto,
      targetEngineId,
    });

    return {
      session: this.toDetail(managed),
      handoffMessage,
    };
  }

  private async relayToEngineSegment(
    managed: ManagedSession,
    dto: SwitchEngineRequest,
  ): Promise<SessionMessage> {
    const id = managed.record.id;
    const targetEngineId = dto.targetEngineId.trim();
    const cwd = managed.record.cwd || this.defaultCwd();
    const targetEngine =
      await this.enginesService.getOrStartEngine(targetEngineId);
    const newEngineSession = await targetEngine.createSession({ cwd });

    try {
      if (
        dto.model &&
        dto.model !== 'default' &&
        newEngineSession.setModel &&
        (newEngineSession.models.length === 0 ||
          newEngineSession.models.some((m) => m.id === dto.model))
      ) {
        await newEngineSession.setModel(dto.model);
      }
      if (
        dto.mode &&
        newEngineSession.setMode &&
        newEngineSession.modes.some((m) => m.id === dto.mode)
      ) {
        await newEngineSession.setMode(dto.mode);
      }
      if (
        dto.thinkingLevel &&
        newEngineSession.setThinkingLevel &&
        newEngineSession.thinkingLevels.some(
          (t) => t.id === dto.thinkingLevel,
        )
      ) {
        await newEngineSession.setThinkingLevel(dto.thinkingLevel);
      }
    } catch {
      // Best-effort initial preference selection on the target engine.
    }

    const nowMs = Date.now();
    const trimmedSummary = dto.summary?.trim() ?? '';
    const tier: SessionHandoffTier =
      dto.tier ?? (trimmedSummary ? 'handoff-prompt' : 'none');
    const estimatedTokens = estimateTokens(trimmedSummary);
    const prevEngineId = managed.record.engineRef.engine;
    const prevModelId =
      managed.engineSession?.currentModelId ?? managed.currentModelId;
    const activeSegMsgCount =
      managed.messages.length - managed.activeSegmentStartIndex;

    const existingSegments = recordSegments(managed.record).map((seg) => ({
      ...seg,
    }));
    const outgoingSegIdx = existingSegments.length - 1;
    const outgoingSegment = existingSegments[outgoingSegIdx]!;
    outgoingSegment.endedAt = nowMs;
    outgoingSegment.messageCount = activeSegMsgCount;
    if (prevModelId) {
      outgoingSegment.modelId = prevModelId;
    }
    outgoingSegment.handoff = {
      summary: trimmedSummary,
      tier,
      ...(dto.fallbackReason ? { fallbackReason: dto.fallbackReason } : {}),
      estimatedTokens,
      createdAt: nowMs,
    };

    const incomingModelId =
      newEngineSession.currentModelId ??
      (dto.model && dto.model !== 'default' ? dto.model : undefined);
    const incomingSegment: SessionSegmentRecord = {
      engine: targetEngine.id,
      sessionId: newEngineSession.id,
      ...(incomingModelId ? { modelId: incomingModelId } : {}),
      startedAt: nowMs,
      messageCount: 0,
      ...(trimmedSummary
        ? {
            pendingHandoff: trimmedSummary,
            handoffFromEngine: prevEngineId,
            handoffInjected: false,
          }
        : {}),
    };
    existingSegments.push(incomingSegment);

    // Tear down old live engine session after the target session is ready.
    this.cancelPendingInteractions(managed);
    managed.unsubscribe();
    managed.unsubscribe = () => {};
    const oldEngineSession = managed.engineSession;
    managed.engineSession = newEngineSession;
    managed.unsubscribe = newEngineSession.onEvent((event) => {
      this.handleEngineEvent(managed, event);
    });
    if (oldEngineSession) {
      void oldEngineSession.close().catch(() => {});
    }

    managed.record.engineRef = {
      engine: targetEngine.id,
      sessionId: newEngineSession.id,
    };
    managed.record.segments = existingSegments;
    managed.record.updatedAt = nowMs;
    managed.segmentEstimatedCounts = existingSegments.map((seg) =>
      Math.max(0, seg.messageCount ?? 0),
    );

    const handoffMessage = createHandoffDividerMessage(
      outgoingSegIdx,
      outgoingSegment,
      incomingSegment,
    );
    managed.messages.push(handoffMessage);
    managed.activeSegmentStartIndex = managed.messages.length;

    managed.currentModelId = newEngineSession.currentModelId ?? incomingModelId;
    managed.currentModeId = newEngineSession.currentModeId ?? dto.mode;
    managed.currentThinkingLevel =
      newEngineSession.currentThinkingLevel ?? dto.thinkingLevel;
    managed.usage = undefined;
    managed.activeAssistantMessageId = undefined;
    managed.activeUserMessageId = undefined;
    managed.externalStreaming = false;
    this.syncRecordMessageCounts(managed);

    await this.registerSegmentContinuation(outgoingSegment, id);
    await this.registerSegmentContinuation(incomingSegment, id);
    await this.store.write(managed.record);
    managed.events$.next({
      type: 'session/message',
      data: cloneMessage(handoffMessage),
    });
    this.emitUsage(managed);
    managed.events$.next({
      type: 'session/sync',
      data: { sessionId: id },
    });
    this.emitSessionUpsert(managed);

    return handoffMessage;
  }

  private async registerSegmentContinuation(
    segment: Pick<SessionSegmentRecord, 'engine' | 'sessionId' | 'file'>,
    parentSessionId: string,
  ): Promise<void> {
    const directId = deriveSessionId({
      engine: segment.engine,
      sessionId: segment.sessionId,
    });
    if (directId !== parentSessionId) {
      await this.store.markContinuation?.(directId, parentSessionId);
      if (await this.store.read(directId)) {
        await this.store.remove(directId);
      }
    }
    if (segment.engine === 'pi') {
      const uuid =
        extractLegacyPiUuid(segment.sessionId) ??
        (segment.file ? extractLegacyPiUuid(segment.file) : undefined);
      if (uuid) {
        const uuidDerived = deriveSessionId({
          engine: 'pi',
          sessionId: uuid,
        });
        if (uuidDerived !== parentSessionId) {
          await this.store.markContinuation?.(uuidDerived, parentSessionId);
          if (await this.store.read(uuidDerived)) {
            await this.store.remove(uuidDerived);
          }
        }
      }
    }
  }

  private async runHiddenHandoffPrompt(
    managed: ManagedSession,
    targetEngineId: string,
    instructions?: string,
    options?: { reuseTurn?: boolean },
  ): Promise<string> {
    const promptText = buildHandoffRequestPrompt(
      managed.record.engineRef.engine,
      targetEngineId,
      instructions,
    );
    const engineSession = await this.ensureLiveEngineSession(managed);
    const capture = { text: '' };
    const reuseTurn = options?.reuseTurn === true;
    const myTurn = reuseTurn ? managed.turnSeq : (managed.turnSeq ?? 0) + 1;
    if (!reuseTurn) {
      managed.turnSeq = myTurn;
      managed.streaming = true;
    }
    managed.handoffCapture = capture;

    const TIMEOUT_MS = 45_000;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        engineSession.prompt(promptText),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            void engineSession.abort().catch(() => {});
            reject(new Error('Handoff compaction timed out'));
          }, TIMEOUT_MS);
        }),
      ]);
      return capture.text.trim();
    } finally {
      if (timer) clearTimeout(timer);
      managed.handoffCapture = undefined;
      if (!reuseTurn && managed.turnSeq === myTurn) {
        managed.streaming = false;
      }
    }
  }

  async abortSession(id: string): Promise<void> {
    const managed = this.requireHotSession(id);
    if (managed.streaming || managed.externalStreaming) {
      this.queueStopRequested.add(id);
      this.pauseQueue(id, 'stopped');
    }
    managed.turnSeq = (managed.turnSeq ?? 0) + 1;
    managed.streaming = false;
    managed.externalStreaming = false;
    this.cancelPendingInteractions(managed);
    this.finalizeRunningSteps(managed, 'failed');
    this.emitActivity(managed, { sessionId: id, status: 'idle' });
    this.emitSessionUpsert(managed);
    await managed.engineSession?.abort();
  }

  resolveInteraction(
    sessionId: string,
    interactionId: string,
    resolution: ResolveInteractionRequest,
  ): { ok: true } {
    const managed = this.requireHotSession(sessionId);
    const entry = managed.pendingInteractions?.get(interactionId);
    if (!entry) {
      throw new NotFoundError(`Interaction not found: ${interactionId}`);
    }
    managed.pendingInteractions?.delete(interactionId);
    entry.resolve(resolution);
    managed.events$.next({
      type: 'interaction/resolved',
      data: { interactionId },
    });
    this.globalEvents$.next({
      type: 'interaction/resolved',
      data: { sessionId, interactionId },
    });
    return { ok: true };
  }

  private handleEngineInteraction(
    request: EngineInteractionRequest,
  ): Promise<ResolveInteractionRequest> {
    const managed = this.findHotSessionByEngineSessionId(request.sessionId);
    if (!managed) {
      return Promise.resolve({ action: 'cancel' });
    }

    const interaction: PendingInteraction = {
      id: randomUUID(),
      sessionId: managed.record.id,
      kind: request.kind,
      title: request.title,
      ...(request.description ? { description: request.description } : {}),
      ...(request.toolCallId ? { toolCallId: request.toolCallId } : {}),
      ...(request.toolTitle ? { toolTitle: request.toolTitle } : {}),
      ...(request.toolKind ? { toolKind: request.toolKind } : {}),
      ...(request.rawInput !== undefined ? { rawInput: request.rawInput } : {}),
      ...(request.options ? { options: request.options } : {}),
      ...(request.fields ? { fields: request.fields } : {}),
      createdAt: new Date().toISOString(),
    };

    if (!managed.pendingInteractions) {
      managed.pendingInteractions = new Map();
    }

    return new Promise<ResolveInteractionRequest>((resolve) => {
      managed.pendingInteractions!.set(interaction.id, {
        interaction,
        resolve,
      });
      managed.events$.next({
        type: 'interaction/requested',
        data: interaction,
      });
      this.globalEvents$.next({
        type: 'interaction/requested',
        data: interaction,
      });
    });
  }

  private findHotSessionByEngineSessionId(
    engineSessionId: string | undefined,
  ): ManagedSession | undefined {
    if (engineSessionId) {
      for (const managed of this.sessions.values()) {
        if (
          managed.engineSession?.id === engineSessionId ||
          managed.record.engineRef.sessionId === engineSessionId
        ) {
          return managed;
        }
      }
    }
    // Fallback when an ACP request omits sessionId: match the sole streaming session.
    const streamingSessions = [...this.sessions.values()].filter(
      (m) => m.streaming,
    );
    return streamingSessions.length === 1 ? streamingSessions[0] : undefined;
  }

  private cancelPendingInteractions(managed: ManagedSession): void {
    const pending = managed.pendingInteractions;
    if (!pending || pending.size === 0) {
      return;
    }
    const entries = [...pending.entries()];
    pending.clear();
    for (const [interactionId, entry] of entries) {
      entry.resolve({ action: 'cancel' });
      managed.events$.next({
        type: 'interaction/resolved',
        data: { interactionId },
      });
    }
  }

  private async runEnginePromptWithRetry(
    engineSession: EngineSession,
    text: string,
    media: EnginePromptMedia[],
    mentions: EnginePromptMention[] = [],
  ): Promise<void> {
    const opts =
      media.length > 0 || mentions.length > 0
        ? {
            ...(media.length > 0 ? { media } : {}),
            ...(mentions.length > 0 ? { mentions } : {}),
          }
        : undefined;
    try {
      await engineSession.prompt(text, opts);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (!/already has an active acp prompt/i.test(msg)) {
        throw error;
      }
      try {
        await engineSession.abort();
      } catch {
        // Best-effort cancel before retry
      }
      await new Promise((resolve) => setTimeout(resolve, 350));
      await engineSession.prompt(text, opts);
    }
  }

  private finalizeRunningSteps(
    managed: ManagedSession,
    finalStatus: TraceStepStatus,
  ): void {
    const lastMsg = managed.messages[managed.messages.length - 1];
    if (lastMsg?.role === 'assistant' && lastMsg.steps) {
      let changed = false;
      const nowMs = Date.now();
      for (const step of lastMsg.steps) {
        if (step.status === 'running') {
          step.status = finalStatus;
          if (step.startedAt !== undefined && step.durationMs === undefined) {
            step.durationMs = Math.max(0, nowMs - step.startedAt);
          }
          changed = true;
        }
      }
      if (changed) {
        managed.events$.next({
          type: 'session/message',
          data: cloneMessage(lastMsg),
        });
      }
    }
  }

  async deleteSession(id: string): Promise<void> {
    const rootManaged = this.sessions.get(id);
    const rootStored = rootManaged?.record ?? (await this.store.read(id));
    if (!rootStored) {
      throw new NotFoundError(`Session not found: ${id}`);
    }

    const recordsById = new Map<string, MorseSessionRecord>();
    for (const record of await this.store.list()) {
      recordsById.set(record.id, record);
    }
    for (const [sessionId, managed] of this.sessions.entries()) {
      recordsById.set(sessionId, managed.record);
    }

    const childrenByParent = new Map<string, string[]>();
    for (const record of recordsById.values()) {
      if (!record.parentId) continue;
      const bucket = childrenByParent.get(record.parentId);
      if (bucket) bucket.push(record.id);
      else childrenByParent.set(record.parentId, [record.id]);
    }

    const visited = new Set<string>([id]);
    const bfsOrder: string[] = [id];
    for (let i = 0; i < bfsOrder.length; i += 1) {
      const currentId = bfsOrder[i]!;
      const children = childrenByParent.get(currentId) ?? [];
      for (const childId of children) {
        if (!visited.has(childId)) {
          visited.add(childId);
          bfsOrder.push(childId);
        }
      }
    }

    // Delete descendants bottom-up before deleting the parent session.
    for (let i = bfsOrder.length - 1; i >= 0; i -= 1) {
      const targetId = bfsOrder[i]!;
      await this.deleteSingleSession(targetId, recordsById.get(targetId));
    }
  }

  private async deleteSingleSession(
    id: string,
    fallbackRecord?: MorseSessionRecord,
  ): Promise<void> {
    const managed = this.sessions.get(id);
    const stored = managed?.record ?? fallbackRecord ?? (await this.store.read(id));
    if (!stored) {
      return;
    }

    if (managed) {
      await this.closeHotSession(id);
    }

    for (const seg of recordSegments(stored)) {
      try {
        const engine = await this.enginesService.getOrStartEngine(seg.engine);
        if (engine.deleteSession) {
          await engine.deleteSession(seg.sessionId);
        }
      } catch {
        // Best-effort engine delete; always remove from Morse index.
      }
      const segDerivedId = deriveSessionId({
        engine: seg.engine,
        sessionId: seg.sessionId,
      });
      await this.store.markDeleted(segDerivedId);
    }

    await this.store.remove(id);
    await this.store.markDeleted(id);
    await this.removeSavedUserAttachments(id);
    this.forgetQueue(id);
    this.globalEvents$.next({
      type: 'session/deleted',
      data: { id },
    });
  }

  async deleteProject(
    cwd: string,
  ): Promise<{ deletedCount: number; deletedIds: string[] }> {
    const targetKey = canonicalCwdKey(cwd);
    const all = await this.store.list();
    const matching = all.filter(
      (record) => canonicalCwdKey(record.cwd) === targetKey,
    );
    const deletedIds: string[] = [];

    for (const record of matching) {
      if (this.sessions.has(record.id)) {
        await this.closeHotSession(record.id);
      }
      for (const seg of recordSegments(record)) {
        try {
          const engine = await this.enginesService.getOrStartEngine(seg.engine);
          if (engine.deleteSession) {
            await engine.deleteSession(seg.sessionId);
          }
        } catch {
          // Best-effort engine delete; always remove from Morse index.
        }
        const segDerivedId = deriveSessionId({
          engine: seg.engine,
          sessionId: seg.sessionId,
        });
        await this.store.markDeleted(segDerivedId);
      }
      await this.store.remove(record.id);
      await this.store.markDeleted(record.id);
      await this.removeSavedUserAttachments(record.id);
      this.forgetQueue(record.id);
      deletedIds.push(record.id);
      this.globalEvents$.next({
        type: 'session/deleted',
        data: { id: record.id },
      });
    }

    return { deletedCount: deletedIds.length, deletedIds };
  }

  subscribeGlobalEvents(
    listener: (event: RuntimeEvent) => void,
  ): () => void {
    return this.globalEvents$.subscribe(listener);
  }

  hasHotSession(id: string): boolean {
    return this.sessions.has(id);
  }

  async warmSession(id: string): Promise<void> {
    await this.ensureHotSession(id);
  }

  subscribeSessionEvents(
    id: string,
    listener: (event: RuntimeEvent) => void,
  ): () => void {
    const managed = this.requireHotSession(id);
    managed.diskWatchRefCount = (managed.diskWatchRefCount ?? 0) + 1;
    if (!managed.diskWatchTimer) {
      managed.diskWatchTimer = setInterval(() => {
        if (!managed.streaming && !this.shuttingDown) {
          void this.syncHotSessionFromDisk(managed);
        }
      }, 1500);
    }
    const unsubscribe = managed.events$.subscribe(listener);
    let cleanedUp = false;
    if (managed.streaming || managed.externalStreaming) {
      const snapshot: SessionActivity = managed.currentActivity ?? {
        sessionId: id,
        status: 'thinking',
        detail: 'Working...',
      };
      queueMicrotask(() => {
        if (!cleanedUp && (managed.streaming || managed.externalStreaming)) {
          listener({
            type: 'session/activity',
            data: snapshot,
          });
        }
      });
    }
    return () => {
      if (cleanedUp) return;
      cleanedUp = true;
      unsubscribe();
      managed.diskWatchRefCount = Math.max(
        0,
        (managed.diskWatchRefCount ?? 1) - 1,
      );
      if (managed.diskWatchRefCount === 0 && managed.diskWatchTimer) {
        clearInterval(managed.diskWatchTimer);
        managed.diskWatchTimer = undefined;
      }
    };
  }

  async dispose(): Promise<void> {
    this.shuttingDown = true;
    for (const managed of this.sessions.values()) {
      if (managed.streaming || managed.externalStreaming) {
        managed.streaming = false;
        managed.externalStreaming = false;
        this.finalizeRunningSteps(managed, 'failed');
      }
      if (managed.diskWatchTimer) {
        clearInterval(managed.diskWatchTimer);
        managed.diskWatchTimer = undefined;
      }
    }
    this.globalEvents$.complete();
    await Promise.all(
      [...this.sessions.keys()].map((id) => this.closeHotSession(id)),
    );
    await this.persistQueueChain;
  }

  private emitSessionUpsert(managed: ManagedSession): void {
    this.globalEvents$.next({
      type: 'session/upsert',
      data: this.toSummary(managed.record, managed),
    });
  }

  private async runReconcileAll(): Promise<ReconcileSessionsResponse> {
    const discovered = await this.enginesService.listEngines();
    const availableEngines = discovered.filter((e) => e.available);
    const runningIds = new Set(this.sessions.keys());
    const results: ReconcileEngineSummary[] = [];

    // Backfill continuations registry for any existing multi-segment records so
    // sibling Morse processes and subsequent reconciles never duplicate them.
    for (const record of await this.store.list()) {
      if (record.segments && record.segments.length > 1) {
        for (const seg of record.segments) {
          await this.registerSegmentContinuation(seg, record.id);
        }
      }
    }

    const scans = await Promise.all(
      availableEngines.map(async (info) => {
        try {
          const reported = this.enginesService.listEngineSessions
            ? await this.enginesService.listEngineSessions(info.id)
            : await (
                await this.enginesService.getOrStartEngine(info.id)
              ).listSessions();
          return { engineId: info.id, reported };
        } catch (error: unknown) {
          const message =
            error instanceof Error ? error.message : String(error);
          this.logger.warn(`Reconcile failed for engine ${info.id}: ${message}`);
          return { engineId: info.id, error: message };
        }
      }),
    );

    const tombstones = await this.store.tombstones();
    const continuations = await this.store.continuations?.();

    for (const scan of scans) {
      if ('error' in scan && scan.error !== undefined) {
        results.push({
          engineId: scan.engineId,
          reported: 0,
          upserted: 0,
          removed: 0,
          error: scan.error,
        });
        continue;
      }
      const res = await reconcileSessions({
        engineId: scan.engineId,
        scan: async () => scan.reported,
        store: this.store,
        running: runningIds,
        pruneMissing: false,
        tombstones,
        continuations,
        identityNormalizers: DEFAULT_ENGINE_IDENTITY_NORMALIZERS,
      });
      results.push({
        engineId: scan.engineId,
        reported: res.reported,
        upserted: res.upserts.length,
        removed: res.removals.length,
      });
    }

    const totalSessions = (await this.store.list()).length;
    const response: ReconcileSessionsResponse = {
      totalSessions,
      engines: results,
      reconciledAt: new Date().toISOString(),
    };
    this.globalEvents$.next({
      type: 'sessions/reconciled',
      data: response,
    });
    return response;
  }

  private async ensureHotSession(id: string): Promise<ManagedSession> {
    const hot = this.sessions.get(id);
    if (hot) {
      return hot;
    }

    const pending = this.resuming.get(id);
    if (pending) {
      return pending;
    }

    const record = await this.store.read(id);
    if (!record) {
      throw new NotFoundError(`Session not found: ${id}`);
    }

    const loadTask = this.resumeColdSession(record).finally(() => {
      this.resuming.delete(id);
    });
    this.resuming.set(id, loadTask);
    return loadTask;
  }

  private async refreshHotSessionFromDisk(
    managed: ManagedSession,
  ): Promise<void> {
    if (managed.streaming) {
      return;
    }
    const local = await this.enginesService.readSessionHistory?.(
      managed.record.engineRef.engine,
      managed.record.engineRef.sessionId,
      { file: managed.record.engineRef.file, cwd: managed.record.cwd },
    );
    if (!local) {
      return;
    }
    const activeIdx = this.activeSegmentIndex(managed);
    const nextActiveMessages = decorateSegmentMessages(
      local.messages,
      activeIdx,
      managed.record.engineRef.engine,
    );
    if (nextActiveMessages.length === 0) {
      managed.externalStreaming = Boolean(local.streaming);
      return;
    }
    managed.externalStreaming = Boolean(local.streaming);
    const activePrevLen =
      managed.messages.length - managed.activeSegmentStartIndex;
    const prevLast =
      activePrevLen > 0 ? managed.messages.at(-1) : undefined;
    const nextLast = nextActiveMessages.at(-1);
    const prevLastStep = prevLast?.steps?.at(-1);
    const nextLastStep = nextLast?.steps?.at(-1);
    const changed =
      nextActiveMessages.length !== activePrevLen ||
      prevLast?.text !== nextLast?.text ||
      (prevLast?.steps?.length ?? 0) !== (nextLast?.steps?.length ?? 0) ||
      prevLastStep?.status !== nextLastStep?.status ||
      prevLastStep?.output !== nextLastStep?.output;
    if (!changed) {
      return;
    }

    managed.messages.splice(
      managed.activeSegmentStartIndex,
      activePrevLen,
      ...nextActiveMessages,
    );
    await this.hydrateSavedUserAttachments(managed);
    if (local.currentModelId) managed.currentModelId = local.currentModelId;
    if (local.currentModeId) managed.currentModeId = local.currentModeId;
    if (local.currentThinkingLevel) {
      managed.currentThinkingLevel = local.currentThinkingLevel;
    }
    if (local.usage) managed.usage = local.usage;
    managed.activeAssistantMessageId = undefined;
    managed.activeUserMessageId = undefined;

    const prevCount = managed.record.messageCount;
    this.syncRecordMessageCounts(managed);
    if (managed.record.messageCount !== prevCount) {
      await this.store.write(managed.record);
    }
  }

  private async syncHotSessionFromDisk(
    managed: ManagedSession,
  ): Promise<void> {
    if (managed.streaming || managed.diskSyncInFlight || this.shuttingDown) {
      return;
    }
    managed.diskSyncInFlight = true;
    try {
      const local = await this.enginesService.readSessionHistory?.(
        managed.record.engineRef.engine,
        managed.record.engineRef.sessionId,
        { file: managed.record.engineRef.file, cwd: managed.record.cwd },
      );
      if (!local) {
        return;
      }

      const id = managed.record.id;
      const prevExternal = Boolean(managed.externalStreaming);
      const nextExternal = Boolean(local.streaming);

      const activeIdx = this.activeSegmentIndex(managed);
      const nextActiveMessages = decorateSegmentMessages(
        local.messages,
        activeIdx,
        managed.record.engineRef.engine,
      );
      const activePrevLen =
        managed.messages.length - managed.activeSegmentStartIndex;
      const prevLast =
        activePrevLen > 0 ? managed.messages.at(-1) : undefined;
      const nextLast = nextActiveMessages.at(-1);
      const prevLastStep = prevLast?.steps?.at(-1);
      const nextLastStep = nextLast?.steps?.at(-1);

      const messagesChanged =
        nextActiveMessages.length > 0 &&
        (nextActiveMessages.length !== activePrevLen ||
          prevLast?.text !== nextLast?.text ||
          (prevLast?.steps?.length ?? 0) !== (nextLast?.steps?.length ?? 0) ||
          prevLastStep?.status !== nextLastStep?.status ||
          prevLastStep?.output !== nextLastStep?.output);

      if (!messagesChanged && prevExternal === nextExternal) {
        return;
      }

      if (nextExternal && !prevExternal) {
        managed.externalStreaming = true;
        this.emitSessionUpsert(managed);
        this.emitActivity(managed, deriveExternalActivity(id, nextLast));
      }

      if (messagesChanged) {
        const sameLastId =
          activePrevLen === nextActiveMessages.length &&
          prevLast?.id === nextLast?.id;
        managed.messages.splice(
          managed.activeSegmentStartIndex,
          activePrevLen,
          ...nextActiveMessages,
        );
        await this.hydrateSavedUserAttachments(managed);
        if (local.currentModelId) managed.currentModelId = local.currentModelId;
        if (local.currentModeId) managed.currentModeId = local.currentModeId;
        if (local.currentThinkingLevel) {
          managed.currentThinkingLevel = local.currentThinkingLevel;
        }
        if (local.usage) managed.usage = local.usage;
        managed.activeAssistantMessageId = undefined;
        managed.activeUserMessageId = undefined;
        managed.record.updatedAt = Date.now();
        this.syncRecordMessageCounts(managed);
        await this.store.write(managed.record);

        if (sameLastId && nextLast) {
          managed.events$.next({
            type: 'session/message',
            data: cloneMessage(nextLast),
          });
        } else {
          managed.events$.next({
            type: 'session/sync',
            data: { sessionId: id },
          });
        }
        this.emitUsage(managed);
        if (nextExternal) {
          this.emitActivity(managed, deriveExternalActivity(id, nextLast));
        }
        this.emitSessionUpsert(managed);
      }

      if (!nextExternal && prevExternal) {
        managed.externalStreaming = false;
        this.emitActivity(managed, { sessionId: id, status: 'idle' });
        this.emitSessionUpsert(managed);
        managed.events$.next({
          type: 'turn/done',
          data: { sessionId: id },
        });
        this.globalEvents$.next({
          type: 'turn/done',
          data: { sessionId: id },
        });
        if (!this.queueStates.get(id)?.paused) {
          void this.drainQueue(id);
        }
      }
    } finally {
      managed.diskSyncInFlight = false;
    }
  }

  private async resumeColdSession(
    record: MorseSessionRecord,
  ): Promise<ManagedSession> {
    const segments = recordSegments(record);
    const activeIdx = segments.length - 1;
    const activeSeg = segments[activeIdx]!;

    // Fast path: ask the engine adapter for persisted history without starting
    // an ACP process or replaying over stdio.
    const local = await this.enginesService.readSessionHistory?.(
      activeSeg.engine,
      activeSeg.sessionId,
      { file: activeSeg.file, cwd: record.cwd },
    );
    if (local) {
      const managed = this.attachHotSession(record, undefined);
      this.initializeMultiSegmentPrefix(managed);
      const decorated = decorateSegmentMessages(
        local.messages,
        activeIdx,
        activeSeg.engine,
      );
      managed.messages.push(...decorated);
      await this.hydrateSavedUserAttachments(managed);
      managed.currentModelId = local.currentModelId ?? activeSeg.modelId;
      managed.currentModeId = local.currentModeId;
      managed.currentThinkingLevel = local.currentThinkingLevel;
      managed.usage = local.usage;
      managed.externalStreaming = Boolean(local.streaming);
      return managed;
    }

    const engine = await this.enginesService.getOrStartEngine(activeSeg.engine);
    const engineSession = await engine.loadSession(
      activeSeg.sessionId,
      record.cwd || this.defaultCwd(),
    );

    const managed = this.attachHotSession(record, engineSession);
    this.initializeMultiSegmentPrefix(managed);
    for (const replayEvent of engineSession.replayEvents) {
      this.applyReplayEvent(managed, replayEvent);
    }
    const activeRaw = managed.messages.slice(managed.activeSegmentStartIndex);
    const decorated = decorateSegmentMessages(
      activeRaw,
      activeIdx,
      activeSeg.engine,
    );
    managed.messages.splice(
      managed.activeSegmentStartIndex,
      activeRaw.length,
      ...decorated,
    );
    await this.hydrateSavedUserAttachments(managed);
    managed.activeAssistantMessageId = undefined;
    managed.activeUserMessageId = undefined;

    const prevCount = managed.record.messageCount;
    this.syncRecordMessageCounts(managed);
    if (
      managed.messages.length > 0 &&
      managed.record.messageCount !== prevCount
    ) {
      await this.store.write(managed.record);
    }

    return managed;
  }

  private initializeMultiSegmentPrefix(managed: ManagedSession): void {
    const segments = recordSegments(managed.record);
    const activeIdx = segments.length - 1;
    managed.loadedFromSegment = activeIdx;
    managed.segmentEstimatedCounts = segments.map((seg) =>
      Math.max(0, seg.messageCount ?? 0),
    );
    if (segments.length > 1) {
      const divider = createHandoffDividerMessage(
        activeIdx - 1,
        segments[activeIdx - 1]!,
        segments[activeIdx]!,
      );
      managed.messages.push(divider);
      managed.activeSegmentStartIndex = 1;
    } else {
      managed.activeSegmentStartIndex = 0;
    }
  }

  private activeSegmentIndex(managed: ManagedSession): number {
    const segments = managed.record.segments;
    return segments && segments.length > 0 ? segments.length - 1 : 0;
  }

  private unloadedPrefixCount(managed: ManagedSession): number {
    let total = 0;
    for (let i = 0; i < managed.loadedFromSegment; i += 1) {
      total += managed.segmentEstimatedCounts[i] ?? 0;
      // Each unloaded segment except `loadedFromSegment - 1` also has its
      // following handoff divider not yet materialized in `managed.messages`.
      if (i < managed.loadedFromSegment - 1) {
        total += 1;
      }
    }
    return total;
  }

  private totalVirtualMessageCount(managed: ManagedSession): number {
    return this.unloadedPrefixCount(managed) + managed.messages.length;
  }

  private syncRecordMessageCounts(managed: ManagedSession): void {
    const activeLen = managed.messages.length - managed.activeSegmentStartIndex;
    const activeIdx = this.activeSegmentIndex(managed);
    managed.segmentEstimatedCounts[activeIdx] = activeLen;
    if (managed.record.segments && managed.record.segments.length > 0) {
      const activeSeg = managed.record.segments[activeIdx];
      if (activeSeg) {
        activeSeg.messageCount = activeLen;
      }
    }
    managed.record.messageCount = this.totalVirtualMessageCount(managed);
  }

  private async readArchivedSegmentMessages(
    record: MorseSessionRecord,
    segIdx: number,
  ): Promise<SessionMessage[]> {
    const segments = recordSegments(record);
    const seg = segments[segIdx];
    if (!seg) return [];

    const local = await this.enginesService.readSessionHistory?.(
      seg.engine,
      seg.sessionId,
      { file: seg.file, cwd: record.cwd },
    );
    if (local) {
      return decorateSegmentMessages(local.messages, segIdx, seg.engine);
    }

    try {
      const engine = await this.enginesService.getOrStartEngine(seg.engine);
      const loaded = await engine.loadSession(
        seg.sessionId,
        record.cwd || this.defaultCwd(),
      );
      const tempManaged: ManagedSession = {
        record: {
          ...record,
          engineRef: { engine: seg.engine, sessionId: seg.sessionId },
        },
        engineSession: loaded,
        messages: [],
        loadedFromSegment: segIdx,
        activeSegmentStartIndex: 0,
        segmentEstimatedCounts: [],
        events$: new EventChannel<RuntimeEvent>(),
        unsubscribe: () => {},
        streaming: false,
      };
      for (const ev of loaded.replayEvents) {
        this.applyReplayEvent(tempManaged, ev);
      }
      await loaded.close().catch(() => {});
      return decorateSegmentMessages(tempManaged.messages, segIdx, seg.engine);
    } catch {
      return [];
    }
  }

  private async loadPreviousSegment(managed: ManagedSession): Promise<number> {
    if (managed.loadedFromSegment <= 0) {
      return 0;
    }
    const targetIdx = managed.loadedFromSegment - 1;
    const segments = recordSegments(managed.record);
    const segMsgs = await this.readArchivedSegmentMessages(
      managed.record,
      targetIdx,
    );

    const toPrepend: SessionMessage[] = [];
    if (targetIdx > 0) {
      toPrepend.push(
        createHandoffDividerMessage(
          targetIdx - 1,
          segments[targetIdx - 1]!,
          segments[targetIdx]!,
        ),
      );
    }
    toPrepend.push(...segMsgs);

    managed.messages.unshift(...toPrepend);
    managed.activeSegmentStartIndex += toPrepend.length;
    managed.loadedFromSegment = targetIdx;
    managed.segmentEstimatedCounts[targetIdx] = segMsgs.length;

    const recordSeg = managed.record.segments?.[targetIdx];
    if (recordSeg && recordSeg.messageCount !== segMsgs.length) {
      recordSeg.messageCount = segMsgs.length;
      managed.record.messageCount = this.totalVirtualMessageCount(managed);
      void this.store.write(managed.record).catch(() => {});
    }
    return toPrepend.length;
  }

  private async loadAllRemainingSegments(
    managed: ManagedSession,
  ): Promise<void> {
    while (managed.loadedFromSegment > 0) {
      await this.loadPreviousSegment(managed);
    }
  }

  private async ensureSegmentsLoadedForPage(
    managed: ManagedSession,
    options?: { limit?: number; before?: number; beforeId?: string },
  ): Promise<void> {
    if (managed.loadedFromSegment <= 0) {
      return;
    }
    const limit =
      options?.limit !== undefined &&
      Number.isFinite(options.limit) &&
      options.limit > 0
        ? Math.floor(options.limit)
        : undefined;

    if (options?.beforeId) {
      let idx = managed.messages.findIndex((m) => m.id === options.beforeId);
      while (idx === -1 && managed.loadedFromSegment > 0) {
        await this.loadPreviousSegment(managed);
        idx = managed.messages.findIndex((m) => m.id === options.beforeId);
      }
      if (idx >= 0) {
        while (
          (limit === undefined || idx < limit) &&
          managed.loadedFromSegment > 0
        ) {
          const added = await this.loadPreviousSegment(managed);
          idx += added;
        }
        return;
      }
    }

    if (options?.before === undefined) {
      if (limit === undefined) {
        await this.loadAllRemainingSegments(managed);
        return;
      }
      while (
        managed.messages.length < limit &&
        managed.loadedFromSegment > 0
      ) {
        await this.loadPreviousSegment(managed);
      }
      return;
    }

    const numericBefore = Math.max(0, Math.floor(options.before));
    let prefix = this.unloadedPrefixCount(managed);
    let localEnd = numericBefore - prefix;
    const anchorId =
      localEnd >= 0 && localEnd < managed.messages.length
        ? managed.messages[localEnd]?.id
        : undefined;

    while (
      (limit === undefined || localEnd < limit) &&
      managed.loadedFromSegment > 0
    ) {
      const added = await this.loadPreviousSegment(managed);
      prefix = this.unloadedPrefixCount(managed);
      if (anchorId) {
        localEnd = managed.messages.findIndex((m) => m.id === anchorId);
      } else {
        localEnd += added;
      }
    }
  }

  private sliceManagedMessages(
    managed: ManagedSession,
    options?: { limit?: number; before?: number; beforeId?: string },
  ): SessionMessagesPage {
    const prefix = this.unloadedPrefixCount(managed);
    const total = prefix + managed.messages.length;
    const limit =
      options?.limit !== undefined &&
      Number.isFinite(options.limit) &&
      options.limit > 0
        ? Math.floor(options.limit)
        : undefined;

    let localEnd = managed.messages.length;
    if (options?.beforeId) {
      const found = managed.messages.findIndex((m) => m.id === options.beforeId);
      if (found >= 0) {
        localEnd = found;
      }
    } else if (
      options?.before !== undefined &&
      Number.isFinite(options.before)
    ) {
      const clampedVirtualEnd = Math.max(
        0,
        Math.min(total, Math.floor(options.before)),
      );
      localEnd = Math.max(
        0,
        Math.min(managed.messages.length, clampedVirtualEnd - prefix),
      );
    }

    const localStart = limit !== undefined ? Math.max(0, localEnd - limit) : 0;
    const virtualStart = prefix + localStart;

    return {
      messages: managed.messages.slice(localStart, localEnd),
      totalMessages: total,
      hasMoreMessages: virtualStart > 0,
      firstMessageIndex: virtualStart,
    };
  }

  private async ensureLiveEngineSession(
    managed: ManagedSession,
  ): Promise<EngineSession> {
    if (managed.engineSession) {
      return managed.engineSession;
    }

    const id = managed.record.id;
    const inflight = this.attachingLive.get(id);
    if (inflight) {
      return inflight;
    }

    const task = (async () => {
      const engine = await this.enginesService.getOrStartEngine(
        managed.record.engineRef.engine,
      );
      const engineSession = await engine.loadSession(
        managed.record.engineRef.sessionId,
        managed.record.cwd || this.defaultCwd(),
      );
      managed.engineSession = engineSession;
      managed.unsubscribe = engineSession.onEvent((event) => {
        this.handleEngineEvent(managed, event);
      });
      return engineSession;
    })().finally(() => {
      this.attachingLive.delete(id);
    });

    this.attachingLive.set(id, task);
    return task;
  }

  private attachHotSession(
    record: MorseSessionRecord,
    engineSession: EngineSession | undefined,
  ): ManagedSession {
    const events$ = new EventChannel<RuntimeEvent>();
    const clonedSegments = record.segments?.map((seg) => ({
      ...seg,
      ...(seg.handoff ? { handoff: { ...seg.handoff } } : {}),
    }));
    const managed: ManagedSession = {
      record: {
        ...record,
        engineRef: { ...record.engineRef },
        ...(clonedSegments ? { segments: clonedSegments } : {}),
      },
      engineSession,
      messages: [],
      loadedFromSegment: 0,
      activeSegmentStartIndex: 0,
      segmentEstimatedCounts: [],
      events$,
      unsubscribe: () => {},
      streaming: false,
      currentModelId: engineSession?.currentModelId,
      currentModeId: engineSession?.currentModeId,
      currentThinkingLevel: engineSession?.currentThinkingLevel,
    };

    if (engineSession) {
      managed.unsubscribe = engineSession.onEvent((event) => {
        this.handleEngineEvent(managed, event);
      });
    }

    this.sessions.set(record.id, managed);
    return managed;
  }

  private async closeHotSession(id: string): Promise<void> {
    const managed = this.sessions.get(id);
    if (!managed) {
      return;
    }
    this.sessions.delete(id);
    this.cancelPendingInteractions(managed);
    if (managed.diskWatchTimer) {
      clearInterval(managed.diskWatchTimer);
      managed.diskWatchTimer = undefined;
    }
    managed.unsubscribe();
    managed.events$.complete();
    try {
      await managed.engineSession?.close();
    } catch {
      // Ignore close errors during teardown.
    }
  }

  private toSummary(
    record: MorseSessionRecord,
    managed?: ManagedSession,
  ): SessionSummary {
    const engineSessionId =
      extractLegacyPiUuid(record.engineRef.sessionId) ??
      record.engineRef.sessionId;
    const segments = recordSegments(record);
    const engineIds: string[] = [];
    for (const seg of segments) {
      if (!engineIds.includes(seg.engine)) {
        engineIds.push(seg.engine);
      }
    }
    return {
      id: record.id,
      engineId: record.engineRef.engine,
      engineSessionId,
      cwd: record.cwd,
      title: record.title,
      ...(record.titlePinned ? { titlePinned: true } : {}),
      messageCount: managed
        ? Math.max(record.messageCount, this.totalVirtualMessageCount(managed))
        : record.messageCount,
      ...(segments.length > 1
        ? { segmentCount: segments.length, engineIds }
        : {}),
      ...(record.parentId ? { parentId: record.parentId } : {}),
      ...(record.subagent !== undefined ? { subagent: record.subagent } : {}),
      ...(record.origin ? { origin: record.origin } : {}),
      ...(managed
        ? {
            active: true,
            streaming: managed.streaming || Boolean(managed.externalStreaming),
          }
        : {}),
      createdAt: new Date(record.createdAt).toISOString(),
      updatedAt: new Date(record.updatedAt).toISOString(),
    };
  }

  private computeUsage(managed: ManagedSession): SessionUsage {
    let userMessages = 0;
    let assistantMessages = 0;
    let toolCalls = 0;
    for (const msg of managed.messages) {
      if (msg.role === 'user') {
        userMessages += 1;
      } else if (msg.role === 'assistant') {
        assistantMessages += 1;
        if (msg.steps) {
          for (const step of msg.steps) {
            if (step.kind === 'tool') toolCalls += 1;
          }
        }
      }
    }
    return {
      ...managed.usage,
      totalMessages: managed.messages.length,
      userMessages,
      assistantMessages,
      toolCalls,
    };
  }

  private emitUsage(managed: ManagedSession): void {
    managed.events$.next({
      type: 'session/usage',
      data: this.computeUsage(managed),
    });
  }

  private recordTurnSpeed(managed: ManagedSession): void {
    const startedAt = managed.turnStartedAtMs;
    if (startedAt === undefined) {
      return;
    }
    const elapsedMs = Date.now() - startedAt;
    if (elapsedMs <= 0) {
      return;
    }
    const totalOut = managed.usage?.outputTokens ?? 0;
    const baseOut = managed.turnStartOutputTokens ?? 0;
    const deltaOut = totalOut - baseOut;
    if (deltaOut < 25) {
      return;
    }
    const secs = elapsedMs / 1000;
    const rate = deltaOut / secs;
    managed.speedTokensTotal = (managed.speedTokensTotal ?? 0) + deltaOut;
    managed.speedSecondsTotal = (managed.speedSecondsTotal ?? 0) + secs;
    const prevSpeed = managed.usage?.speed;
    const avg =
      managed.speedSecondsTotal > 0
        ? managed.speedTokensTotal / managed.speedSecondsTotal
        : rate;
    managed.usage = {
      ...(managed.usage ?? {}),
      speed: {
        avgTokensPerSecond: avg,
        peakTokensPerSecond:
          prevSpeed?.peakTokensPerSecond !== undefined
            ? Math.max(prevSpeed.peakTokensPerSecond, rate)
            : rate,
        slowestTokensPerSecond:
          prevSpeed?.slowestTokensPerSecond !== undefined
            ? Math.min(prevSpeed.slowestTokensPerSecond, rate)
            : rate,
        lastTokensPerSecond: rate,
      },
    };
  }

  private toDetail(
    managed: ManagedSession,
    options?: { limit?: number; before?: number; beforeId?: string },
  ): SessionDetail {
    const page = this.sliceManagedMessages(managed, options);
    const prefix = this.unloadedPrefixCount(managed);
    const turns: SessionTurnSummary[] = [];
    for (let idx = 0; idx < managed.messages.length; idx += 1) {
      const msg = managed.messages[idx]!;
      if (msg.role === 'user') {
        turns.push({
          id: msg.id,
          text: formatTurnPreview(msg.text, msg.attachments),
          messageIndex: prefix + idx,
        });
      }
    }

    const segments: SessionSegmentSummary[] = recordSegments(
      managed.record,
    ).map((seg) => ({
      engineId: seg.engine,
      sessionId: extractLegacyPiUuid(seg.sessionId) ?? seg.sessionId,
      ...(seg.modelId ? { modelId: seg.modelId } : {}),
      startedAt: new Date(seg.startedAt).toISOString(),
      ...(seg.endedAt !== undefined
        ? { endedAt: new Date(seg.endedAt).toISOString() }
        : {}),
      ...(seg.messageCount !== undefined
        ? { messageCount: seg.messageCount }
        : {}),
      ...(seg.handoff
        ? {
            handoff: {
              tier: seg.handoff.tier,
              estimatedTokens: seg.handoff.estimatedTokens,
              ...(seg.handoff.fallbackReason
                ? { fallbackReason: seg.handoff.fallbackReason }
                : {}),
            },
          }
        : {}),
    }));

    const usage = this.computeUsage(managed);

    return {
      ...this.toSummary(managed.record, managed),
      messages: page.messages,
      totalMessages: page.totalMessages,
      hasMoreMessages: page.hasMoreMessages,
      firstMessageIndex: page.firstMessageIndex,
      turns,
      segments,
      usage,
      ...(managed.currentActivity &&
      (managed.streaming || managed.externalStreaming)
        ? { activity: managed.currentActivity }
        : {}),
      models: managed.engineSession ? [...managed.engineSession.models] : [],
      currentModelId:
        managed.engineSession?.currentModelId ?? managed.currentModelId,
      modes: managed.engineSession ? [...managed.engineSession.modes] : [],
      currentModeId:
        managed.engineSession?.currentModeId ?? managed.currentModeId,
      thinkingLevels: managed.engineSession
        ? [...managed.engineSession.thinkingLevels]
        : [],
      currentThinkingLevel:
        managed.engineSession?.currentThinkingLevel ??
        managed.currentThinkingLevel,
      commands:
        managed.engineSession && managed.engineSession.commands.length > 0
          ? [...managed.engineSession.commands]
          : (this.enginesService.getCachedCommands?.(
              managed.record.engineRef.engine,
            ) ?? []),
      ...(() => {
        const q = this.queueStates.get(managed.record.id);
        if (!q || (q.queue.length === 0 && !q.paused)) return {};
        return {
          queue: q.queue.map((item) => ({ ...item })),
          ...(q.paused ? { queuePaused: q.paused } : {}),
        };
      })(),
      ...(() => {
        const pending = managed.pendingInteractions;
        if (!pending || pending.size === 0) return {};
        return {
          pendingInteractions: [...pending.values()].map((e) => e.interaction),
        };
      })(),
    };
  }

  private requireHotSession(id: string): ManagedSession {
    const managed = this.sessions.get(id);
    if (!managed) {
      throw new NotFoundError(`Session not found: ${id}`);
    }
    return managed;
  }

  private emitActivity(
    managed: ManagedSession,
    activity: SessionActivity,
  ): void {
    managed.currentActivity =
      activity.status === 'idle' ? undefined : activity;
    managed.events$.next({
      type: 'session/activity',
      data: activity,
    });
  }

  private getOrCreateAssistantMessage(
    managed: ManagedSession,
    now: string,
  ): SessionMessage {
    const existing = managed.activeAssistantMessageId
      ? managed.messages.find((m) => m.id === managed.activeAssistantMessageId)
      : undefined;
    if (existing) {
      return existing;
    }

    managed.activeUserMessageId = undefined;
    const activeModel =
      managed.engineSession?.currentModelId ?? managed.currentModelId;
    const activeThinking =
      managed.engineSession?.currentThinkingLevel ??
      managed.currentThinkingLevel;
    const activeSegIdx = this.activeSegmentIndex(managed);
    const created: SessionMessage = {
      id: namespaceSegmentMessageId(randomUUID(), activeSegIdx),
      role: 'assistant',
      text: '',
      engineId: managed.record.engineRef.engine,
      segmentIndex: activeSegIdx,
      ...(activeModel ? { model: activeModel } : {}),
      ...(activeThinking ? { thinkingLevel: activeThinking } : {}),
      createdAt: now,
    };
    managed.activeAssistantMessageId = created.id;
    managed.messages.push(created);
    return created;
  }

  private getOrCreateUserMessage(
    managed: ManagedSession,
    now: string,
  ): SessionMessage {
    const existing = managed.activeUserMessageId
      ? managed.messages.find((m) => m.id === managed.activeUserMessageId)
      : undefined;
    if (existing) {
      return existing;
    }

    managed.activeAssistantMessageId = undefined;
    const activeSegIdx = this.activeSegmentIndex(managed);
    const created: SessionMessage = {
      id: namespaceSegmentMessageId(randomUUID(), activeSegIdx),
      role: 'user',
      text: '',
      engineId: managed.record.engineRef.engine,
      segmentIndex: activeSegIdx,
      createdAt: now,
    };
    managed.activeUserMessageId = created.id;
    managed.messages.push(created);
    return created;
  }

  private applyReplayEvent(managed: ManagedSession, event: EngineEvent): void {
    const updateKind = extractUpdateKind(event.payload);
    const now = new Date(managed.record.updatedAt).toISOString();

    if (updateKind === 'user_message_chunk') {
      const textChunk = extractUpdateText(event.payload);
      const imageAtt = extractUpdateImage(event.payload);
      if (textChunk !== undefined || imageAtt !== undefined) {
        const userMsg = this.getOrCreateUserMessage(managed, now);
        if (textChunk !== undefined) {
          userMsg.text += textChunk;
        }
        if (imageAtt !== undefined) {
          userMsg.attachments = [...(userMsg.attachments ?? []), imageAtt];
        }
      }
    } else if (updateKind === 'agent_message_chunk') {
      const textChunk = extractUpdateText(event.payload);
      if (textChunk !== undefined) {
        const assistantMsg = this.getOrCreateAssistantMessage(managed, now);
        appendAssistantText(assistantMsg, textChunk);
      }
    } else if (updateKind === 'agent_thought_chunk') {
      const thoughtChunk = extractUpdateText(event.payload);
      if (thoughtChunk !== undefined) {
        const assistantMsg = this.getOrCreateAssistantMessage(managed, now);
        assistantMsg.thinking = (assistantMsg.thinking ?? '') + thoughtChunk;
        appendThoughtStep(assistantMsg, thoughtChunk);
      }
    } else if (
      updateKind === 'tool_call' ||
      updateKind === 'tool_call_update'
    ) {
      const assistantMsg = this.getOrCreateAssistantMessage(managed, now);
      upsertToolStep(assistantMsg, event.payload, updateKind === 'tool_call');
    } else if (updateKind === 'usage_update') {
      applyUsageUpdate(managed, event.payload);
    }
  }

  private handleEngineEvent(managed: ManagedSession, event: EngineEvent): void {
    const updateKind = extractUpdateKind(event.payload);
    const nowMs = Date.now();
    const now = new Date(nowMs).toISOString();

    if (updateKind === 'usage_update') {
      applyUsageUpdate(managed, event.payload);
      this.emitUsage(managed);
      managed.events$.next({
        type: event.type,
        data: event,
      });
      return;
    }

    if (updateKind === 'available_commands_update') {
      const commands = managed.engineSession?.commands ?? [];
      this.enginesService.cacheEngineCommands?.(
        managed.record.engineRef.engine,
        commands,
      );
      managed.events$.next({
        type: 'commands',
        data: { commands },
      });
      return;
    }

    // Ignore unsolicited startup banners (e.g. pi-acp's Skills/Prompts/Extensions
    // splash emitted right after session/new) when no prompt turn is active.
    if (!managed.streaming) {
      return;
    }

    // Hidden handoff compaction turn: collect assistant text silently without
    // polluting the visible transcript.
    if (managed.handoffCapture) {
      if (updateKind === 'agent_message_chunk') {
        const textChunk = extractUpdateText(event.payload);
        if (textChunk !== undefined) {
          managed.handoffCapture.text += textChunk;
        }
      }
      return;
    }

    if (updateKind === 'agent_message_chunk') {
      const textChunk = extractUpdateText(event.payload);
      if (textChunk !== undefined) {
        const assistantMsg = this.getOrCreateAssistantMessage(managed, now);
        markRunningThoughtsCompleted(assistantMsg, nowMs);
        appendAssistantText(assistantMsg, textChunk);
        managed.record.updatedAt = nowMs;
        this.emitActivity(managed, {
          sessionId: managed.record.id,
          status: 'typing',
          detail: 'Writing...',
        });
        managed.events$.next({
          type: 'session/message',
          data: cloneMessage(assistantMsg),
        });
      }
    } else if (updateKind === 'agent_thought_chunk') {
      const thoughtChunk = extractUpdateText(event.payload);
      if (thoughtChunk !== undefined) {
        const assistantMsg = this.getOrCreateAssistantMessage(managed, now);
        assistantMsg.thinking = (assistantMsg.thinking ?? '') + thoughtChunk;
        appendThoughtStep(assistantMsg, thoughtChunk, 'running', nowMs);
        managed.record.updatedAt = nowMs;
        this.emitActivity(managed, {
          sessionId: managed.record.id,
          status: 'thinking',
          detail: 'Thinking...',
        });
        managed.events$.next({
          type: 'session/message',
          data: cloneMessage(assistantMsg),
        });
      }
    } else if (
      updateKind === 'tool_call' ||
      updateKind === 'tool_call_update'
    ) {
      const assistantMsg = this.getOrCreateAssistantMessage(managed, now);
      markRunningThoughtsCompleted(assistantMsg, nowMs);
      const step = upsertToolStep(
        assistantMsg,
        event.payload,
        updateKind === 'tool_call',
        nowMs,
      );
      managed.record.updatedAt = nowMs;
      this.emitActivity(managed, {
        sessionId: managed.record.id,
        status: 'tool',
        detail: step.title ? `Running ${step.title}...` : 'Running tool...',
      });
      managed.events$.next({
        type: 'session/message',
        data: cloneMessage(assistantMsg),
      });
      if (updateKind === 'tool_call') {
        this.emitUsage(managed);
      }
    }

    managed.events$.next({
      type: event.type,
      data: event,
    });
  }

  private async loadSavedUserAttachments(
    sessionId: string,
  ): Promise<SavedUserAttachmentEntry[]> {
    if (!this.attachmentsDir) {
      return this.memoryAttachments.get(sessionId) ?? [];
    }
    try {
      const raw = await readFile(
        join(this.attachmentsDir, `${sessionId}.json`),
        'utf8',
      );
      const parsed = JSON.parse(raw) as unknown;
      return Array.isArray(parsed)
        ? (parsed as SavedUserAttachmentEntry[])
        : [];
    } catch {
      return [];
    }
  }

  private async appendSavedUserAttachments(
    sessionId: string,
    entry: SavedUserAttachmentEntry,
  ): Promise<void> {
    const existing = await this.loadSavedUserAttachments(sessionId);
    const next = [
      ...existing.filter((item) => item.userIndex !== entry.userIndex),
      entry,
    ];
    if (!this.attachmentsDir) {
      this.memoryAttachments.set(sessionId, next);
      return;
    }
    try {
      await mkdir(this.attachmentsDir, { recursive: true });
      await writeFile(
        join(this.attachmentsDir, `${sessionId}.json`),
        JSON.stringify(next),
        'utf8',
      );
    } catch {
      // Best-effort local attachment persistence
    }
  }

  private async removeSavedUserAttachments(sessionId: string): Promise<void> {
    if (!this.attachmentsDir) {
      this.memoryAttachments.delete(sessionId);
      return;
    }
    try {
      await rm(join(this.attachmentsDir, `${sessionId}.json`), { force: true });
    } catch {
      // Ignore cleanup errors
    }
  }

  private async hydrateSavedUserAttachments(
    managed: ManagedSession,
  ): Promise<void> {
    const saved = await this.loadSavedUserAttachments(managed.record.id);
    if (saved.length === 0) return;
    const byIndex = new Map<number, SavedUserAttachmentEntry>();
    for (const item of saved) {
      byIndex.set(item.userIndex, item);
    }
    let userIdx = 0;
    for (const msg of managed.messages) {
      if (msg.role !== 'user') continue;
      const entry = byIndex.get(userIdx);
      if (entry && (!msg.attachments || msg.attachments.length === 0)) {
        msg.attachments = entry.attachments;
      }
      userIdx += 1;
    }
  }

  getQueueState(sessionId: string): SessionQueueState {
    const state = this.queueStates.get(sessionId);
    return {
      sessionId,
      queue: state ? state.queue.map((item) => ({ ...item })) : [],
      ...(state?.paused ? { paused: state.paused } : {}),
    };
  }

  async enqueuePrompt(
    id: string,
    dto: EnqueuePromptRequest,
  ): Promise<SessionQueueState> {
    const rawText = dto.text?.trim() ?? '';
    const attachments = dto.attachments ?? [];
    if (!rawText && attachments.length === 0 && !dto.compaction) {
      throw new BadRequestError('text, attachments, or compaction is required');
    }

    const state = this.getOrCreateQueueState(id);
    const item: QueuedPromptItem = {
      id: randomUUID(),
      text: dto.compaction ? 'Compact context' : (dto.text ?? ''),
      ...(attachments.length > 0 ? { attachments } : {}),
      ...(dto.compaction ? { compaction: dto.compaction } : {}),
      ...(dto.model ? { model: dto.model } : {}),
      ...(dto.mode ? { mode: dto.mode } : {}),
      ...(dto.thinkingLevel ? { thinkingLevel: dto.thinkingLevel } : {}),
      createdAt: new Date().toISOString(),
    };
    state.queue.push(item);
    this.emitQueueState(id);
    this.persistQueues();

    const managed = this.sessions.get(id);
    if (
      !state.paused &&
      !this.compactingSessions.has(id) &&
      managed &&
      !managed.streaming
    ) {
      void this.drainQueue(id);
    }
    return this.getQueueState(id);
  }

  removeQueuedPrompt(id: string, itemId: string): SessionQueueState {
    const state = this.queueStates.get(id);
    if (!state) {
      return this.getQueueState(id);
    }
    const next = state.queue.filter((item) => item.id !== itemId);
    if (next.length === state.queue.length) {
      return this.getQueueState(id);
    }
    state.queue = next;
    if (next.length === 0) {
      state.paused = undefined;
      this.queueStates.delete(id);
    }
    this.emitQueueState(id);
    this.persistQueues();
    return this.getQueueState(id);
  }

  reorderQueue(
    id: string,
    itemId: string,
    targetId: string,
  ): SessionQueueState {
    const state = this.queueStates.get(id);
    if (!state || itemId === targetId) {
      return this.getQueueState(id);
    }
    const from = state.queue.findIndex((item) => item.id === itemId);
    const to = state.queue.findIndex((item) => item.id === targetId);
    if (from === -1 || to === -1) {
      return this.getQueueState(id);
    }
    const [moved] = state.queue.splice(from, 1);
    if (!moved) {
      return this.getQueueState(id);
    }
    const target = state.queue.findIndex((item) => item.id === targetId);
    state.queue.splice(from < to ? target + 1 : target, 0, moved);
    this.emitQueueState(id);
    this.persistQueues();
    return this.getQueueState(id);
  }

  async sendQueuedNow(id: string, itemId: string): Promise<SessionQueueState> {
    if (this.compactingSessions.has(id)) {
      return this.getQueueState(id);
    }
    const state = this.queueStates.get(id);
    if (!state) {
      return this.getQueueState(id);
    }
    const index = state.queue.findIndex((item) => item.id === itemId);
    if (index === -1) {
      return this.getQueueState(id);
    }
    const [item] = state.queue.splice(index, 1);
    if (!item) {
      return this.getQueueState(id);
    }
    state.paused = undefined;
    if (state.queue.length === 0) {
      this.queueStates.delete(id);
    }
    this.emitQueueState(id);
    this.persistQueues();

    const managed = await this.ensureHotSession(id);
    if (managed.record.subagent === true) {
      throw new BadRequestError('Subagent sessions are read-only.');
    }
    if (managed.streaming) {
      this.queueStopRequested.delete(id);
      managed.turnSeq = (managed.turnSeq ?? 0) + 1;
      managed.streaming = false;
      this.finalizeRunningSteps(managed, 'failed');
      this.emitActivity(managed, { sessionId: id, status: 'idle' });
      this.emitSessionUpsert(managed);
      try {
        await managed.engineSession?.abort();
      } catch {
        // Best-effort abort before sending queued override
      }
    }

    try {
      await this.dispatchQueueItem(id, item);
    } catch {
      const current = this.getOrCreateQueueState(id);
      current.queue.splice(Math.min(index, current.queue.length), 0, item);
      current.paused = 'failed';
      this.emitQueueState(id);
      this.persistQueues();
    }
    return this.getQueueState(id);
  }

  async continueQueue(id: string): Promise<SessionQueueState> {
    const state = this.queueStates.get(id);
    if (state) {
      state.paused = undefined;
      if (state.queue.length === 0) {
        this.queueStates.delete(id);
      }
      this.emitQueueState(id);
      this.persistQueues();
    }
    await this.drainQueue(id);
    return this.getQueueState(id);
  }

  async continueInterruptedAnswer(id: string): Promise<SessionQueueState> {
    const state = this.queueStates.get(id);
    if (state) {
      state.paused = undefined;
      if (state.queue.length === 0) {
        this.queueStates.delete(id);
      }
      this.emitQueueState(id);
      this.persistQueues();
    }
    await this.sendPrompt(id, {
      text: 'Continue from where you stopped.',
    });
    return this.getQueueState(id);
  }

  resumeQueue(id: string): SessionQueueState {
    const state = this.queueStates.get(id);
    if (state && state.paused !== undefined) {
      state.paused = undefined;
      if (state.queue.length === 0) {
        this.queueStates.delete(id);
      }
      this.emitQueueState(id);
      this.persistQueues();
    }
    return this.getQueueState(id);
  }

  private getOrCreateQueueState(sessionId: string): {
    queue: QueuedPromptItem[];
    paused?: QueuePauseReason;
  } {
    let state = this.queueStates.get(sessionId);
    if (!state) {
      state = { queue: [] };
      this.queueStates.set(sessionId, state);
    }
    return state;
  }

  private pauseQueue(sessionId: string, reason: QueuePauseReason): void {
    const state = this.queueStates.get(sessionId);
    if (!state || state.queue.length === 0 || state.paused === reason) {
      return;
    }
    state.paused = reason;
    this.emitQueueState(sessionId);
    this.persistQueues();
  }

  private forgetQueue(sessionId: string): void {
    const existed = this.queueStates.delete(sessionId);
    this.queueStopRequested.delete(sessionId);
    this.queueDispatching.delete(sessionId);
    this.compactingSessions.delete(sessionId);
    if (existed) {
      this.emitQueueState(sessionId);
      this.persistQueues();
    }
  }

  private async drainQueue(id: string): Promise<void> {
    if (this.queueDispatching.has(id) || this.compactingSessions.has(id)) {
      return;
    }
    const state = this.queueStates.get(id);
    if (!state || state.paused !== undefined || state.queue.length === 0) {
      return;
    }
    const managed = this.sessions.get(id);
    if (!managed || managed.streaming) {
      return;
    }
    const head = state.queue.shift();
    if (!head) {
      return;
    }
    if (state.queue.length === 0 && !state.paused) {
      this.queueStates.delete(id);
    }
    this.queueDispatching.add(id);
    this.emitQueueState(id);
    this.persistQueues();

    try {
      await this.dispatchQueueItem(id, head);
    } catch {
      const current = this.getOrCreateQueueState(id);
      current.queue.unshift(head);
      current.paused = 'failed';
      this.emitQueueState(id);
      this.persistQueues();
    } finally {
      this.queueDispatching.delete(id);
    }
    const nextState = this.queueStates.get(id);
    const nextManaged = this.sessions.get(id);
    if (
      nextState &&
      nextState.queue.length > 0 &&
      !nextState.paused &&
      nextManaged &&
      !nextManaged.streaming
    ) {
      void this.drainQueue(id);
    }
  }

  private async dispatchQueueItem(
    id: string,
    item: QueuedPromptItem,
  ): Promise<void> {
    if (item.compaction) {
      await this.compactSession(id, item.compaction.instructions);
      return;
    }
    await this.sendPrompt(id, {
      text: item.text,
      ...(item.attachments?.length ? { attachments: item.attachments } : {}),
      ...(item.model ? { model: item.model } : {}),
      ...(item.mode ? { mode: item.mode } : {}),
      ...(item.thinkingLevel ? { thinkingLevel: item.thinkingLevel } : {}),
    });
  }

  private emitQueueState(sessionId: string): void {
    const payload = this.getQueueState(sessionId);
    const managed = this.sessions.get(sessionId);
    if (managed) {
      managed.events$.next({
        type: 'session/queue',
        data: payload,
      });
    }
    this.globalEvents$.next({
      type: 'session/queue',
      data: payload,
    });
  }

  private loadQueuesSync(): void {
    if (!this.queuesFilePath || !existsSync(this.queuesFilePath)) {
      return;
    }
    try {
      const raw = readFileSync(this.queuesFilePath, 'utf8');
      const parsed = JSON.parse(raw) as {
        version?: number;
        sessions?: Record<
          string,
          { queue?: QueuedPromptItem[]; paused?: QueuePauseReason }
        >;
      };
      if (!parsed?.sessions || typeof parsed.sessions !== 'object') {
        return;
      }
      for (const [sessionId, entry] of Object.entries(parsed.sessions)) {
        const queue = Array.isArray(entry?.queue) ? entry.queue : [];
        const paused =
          entry?.paused === 'stopped' || entry?.paused === 'failed'
            ? entry.paused
            : undefined;
        if (queue.length > 0 || paused !== undefined) {
          this.queueStates.set(sessionId, {
            queue,
            ...(paused ? { paused } : {}),
          });
        }
      }
    } catch {
      // Ignore corrupt persisted queue file
    }
  }

  private persistQueues(): void {
    if (!this.queuesFilePath) {
      return;
    }
    const targetPath = this.queuesFilePath;
    const targetDir = join(targetPath, '..');
    const snapshot: Record<
      string,
      { queue: QueuedPromptItem[]; paused?: QueuePauseReason }
    > = {};
    for (const [sessionId, state] of this.queueStates.entries()) {
      if (state.queue.length > 0 || state.paused !== undefined) {
        snapshot[sessionId] = {
          queue: state.queue,
          ...(state.paused ? { paused: state.paused } : {}),
        };
      }
    }
    const payload = JSON.stringify({ version: 1, sessions: snapshot });
    this.persistQueueChain = this.persistQueueChain
      .then(async () => {
        await mkdir(targetDir, { recursive: true });
        await writeFile(targetPath, payload, 'utf8');
      })
      .catch(() => {
        // Best-effort persistence
      });
  }
}

function extractUpdateKind(payload: unknown): string | undefined {
  if (!payload || typeof payload !== 'object') {
    return undefined;
  }
  const record = payload as Record<string, unknown>;
  const kind = record['sessionUpdate'] ?? record['type'];
  return typeof kind === 'string' ? kind : undefined;
}

function extractUpdateImage(payload: unknown): PromptAttachment | undefined {
  if (!payload || typeof payload !== 'object') {
    return undefined;
  }
  const record = payload as Record<string, unknown>;
  const content = record['content'];
  if (!content || typeof content !== 'object') {
    return undefined;
  }
  const c = content as Record<string, unknown>;
  if (c['type'] !== 'image' || typeof c['data'] !== 'string' || !c['data']) {
    return undefined;
  }
  const mimeType =
    typeof c['mimeType'] === 'string' && c['mimeType'].trim()
      ? c['mimeType'].trim()
      : 'image/png';
  const ext = mimeType.split('/')[1]?.split('+')[0] || 'png';
  return {
    id: `replay-img-${randomUUID()}`,
    name: `image.${ext}`,
    mimeType,
    size: Math.floor((c['data'].length * 3) / 4),
    dataUrl: `data:${mimeType};base64,${c['data']}`,
  };
}

function extractUpdateText(payload: unknown): string | undefined {
  if (!payload || typeof payload !== 'object') {
    return undefined;
  }

  const record = payload as Record<string, unknown>;
  if (typeof record['text'] === 'string') {
    return record['text'];
  }

  const content = record['content'];
  if (
    content &&
    typeof content === 'object' &&
    typeof (content as Record<string, unknown>)['text'] === 'string'
  ) {
    return (content as Record<string, unknown>)['text'] as string;
  }

  return undefined;
}

function appendAssistantText(message: SessionMessage, chunk: string): void {
  appendAssistantTextSegment(message, chunk);
}

function cloneMessage(message: SessionMessage): SessionMessage {
  return {
    ...message,
    ...(message.steps ? { steps: message.steps.map((s) => ({ ...s })) } : {}),
    ...(message.segments
      ? {
          segments: message.segments.map((seg) =>
            seg.kind === 'steps'
              ? { kind: 'steps', steps: seg.steps.map((s) => ({ ...s })) }
              : { ...seg },
          ),
        }
      : {}),
  };
}

function markRunningThoughtsCompleted(
  message: SessionMessage,
  nowMs?: number,
): void {
  if (!message.steps) return;
  for (const step of message.steps) {
    if (step.kind === 'thought' && step.status === 'running') {
      step.status = 'completed';
      if (
        step.startedAt !== undefined &&
        step.durationMs === undefined &&
        nowMs !== undefined
      ) {
        step.durationMs = Math.max(0, nowMs - step.startedAt);
      }
    }
  }
}

function appendThoughtStep(
  message: SessionMessage,
  chunk: string,
  status: TraceStepStatus = 'completed',
  nowMs?: number,
): void {
  const last = trailingThoughtStep(message);
  if (last) {
    last.content = (last.content ?? '') + chunk;
    last.preview = summarizeLine(last.content);
    last.status = status;
    if (last.startedAt === undefined && nowMs !== undefined) {
      last.startedAt = nowMs;
    }
    return;
  }
  appendAssistantStepSegment(message, {
    id: randomUUID(),
    kind: 'thought',
    title: 'Thinking',
    content: chunk,
    preview: summarizeLine(chunk),
    ...(nowMs !== undefined ? { startedAt: nowMs } : {}),
    status,
  });
}

function upsertToolStep(
  message: SessionMessage,
  payload: unknown,
  isInitial: boolean,
  nowMs?: number,
): SessionTraceStep {
  const record =
    payload && typeof payload === 'object'
      ? (payload as Record<string, unknown>)
      : {};
  const toolId =
    asNonEmptyString(record['toolCallId']) ??
    asNonEmptyString(record['id']) ??
    randomUUID();
  const existing = message.steps?.find(
    (s) => s.kind === 'tool' && s.id === toolId,
  );

  const { title, preview } = extractToolTitleAndPreview(record);
  const status = parseToolStatus(record['status'], isInitial);
  const inputText = extractToolInputText(record);
  const output = extractToolOutput(record);

  if (existing) {
    if (
      title &&
      (existing.title === 'Tool' || title.length < existing.title.length)
    ) {
      existing.title = title;
    }
    if (
      preview &&
      (!existing.preview ||
        existing.preview.includes('partialArgs') ||
        preview.length > existing.preview.length)
    ) {
      existing.preview = preview;
    }
    if (
      inputText &&
      (!existing.input ||
        existing.input.includes('"partialArgs"') ||
        (!inputText.includes('"partialArgs"') &&
          inputText.length >= existing.input.length))
    ) {
      existing.input = inputText;
    }
    if (output.text) {
      if (output.mode === 'append') {
        existing.output = (existing.output ?? '') + output.text;
      } else {
        existing.output = output.text;
      }
    }
    if (output.exitCode !== undefined && output.exitCode !== 0) {
      const currentOut = existing.output ?? '';
      if (!currentOut.includes('Command exited with code')) {
        existing.output =
          (currentOut ? `${currentOut}\n\n` : '') +
          `Command exited with code ${output.exitCode}`;
      }
    }
    if (status) {
      existing.status = status;
      if (
        (status === 'completed' || status === 'failed') &&
        existing.startedAt !== undefined &&
        existing.durationMs === undefined &&
        nowMs !== undefined
      ) {
        existing.durationMs = Math.max(0, nowMs - existing.startedAt);
      }
    }
    return existing;
  }

  let initialOutput = output.text;
  if (output.exitCode !== undefined && output.exitCode !== 0) {
    const base = initialOutput ?? '';
    if (!base.includes('Command exited with code')) {
      initialOutput =
        (base ? `${base}\n\n` : '') +
        `Command exited with code ${output.exitCode}`;
    }
  }

  const resolvedStatus = status ?? 'running';
  const step: SessionTraceStep = {
    id: toolId,
    kind: 'tool',
    title: title ?? 'Tool',
    ...(preview ? { preview } : {}),
    ...(inputText ? { input: inputText } : {}),
    ...(initialOutput ? { output: initialOutput } : {}),
    ...(nowMs !== undefined ? { startedAt: nowMs } : {}),
    status: resolvedStatus,
  };
  appendAssistantStepSegment(message, step);
  return step;
}

function extractToolTitleAndPreview(record: Record<string, unknown>): {
  title?: string;
  preview?: string;
} {
  const rawTitle = asNonEmptyString(record['title']);
  const rawName = asNonEmptyString(record['name']);
  const rawKind = asNonEmptyString(record['kind']);
  const inputSummary = extractToolInputSummary(record['rawInput']);

  const shortKind = rawName ?? mapToolKindLabel(rawKind);

  // If the ACP title is itself a long command/path (e.g. "cd /work && flutter test ..."),
  // keep the badge short ("Run" / kind) and put the full command in preview without duplicating.
  if (rawTitle && (rawTitle.length > 28 || rawTitle.includes(' '))) {
    const firstWord = rawTitle.split(/\s+/)[0] ?? '';
    const isShortActionPrefix =
      firstWord.length <= 14 &&
      /^[a-zA-Z_-]+$/.test(firstWord) &&
      ['read', 'edit', 'write', 'run', 'bash', 'grep', 'glob', 'find', 'search', 'delete'].includes(
        firstWord.toLowerCase(),
      );
    if (isShortActionPrefix) {
      const rest = rawTitle.slice(firstWord.length).trim();
      return {
        title: capitalize(firstWord),
        preview: summarizeLine(rest || inputSummary || ''),
      };
    }
    return {
      title: shortKind ?? 'Run',
      preview: summarizeLine(rawTitle),
    };
  }

  const title = rawTitle ?? shortKind;
  const preview =
    inputSummary && inputSummary !== title ? inputSummary : undefined;
  return {
    ...(title ? { title: capitalize(title) } : {}),
    ...(preview ? { preview } : {}),
  };
}

function mapToolKindLabel(kind: string | undefined): string | undefined {
  if (!kind) return undefined;
  const map: Record<string, string> = {
    execute: 'Run',
    shell: 'Run',
    bash: 'Run',
    read: 'Read',
    edit: 'Edit',
    write: 'Write',
    search: 'Search',
    fetch: 'Fetch',
  };
  return map[kind.toLowerCase()] ?? capitalize(kind);
}

function capitalize(value: string): string {
  return value ? value.charAt(0).toUpperCase() + value.slice(1) : value;
}

function parseToolStatus(
  raw: unknown,
  isInitial: boolean,
): TraceStepStatus | undefined {
  if (typeof raw !== 'string') {
    return isInitial ? 'running' : undefined;
  }
  const lower = raw.toLowerCase();
  if (lower === 'completed' || lower === 'done' || lower === 'success') {
    return 'completed';
  }
  if (
    lower === 'failed' ||
    lower === 'error' ||
    lower === 'cancelled' ||
    lower === 'canceled'
  ) {
    return 'failed';
  }
  return 'running';
}

function extractToolInputSummary(rawInput: unknown): string | undefined {
  if (typeof rawInput === 'string' && rawInput.trim()) {
    return summarizeLine(rawInput);
  }
  if (!rawInput || typeof rawInput !== 'object') {
    return undefined;
  }
  const obj = rawInput as Record<string, unknown>;
  const preferred =
    asNonEmptyString(obj['command']) ??
    asNonEmptyString(obj['CommandLine']) ??
    asNonEmptyString(obj['path']) ??
    asNonEmptyString(obj['file_path']) ??
    asNonEmptyString(obj['query']) ??
    asNonEmptyString(obj['url']);
  if (preferred) {
    return summarizeLine(preferred);
  }
  try {
    const json = JSON.stringify(obj);
    return json && json !== '{}' ? summarizeLine(json) : undefined;
  } catch {
    return undefined;
  }
}

function extractToolInputText(record: Record<string, unknown>): string | undefined {
  const rawInput = record['rawInput'];
  if (typeof rawInput === 'string' && rawInput.trim()) {
    return rawInput.trim();
  }
  if (rawInput && typeof rawInput === 'object') {
    try {
      const json = JSON.stringify(rawInput, null, 2);
      if (json && json !== '{}') {
        return json;
      }
    } catch {
      // ignore
    }
  }
  const rawTitle = asNonEmptyString(record['title']);
  const rawKind = asNonEmptyString(record['kind'])?.toLowerCase();
  if (
    rawTitle &&
    (rawKind === 'execute' ||
      rawKind === 'shell' ||
      rawKind === 'bash' ||
      rawTitle.includes(' '))
  ) {
    return JSON.stringify({ command: rawTitle }, null, 2);
  }
  return undefined;
}

interface ExtractedToolOutput {
  text?: string;
  mode: 'replace' | 'append';
  exitCode?: number;
}

function extractToolOutput(
  record: Record<string, unknown>,
): ExtractedToolOutput {
  const meta = record['_meta'];
  let exitCode: number | undefined;
  if (meta && typeof meta === 'object') {
    const metaObj = meta as Record<string, unknown>;
    const termExit = metaObj['terminal_exit'];
    if (termExit && typeof termExit === 'object') {
      const code = (termExit as Record<string, unknown>)['exit_code'];
      if (typeof code === 'number' && Number.isFinite(code)) {
        exitCode = code;
      }
    }
    const termOut = metaObj['terminal_output'];
    if (termOut && typeof termOut === 'object') {
      const data = (termOut as Record<string, unknown>)['data'];
      if (typeof data === 'string' && data.length > 0) {
        return { text: data, mode: 'append', exitCode };
      }
    }
  }

  const rawOutput = record['rawOutput'];
  if (typeof rawOutput === 'string' && rawOutput.trim()) {
    return { text: rawOutput.trim(), mode: 'replace', exitCode };
  }
  if (rawOutput && typeof rawOutput === 'object') {
    const rawObj = rawOutput as Record<string, unknown>;
    if (Array.isArray(rawObj['content'])) {
      const parts: string[] = [];
      for (const item of rawObj['content']) {
        if (
          item &&
          typeof item === 'object' &&
          (item as Record<string, unknown>)['type'] === 'text' &&
          typeof (item as Record<string, unknown>)['text'] === 'string'
        ) {
          parts.push((item as Record<string, unknown>)['text'] as string);
        }
      }
      if (parts.length > 0) {
        const joined = parts.join('\n').trim();
        if (joined) {
          return { text: joined, mode: 'replace', exitCode };
        }
      }
    }
    const details = rawObj['details'];
    if (
      details &&
      typeof details === 'object' &&
      typeof (details as Record<string, unknown>)['diff'] === 'string'
    ) {
      const diff = ((details as Record<string, unknown>)['diff'] as string).trim();
      if (diff) {
        return { text: diff, mode: 'replace', exitCode };
      }
    }
    try {
      const json = JSON.stringify(rawOutput, null, 2);
      if (json && json !== '{}') {
        return { text: json, mode: 'replace', exitCode };
      }
    } catch {
      // ignore
    }
  }

  const content = record['content'];
  if (Array.isArray(content)) {
    const texts: string[] = [];
    for (const item of content) {
      if (!item || typeof item !== 'object') continue;
      const obj = item as Record<string, unknown>;
      if (obj['type'] === 'diff') {
        const diffText = formatAcpDiffBlock(obj);
        if (diffText) texts.push(diffText);
        continue;
      }
      const inner = obj['content'];
      if (
        inner &&
        typeof inner === 'object' &&
        typeof (inner as Record<string, unknown>)['text'] === 'string'
      ) {
        texts.push((inner as Record<string, unknown>)['text'] as string);
      } else if (typeof obj['text'] === 'string') {
        texts.push(obj['text'] as string);
      }
    }
    if (texts.length > 0) {
      return { text: texts.join('\n').trim(), mode: 'replace', exitCode };
    }
  }
  return { mode: 'replace', exitCode };
}

function formatAcpDiffBlock(diff: Record<string, unknown>): string | undefined {
  const path = asNonEmptyString(diff['path']);
  const oldText = typeof diff['oldText'] === 'string' ? diff['oldText'] : undefined;
  const newText = typeof diff['newText'] === 'string' ? diff['newText'] : undefined;
  if (oldText === undefined && newText === undefined) {
    return undefined;
  }
  const header = path ? `--- ${path}\n+++ ${path}` : '';
  const body =
    oldText === null || oldText === undefined
      ? (newText ?? '')
      : `--- old\n${oldText}\n+++ new\n${newText ?? ''}`;
  return header ? `${header}\n${body}` : body;
}

function summarizeLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim().slice(0, 140);
}

function asNonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0
    ? value.trim()
    : undefined;
}

const TURN_ATTACHED_TAG_RE =
  /<attached_[a-z_]+\b([^>]*?)(?:\/>|>([\s\S]*?)<\/attached_[a-z_]+>)/gi;
const TURN_TRUNCATED_ATTACHED_TAG_RE = /<attached_[a-z_]+\b[^>]*$/i;
const TURN_DISPLAY_BADGE_RE = /`📎\s+([^`]+)`/g;
const TURN_LEADING_BADGES_RE = /^(?:`📎\s+[^`]+`\s*)+/;

function shortAttachmentLabel(name: string): string {
  const normalized = name.replace(/\\/g, '/').trim();
  const slash = normalized.lastIndexOf('/');
  return slash >= 0 ? normalized.slice(slash + 1) : normalized;
}

function formatTurnPreview(
  rawText: string,
  attachments?: readonly PromptAttachment[],
): string {
  const fileNames: string[] = [];
  const seenFiles = new Set<string>();
  let imageCount = 0;

  for (const att of attachments ?? []) {
    if (att.mimeType.startsWith('image/')) {
      imageCount += 1;
    } else if (att.name && !seenFiles.has(att.name)) {
      seenFiles.add(att.name);
      fileNames.push(att.name);
    }
  }

  let cleaned = (rawText ?? '').replace(
    TURN_ATTACHED_TAG_RE,
    (_full, rawAttrs: string) => {
      const nameMatch = /name="([^"]*)"/i.exec(rawAttrs);
      const pathMatch = /path="([^"]*)"/i.exec(rawAttrs);
      const rangeMatch = /range="([^"]*)"/i.exec(rawAttrs);
      const path = pathMatch?.[1]?.trim();
      const range = rangeMatch?.[1]?.trim();
      const name =
        nameMatch?.[1]?.trim() ||
        (path ? (range ? `${path} (${range})` : path) : undefined);
      if (name && !seenFiles.has(name)) {
        seenFiles.add(name);
        fileNames.push(name);
      }
      return ' ';
    },
  );

  cleaned = cleaned.replace(TURN_TRUNCATED_ATTACHED_TAG_RE, ' ');

  const leadingBadges = TURN_LEADING_BADGES_RE.exec(cleaned.trimStart());
  if (leadingBadges) {
    for (const match of leadingBadges[0].matchAll(TURN_DISPLAY_BADGE_RE)) {
      const name = match[1]?.trim();
      if (name && !seenFiles.has(name)) {
        seenFiles.add(name);
        fileNames.push(name);
      }
    }
    cleaned = cleaned.trimStart().slice(leadingBadges[0].length);
  }

  cleaned = cleaned.replace(/\s+/g, ' ').trim();
  if (cleaned) {
    return cleaned.slice(0, 160);
  }

  const parts: string[] = [];
  if (imageCount > 0) {
    parts.push(imageCount === 1 ? '1 image' : `${imageCount} images`);
  }
  if (fileNames.length === 1 && imageCount === 0) {
    parts.push(shortAttachmentLabel(fileNames[0]!));
  } else if (fileNames.length > 1 && imageCount === 0) {
    parts.push(
      `${shortAttachmentLabel(fileNames[0]!)} +${fileNames.length - 1}`,
    );
  } else if (fileNames.length > 0) {
    parts.push(
      fileNames.length === 1 ? '1 file' : `${fileNames.length} files`,
    );
  }

  return parts.join(', ').slice(0, 160);
}

function formatDisplayPrompt(
  rawText: string,
  attachments: readonly PromptAttachment[],
): string {
  const nonPreviewable = attachments.filter(
    (a) => !(a.mimeType.startsWith('image/') && a.dataUrl),
  );
  if (nonPreviewable.length === 0) return rawText;
  const badges = nonPreviewable.map((a) => `\`📎 ${a.name}\``).join(' ');
  return rawText ? `${badges}\n\n${rawText}` : badges;
}

function extractEnginePromptMedia(
  attachments: readonly PromptAttachment[],
): EnginePromptMedia[] {
  const media: EnginePromptMedia[] = [];
  for (const att of attachments) {
    if (!att.dataUrl) continue;
    const kind = att.mimeType.startsWith('image/')
      ? 'image'
      : att.mimeType.startsWith('audio/')
        ? 'audio'
        : att.mimeType.startsWith('video/')
          ? 'video'
          : undefined;
    if (!kind) continue;
    const match = /^data:([^;,]+);base64,(.+)$/s.exec(att.dataUrl);
    if (match) {
      media.push({
        kind,
        mimeType: match[1] || att.mimeType,
        data: match[2]!,
        name: att.name,
      });
    }
  }
  return media;
}

function formatEnginePrompt(
  rawText: string,
  attachments: readonly PromptAttachment[],
): string {
  if (attachments.length === 0) return rawText;
  const sections: string[] = [];
  for (const att of attachments) {
    if (
      (att.mimeType.startsWith('image/') ||
        att.mimeType.startsWith('audio/') ||
        att.mimeType.startsWith('video/')) &&
      att.dataUrl
    ) {
      continue;
    }
    if (att.textContent) {
      sections.push(
        `<attached_file name="${att.name}" mime="${att.mimeType}">\n${att.textContent}\n</attached_file>`,
      );
    } else {
      sections.push(
        `<attached_file name="${att.name}" mime="${att.mimeType}" size="${att.size}" />`,
      );
    }
  }
  if (rawText) {
    sections.push(rawText);
  }
  return sections.join('\n\n');
}

function applyUsageUpdate(managed: ManagedSession, payload: unknown): void {
  if (!payload || typeof payload !== 'object') return;
  const record = payload as Record<string, unknown>;
  const current: Partial<SessionUsage> = { ...(managed.usage ?? {}) };

  // ACP session/update usage_update shape: { used, size, cost?: { amount } }
  const used = asFiniteNumber(record['used']);
  const size = asFiniteNumber(record['size']);
  if (used !== undefined) {
    current.contextTokens = used;
    managed.sawContextUsedInTurn = true;
  }
  if (size !== undefined && size > 0) current.contextWindow = size;

  const costObj = record['cost'] as Record<string, unknown> | undefined;
  const costAmount = asFiniteNumber(costObj?.['amount'] ?? record['cost']);
  if (costAmount !== undefined) {
    current.cost = costAmount;
  }

  // ACP PromptResponse.usage shape: { inputTokens, outputTokens, thoughtTokens, cachedReadTokens, cachedWriteTokens, totalTokens }
  const nested = record['usage'] as Record<string, unknown> | undefined;
  if (nested && typeof nested === 'object') {
    const inp = asFiniteNumber(nested['inputTokens'] ?? nested['input']);
    const out = asFiniteNumber(nested['outputTokens'] ?? nested['output']);
    const thought = asFiniteNumber(
      nested['thoughtTokens'] ?? nested['reasoningTokens'],
    );
    const cacheRead = asFiniteNumber(
      nested['cachedReadTokens'] ?? nested['cacheReadTokens'],
    );
    const cacheWrite = asFiniteNumber(
      nested['cachedWriteTokens'] ?? nested['cacheWriteTokens'],
    );
    const total = asFiniteNumber(nested['totalTokens']);

    if (inp !== undefined) current.inputTokens = (current.inputTokens ?? 0) + inp;
    if (out !== undefined) current.outputTokens = (current.outputTokens ?? 0) + out;
    if (thought !== undefined) {
      current.reasoningTokens = (current.reasoningTokens ?? 0) + thought;
    }
    if (cacheRead !== undefined) {
      current.cacheReadTokens = (current.cacheReadTokens ?? 0) + cacheRead;
    }
    if (cacheWrite !== undefined) {
      current.cacheWriteTokens = (current.cacheWriteTokens ?? 0) + cacheWrite;
    }
    if (used === undefined && !managed.sawContextUsedInTurn) {
      const ctx =
        inp !== undefined || cacheRead !== undefined || cacheWrite !== undefined
          ? (inp ?? 0) + (cacheRead ?? 0) + (cacheWrite ?? 0)
          : (total ?? 0);
      if (ctx > 0) {
        current.contextTokens = ctx;
      }
    }
  }

  managed.usage = current;
}

function asFiniteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function deriveExternalActivity(
  sessionId: string,
  lastMessage: SessionMessage | undefined,
): SessionActivity {
  const lastStep = lastMessage?.steps?.at(-1);
  if (lastStep?.status === 'running') {
    if (lastStep.kind === 'tool') {
      return {
        sessionId,
        status: 'tool',
        detail: lastStep.title ? `Running ${lastStep.title}...` : 'Running tool...',
      };
    }
    return {
      sessionId,
      status: 'thinking',
      detail: 'Thinking...',
    };
  }
  return {
    sessionId,
    status: 'thinking',
    detail: 'Working...',
  };
}

function normalizeDisplayCwd(cwd: string | undefined): string {
  if (!cwd) return '';
  let value = cwd.trim();
  if (!value) return '';
  value = value.replace(/^\/+([a-zA-Z]:(?:[\\/]|$))/, '$1');
  if (/^[a-zA-Z]:(?:[\\/]|$)/.test(value)) {
    const drive = value[0]!.toUpperCase();
    const rest = value.slice(2).replace(/\//g, '\\').replace(/\\+$/, '');
    return rest ? `${drive}:${rest}` : `${drive}:\\`;
  }
  return value.length > 1 ? value.replace(/\/+$/, '') : value;
}

function canonicalCwdKey(cwd: string | undefined): string {
  if (!cwd) return '';
  let value = cwd.trim();
  if (!value) return '';
  value = value.replace(/^\/+([a-zA-Z]:(?:[\\/]|$))/, '$1');
  value = value.replace(/\\/g, '/');
  if (value.length > 1) {
    value = value.replace(/\/+$/, '');
  }
  return /^[a-zA-Z]:/.test(value) ? value.toLowerCase() : value;
}

function stripSegmentIdPrefix(messageId: string): string {
  return messageId.replace(/^seg\d+:/, '');
}
