import {
  reconcileSessions,
  recordSegments,
  type EngineEvent,
  type EngineSession,
  type MorseSessionRecord,
  type SessionStore,
} from '@morse/core';
import { DEFAULT_ENGINE_IDENTITY_NORMALIZERS } from '@morse/engines';
import type {
  ReconcileEngineSummary,
  ReconcileSessionsResponse,
  SessionActivity,
  SessionBackgroundTask,
  SessionMessage,
  SessionUsage,
} from '@morse/protocol';
import type { EnginesRuntime } from '../engines/engines-runtime.js';
import type { EventChannel, RuntimeEvent, RuntimeLogger } from '../errors.js';
import type { SessionAttachmentStore } from './session-attachment-store.js';
import {
  applyDiskHistorySnapshot,
  diffActiveSegmentUpdate,
  hasBackgroundTasksChanged,
  hasDiskUsageChanged,
  mergeStoppedBackgroundTaskOverrides,
  type StoppedBackgroundTaskOverride,
} from './session-disk-sync.js';
import { registerSegmentContinuation } from './session-engine-switch.js';
import {
  compactMessageForWire,
  deriveExternalActivity,
} from './session-event-parser.js';
import { decorateSegmentMessages } from './session-handoff.js';
import { computeActiveSegmentIndex } from './session-projection.js';
import type { SessionQueueManager } from './session-queue-manager.js';
import {
  isAcpExternalActive,
  type ExternalStreamSource,
} from './session-stream-handler.js';

export interface ReconcileSessionState {
  record: MorseSessionRecord;
  engineSession?: EngineSession;
  messages: SessionMessage[];
  loadedFromSegment: number;
  activeSegmentStartIndex: number;
  segmentEstimatedCounts: number[];
  events$: EventChannel<RuntimeEvent>;
  streaming: boolean;
  externalStreaming?: boolean;
  externalSource?: ExternalStreamSource;
  lastExternalEventAt?: number;
  backgroundActive?: boolean;
  activeSubagents?: number;
  backgroundTasks?: SessionBackgroundTask[];
  stoppedBackgroundTasks?: Map<string, StoppedBackgroundTaskOverride>;
  diskSyncInFlight?: boolean;
  currentModelId?: string;
  currentModeId?: string;
  currentThinkingLevel?: string;
  usage?: Partial<SessionUsage>;
  activeAssistantMessageId?: string;
  activeUserMessageId?: string;
}

export interface ReconcilerDeps {
  enginesService: Pick<
    EnginesRuntime,
    | 'listEngines'
    | 'listEngineSessions'
    | 'getOrStartEngine'
    | 'readSessionHistory'
  >;
  store: Pick<
    SessionStore,
    'list' | 'read' | 'write' | 'remove' | 'tombstones' | 'continuations' | 'markContinuation'
  >;
  attachments: Pick<SessionAttachmentStore, 'hydrate'>;
  queueManager: Pick<SessionQueueManager, 'peekRaw' | 'drain'>;
  globalEvents$: EventChannel<RuntimeEvent>;
  logger: RuntimeLogger;
  defaultCwd: () => string;
  isShuttingDown: () => boolean;
  getRunningIds: () => Set<string>;
  attachHotSession: (
    record: MorseSessionRecord,
    engineSession: EngineSession | undefined,
  ) => ReconcileSessionState;
  initializeMultiSegmentPrefix: (managed: ReconcileSessionState) => void;
  applyReplayEvent: (
    managed: ReconcileSessionState,
    event: EngineEvent,
  ) => void;
  syncRecordMessageCounts: (managed: ReconcileSessionState) => void;
  emitActivity: (
    managed: ReconcileSessionState,
    activity: SessionActivity,
  ) => void;
  emitUsage: (managed: ReconcileSessionState) => void;
  emitSessionUpsert: (managed: ReconcileSessionState) => void;
}

/**
 * Reconciles session records across every available engine and emits a
 * `sessions/reconciled` global event.
 */
