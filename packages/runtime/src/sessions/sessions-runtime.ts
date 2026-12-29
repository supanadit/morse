import {
  FileSessionStore,
  UNTITLED_SESSION,
  deriveSessionId,
  isInternalHandoffTitle,
  morseDataDir,
  morseSessionsDir,
  recordSegments,
  type EngineEvent,
  type EngineInteractionRequest,
  type EnginePromptMedia,
  type EnginePromptMention,
  type EngineSession,
  type MorseSessionRecord,
  type SessionStore,
} from '@morse/core';
import {
  resolveAcpCompactCommand,
  type CreateSessionRequest,
  type EditMessageRequest,
  type EditMessageResponse,
  type EnqueuePromptRequest,
  type FinalizedStepUpdate,
  type ForkMessageRequest,
  type ForkMessageResponse,
  type PrepareSwitchEngineRequest,
  type PrepareSwitchEngineResponse,
  type ReconcileSessionsResponse,
  type RenameSessionRequest,
  type ResolveInteractionRequest,
  type SendPromptRequest,
  type SessionActivity,
  type SessionBackgroundTask,
  type SessionDetail,
  type SessionMessage,
  type SessionMessageDelta,
  type SessionMessagesPage,
  type SessionQueueState,
  type SessionSummary,
  type SessionUsage,
  type SetSessionModeRequest,
  type SetSessionModelRequest,
  type SetSessionThinkingRequest,
  type StopBackgroundTaskRequest,
  type StopBackgroundTaskResponse,
  type SwitchEngineRequest,
  type SwitchEngineResponse,
  type TraceStepStatus,
} from '@morse/protocol';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { EnginesRuntime } from '../engines/engines-runtime.js';
import {
  BadRequestError,
  EventChannel,
  NotFoundError,
  defaultRuntimeLogger,
  type RuntimeEvent,
  type RuntimeLogger,
} from '../errors.js';
import {
  namespaceSegmentMessageId,
  wrapPromptWithHandoff,
} from './session-handoff.js';
import { SessionAttachmentStore } from './session-attachment-store.js';
import { runTieredCompactionPipeline } from './session-compaction.js';
import type { StoppedBackgroundTaskOverride } from './session-disk-sync.js';
import { compactMessageForWire } from './session-event-parser.js';
import {
  canonicalCwdKey,
  extractEnginePromptMedia,
  formatDisplayPrompt,
  formatEnginePrompt,
  normalizeDisplayCwd,
} from './session-formatting.js';
import {
  buildSessionDetail,
  computeActiveSegmentIndex,
  computeSessionUsage,
  computeTotalVirtualMessageCount,
  computeUnloadedPrefixCount,
  recordSessionTurnSpeed,
  sliceVirtualMessages,
  toSessionSummary,
} from './session-projection.js';
import { SessionQueueManager } from './session-queue-manager.js';
import {
  refreshHotSessionFromDisk as refreshHotFromDisk,
  resumeColdSession as resumeColdFromStore,
  runReconcileAllSessions,
  syncHotSessionFromDisk as syncHotFromDisk,
  type ReconcilerDeps,
  type SyncHotSessionOptions,
} from './session-reconciler.js';
import {
  ACP_EXTERNAL_QUIESCENCE_MS,
  ACP_EXTERNAL_TOOL_MAX_QUIET_MS,
  applyReplayEvent as applySessionReplayEvent,
  cancelPendingInteractions as cancelSessionInteractions,
  findHotSessionByEngineSessionId as findHotSessionByEngId,
  handleEngineEvent as handleSessionEngineEvent,
  handleEngineInteraction as handleSessionEngineInteraction,
  hasActiveRunningToolStep,
  type ExternalStreamSource,
  type PendingInteractionEntry,
} from './session-stream-handler.js';
import {
  prepareSwitchEngineForSession,
  relayToEngineSegment as relaySessionToEngineSegment,
  runHiddenHandoffPrompt as runSessionHiddenHandoffPrompt,
  switchEngineForSession,
  type EngineSwitchDeps,
} from './session-engine-switch.js';
import {
  editSessionMessage,
  forkSessionMessage,
  type MutationDeps,
} from './session-mutations.js';
import {
  ensureSegmentsLoadedForPage,
  initializeMultiSegmentPrefix as initMultiSegmentPrefix,
  loadAllRemainingSegments as loadAllArchivedSegments,
  loadPreviousSegment as loadPrevArchivedSegment,
  readArchivedSegmentMessages as readArchivedSegMessages,
  syncRecordMessageCounts as syncManagedRecordCounts,
  type SegmentDeps,
} from './session-segments.js';
import { resolvePromptMentions } from '../workspace/workspace-mentions.js';

export interface SessionsRuntimeOptions {
  store?: SessionStore;
  queuesFile?: string;
  logger?: RuntimeLogger;
  defaultCwd?: () => string;
}

