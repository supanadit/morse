import {
  FileSessionStore,
  UNTITLED_SESSION,
  applyEnginePreferences,
  readSessionRecords,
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
  type SessionSegmentRecord,
  type SessionStore,
} from '@morse/core';
import {
  resolveAcpCompactCommand,
  type CreateSessionRequest,
  type DaemonSessionPhase,
  type EditMessageRequest,
  type EditMessageResponse,
  type EnqueuePromptRequest,
  type ForkMessageRequest,
  type ForkMessageResponse,
  type PrepareSwitchEngineRequest,
  type PrepareSwitchEngineResponse,
  type ReconcileSessionsResponse,
  type RenameSessionRequest,
  type ResolveInteractionRequest,
  type SendPromptRequest,
  type SessionActivity,
  type SessionDetail,
  type SessionMessage,
  type SessionMessagesPage,
  type SessionQueueState,
  type SessionSummary,
  type SessionUsage,
  type SetSessionModeRequest,
  type SetSessionModelRequest,
  type SetSessionThinkingRequest,
  type StopBackgroundTaskRequest,
  type StopBackgroundTaskResponse,
  type StopSessionRequest,
  type StopSessionResponse,
  type SwitchEngineRequest,
  type SwitchEngineResponse,
  type TraceStepStatus,
} from '@morse/protocol';
import { randomUUID } from 'node:crypto';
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
import {
  finalizeTurnCompaction,
  runTieredCompactionPipeline,
  type CompactionDeps,
} from './session-compaction.js';
import { finalizeRunningSteps } from './session-event-parser.js';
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
  recordSessionTurnSpeed,
  sliceVirtualMessages,
  toSessionSummary,
} from './session-projection.js';
import { HotSession } from './hot-session.js';
import { assertSessionMutable } from './session-guards.js';
import { SessionQueueManager } from './session-queue-manager.js';
import {
  refreshHotSessionFromDisk as refreshHotFromDisk,
  resumeColdSession as resumeColdFromStore,
  runReconcileAllSessions,
  syncHotSessionBackgroundTasks as syncHotBgTasks,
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
  isSilentStreamingTurn,
  type StreamHandlerDeps,
  type ToolTraceEvent,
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
import { WorkspaceChangeDetector } from '../workspace/workspace-change-detector.js';
import { clearWorkspaceFilesCache } from '../workspace/workspace-files.js';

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

/** A hot session doing work right now, as seen by the daemon shutdown guard. */
export interface SessionTurn {
  id: string;
  title: string;
  engine: string;
  cwd: string;
  phase: Exclude<DaemonSessionPhase, 'idle'>;
  queued: number;
}

/** One in-flight prompt turn: the optimistic user message plus its dispatch state. */
interface UserTurn {
  readonly session: HotSession;
  readonly userMessage: SessionMessage;
  readonly rawText: string;
  readonly enginePromptText: string;
  readonly engineMedia: EnginePromptMedia[];
  readonly pendingHandoffSummary: string | undefined;
  readonly handoffSegment: SessionSegmentRecord | undefined;
  readonly requestedModel: string | undefined;
  readonly requestedMode: string | undefined;
  readonly requestedThinkingLevel: string | undefined;
  readonly turnSeq: number;
  readonly wasCold: boolean;
}

export class SessionsRuntime {
  private readonly logger: RuntimeLogger;
  private readonly store: SessionStore;
  private readonly defaultCwd: () => string;
  private readonly sessions = new Map<string, HotSession>();
  private readonly resuming = new Map<string, Promise<HotSession>>();
  private readonly attachingLive = new Map<string, Promise<EngineSession>>();
  private readonly globalEvents$ = new EventChannel<RuntimeEvent>();
  private readonly toolEvents$ = new EventChannel<ToolTraceEvent>();
  private readonly workspaceChanges: WorkspaceChangeDetector;
  private readonly attachments: SessionAttachmentStore;
  private readonly queueManager: SessionQueueManager;
  private shuttingDown = false;
  private cachedMutationDeps?: MutationDeps;
  private cachedEngineSwitchDeps?: EngineSwitchDeps;
  private cachedReconcilerDeps?: ReconcilerDeps;
  private cachedSegmentDeps?: SegmentDeps;
  private cachedStreamDeps?: StreamHandlerDeps;
  private cachedCompactionDeps?: CompactionDeps;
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
    // Built-in tool-trace interceptors: refresh live background tasks/subagents
    // and emit coalesced workspace change signals on file/git mutations.
    this.workspaceChanges = new WorkspaceChangeDetector({
      onChange: (change) => {
        if (change.scopes.includes('fs')) {
          clearWorkspaceFilesCache(change.cwd);
        }
        this.globalEvents$.next({
          type: 'workspace/changed',
          data: change,
        });
      },
    });
    this.toolEvents$.subscribe((event) => {
      void this.syncHotSessionBackgroundTasks(event.session);
      this.workspaceChanges.observe(event);
    });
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
          await this.stopActiveTurn(managed, {
            pauseQueue: false,
            swallowAbortError: true,
          });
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
    const records = await readSessionRecords(this.store);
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
    return (this.cachedMutationDeps ??= {
      enginesService: this.enginesService,
      store: this.store,
      defaultCwd: this.defaultCwd,
      ensureHotSession: (id) => this.ensureHotSession(id),
      refreshHotSessionFromDisk: (m) =>
        this.refreshHotSessionFromDisk(m),
      attachHotSession: (record, engineSession) =>
        this.attachHotSession(record, engineSession),
      emitSessionUpsert: (m) => this.emitSessionUpsert(m),
      toDetail: (m) => this.toDetail(m),
      sendPrompt: (id, dto) => this.sendPrompt(id, dto),
    });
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
    const turn = await this.beginUserTurn(id, dto);
    const engineSession = await this.attachTurnEngine(turn);
    await this.startTurnPrompt(turn, engineSession);
    return turn.userMessage;
  }

  /**
   * Validates the prompt, appends the optimistic user message and flips the
   * session into a streaming turn.
   */
  private async beginUserTurn(
    id: string,
    dto: SendPromptRequest,
  ): Promise<UserTurn> {
    const rawText = dto.text?.trim() ?? '';
    const attachments = dto.attachments ?? [];
    if (!rawText && attachments.length === 0) {
      throw new BadRequestError('text or attachments is required');
    }

    const displayText = formatDisplayPrompt(rawText, attachments);
    const engineMedia = extractEnginePromptMedia(attachments);
    let enginePromptText = formatEnginePrompt(rawText, attachments);

    const managed = await this.ensureHotSession(id);
    assertSessionMutable(managed, 'prompt');

    // Sync any out-of-band disk appends (e.g. post-turn delivery mirrors or
    // wake notices) before appending the new user message so ordering stays exact,
    // without clobbering in-memory history if disk lags behind ACP.
    await this.refreshHotSessionFromDisk(managed, { onlyAppends: true });
    if (managed.streaming || managed.externalStreaming) {
      throw new BadRequestError('A turn is already running in this session.');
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

    managed.appendMessage(userMessage);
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
      managed.record.title = (
        rawText ||
        attachments[0]?.name ||
        UNTITLED_SESSION
      ).slice(0, 64);
    }
    managed.activeAssistantMessageId = undefined;
    managed.activeUserMessageId = undefined;
    managed.turn.begin();
    managed.streaming = true;
    managed.lastEngineEventAt = undefined;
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

    return {
      session: managed,
      userMessage,
      rawText,
      enginePromptText,
      engineMedia,
      pendingHandoffSummary,
      handoffSegment: activeSeg,
      requestedModel: dto.model,
      requestedMode: dto.mode,
      requestedThinkingLevel: dto.thinkingLevel,
      turnSeq: myTurn,
      wasCold,
    };
  }

  /**
   * Attaches the live engine session, rejects unsupported prompt media, applies
   * model/mode/thinking, and marks a pending handoff as injected. Rolls the
   * optimistic turn back before rethrowing.
   */
  private async attachTurnEngine(turn: UserTurn): Promise<EngineSession> {
    const managed = turn.session;
    const id = managed.record.id;
    try {
      const engineSession = await this.ensureLiveEngineSession(managed);
      const promptMediaCaps = engineSession.engine.capabilities.promptMedia;
      if (promptMediaCaps && turn.engineMedia.length > 0) {
        for (const item of turn.engineMedia) {
          if (promptMediaCaps[item.kind] === false) {
            throw new BadRequestError(
              `${engineSession.engine.name} ACP agent does not support ${item.kind} input.`,
            );
          }
        }
      }
      if (turn.wasCold && managed.streaming) {
        this.emitActivity(managed, {
          sessionId: id,
          status: 'thinking',
          detail: 'Waiting for response...',
        });
      }

      await applyEnginePreferences(
        engineSession,
        {
          modelId: turn.requestedModel ?? managed.currentModelId,
          modeId: turn.requestedMode ?? managed.currentModeId,
          thinkingLevel:
            turn.requestedThinkingLevel ?? managed.currentThinkingLevel,
        },
        'strict',
      );

      if (turn.pendingHandoffSummary && turn.handoffSegment) {
        delete turn.handoffSegment.pendingHandoff;
        turn.handoffSegment.handoffInjected = true;
        await this.store.write(managed.record);
      }
      return engineSession;
    } catch (error: unknown) {
      if (managed.turnSeq === turn.turnSeq) {
        managed.activeAssistantMessageId = undefined;
        managed.streaming = false;
        this.emitActivity(managed, { sessionId: id, status: 'idle' });
        this.emitSessionUpsert(managed);
        this.queueManager.consumeStopAndPause(id);
      }
      throw error;
    }
  }

  /**
   * Resolves `@path` mentions, dispatches the prompt and settles the turn
   * asynchronously so `sendPrompt` resolves with the user message immediately.
   */
  private async startTurnPrompt(
    turn: UserTurn,
    engineSession: EngineSession,
  ): Promise<void> {
    const managed = turn.session;
    const engineMentions = await resolvePromptMentions(
      managed.record.cwd,
      turn.rawText,
    );
    if (this.shuttingDown || managed.turnSeq !== turn.turnSeq) {
      return;
    }

    managed.turn.markPromptInFlight(turn.turnSeq);
    void this.runEnginePromptWithRetry(
      engineSession,
      turn.enginePromptText,
      turn.engineMedia,
      engineMentions,
    )
      .then(() => this.settleTurn(turn, engineSession))
      .catch((error: unknown) => {
        if (this.shuttingDown || managed.turnSeq !== turn.turnSeq) {
          return;
        }
        this.failTurn(managed, error, 'Prompt failed', true);
      })
      .finally(() => {
        managed.turn.settlePrompt(turn.turnSeq);
      });
  }

  /**
   * Post-turn settlement: finalize trace steps, surface a `/compact` compaction
   * prompt, then complete the turn.
   */
  private async settleTurn(
    turn: UserTurn,
    engineSession: EngineSession,
  ): Promise<void> {
    const managed = turn.session;
    if (managed.turnSeq !== turn.turnSeq) {
      return;
    }
    const pendingAssistantId = managed.activeAssistantMessageId;
    managed.activeAssistantMessageId = undefined;
    managed.streaming = false;
    managed.lastEngineEventAt = undefined;
    this.recordTurnSpeed(managed);
    this.finalizeSteps(managed, 'completed');
    managed.record.updatedAt = Date.now();

    const compactPromptName =
      /^\/([\w.-]+)(?:\s|$)/.exec(turn.rawText.trimStart())?.[1];
    const engineCompactCommand = resolveAcpCompactCommand(
      managed.record.engineRef.engine,
      managed.engineSession?.commands ?? [],
    );
    if (
      compactPromptName === 'compact' ||
      (engineCompactCommand !== undefined &&
        compactPromptName === engineCompactCommand)
    ) {
      await finalizeTurnCompaction(this.compactionDeps(), managed, {
        assistantId: pendingAssistantId,
        resolveSummary: async (assistantText) =>
          engineSession.engine.readCompactionSummary?.(
            managed.record.engineRef.sessionId,
            assistantText,
          ),
      });
    }
    await this.completeTurn(managed);
  }

  async compactSession(
    id: string,
    instructions?: string,
  ): Promise<{ started: boolean }> {
    const managed = await this.ensureHotSession(id);
    assertSessionMutable(managed, 'compact');

    const myTurn = (managed.turnSeq ?? 0) + 1;
    managed.turnSeq = myTurn;
    managed.turn.begin();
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

  private compactionDeps(): CompactionDeps {
    return (this.cachedCompactionDeps ??= {
      enginesService: this.enginesService,
      logger: this.logger,
      defaultCwd: this.defaultCwd,
      activeSegmentIndex: (m) => computeActiveSegmentIndex(m.record),
      ensureLiveEngineSession: (m) => this.ensureLiveEngineSession(m),
      emitActivity: (m, activity) => this.emitActivity(m, activity),
      runHiddenHandoffPrompt: (m, target, instructions, opts) =>
        this.runHiddenHandoffPrompt(m, target, instructions, opts),
      relayToEngineSegment: (m, dto) => this.relayToEngineSegment(m, dto),
    });
  }

  private async runTieredCompaction(
    managed: HotSession,
    myTurn: number,
    instructions?: string,
  ): Promise<void> {
    await runTieredCompactionPipeline(
      this.compactionDeps(),
      managed,
      myTurn,
      instructions,
    );
  }

  private engineSwitchDeps(): EngineSwitchDeps {
    return (this.cachedEngineSwitchDeps ??= {
      enginesService: this.enginesService,
      store: this.store,
      logger: this.logger,
      defaultCwd: this.defaultCwd,
      ensureHotSession: (id) => this.ensureHotSession(id),
      refreshHotSessionFromDisk: (m) =>
        this.refreshHotSessionFromDisk(m),
      loadAllRemainingSegments: (m) =>
        this.loadAllRemainingSegments(m),
      ensureLiveEngineSession: (m) =>
        this.ensureLiveEngineSession(m),
      cancelPendingInteractions: (m) =>
        this.cancelPendingInteractions(m),
      handleEngineEvent: (m, ev) =>
        this.handleEngineEvent(m, ev),
      syncRecordMessageCounts: (m) =>
        this.syncRecordMessageCounts(m),
      emitUsage: (m) => this.emitUsage(m),
      emitSessionUpsert: (m) => this.emitSessionUpsert(m),
      toDetail: (m) => this.toDetail(m),
    });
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
    managed: HotSession,
    dto: SwitchEngineRequest,
  ): Promise<SessionMessage> {
    return relaySessionToEngineSegment(this.engineSwitchDeps(), managed, dto);
  }

  private async runHiddenHandoffPrompt(
    managed: HotSession,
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

  async abortSession(
    id: string,
    options?: StopSessionRequest,
  ): Promise<StopSessionResponse> {
    const managed = this.requireHotSession(id);
    return this.stopActiveTurn(managed, { pauseQueue: true, ...options });
  }

  /**
   * Single owner for stopping an active turn (live or external). Delegates the
   * event-driven cancel/kill state machine to `managed.turn` and detaches the
   * engine session after a forced kill so the next prompt starts cleanly.
   */
  private async stopActiveTurn(
    managed: HotSession,
    options: StopSessionRequest & {
      pauseQueue: boolean;
      swallowAbortError?: boolean;
    },
  ): Promise<StopSessionResponse> {
    const id = managed.record.id;
    const wasActive = Boolean(managed.streaming || managed.externalStreaming);
    const engineSession = managed.engineSession;
    const result = await managed.turn.stop(
      engineSession,
      {
        wasActive,
        messages: managed.messages,
        activeSegmentStartIndex: managed.activeSegmentStartIndex,
        swallowAbortError: options.swallowAbortError,
        onStopStarted: () => {
          if (options.pauseQueue && wasActive) {
            this.queueManager.requestStop(id);
            this.queueManager.pause(id, 'stopped');
          }
          this.clearExternalSettleTimer(managed);
          managed.turnSeq = (managed.turnSeq ?? 0) + 1;
          managed.streaming = false;
          managed.lastEngineEventAt = undefined;
          managed.externalStreaming = false;
          managed.externalSource = undefined;
          managed.lastExternalEventAt = undefined;
          this.cancelPendingInteractions(managed);
          this.finalizeSteps(managed, 'failed');
          this.emitActivity(managed, { sessionId: id, status: 'idle' });
          this.emitSessionUpsert(managed);
        },
      },
      { force: options.force },
    );

    // If an isolated worker process was force-killed, drop its dead binding so
    // the next prompt cleanly attaches a fresh session process.
    if (result.status === 'forced' && managed.engineSession === engineSession) {
      managed.unsubscribe();
      managed.unsubscribe = () => {};
      managed.engineSession = undefined;
      try {
        await engineSession?.close();
      } catch {
        // Worker process was already killed.
      }
    }
    return result;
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
      return { ok: true, mode: task.stoppable ?? 'kill', status: task.status };
    }

    const dropTask = () => {
      const remaining = (managed.backgroundTasks ?? []).filter(
        (t) => t.id !== task.id && t.status === 'running',
      );
      managed.backgroundTasks = remaining.length > 0 ? remaining : undefined;
      managed.activeSubagents =
        remaining.length > 0 ? remaining.length : undefined;
      managed.backgroundActive = remaining.length > 0 ? true : undefined;
      this.emitSessionUpsert(managed);
    };

    const nativeResult = await this.enginesService.stopBackgroundTask?.(
      managed.record.engineRef.engine,
      managed.record.engineRef.sessionId,
      taskId,
      { force: dto.force, cwd: managed.record.cwd },
    );
    if (nativeResult) {
      if (nativeResult.ok && nativeResult.status !== 'running') {
        dropTask();
      }
      return nativeResult;
    }

    if (task.childSessionId) {
      const child = this.sessions.get(task.childSessionId);
      if (child?.engineSession) {
        await this.abortSession(task.childSessionId);
        dropTask();
        return {
          ok: true,
          mode: 'abort',
          status: 'killed',
          message: 'Subagent aborted.',
        };
      }
    }

    return {
      ok: false,
      mode: task.stoppable ?? 'kill',
      status: 'running',
      message: 'This engine does not expose a native stop handle for this task.',
    };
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

  private streamDeps(): StreamHandlerDeps {
    return (this.cachedStreamDeps ??= {
      enginesService: this.enginesService,
      sessions: this.sessions,
      globalEvents$: this.globalEvents$,
      emitActivity: (m, activity) => this.emitActivity(m, activity),
      emitUsage: (m) => this.emitUsage(m),
      emitSessionUpsert: (m) => this.emitSessionUpsert(m),
      scheduleExternalSettle: (m) => this.scheduleExternalSettle(m),
    });
  }

  private handleEngineInteraction(
    request: EngineInteractionRequest,
  ): Promise<ResolveInteractionRequest> {
    return handleSessionEngineInteraction(this.streamDeps(), request);
  }

  private findHotSessionByEngineSessionId(
    engineSessionId: string | undefined,
  ): HotSession | undefined {
    return findHotSessionByEngId(this.sessions, engineSessionId);
  }

  private cancelPendingInteractions(managed: HotSession): void {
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

  private finalizeSteps(
    managed: HotSession,
    finalStatus: TraceStepStatus,
  ): void {
    const delta = finalizeRunningSteps(managed.messages, finalStatus);
    if (delta) {
      managed.events$.next({ type: 'session/message-delta', data: delta });
    }
  }

  async deleteSession(id: string): Promise<void> {
    const rootManaged = this.sessions.get(id);
    const rootStored = rootManaged?.record ?? (await this.store.read(id));
    if (!rootStored) {
      throw new NotFoundError(`Session not found: ${id}`);
    }

    const recordsById = new Map<string, MorseSessionRecord>();
    for (const record of await readSessionRecords(this.store)) {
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
    await this.deleteSessions(bfsOrder.reverse(), recordsById);
  }

  async deleteProject(
    cwd: string,
  ): Promise<{ deletedCount: number; deletedIds: string[] }> {
    const targetKey = canonicalCwdKey(cwd);
    const matching = (await readSessionRecords(this.store)).filter(
      (record) => canonicalCwdKey(record.cwd) === targetKey,
    );
    const recordsById = new Map(
      matching.map((record) => [record.id, record] as const),
    );
    const deletedIds = matching.map((record) => record.id);

    await this.deleteSessions(deletedIds, recordsById);
    return { deletedCount: deletedIds.length, deletedIds };
  }

  /**
   * Deletes a batch of sessions: engine-side deletion per segment, then one
   * tombstone write and one record removal for the whole batch, then per-session
   * attachment/queue cleanup and `session/deleted` events.
   */
  private async deleteSessions(
    ids: readonly string[],
    recordsById: ReadonlyMap<string, MorseSessionRecord>,
  ): Promise<void> {
    const tombstones: string[] = [];
    const removed: string[] = [];

    for (const id of ids) {
      const managed = this.sessions.get(id);
      const stored =
        managed?.record ?? recordsById.get(id) ?? (await this.store.read(id));
      if (!stored) continue;

      if (managed) {
        await this.closeHotSession(id);
      }

      for (const seg of recordSegments(stored)) {
        try {
          const engine = await this.enginesService.getOrStartEngine(seg.engine);
          await engine.deleteSession?.(seg.sessionId);
        } catch {
          // Best-effort engine delete; always remove from the Morse index.
        }
        tombstones.push(
          deriveSessionId({ engine: seg.engine, sessionId: seg.sessionId }),
        );
      }
      tombstones.push(id);
      removed.push(id);
    }

    if (this.store.markDeletedMany) {
      await this.store.markDeletedMany(tombstones);
    } else {
      for (const id of tombstones) {
        await this.store.markDeleted(id);
      }
    }

    if (this.store.removeMany) {
      await this.store.removeMany(removed);
    } else {
      for (const id of removed) {
        await this.store.remove(id);
      }
    }

    for (const id of removed) {
      await this.attachments.remove(id);
      this.queueManager.forget(id);
      this.globalEvents$.next({
        type: 'session/deleted',
        data: { id },
      });
    }
  }

  subscribeGlobalEvents(
    listener: (event: RuntimeEvent) => void,
  ): () => void {
    return this.globalEvents$.subscribe(listener);
  }

  /**
   * Subscribes an interceptor to live engine tool-call and tool-update events
   * (e.g. background task sync, or future git/file-explorer refresh hooks).
   */
  subscribeToolEvents(
    listener: (event: ToolTraceEvent) => void,
  ): () => void {
    return this.toolEvents$.subscribe(listener);
  }

  hasHotSession(id: string): boolean {
    return this.sessions.has(id);
  }

  get hotSessionCount(): number {
    return this.sessions.size;
  }

  /**
   * Sessions that must not be dropped by parking or by a guarded shutdown, in
   * one pass over the hot map. Memory-only: no disk reads, no engine calls, and
   * the queued count comes from `peekRaw` so the census never allocates queue
   * copies.
   */
  listActiveTurns(): SessionTurn[] {
    const turns: SessionTurn[] = [];
    for (const managed of this.sessions.values()) {
      const queued = this.queueManager.peekRaw(managed.record.id)?.queue.length ?? 0;
      const { phase } = managed.turn;
      const reported: SessionTurn['phase'] =
        phase !== 'idle'
          ? phase
          : managed.externalStreaming
            ? 'external'
            : managed.streaming
              ? 'running'
              : managed.backgroundActive
                ? 'background'
                : 'queued';
      if (reported === 'queued' && queued === 0) {
        continue;
      }
      turns.push({
        id: managed.record.id,
        title: managed.record.title,
        engine: managed.record.engineRef.engine,
        cwd: managed.record.cwd,
        phase: reported,
        queued,
      });
    }
    return turns;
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
    if (!managed.bgWatchUnsubscribe) {
      managed.bgWatchUnsubscribe = this.enginesService.watchBackgroundTasks?.(
        managed.record.engineRef.engine,
        managed.record.engineRef.sessionId,
        () => {
          void this.syncHotSessionBackgroundTasks(managed);
        },
      );
    }
    if (!managed.diskWatchTimer) {
      managed.diskWatchTimer = setInterval(() => {
        if (this.shuttingDown) {
          return;
        }
        if (!managed.streaming || isSilentStreamingTurn(managed)) {
          void this.syncHotSessionFromDisk(managed);
        }
      }, 1500);
    }
    void this.syncHotSessionBackgroundTasks(managed);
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
      if (managed.diskWatchRefCount === 0) {
        if (managed.diskWatchTimer) {
          clearInterval(managed.diskWatchTimer);
          managed.diskWatchTimer = undefined;
        }
        managed.bgWatchUnsubscribe?.();
        managed.bgWatchUnsubscribe = undefined;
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
        this.finalizeSteps(managed, 'failed');
      }
      if (managed.diskWatchTimer) {
        clearInterval(managed.diskWatchTimer);
        managed.diskWatchTimer = undefined;
      }
    }
    this.workspaceChanges.dispose();
    this.toolEvents$.complete();
    this.globalEvents$.complete();
    await Promise.all(
      [...this.sessions.keys()].map((id) => this.closeHotSession(id)),
    );
    await this.queueManager.flush();
  }

  private emitSessionUpsert(managed: HotSession): void {
    this.globalEvents$.next({
      type: 'session/upsert',
      data: this.toSummary(managed.record, managed),
    });
  }

  private reconcilerDeps(): ReconcilerDeps {
    return (this.cachedReconcilerDeps ??= {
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
        this.initializeMultiSegmentPrefix(m),
      applyReplayEvent: (m, ev) =>
        this.applyReplayEvent(m, ev),
      syncRecordMessageCounts: (m) =>
        this.syncRecordMessageCounts(m),
      emitActivity: (m, activity) =>
        this.emitActivity(m, activity),
      emitUsage: (m) => this.emitUsage(m),
      emitSessionUpsert: (m) => this.emitSessionUpsert(m),
    });
  }

  private async runReconcileAll(): Promise<ReconcileSessionsResponse> {
    return runReconcileAllSessions(this.reconcilerDeps());
  }

  private async ensureHotSession(id: string): Promise<HotSession> {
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
    managed: HotSession,
    options?: { onlyAppends?: boolean },
  ): Promise<void> {
    return refreshHotFromDisk(this.reconcilerDeps(), managed, options);
  }

  private async syncHotSessionFromDisk(
    managed: HotSession,
    options?: SyncHotSessionOptions,
  ): Promise<boolean> {
    return syncHotFromDisk(this.reconcilerDeps(), managed, options);
  }

  private async syncHotSessionBackgroundTasks(
    managed: HotSession,
  ): Promise<boolean> {
    return syncHotBgTasks(this.reconcilerDeps(), managed);
  }

  private async resumeColdSession(
    record: MorseSessionRecord,
  ): Promise<HotSession> {
    return resumeColdFromStore(
      this.reconcilerDeps(),
      record,
    ) as Promise<HotSession>;
  }

  private segmentDeps(): SegmentDeps {
    return (this.cachedSegmentDeps ??= {
      enginesService: this.enginesService,
      store: this.store,
      defaultCwd: this.defaultCwd,
      applyReplayEvent: (target, ev) => this.applyReplayEvent(target, ev),
    });
  }

  private initializeMultiSegmentPrefix(managed: HotSession): void {
    initMultiSegmentPrefix(managed);
  }

  private activeSegmentIndex(managed: HotSession): number {
    return computeActiveSegmentIndex(managed.record);
  }

  private syncRecordMessageCounts(managed: HotSession): void {
    syncManagedRecordCounts(managed);
  }

  private async readArchivedSegmentMessages(
    record: MorseSessionRecord,
    segIdx: number,
  ): Promise<SessionMessage[]> {
    return readArchivedSegMessages(this.segmentDeps(), record, segIdx);
  }

  private async loadPreviousSegment(managed: HotSession): Promise<number> {
    return loadPrevArchivedSegment(this.segmentDeps(), managed);
  }

  private async loadAllRemainingSegments(
    managed: HotSession,
  ): Promise<void> {
    return loadAllArchivedSegments(this.segmentDeps(), managed);
  }

  private async ensureSegmentsLoadedForPage(
    managed: HotSession,
    options?: { limit?: number; before?: number; beforeId?: string },
  ): Promise<void> {
    return ensureSegmentsLoadedForPage(this.segmentDeps(), managed, options);
  }

  private sliceManagedMessages(
    managed: HotSession,
    options?: { limit?: number; before?: number; beforeId?: string },
  ): SessionMessagesPage {
    return sliceVirtualMessages(managed, options);
  }

  private async ensureLiveEngineSession(
    managed: HotSession,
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
  ): HotSession {
    const clonedSegments = record.segments?.map((seg) => ({
      ...seg,
      ...(seg.handoff ? { handoff: { ...seg.handoff } } : {}),
    }));
    const managed = new HotSession({
      record: {
        ...record,
        engineRef: { ...record.engineRef },
        ...(clonedSegments ? { segments: clonedSegments } : {}),
      },
      engineSession,
    });
    managed.currentModelId = engineSession?.currentModelId;
    managed.currentModeId = engineSession?.currentModeId;
    managed.currentThinkingLevel = engineSession?.currentThinkingLevel;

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
          (managed.streaming && !isSilentStreamingTurn(managed)) ||
          managed.diskWatchTimer ||
          managed.diskSyncInFlight
        ) {
          continue;
        }
        const recentlyActive =
          nowMs - managed.record.updatedAt <
          SessionsRuntime.BACKGROUND_RECENT_WINDOW_MS;
        if (
          managed.streaming ||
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

  private clearExternalSettleTimer(managed: HotSession): void {
    if (managed.externalSettleTimer) {
      clearTimeout(managed.externalSettleTimer);
      managed.externalSettleTimer = undefined;
    }
  }

  private scheduleExternalSettle(managed: HotSession): void {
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

  private async settleExternalAcpTurn(managed: HotSession): Promise<void> {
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
    this.finalizeSteps(managed, 'completed');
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
    managed.bgWatchUnsubscribe?.();
    managed.bgWatchUnsubscribe = undefined;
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
    managed?: HotSession,
  ): SessionSummary {
    return toSessionSummary(record, managed);
  }

  private computeUsage(managed: HotSession): SessionUsage {
    return computeSessionUsage(managed);
  }

  private emitUsage(managed: HotSession): void {
    managed.events$.next({
      type: 'session/usage',
      data: this.computeUsage(managed),
    });
  }

  private recordTurnSpeed(managed: HotSession): void {
    recordSessionTurnSpeed(managed);
  }

  private toDetail(
    managed: HotSession,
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

  private async completeTurn(managed: HotSession): Promise<void> {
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
    managed: HotSession,
    error: unknown,
    fallbackMessage: string,
    shouldFinalizeSteps: boolean,
  ): void {
    const id = managed.record.id;
    managed.activeAssistantMessageId = undefined;
    managed.streaming = false;
    managed.lastEngineEventAt = undefined;
    if (shouldFinalizeSteps) {
      this.finalizeSteps(managed, 'failed');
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

  private requireHotSession(id: string): HotSession {
    const managed = this.sessions.get(id);
    if (!managed) {
      throw new NotFoundError(`Session not found: ${id}`);
    }
    return managed;
  }

  private emitActivity(
    managed: HotSession,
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

  private applyReplayEvent(managed: HotSession, event: EngineEvent): void {
    applySessionReplayEvent(managed, event);
  }

  private handleEngineEvent(managed: HotSession, event: EngineEvent): void {
    handleSessionEngineEvent(
      {
        enginesService: this.enginesService,
        emitActivity: (m, activity) =>
          this.emitActivity(m, activity),
        emitUsage: (m) => this.emitUsage(m),
        emitSessionUpsert: (m) =>
          this.emitSessionUpsert(m),
        scheduleExternalSettle: (m) =>
          this.scheduleExternalSettle(m),
        onToolEvent: (toolEvent) => {
          this.toolEvents$.next(toolEvent);
        },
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