export async function runReconcileAllSessions(
  deps: Pick<
    ReconcilerDeps,
    'enginesService' | 'store' | 'globalEvents$' | 'logger' | 'getRunningIds'
  >,
): Promise<ReconcileSessionsResponse> {
  const discovered = await deps.enginesService.listEngines();
  const availableEngines = discovered.filter((e) => e.available);
  const runningIds = deps.getRunningIds();
  const results: ReconcileEngineSummary[] = [];

  // Backfill continuations registry for any existing multi-segment records so
  // sibling Morse processes and subsequent reconciles never duplicate them.
  for (const record of await deps.store.list()) {
    if (record.segments && record.segments.length > 1) {
      for (const seg of record.segments) {
        await registerSegmentContinuation(deps.store, seg, record.id);
      }
    }
  }

  const scans = await Promise.all(
    availableEngines.map(async (info) => {
      try {
        const reported = deps.enginesService.listEngineSessions
          ? await deps.enginesService.listEngineSessions(info.id)
          : await (
              await deps.enginesService.getOrStartEngine(info.id)
            ).listSessions();
        return { engineId: info.id, reported };
      } catch (error: unknown) {
        const message = error instanceof Error ? error.message : String(error);
        deps.logger.warn(`Reconcile failed for engine ${info.id}: ${message}`);
        return { engineId: info.id, error: message };
      }
    }),
  );

  const tombstones = await deps.store.tombstones();
  const continuations = await deps.store.continuations?.();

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
      store: deps.store as SessionStore,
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

  const totalSessions = (await deps.store.list()).length;
  const response: ReconcileSessionsResponse = {
    totalSessions,
    engines: results,
    reconciledAt: new Date().toISOString(),
  };
  deps.globalEvents$.next({
    type: 'sessions/reconciled',
    data: response,
  });
  return response;
}

/**
 * Refreshes a non-streaming hot session's active segment from local disk
 * history without emitting live sync events.
 */
export async function refreshHotSessionFromDisk(
  deps: Pick<
    ReconcilerDeps,
    'enginesService' | 'attachments' | 'store' | 'syncRecordMessageCounts'
  >,
  managed: ReconcileSessionState,
  options?: { onlyAppends?: boolean },
): Promise<void> {
  if (managed.streaming || isAcpExternalActive(managed)) {
    return;
  }
  const local = await deps.enginesService.readSessionHistory?.(
    managed.record.engineRef.engine,
    managed.record.engineRef.sessionId,
    { file: managed.record.engineRef.file, cwd: managed.record.cwd },
  );
  if (!local) {
    return;
  }
  const activeIdx = computeActiveSegmentIndex(managed.record);
  const nextActiveMessages = decorateSegmentMessages(
    local.messages,
    activeIdx,
    managed.record.engineRef.engine,
  );
  const mergedBg = mergeStoppedBackgroundTaskOverrides(
    local.backgroundTasks,
    managed.stoppedBackgroundTasks,
  );
  if (local.backgroundTasks && local.backgroundTasks.length > 0) {
    managed.backgroundActive = mergedBg.backgroundActive;
    managed.activeSubagents = mergedBg.activeSubagents;
    managed.backgroundTasks = mergedBg.backgroundTasks;
  } else {
    managed.backgroundActive = local.backgroundActive ? true : undefined;
    managed.activeSubagents =
      local.activeSubagents !== undefined && local.activeSubagents > 0
        ? local.activeSubagents
        : undefined;
    managed.backgroundTasks = undefined;
  }
  if (nextActiveMessages.length === 0) {
    managed.externalStreaming = Boolean(local.streaming);
    managed.externalSource = local.streaming ? 'disk' : undefined;
    return;
  }
  managed.externalStreaming = Boolean(local.streaming);
  managed.externalSource = local.streaming ? 'disk' : undefined;
  const diff = diffActiveSegmentUpdate(
    managed.messages,
    managed.activeSegmentStartIndex,
    nextActiveMessages,
  );
  if (diff.kind === 'none') {
    if (local.usage) {
      managed.usage = { ...(managed.usage ?? {}), ...local.usage };
    }
    return;
  }
  if (options?.onlyAppends && diff.kind !== 'append') {
    return;
  }

  applyDiskHistorySnapshot(managed, local, nextActiveMessages);
  await deps.attachments.hydrate(managed.record.id, managed.messages);

  if (options?.onlyAppends && diff.kind === 'append') {
    for (const appended of diff.messages) {
      managed.events$.next({
        type: 'session/message',
        data: compactMessageForWire(appended),
      });
    }
  }

  const prevCount = managed.record.messageCount;
  deps.syncRecordMessageCounts(managed);
  if (managed.record.messageCount !== prevCount) {
    await deps.store.write(managed.record);
  }
}

export interface SyncHotSessionOptions {
  /**
   * When true, reconciles against disk even if the session was previously
   * receiving unsolicited ACP events (used when the ACP quiescence timer fires).
   */
  allowDuringAcpSettle?: boolean;
}

/**
 * Polls disk history for a watched hot session, emitting live activity,
 * message, usage, and turn/done events when external CLI activity changes.
 *
 * Returns `true` when local disk history was read, or `false` when unavailable
 * or skipped.
 */