export interface ListSessionsFilter {
  q?: string;
  cwd?: string;
  engine?: string;
  includeSubagents?: boolean;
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
  externalSource?: ExternalStreamSource;
  lastExternalEventAt?: number;
  externalSettleTimer?: ReturnType<typeof setTimeout>;
  backgroundActive?: boolean;
  activeSubagents?: number;
  backgroundTasks?: SessionBackgroundTask[];
  stoppedBackgroundTasks?: Map<string, StoppedBackgroundTaskOverride>;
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
  private readonly attachments: SessionAttachmentStore;
  private readonly queueManager: SessionQueueManager;
  private shuttingDown = false;
  private reconcileInFlight?: Promise<ReconcileSessionsResponse>;
  private backgroundWatchTimer?: ReturnType<typeof setInterval>;
  private static readonly BACKGROUND_WATCH_INTERVAL_MS = 5_000;
  private static readonly BACKGROUND_RECENT_WINDOW_MS = 30 * 60_000;
  private static readonly STREAM_SNAPSHOT_MESSAGE_LIMIT = 30;

  constructor(
    private readonly enginesService: EnginesRuntime,
    options?: SessionsRuntimeOptions,
  ) {
    this.logger = options?.logger ?? defaultRuntimeLogger;
    this.defaultCwd = options?.defaultCwd ?? (() => process.cwd());
    const store = options?.store;
    const queuesFile =
      options?.queuesFile ??
      (!store ? join(morseDataDir(), 'composer-queues.json') : undefined);
    this.store = store ?? new FileSessionStore(morseSessionsDir());
    this.attachments = new SessionAttachmentStore(
      !options?.queuesFile && !store
        ? join(morseDataDir(), 'attachments')
        : undefined,
    );
    this.queueManager = new SessionQueueManager(queuesFile, {
      canDrain: (sessionId) => {
        const managed = this.sessions.get(sessionId);
        return Boolean(managed && !managed.streaming && !managed.externalStreaming);
      },
      onQueueChanged: (payload) => {
        const managed = this.sessions.get(payload.sessionId);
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
      },
      dispatchItem: async (sessionId, item) => {
        if (item.compaction) {
          await this.compactSession(sessionId, item.compaction.instructions);
          return;
        }
        await this.sendPrompt(sessionId, {
          text: item.text,
          ...(item.attachments?.length ? { attachments: item.attachments } : {}),
          ...(item.model ? { model: item.model } : {}),
          ...(item.mode ? { mode: item.mode } : {}),
          ...(item.thinkingLevel ? { thinkingLevel: item.thinkingLevel } : {}),
        });
      },
      dispatchOverride: async (sessionId, item) => {
        const managed = await this.ensureHotSession(sessionId);
        if (managed.record.subagent === true) {
          throw new BadRequestError('Subagent sessions are read-only.');
        }
        if (managed.streaming || managed.externalStreaming) {
          this.queueManager.clearStopRequest(sessionId);
          this.clearExternalSettleTimer(managed);
          managed.turnSeq = (managed.turnSeq ?? 0) + 1;
          managed.streaming = false;
          managed.externalStreaming = false;
          managed.externalSource = undefined;
          managed.lastExternalEventAt = undefined;
          this.finalizeRunningSteps(managed, 'failed');
          this.emitActivity(managed, { sessionId, status: 'idle' });
          this.emitSessionUpsert(managed);
          try {
            await managed.engineSession?.abort();
          } catch {
            // Best-effort abort before sending queued override
          }
        }
        if (item.compaction) {
          await this.compactSession(sessionId, item.compaction.instructions);
          return;
        }
        await this.sendPrompt(sessionId, {
          text: item.text,
          ...(item.attachments?.length ? { attachments: item.attachments } : {}),
          ...(item.model ? { model: item.model } : {}),
          ...(item.mode ? { mode: item.mode } : {}),
          ...(item.thinkingLevel ? { thinkingLevel: item.thinkingLevel } : {}),
        });
      },
      dispatchContinueAnswer: async (sessionId) => {
        await this.sendPrompt(sessionId, {
          text: 'Continue from where you stopped.',
        });
      },
    });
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
    const qState = this.queueManager.peekRaw(id);
    if (
      qState &&
      qState.queue.length > 0 &&
      !qState.paused &&
      !managed.streaming &&
      !managed.externalStreaming &&
      !this.queueManager.isCompacting(id)
    ) {
      void this.queueManager.drain(id);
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

  private mutationDeps(): MutationDeps {
    return {
      enginesService: this.enginesService,
      store: this.store,
      defaultCwd: this.defaultCwd,
      ensureHotSession: (id) => this.ensureHotSession(id),
      refreshHotSessionFromDisk: (m) =>
        this.refreshHotSessionFromDisk(m as ManagedSession),
      attachHotSession: (record, engineSession) =>
        this.attachHotSession(record, engineSession),
      emitSessionUpsert: (m) => this.emitSessionUpsert(m as ManagedSession),
      toDetail: (m) => this.toDetail(m as ManagedSession),
      sendPrompt: (id, dto) => this.sendPrompt(id, dto),
    };
  }

  async forkMessage(
    id: string,
    dto: ForkMessageRequest,
    origin: 'fork' | 'edit' = 'fork',
  ): Promise<ForkMessageResponse> {
    return forkSessionMessage(this.mutationDeps(), id, dto, origin);
  }

  async editMessage(
    id: string,
    dto: EditMessageRequest,
  ): Promise<EditMessageResponse> {
    return editSessionMessage(this.mutationDeps(), id, dto);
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
    if (managed.engineSession?.setModel) {
      await managed.engineSession.setModel(modelId);
    }
    managed.currentModelId = modelId;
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
    if (managed.engineSession?.setMode) {
      await managed.engineSession.setMode(modeId);
    }
    managed.currentModeId = modeId;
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
    if (managed.engineSession?.setThinkingLevel) {
      await managed.engineSession.setThinkingLevel(level);
    }
    managed.currentThinkingLevel = level;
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
    if (managed.streaming || managed.externalStreaming) {
      throw new BadRequestError(
        'A turn is already running in this session.',
      );
    }

    // Sync any out-of-band disk appends (e.g. post-turn delivery mirrors or
    // wake notices) before appending the new user message so ordering stays exact,
    // without clobbering in-memory history if disk lags behind ACP.
    await this.refreshHotSessionFromDisk(managed, { onlyAppends: true });
    if (managed.streaming || managed.externalStreaming) {
      throw new BadRequestError(
        'A turn is already running in this session.',
      );
    }
    this.clearExternalSettleTimer(managed);
    managed.externalSource = undefined;
    managed.lastExternalEventAt = undefined;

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
      await this.attachments.append(id, {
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
        this.queueManager.consumeStopAndPause(id);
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
        const pendingAssistantId = managed.activeAssistantMessageId;
        managed.activeAssistantMessageId = undefined;
        managed.streaming = false;
        this.recordTurnSpeed(managed);
        const lastMsg = managed.messages[managed.messages.length - 1];
        if (lastMsg?.role === 'assistant' && lastMsg.steps) {
          const updates: FinalizedStepUpdate[] = [];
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
              updates.push({
                id: step.id,
                status: 'completed',
                ...(step.durationMs !== undefined
                  ? { durationMs: step.durationMs }
                  : {}),
              });
            }
          }
          if (updates.length > 0) {
            const delta: SessionMessageDelta = {
              kind: 'finalize_steps',
              messageId: lastMsg.id,
              updates,
            };
            managed.events$.next({
              type: 'session/message-delta',
              data: delta,
            });
          }
        }
        managed.record.updatedAt = Date.now();
        const compactPromptName =
          /^\/([\w.-]+)(?:\s|$)/.exec(rawText.trimStart())?.[1];
        const engineCompactCommand = resolveAcpCompactCommand(
          managed.record.engineRef.engine,
          managed.engineSession?.commands ?? [],
        );
        if (
          compactPromptName === 'compact' ||
          (engineCompactCommand !== undefined &&
            compactPromptName === engineCompactCommand)
        ) {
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
                  data: compactMessageForWire(msg),
                });
                emittedCompaction = true;
              }
            }
            if (local.usage) {
              managed.usage = { ...managed.usage, ...local.usage };
            }
          }
          if (!emittedCompaction && pendingAssistantId) {
            const existing = managed.messages.find(
              (m) => m.id === pendingAssistantId,
            );
            const resolved =
              await engineSession.engine.readCompactionSummary?.(
                managed.record.engineRef.sessionId,
                existing?.text,
              );
            if (resolved && existing) {
              const idx = managed.messages.findIndex(
                (m) => m.id === pendingAssistantId,
              );
              if (idx !== -1) {
                const compacted: SessionMessage = {
                  id: existing.id,
                  role: 'compaction',
                  text: resolved.summary?.trim() || existing.text,
                  engineId: managed.record.engineRef.engine,
                  segmentIndex: computeActiveSegmentIndex(managed.record),
                  ...(resolved.tokensBefore !== undefined
                    ? { tokensBefore: resolved.tokensBefore }
                    : {}),
                  createdAt: existing.createdAt,
                };
                managed.messages[idx] = compacted;
                managed.events$.next({
                  type: 'session/message',
                  data: compactMessageForWire(compacted),
                });
              }
            }
          }
        }
        await this.completeTurn(managed);
      })
      .catch((error: unknown) => {
        if (this.shuttingDown || managed.turnSeq !== myTurn) {
          return;
        }
        this.failTurn(managed, error, 'Prompt failed', true);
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
    this.queueManager.markCompacting(id);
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
        this.queueManager.clearCompacting(id);
        await this.completeTurn(managed);
      })
      .catch((error: unknown) => {
        if (this.shuttingDown || managed.turnSeq !== myTurn) return;
        this.queueManager.clearCompacting(id);
        this.failTurn(managed, error, 'Compaction failed', false);
      });

    return { started: true };
  }

  private async runTieredCompaction(
    managed: ManagedSession,
    myTurn: number,
    instructions?: string,
  ): Promise<void> {
    await runTieredCompactionPipeline(
      {
        enginesService: this.enginesService,
        logger: this.logger,
        defaultCwd: this.defaultCwd,
        activeSegmentIndex: (m) => computeActiveSegmentIndex(m.record),
        ensureLiveEngineSession: (m) =>
          this.ensureLiveEngineSession(m as ManagedSession),
        emitActivity: (m, activity) =>
          this.emitActivity(m as ManagedSession, activity),
        runHiddenHandoffPrompt: (m, target, instr, opts) =>
          this.runHiddenHandoffPrompt(
            m as ManagedSession,
            target,
            instr,
            opts,
          ),
        relayToEngineSegment: (m, dto) =>
          this.relayToEngineSegment(m as ManagedSession, dto),
      },
      managed,
      myTurn,
      instructions,
    );
  }

  private engineSwitchDeps(): EngineSwitchDeps {
    return {
      enginesService: this.enginesService,
      store: this.store,
      logger: this.logger,
      defaultCwd: this.defaultCwd,
      ensureHotSession: (id) => this.ensureHotSession(id),
      refreshHotSessionFromDisk: (m) =>
        this.refreshHotSessionFromDisk(m as ManagedSession),
      loadAllRemainingSegments: (m) =>
        this.loadAllRemainingSegments(m as ManagedSession),
      ensureLiveEngineSession: (m) =>
        this.ensureLiveEngineSession(m as ManagedSession),
      cancelPendingInteractions: (m) =>
        this.cancelPendingInteractions(m as ManagedSession),
      handleEngineEvent: (m, ev) =>
        this.handleEngineEvent(m as ManagedSession, ev),
      syncRecordMessageCounts: (m) =>
        this.syncRecordMessageCounts(m as ManagedSession),
      emitUsage: (m) => this.emitUsage(m as ManagedSession),
      emitSessionUpsert: (m) => this.emitSessionUpsert(m as ManagedSession),
      toDetail: (m) => this.toDetail(m as ManagedSession),
    };
  }

  async prepareSwitchEngine(
    id: string,
    dto: PrepareSwitchEngineRequest,
  ): Promise<PrepareSwitchEngineResponse> {
    return prepareSwitchEngineForSession(this.engineSwitchDeps(), id, dto);
  }

  async switchEngine(
    id: string,
    dto: SwitchEngineRequest,
  ): Promise<SwitchEngineResponse> {
    return switchEngineForSession(this.engineSwitchDeps(), id, dto);
  }

  private async relayToEngineSegment(
    managed: ManagedSession,
    dto: SwitchEngineRequest,
  ): Promise<SessionMessage> {
    return relaySessionToEngineSegment(this.engineSwitchDeps(), managed, dto);
  }

  private async runHiddenHandoffPrompt(
    managed: ManagedSession,
    targetEngineId: string,
    instructions?: string,
    options?: { reuseTurn?: boolean },
  ): Promise<string> {
    return runSessionHiddenHandoffPrompt(
      this.engineSwitchDeps(),
      managed,
      targetEngineId,
      instructions,
      options,
    );
  }

  async abortSession(id: string): Promise<void> {
    const managed = this.requireHotSession(id);
    if (managed.streaming || managed.externalStreaming) {
      this.queueManager.requestStop(id);
      this.queueManager.pause(id, 'stopped');
    }
    this.clearExternalSettleTimer(managed);
    managed.turnSeq = (managed.turnSeq ?? 0) + 1;
    managed.streaming = false;
    managed.externalStreaming = false;
    managed.externalSource = undefined;
    managed.lastExternalEventAt = undefined;
    this.cancelPendingInteractions(managed);
    this.finalizeRunningSteps(managed, 'failed');
    this.emitActivity(managed, { sessionId: id, status: 'idle' });
    this.emitSessionUpsert(managed);
    await managed.engineSession?.abort();
  }

  async stopBackgroundTask(
    id: string,
    taskId: string,
    dto: StopBackgroundTaskRequest = {},
  ): Promise<StopBackgroundTaskResponse> {
    const managed = await this.ensureHotSession(id);
    const task = managed.backgroundTasks?.find((t) => t.id === taskId);
    if (!task) {
      throw new NotFoundError(`Background task not found: ${taskId}`);
    }
    if (task.status !== 'running') {
      return { ok: true, mode: task.stoppable ?? 'prompt', status: task.status };
    }

    const markTaskEnded = (status: 'killed' | 'completed', note?: string) => {
      const completedAt = new Date().toISOString();
      if (!managed.stoppedBackgroundTasks) {
        managed.stoppedBackgroundTasks = new Map();
      }
      managed.stoppedBackgroundTasks.set(task.id, {
        status,
        completedAt,
        ...(note ? { note } : {}),
      });
      task.status = status;
      task.completedAt = completedAt;
      task.currentActivity = note;
      const remaining = (managed.backgroundTasks ?? []).filter(
        (t) => t.status === 'running',
      ).length;
      managed.activeSubagents = remaining > 0 ? remaining : undefined;
      managed.backgroundActive = remaining > 0 ? true : undefined;
      this.emitSessionUpsert(managed);
    };

    const mode =
      task.stoppable ??
      (task.pid ? 'kill' : task.childSessionId ? 'abort' : 'prompt');

    if (mode === 'kill' && task.pid) {
      const pid = task.pid;
      const matches = doesPidMatchTask(pid, task.detail ?? task.title);
      if (matches === 'gone') {
        markTaskEnded('completed');
        return {
          ok: true,
          mode: 'kill',
          status: 'completed',
          message: `Process ${pid} had already exited.`,
        };
      }
      if (matches === 'mismatch') {
        return {
          ok: false,
          mode: 'kill',
          status: 'running',
          message: `Refusing to kill PID ${pid}: command line no longer matches this task.`,
        };
      }
      try {
        process.kill(pid, dto.force ? 'SIGKILL' : 'SIGTERM');
      } catch (error: unknown) {
        const code = (error as NodeJS.ErrnoException)?.code;
        if (code === 'ESRCH') {
          markTaskEnded('completed');
          return {
            ok: true,
            mode: 'kill',
            status: 'completed',
            message: `Process ${pid} had already exited.`,
          };
        }
        return {
          ok: false,
          mode: 'kill',
          status: 'running',
          message:
            error instanceof Error
              ? error.message
              : `Failed to signal PID ${pid}`,
        };
      }
      markTaskEnded('killed');
      return {
        ok: true,
        mode: 'kill',
        status: 'killed',
        message: `Sent ${dto.force ? 'SIGKILL' : 'SIGTERM'} to PID ${pid}.`,
      };
    }

    if (mode === 'abort' && task.childSessionId) {
      const child = this.sessions.get(task.childSessionId);
      if (child?.engineSession) {
        await this.abortSession(task.childSessionId);
        markTaskEnded('killed');
        return {
          ok: true,
          mode: 'abort',
          status: 'killed',
          message: 'Subagent aborted.',
        };
      }
      // Child session is not attached in this process; ask the parent agent to stop it.
      const ref = task.engineTaskId ?? task.title;
      await this.requestAgentStopTask(managed, `Stop subagent ${ref}.`);
      return {
        ok: true,
        mode: 'prompt',
        status: 'running',
        message: 'Requested parent agent to stop subagent.',
      };
    }

    const ref = task.engineTaskId ?? task.title;
    await this.requestAgentStopTask(managed, `Stop background task ${ref}.`);
    return {
      ok: true,
      mode: 'prompt',
      status: 'running',
      message: 'Asked agent to stop background task.',
    };
  }

  private async requestAgentStopTask(
    managed: ManagedSession,
    text: string,
  ): Promise<void> {
    if (managed.streaming || managed.externalStreaming) {
      this.queueManager.enqueue(managed.record.id, { text });
      return;
    }
    await this.sendPrompt(managed.record.id, { text });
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
    return handleSessionEngineInteraction(
      { sessions: this.sessions, globalEvents$: this.globalEvents$ },
      request,
    );
  }

  private findHotSessionByEngineSessionId(
    engineSessionId: string | undefined,
  ): ManagedSession | undefined {
    return findHotSessionByEngId(this.sessions, engineSessionId);
  }

  private cancelPendingInteractions(managed: ManagedSession): void {
    cancelSessionInteractions(managed);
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
      const updates: FinalizedStepUpdate[] = [];
      const nowMs = Date.now();
      for (const step of lastMsg.steps) {
        if (step.status === 'running') {
          step.status = finalStatus;
          if (step.startedAt !== undefined && step.durationMs === undefined) {
            step.durationMs = Math.max(0, nowMs - step.startedAt);
          }
          updates.push({
            id: step.id,
            status: finalStatus,
            ...(step.durationMs !== undefined
              ? { durationMs: step.durationMs }
              : {}),
          });
        }
      }
      if (updates.length > 0) {
        const delta: SessionMessageDelta = {
          kind: 'finalize_steps',
          messageId: lastMsg.id,
          updates,
        };
        managed.events$.next({
          type: 'session/message-delta',
          data: delta,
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
    await this.attachments.remove(id);
    this.queueManager.forget(id);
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
      await this.attachments.remove(record.id);
      this.queueManager.forget(record.id);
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
    // Emit an authoritative snapshot synchronously before subscribing so any
    // subsequent live deltas are strictly serialized after it on this stream.
    listener({
      type: 'session/snapshot',
      data: this.toDetail(managed, {
        limit: SessionsRuntime.STREAM_SNAPSHOT_MESSAGE_LIMIT,
      }),
    });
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
    if (this.backgroundWatchTimer) {
      clearInterval(this.backgroundWatchTimer);
      this.backgroundWatchTimer = undefined;
    }
    for (const managed of this.sessions.values()) {
      this.clearExternalSettleTimer(managed);
      if (managed.streaming || managed.externalStreaming) {
        managed.streaming = false;
        managed.externalStreaming = false;
        managed.externalSource = undefined;
        managed.lastExternalEventAt = undefined;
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
    await this.queueManager.flush();
  }

  private emitSessionUpsert(managed: ManagedSession): void {
    this.globalEvents$.next({
      type: 'session/upsert',
      data: this.toSummary(managed.record, managed),
    });
  }

  private reconcilerDeps(): ReconcilerDeps {
    return {
      enginesService: this.enginesService,
      store: this.store,
      attachments: this.attachments,
      queueManager: this.queueManager,
      globalEvents$: this.globalEvents$,
      logger: this.logger,
      defaultCwd: this.defaultCwd,
      isShuttingDown: () => this.shuttingDown,
      getRunningIds: () => new Set(this.sessions.keys()),
      attachHotSession: (record, engineSession) =>
        this.attachHotSession(record, engineSession),
      initializeMultiSegmentPrefix: (m) =>
        this.initializeMultiSegmentPrefix(m as ManagedSession),
      applyReplayEvent: (m, ev) =>
        this.applyReplayEvent(m as ManagedSession, ev),
      syncRecordMessageCounts: (m) =>
        this.syncRecordMessageCounts(m as ManagedSession),
      emitActivity: (m, activity) =>
        this.emitActivity(m as ManagedSession, activity),
      emitUsage: (m) => this.emitUsage(m as ManagedSession),
      emitSessionUpsert: (m) => this.emitSessionUpsert(m as ManagedSession),
    };
  }

  private async runReconcileAll(): Promise<ReconcileSessionsResponse> {
    return runReconcileAllSessions(this.reconcilerDeps());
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
    options?: { onlyAppends?: boolean },
  ): Promise<void> {
    return refreshHotFromDisk(this.reconcilerDeps(), managed, options);
  }

  private async syncHotSessionFromDisk(
    managed: ManagedSession,
    options?: SyncHotSessionOptions,
  ): Promise<boolean> {
    return syncHotFromDisk(this.reconcilerDeps(), managed, options);
  }

  private async resumeColdSession(
    record: MorseSessionRecord,
  ): Promise<ManagedSession> {
    return resumeColdFromStore(
      this.reconcilerDeps(),
      record,
    ) as Promise<ManagedSession>;
  }

  private segmentDeps(): SegmentDeps {
    return {
      enginesService: this.enginesService,
      store: this.store,
      defaultCwd: this.defaultCwd,
      applyReplayEvent: (target, ev) =>
        this.applyReplayEvent(target as ManagedSession, ev),
    };
  }

  private initializeMultiSegmentPrefix(managed: ManagedSession): void {
    initMultiSegmentPrefix(managed);
  }

  private activeSegmentIndex(managed: ManagedSession): number {
    return computeActiveSegmentIndex(managed.record);
  }

  private unloadedPrefixCount(managed: ManagedSession): number {
    return computeUnloadedPrefixCount(managed);
  }

  private totalVirtualMessageCount(managed: ManagedSession): number {
    return computeTotalVirtualMessageCount(managed);
  }

  private syncRecordMessageCounts(managed: ManagedSession): void {
    syncManagedRecordCounts(managed);
  }

  private async readArchivedSegmentMessages(
    record: MorseSessionRecord,
    segIdx: number,
  ): Promise<SessionMessage[]> {
    return readArchivedSegMessages(this.segmentDeps(), record, segIdx);
  }

  private async loadPreviousSegment(managed: ManagedSession): Promise<number> {
    return loadPrevArchivedSegment(this.segmentDeps(), managed);
  }

  private async loadAllRemainingSegments(
    managed: ManagedSession,
  ): Promise<void> {
    return loadAllArchivedSegments(this.segmentDeps(), managed);
  }

  private async ensureSegmentsLoadedForPage(
    managed: ManagedSession,
    options?: { limit?: number; before?: number; beforeId?: string },
  ): Promise<void> {
    return ensureSegmentsLoadedForPage(this.segmentDeps(), managed, options);
  }

  private sliceManagedMessages(
    managed: ManagedSession,
    options?: { limit?: number; before?: number; beforeId?: string },
  ): SessionMessagesPage {
    return sliceVirtualMessages(managed, options);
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
    this.ensureBackgroundWatcher();
    return managed;
  }

  private ensureBackgroundWatcher(): void {
    if (this.backgroundWatchTimer || this.shuttingDown) {
      return;
    }
    this.backgroundWatchTimer = setInterval(() => {
      if (this.shuttingDown) {
        return;
      }
      const nowMs = Date.now();
      for (const managed of this.sessions.values()) {
        if (
          managed.streaming ||
          managed.diskWatchTimer ||
          managed.diskSyncInFlight
        ) {
          continue;
        }
        const recentlyActive =
          nowMs - managed.record.updatedAt <
          SessionsRuntime.BACKGROUND_RECENT_WINDOW_MS;
        if (
          managed.externalStreaming ||
          managed.backgroundActive ||
          recentlyActive
        ) {
          void this.syncHotSessionFromDisk(managed);
        }
      }
    }, SessionsRuntime.BACKGROUND_WATCH_INTERVAL_MS);
    this.backgroundWatchTimer.unref?.();
  }

  private clearExternalSettleTimer(managed: ManagedSession): void {
    if (managed.externalSettleTimer) {
      clearTimeout(managed.externalSettleTimer);
      managed.externalSettleTimer = undefined;
    }
  }

  private scheduleExternalSettle(managed: ManagedSession): void {
    if (this.shuttingDown) {
      return;
    }
    this.clearExternalSettleTimer(managed);
    const delayMs = hasActiveRunningToolStep(managed)
      ? Math.max(ACP_EXTERNAL_QUIESCENCE_MS * 2, 5_000)
      : ACP_EXTERNAL_QUIESCENCE_MS;
    managed.externalSettleTimer = setTimeout(() => {
      managed.externalSettleTimer = undefined;
      void this.settleExternalAcpTurn(managed);
    }, delayMs);
    managed.externalSettleTimer.unref?.();
  }

  private async settleExternalAcpTurn(managed: ManagedSession): Promise<void> {
    if (
      this.shuttingDown ||
      managed.streaming ||
      !managed.externalStreaming ||
      managed.externalSource !== 'acp'
    ) {
      return;
    }
    const quietMs =
      managed.lastExternalEventAt !== undefined
        ? Date.now() - managed.lastExternalEventAt
        : Number.POSITIVE_INFINITY;
    if (
      hasActiveRunningToolStep(managed) &&
      quietMs < ACP_EXTERNAL_TOOL_MAX_QUIET_MS
    ) {
      this.scheduleExternalSettle(managed);
      return;
    }

    const syncedFromDisk = await this.syncHotSessionFromDisk(managed, {
      allowDuringAcpSettle: true,
    });
    if (syncedFromDisk) {
      return;
    }

    // Engine has no local disk history: finalize the unsolicited ACP turn
    // directly after the quiescence window elapsed.
    const id = managed.record.id;
    managed.activeAssistantMessageId = undefined;
    managed.activeUserMessageId = undefined;
    managed.externalStreaming = false;
    managed.externalSource = undefined;
    managed.lastExternalEventAt = undefined;
    this.finalizeRunningSteps(managed, 'completed');
    managed.record.updatedAt = Date.now();
    this.syncRecordMessageCounts(managed);
    await this.store.write(managed.record);
    this.emitUsage(managed);
    this.emitActivity(managed, { sessionId: id, status: 'idle' });
    this.emitSessionUpsert(managed);
    managed.events$.next({ type: 'turn/done', data: { sessionId: id } });
    this.globalEvents$.next({ type: 'turn/done', data: { sessionId: id } });
    if (!this.queueManager.peekRaw(id)?.paused) {
      void this.queueManager.drain(id);
    }
  }

  private async closeHotSession(id: string): Promise<void> {
    const managed = this.sessions.get(id);
    if (!managed) {
      return;
    }
    this.sessions.delete(id);
    this.clearExternalSettleTimer(managed);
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
    return toSessionSummary(record, managed);
  }

  private computeUsage(managed: ManagedSession): SessionUsage {
    return computeSessionUsage(managed);
  }

  private emitUsage(managed: ManagedSession): void {
    managed.events$.next({
      type: 'session/usage',
      data: this.computeUsage(managed),
    });
  }

  private recordTurnSpeed(managed: ManagedSession): void {
    recordSessionTurnSpeed(managed);
  }

  private toDetail(
    managed: ManagedSession,
    options?: { limit?: number; before?: number; beforeId?: string },
  ): SessionDetail {
    return buildSessionDetail(managed, {
      cachedCommands: this.enginesService.getCachedCommands?.(
        managed.record.engineRef.engine,
      ),
      queue: this.queueManager.peekRaw(managed.record.id),
      options,
    });
  }

  private async completeTurn(managed: ManagedSession): Promise<void> {
    const id = managed.record.id;
    this.syncRecordMessageCounts(managed);
    await this.store.write(managed.record);
    this.emitUsage(managed);
    this.emitActivity(managed, { sessionId: id, status: 'idle' });
    this.emitSessionUpsert(managed);
    managed.events$.next({ type: 'turn/done', data: { sessionId: id } });
    this.globalEvents$.next({ type: 'turn/done', data: { sessionId: id } });
    this.queueManager.clearStopRequest(id);
    if (!this.queueManager.peekRaw(id)?.paused) {
      void this.queueManager.drain(id);
    }
    // Check immediately for newly-yielded background processes or subagents so
    // the UI transitions smoothly into background-waiting state without delay.
    void this.syncHotSessionFromDisk(managed);
  }

  private failTurn(
    managed: ManagedSession,
    error: unknown,
    fallbackMessage: string,
    finalizeSteps: boolean,
  ): void {
    const id = managed.record.id;
    managed.activeAssistantMessageId = undefined;
    managed.streaming = false;
    if (finalizeSteps) {
      this.finalizeRunningSteps(managed, 'failed');
    }
    this.emitActivity(managed, { sessionId: id, status: 'idle' });
    this.emitSessionUpsert(managed);
    const message = error instanceof Error ? error.message : fallbackMessage;
    managed.events$.next({
      type: 'turn/error',
      data: { sessionId: id, message },
    });
    this.globalEvents$.next({
      type: 'turn/error',
      data: { sessionId: id, message },
    });
    this.queueManager.consumeStopAndPause(id);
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
    const prev = managed.currentActivity;
    const next = activity.status === 'idle' ? undefined : activity;
    if (prev?.status === next?.status && prev?.detail === next?.detail) {
      return;
    }
    managed.currentActivity = next;
    managed.events$.next({
      type: 'session/activity',
      data: activity,
    });
  }

  private applyReplayEvent(managed: ManagedSession, event: EngineEvent): void {
    applySessionReplayEvent(managed, event);
  }

  private handleEngineEvent(managed: ManagedSession, event: EngineEvent): void {
    handleSessionEngineEvent(
      {
        enginesService: this.enginesService,
        emitActivity: (m, activity) =>
          this.emitActivity(m as ManagedSession, activity),
        emitUsage: (m) => this.emitUsage(m as ManagedSession),
        emitSessionUpsert: (m) =>
          this.emitSessionUpsert(m as ManagedSession),
        scheduleExternalSettle: (m) =>
          this.scheduleExternalSettle(m as ManagedSession),
      },
      managed,
      event,
    );
  }

  getQueueState(sessionId: string): SessionQueueState {
    return this.queueManager.getState(sessionId);
  }

  async enqueuePrompt(
    id: string,
    dto: EnqueuePromptRequest,
  ): Promise<SessionQueueState> {
    return this.queueManager.enqueue(id, dto);
  }

  removeQueuedPrompt(id: string, itemId: string): SessionQueueState {
    return this.queueManager.remove(id, itemId);
  }

  reorderQueue(
    id: string,
    itemId: string,
    targetId: string,
  ): SessionQueueState {
    return this.queueManager.reorder(id, itemId, targetId);
  }

  async sendQueuedNow(id: string, itemId: string): Promise<SessionQueueState> {
    return this.queueManager.sendNow(id, itemId);
  }

  async continueQueue(id: string): Promise<SessionQueueState> {
    return this.queueManager.continue(id);
  }

  async continueInterruptedAnswer(id: string): Promise<SessionQueueState> {
    return this.queueManager.continueInterruptedAnswer(id);
  }

  resumeQueue(id: string): SessionQueueState {
    return this.queueManager.resume(id);
  }
}

function doesPidMatchTask(
  pid: number,
  expectedHint: string | undefined,
): 'match' | 'mismatch' | 'gone' {
  if (!Number.isInteger(pid) || pid <= 0) {
    return 'mismatch';
  }
  let cmdline: string;
  try {
    cmdline = readFileSync(`/proc/${pid}/cmdline`, 'utf8')
      .replaceAll('\0', ' ')
      .trim();
  } catch (error: unknown) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT') {
      return 'gone';
    }
    // Non-Linux platforms without /proc: allow signalling if kill(pid, 0) succeeds.
    try {
      process.kill(pid, 0);
      return 'match';
    } catch {
      return 'gone';
    }
  }
  if (!cmdline) {
    return 'gone';
  }
  const normalizedHint = (expectedHint ?? '').trim();
  if (!normalizedHint) {
    return 'match';
  }
  if (cmdline.includes(normalizedHint)) {
    return 'match';
  }
  const tokens = normalizedHint
    .split(/[\s"'`;|&()]+/)
    .filter((tok) => tok.length >= 4);
  if (tokens.length === 0) {
    return 'match';
  }
  return tokens.some((tok) => cmdline.includes(tok)) ? 'match' : 'mismatch';
}
