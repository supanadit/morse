import {
  FileSessionStore,
  UNTITLED_SESSION,
  appendAssistantStepSegment,
  appendAssistantTextSegment,
  deriveSessionId,
  extractLegacyPiUuid,
  morseDataDir,
  morseSessionsDir,
  reconcileSessions,
  trailingThoughtStep,
  type EngineEvent,
  type EngineInteractionRequest,
  type EnginePromptMedia,
  type EngineSession,
  type MorseSessionRecord,
  type SessionStore,
} from '@morse/core';
import type {
  CreateSessionRequest,
  EditMessageRequest,
  EditMessageResponse,
  EnqueuePromptRequest,
  ForkMessageRequest,
  ForkMessageResponse,
  PendingInteraction,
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
  SessionSummary,
  SessionTraceStep,
  SessionTurnSummary,
  SessionUsage,
  SetSessionModeRequest,
  SetSessionModelRequest,
  SetSessionThinkingRequest,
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
  events$: EventChannel<RuntimeEvent>;
  unsubscribe: () => void;
  streaming: boolean;
  externalStreaming?: boolean;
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
    options?: { limit?: number; before?: number },
  ): Promise<SessionDetail> {
    const managed = await this.ensureHotSession(id);
    await this.refreshHotSessionFromDisk(managed);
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
    options: { limit?: number; before?: number } = {},
  ): Promise<SessionMessagesPage> {
    const managed = await this.ensureHotSession(id);
    await this.refreshHotSessionFromDisk(managed);
    return this.sliceMessages(managed.messages, options);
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

    const target = managed.messages[targetIndex]!;
    const prefixMessages = managed.messages.slice(0, targetIndex);
    const engine = await this.enginesService.getOrStartEngine(
      managed.record.engineRef.engine,
    );
    const cwd = managed.record.cwd || this.defaultCwd();

    let forkedEngineSession: EngineSession;
    if (targetIndex === 0) {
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
      try {
        forkedEngineSession = await engine.forkSession(
          managed.record.engineRef.sessionId,
          cwd,
          { messageId },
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

    const target = managed.messages[targetIndex]!;
    if (!text && !(target.attachments?.length)) {
      throw new BadRequestError('text is required');
    }

    const cwd = managed.record.cwd || this.defaultCwd();
    let engineMessageId = target.id;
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
          (msg) => msg.id === target.id && msg.role === 'user',
        );
        if (byId) {
          engineMessageId = byId.id;
        } else {
          const targetOrdinal =
            managed.messages
              .slice(0, targetIndex + 1)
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
    const enginePromptText = formatEnginePrompt(rawText, attachments);

    const managed = await this.ensureHotSession(id);
    if (managed.record.subagent === true) {
      throw new BadRequestError('Subagent sessions are read-only.');
    }
    if (managed.streaming) {
      throw new BadRequestError(
        'A turn is already running in this session.',
      );
    }
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const storedAttachments = attachments.filter(
      (a) => a.mimeType.startsWith('image/') && Boolean(a.dataUrl),
    );
    const userMessage: SessionMessage = {
      id: randomUUID(),
      role: 'user',
      text: displayText,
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
    managed.record.messageCount = managed.messages.length;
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

    void this.runEnginePromptWithRetry(
      engineSession,
      enginePromptText,
      engineMedia,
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
        managed.record.messageCount = managed.messages.length;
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
    if (managed.record.engineRef.engine === 'pi') {
      throw new BadRequestError('Pi does not expose compaction over ACP.');
    }
    if (managed.streaming) {
      throw new BadRequestError(
        'Cannot compact while a turn is currently running.',
      );
    }
    if (!managed.engineSession) {
      throw new NotFoundError(`Session has no active engine: ${id}`);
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

    const trimmed = instructions?.trim();
    const promptText = trimmed ? `/compact ${trimmed}` : '/compact';

    void managed.engineSession
      .prompt(promptText)
      .then(async () => {
        if (managed.turnSeq !== myTurn) return;
        const assistantId = managed.activeAssistantMessageId;
        managed.activeAssistantMessageId = undefined;
        managed.streaming = false;

        let emittedCompaction = false;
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
                createdAt: existing.createdAt,
              };
              managed.messages[idx] = compacted;
              managed.events$.next({
                type: 'session/message',
                data: cloneMessage(compacted),
              });
            }
          }
        }

        managed.record.updatedAt = Date.now();
        managed.record.messageCount = managed.messages.length;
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
  ): Promise<void> {
    const opts = media.length > 0 ? { media } : undefined;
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

    try {
      const engine = await this.enginesService.getOrStartEngine(
        stored.engineRef.engine,
      );
      if (engine.deleteSession) {
        await engine.deleteSession(stored.engineRef.sessionId);
      }
    } catch {
      // Best-effort engine delete; always remove from Morse index.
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
      try {
        const engine = await this.enginesService.getOrStartEngine(
          record.engineRef.engine,
        );
        if (engine.deleteSession) {
          await engine.deleteSession(record.engineRef.sessionId);
        }
      } catch {
        // Best-effort engine delete; always remove from Morse index.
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

    for (const info of availableEngines) {
      try {
        const engine = await this.enginesService.getOrStartEngine(info.id);
        const res = await reconcileSessions({
          engineId: info.id,
          scan: () => engine.listSessions(),
          store: this.store,
          running: runningIds,
          pruneMissing: false,
          tombstones: await this.store.tombstones(),
        });
        results.push({
          engineId: info.id,
          reported: res.reported,
          upserted: res.upserts.length,
          removed: res.removals.length,
        });
      } catch (error: unknown) {
        const message = error instanceof Error ? error.message : String(error);
        this.logger.warn(`Reconcile failed for engine ${info.id}: ${message}`);
        results.push({
          engineId: info.id,
          reported: 0,
          upserted: 0,
          removed: 0,
          error: message,
        });
      }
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
    if (!local || local.messages.length === 0) {
      if (local) {
        managed.externalStreaming = Boolean(local.streaming);
      }
      return;
    }
    managed.externalStreaming = Boolean(local.streaming);
    const prevLast = managed.messages.at(-1);
    const nextLast = local.messages.at(-1);
    const prevLastStep = prevLast?.steps?.at(-1);
    const nextLastStep = nextLast?.steps?.at(-1);
    const changed =
      local.messages.length !== managed.messages.length ||
      prevLast?.text !== nextLast?.text ||
      (prevLast?.steps?.length ?? 0) !== (nextLast?.steps?.length ?? 0) ||
      prevLastStep?.status !== nextLastStep?.status ||
      prevLastStep?.output !== nextLastStep?.output;
    if (!changed) {
      return;
    }

    managed.messages.splice(0, managed.messages.length, ...local.messages);
    await this.hydrateSavedUserAttachments(managed);
    if (local.currentModelId) managed.currentModelId = local.currentModelId;
    if (local.currentModeId) managed.currentModeId = local.currentModeId;
    if (local.currentThinkingLevel) {
      managed.currentThinkingLevel = local.currentThinkingLevel;
    }
    if (local.usage) managed.usage = local.usage;
    managed.activeAssistantMessageId = undefined;
    managed.activeUserMessageId = undefined;

    if (managed.messages.length !== managed.record.messageCount) {
      managed.record.messageCount = managed.messages.length;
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

      const prevLen = managed.messages.length;
      const prevLast = managed.messages.at(-1);
      const nextLast = local.messages.at(-1);
      const prevLastStep = prevLast?.steps?.at(-1);
      const nextLastStep = nextLast?.steps?.at(-1);

      const messagesChanged =
        local.messages.length > 0 &&
        (local.messages.length !== prevLen ||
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
          prevLen === local.messages.length && prevLast?.id === nextLast?.id;
        managed.messages.splice(0, managed.messages.length, ...local.messages);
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
        managed.record.messageCount = managed.messages.length;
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
    // Fast path: ask the engine adapter for persisted history without starting
    // an ACP process or replaying over stdio.
    const local = await this.enginesService.readSessionHistory?.(
      record.engineRef.engine,
      record.engineRef.sessionId,
      { file: record.engineRef.file, cwd: record.cwd },
    );
    if (local) {
      const managed = this.attachHotSession(record, undefined);
      managed.messages.push(...local.messages);
      await this.hydrateSavedUserAttachments(managed);
      managed.currentModelId = local.currentModelId;
      managed.currentModeId = local.currentModeId;
      managed.currentThinkingLevel = local.currentThinkingLevel;
      managed.usage = local.usage;
      managed.externalStreaming = Boolean(local.streaming);
      return managed;
    }

    const engine = await this.enginesService.getOrStartEngine(
      record.engineRef.engine,
    );
    const engineSession = await engine.loadSession(
      record.engineRef.sessionId,
      record.cwd || this.defaultCwd(),
    );

    const managed = this.attachHotSession(record, engineSession);
    for (const replayEvent of engineSession.replayEvents) {
      this.applyReplayEvent(managed, replayEvent);
    }
    await this.hydrateSavedUserAttachments(managed);
    managed.activeAssistantMessageId = undefined;
    managed.activeUserMessageId = undefined;

    if (
      managed.messages.length > 0 &&
      managed.messages.length !== managed.record.messageCount
    ) {
      managed.record.messageCount = managed.messages.length;
      await this.store.write(managed.record);
    }

    return managed;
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
    const managed: ManagedSession = {
      record: { ...record, engineRef: { ...record.engineRef } },
      engineSession,
      messages: [],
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
    return {
      id: record.id,
      engineId: record.engineRef.engine,
      engineSessionId,
      cwd: record.cwd,
      title: record.title,
      ...(record.titlePinned ? { titlePinned: true } : {}),
      messageCount: managed
        ? Math.max(record.messageCount, managed.messages.length)
        : record.messageCount,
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

  private sliceMessages(
    all: readonly SessionMessage[],
    options?: { limit?: number; before?: number },
  ): SessionMessagesPage {
    const total = all.length;
    const end =
      options?.before !== undefined && Number.isFinite(options.before)
        ? Math.max(0, Math.min(total, Math.floor(options.before)))
        : total;
    const limit =
      options?.limit !== undefined &&
      Number.isFinite(options.limit) &&
      options.limit > 0
        ? Math.floor(options.limit)
        : undefined;
    const start = limit !== undefined ? Math.max(0, end - limit) : 0;

    return {
      messages: all.slice(start, end),
      totalMessages: total,
      hasMoreMessages: start > 0,
      firstMessageIndex: start,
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
    options?: { limit?: number; before?: number },
  ): SessionDetail {
    const page = this.sliceMessages(managed.messages, options);
    const turns: SessionTurnSummary[] = [];
    for (let idx = 0; idx < managed.messages.length; idx += 1) {
      const msg = managed.messages[idx]!;
      if (msg.role === 'user') {
        turns.push({
          id: msg.id,
          text: formatTurnPreview(msg.text, msg.attachments),
          messageIndex: idx,
        });
      }
    }

    const usage = this.computeUsage(managed);

    return {
      ...this.toSummary(managed.record, managed),
      messages: page.messages,
      totalMessages: page.totalMessages,
      hasMoreMessages: page.hasMoreMessages,
      firstMessageIndex: page.firstMessageIndex,
      turns,
      usage,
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
    const created: SessionMessage = {
      id: randomUUID(),
      role: 'assistant',
      text: '',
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
    const created: SessionMessage = {
      id: randomUUID(),
      role: 'user',
      text: '',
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

function extractToolLabel(payload: unknown): string | undefined {
  if (!payload || typeof payload !== 'object') {
    return undefined;
  }
  const record = payload as Record<string, unknown>;
  const label = record['title'] ?? record['name'] ?? record['kind'];
  return typeof label === 'string' && label.trim() ? label.trim() : undefined;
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
      const name = nameMatch?.[1]?.trim();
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