export async function syncHotSessionFromDisk(
  deps: Pick<
    ReconcilerDeps,
    | 'enginesService'
    | 'attachments'
    | 'store'
    | 'queueManager'
    | 'globalEvents$'
    | 'isShuttingDown'
    | 'syncRecordMessageCounts'
    | 'emitActivity'
    | 'emitUsage'
    | 'emitSessionUpsert'
  >,
  managed: ReconcileSessionState,
  options?: SyncHotSessionOptions,
): Promise<boolean> {
  if (
    managed.streaming ||
    managed.diskSyncInFlight ||
    deps.isShuttingDown()
  ) {
    return false;
  }
  if (!options?.allowDuringAcpSettle && isAcpExternalActive(managed)) {
    return false;
  }
  managed.diskSyncInFlight = true;
  try {
    const local = await deps.enginesService.readSessionHistory?.(
      managed.record.engineRef.engine,
      managed.record.engineRef.sessionId,
      { file: managed.record.engineRef.file, cwd: managed.record.cwd },
    );
    if (!local) {
      return false;
    }

    const id = managed.record.id;
    const prevExternal = Boolean(managed.externalStreaming);
    const nextExternal = Boolean(local.streaming);
    const hasDiskTasks = Boolean(
      local.backgroundTasks && local.backgroundTasks.length > 0,
    );
    const mergedBg = mergeStoppedBackgroundTaskOverrides(
      local.backgroundTasks,
      managed.stoppedBackgroundTasks,
    );
    const prevBackground = Boolean(managed.backgroundActive);
    const nextBackground = hasDiskTasks
      ? Boolean(mergedBg.backgroundActive)
      : Boolean(local.backgroundActive);
    const prevSubagents = managed.activeSubagents;
    const nextSubagents = hasDiskTasks
      ? mergedBg.activeSubagents
      : local.activeSubagents !== undefined && local.activeSubagents > 0
        ? local.activeSubagents
        : undefined;
    const nextTasks = hasDiskTasks ? mergedBg.backgroundTasks : undefined;

    const activeIdx = computeActiveSegmentIndex(managed.record);
    const nextActiveMessages = decorateSegmentMessages(
      local.messages,
      activeIdx,
      managed.record.engineRef.engine,
    );
    const nextLast = nextActiveMessages.at(-1);
    const diff =
      nextActiveMessages.length > 0
        ? diffActiveSegmentUpdate(
            managed.messages,
            managed.activeSegmentStartIndex,
            nextActiveMessages,
          )
        : ({ kind: 'none' } as const);
    const messagesChanged = diff.kind !== 'none';
    const backgroundChanged =
      prevBackground !== nextBackground ||
      prevSubagents !== nextSubagents ||
      hasBackgroundTasksChanged(managed.backgroundTasks, nextTasks);
    const usageChanged = hasDiskUsageChanged(managed.usage, local.usage);

    if (
      !messagesChanged &&
      prevExternal === nextExternal &&
      !backgroundChanged &&
      !usageChanged
    ) {
      if (nextExternal && options?.allowDuringAcpSettle) {
        managed.externalSource = 'disk';
      }
      return true;
    }

    managed.backgroundActive = nextBackground ? true : undefined;
    managed.activeSubagents = nextSubagents;
    managed.backgroundTasks = nextTasks;

    if (nextExternal && !prevExternal) {
      managed.externalStreaming = true;
      managed.externalSource = 'disk';
      deps.emitSessionUpsert(managed);
      deps.emitActivity(managed, deriveExternalActivity(id, nextLast));
    } else if (nextExternal && prevExternal && options?.allowDuringAcpSettle) {
      managed.externalSource = 'disk';
    }

    if (messagesChanged) {
      applyDiskHistorySnapshot(managed, local, nextActiveMessages);
      await deps.attachments.hydrate(managed.record.id, managed.messages);
      managed.record.updatedAt = Date.now();
      deps.syncRecordMessageCounts(managed);
      await deps.store.write(managed.record);

      if (diff.kind === 'update_last') {
        managed.events$.next({
          type: 'session/message',
          data: compactMessageForWire(diff.message),
        });
      } else if (diff.kind === 'append') {
        for (const appended of diff.messages) {
          managed.events$.next({
            type: 'session/message',
            data: compactMessageForWire(appended),
          });
        }
      } else {
        managed.events$.next({
          type: 'session/sync',
          data: { sessionId: id },
        });
      }
      deps.emitUsage(managed);
      if (nextExternal) {
        deps.emitActivity(managed, deriveExternalActivity(id, nextLast));
      }
      deps.emitSessionUpsert(managed);

      // If an entire autonomous wake turn completed between two polls (never
      // observed as streaming=true), emit turn/done only when real assistant
      // output arrived — never for silent system/delivery-mirror notices.
      if (
        !prevExternal &&
        !nextExternal &&
        diff.kind === 'append' &&
        diff.messages.some((m) => m.role === 'assistant')
      ) {
        managed.events$.next({
          type: 'turn/done',
          data: { sessionId: id },
        });
        deps.globalEvents$.next({
          type: 'turn/done',
          data: { sessionId: id },
        });
        if (!deps.queueManager.peekRaw(id)?.paused) {
          void deps.queueManager.drain(id);
        }
      }
    } else {
      if (usageChanged && local.usage) {
        managed.usage = { ...(managed.usage ?? {}), ...local.usage };
        deps.emitUsage(managed);
      }
      if (backgroundChanged) {
        deps.emitSessionUpsert(managed);
      }
    }

    if (!nextExternal && prevExternal) {
      managed.externalStreaming = false;
      managed.externalSource = undefined;
      managed.lastExternalEventAt = undefined;
      deps.emitActivity(managed, { sessionId: id, status: 'idle' });
      deps.emitSessionUpsert(managed);
      managed.events$.next({
        type: 'turn/done',
        data: { sessionId: id },
      });
      deps.globalEvents$.next({
        type: 'turn/done',
        data: { sessionId: id },
      });
      if (!deps.queueManager.peekRaw(id)?.paused) {
        void deps.queueManager.drain(id);
      }
    }

    return true;
  } finally {
    managed.diskSyncInFlight = false;
  }
}

