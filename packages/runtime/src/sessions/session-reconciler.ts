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
  SessionMessage,
  SessionUsage,
} from '@morse/protocol';
import type { EnginesRuntime } from '../engines/engines-runtime.js';
import type { EventChannel, RuntimeEvent, RuntimeLogger } from '../errors.js';
import type { SessionAttachmentStore } from './session-attachment-store.js';
import {
  applyDiskHistorySnapshot,
  hasActiveSegmentChanged,
} from './session-disk-sync.js';
import { registerSegmentContinuation } from './session-engine-switch.js';
import {
  compactMessageForWire,
  deriveExternalActivity,
} from './session-event-parser.js';
import { decorateSegmentMessages } from './session-handoff.js';
import { computeActiveSegmentIndex } from './session-projection.js';
import type { SessionQueueManager } from './session-queue-manager.js';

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
): Promise<void> {
  if (managed.streaming) {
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
  if (nextActiveMessages.length === 0) {
    managed.externalStreaming = Boolean(local.streaming);
    return;
  }
  managed.externalStreaming = Boolean(local.streaming);
  if (
    !hasActiveSegmentChanged(
      managed.messages,
      managed.activeSegmentStartIndex,
      nextActiveMessages,
    )
  ) {
    return;
  }

  applyDiskHistorySnapshot(managed, local, nextActiveMessages);
  await deps.attachments.hydrate(managed.record.id, managed.messages);

  const prevCount = managed.record.messageCount;
  deps.syncRecordMessageCounts(managed);
  if (managed.record.messageCount !== prevCount) {
    await deps.store.write(managed.record);
  }
}

/**
 * Polls disk history for a watched hot session, emitting live activity,
 * message, usage, and turn/done events when external CLI activity changes.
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
): Promise<void> {
  if (
    managed.streaming ||
    managed.diskSyncInFlight ||
    deps.isShuttingDown()
  ) {
    return;
  }
  managed.diskSyncInFlight = true;
  try {
    const local = await deps.enginesService.readSessionHistory?.(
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

    const activeIdx = computeActiveSegmentIndex(managed.record);
    const nextActiveMessages = decorateSegmentMessages(
      local.messages,
      activeIdx,
      managed.record.engineRef.engine,
    );
    const activePrevLen =
      managed.messages.length - managed.activeSegmentStartIndex;
    const prevLast = activePrevLen > 0 ? managed.messages.at(-1) : undefined;
    const nextLast = nextActiveMessages.at(-1);
    const messagesChanged =
      nextActiveMessages.length > 0 &&
      hasActiveSegmentChanged(
        managed.messages,
        managed.activeSegmentStartIndex,
        nextActiveMessages,
      );

    if (!messagesChanged && prevExternal === nextExternal) {
      return;
    }

    if (nextExternal && !prevExternal) {
      managed.externalStreaming = true;
      deps.emitSessionUpsert(managed);
      deps.emitActivity(managed, deriveExternalActivity(id, nextLast));
    }

    if (messagesChanged) {
      const sameLastId =
        activePrevLen === nextActiveMessages.length &&
        prevLast?.id === nextLast?.id;
      applyDiskHistorySnapshot(managed, local, nextActiveMessages);
      await deps.attachments.hydrate(managed.record.id, managed.messages);
      managed.record.updatedAt = Date.now();
      deps.syncRecordMessageCounts(managed);
      await deps.store.write(managed.record);

      if (sameLastId && nextLast) {
        managed.events$.next({
          type: 'session/message',
          data: compactMessageForWire(nextLast),
        });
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
    }

    if (!nextExternal && prevExternal) {
      managed.externalStreaming = false;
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