/**
 * Hydrates a cold session record into a hot managed session, preferring local
 * disk history before falling back to live engine replay.
 */
export async function resumeColdSession(
  deps: Pick<
    ReconcilerDeps,
    | 'enginesService'
    | 'attachments'
    | 'store'
    | 'defaultCwd'
    | 'attachHotSession'
    | 'initializeMultiSegmentPrefix'
    | 'applyReplayEvent'
    | 'syncRecordMessageCounts'
  >,
  record: MorseSessionRecord,
): Promise<ReconcileSessionState> {
  const segments = recordSegments(record);
  const activeIdx = segments.length - 1;
  const activeSeg = segments[activeIdx]!;

  // Fast path: ask the engine adapter for persisted history without starting
  // an ACP process or replaying over stdio.
  const local = await deps.enginesService.readSessionHistory?.(
    activeSeg.engine,
    activeSeg.sessionId,
    { file: activeSeg.file, cwd: record.cwd },
  );
  if (local) {
    const managed = deps.attachHotSession(record, undefined);
    deps.initializeMultiSegmentPrefix(managed);
    const decorated = decorateSegmentMessages(
      local.messages,
      activeIdx,
      activeSeg.engine,
    );
    managed.messages.push(...decorated);
    await deps.attachments.hydrate(managed.record.id, managed.messages);
    managed.currentModelId = local.currentModelId ?? activeSeg.modelId;
    managed.currentModeId = local.currentModeId;
    managed.currentThinkingLevel = local.currentThinkingLevel;
    managed.usage = local.usage;
    managed.externalStreaming = Boolean(local.streaming);
    managed.externalSource = local.streaming ? 'disk' : undefined;
    managed.backgroundActive = local.backgroundActive ? true : undefined;
    managed.activeSubagents =
      local.activeSubagents !== undefined && local.activeSubagents > 0
        ? local.activeSubagents
        : undefined;
    managed.backgroundTasks =
      local.backgroundTasks && local.backgroundTasks.length > 0
        ? local.backgroundTasks.map((t) => ({ ...t }))
        : undefined;
    return managed;
  }

  const engine = await deps.enginesService.getOrStartEngine(activeSeg.engine);
  const engineSession = await engine.loadSession(
    activeSeg.sessionId,
    record.cwd || deps.defaultCwd(),
  );

  const managed = deps.attachHotSession(record, engineSession);
  deps.initializeMultiSegmentPrefix(managed);
  for (const replayEvent of engineSession.replayEvents) {
    deps.applyReplayEvent(managed, replayEvent);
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
  await deps.attachments.hydrate(managed.record.id, managed.messages);
  managed.activeAssistantMessageId = undefined;
  managed.activeUserMessageId = undefined;

  const prevCount = managed.record.messageCount;
  deps.syncRecordMessageCounts(managed);
  if (managed.messages.length > 0 && managed.record.messageCount !== prevCount) {
    await deps.store.write(managed.record);
  }

  return managed;
}
