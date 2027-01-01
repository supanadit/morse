import {
  reconcileSessions,
  readSessionRecords,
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
} from '@morse/protocol';
import type { EnginesRuntime } from '../engines/engines-runtime.js';
import type { EventChannel, RuntimeEvent, RuntimeLogger } from '../errors.js';
import type { HotSession } from './hot-session.js';
import type { SessionAttachmentStore } from './session-attachment-store.js';
import {
  applyDiskHistorySnapshot,
  diffActiveSegmentUpdate,
  filterActiveBackgroundTasks,
  hasBackgroundTasksChanged,
  hasDiskUsageChanged,
} from './session-disk-sync.js';
import { registerSegmentContinuation } from './session-engine-switch.js';
import {
  compactMessageForWire,
  deriveExternalActivity,
} from './session-event-parser.js';
import { decorateSegmentMessages } from './session-handoff.js';
import {
  computeActiveSegmentIndex,
  toSessionSummary,
} from './session-projection.js';
import type { SessionQueueManager } from './session-queue-manager.js';
import {
  isAcpExternalActive,
  isSilentStreamingTurn,
} from './session-stream-handler.js';

export interface ReconcilerDeps {
  enginesService: Pick<
    EnginesRuntime,
    | 'listEngines'
    | 'listEngineSessions'
    | 'getOrStartEngine'
    | 'readSessionHistory'
    | 'listBackgroundTasks'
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
  ) => HotSession;
  initializeMultiSegmentPrefix: (managed: HotSession) => void;
  applyReplayEvent: (
    managed: HotSession,
    event: EngineEvent,
  ) => void;
  syncRecordMessageCounts: (managed: HotSession) => void;
  emitActivity: (
    managed: HotSession,
    activity: SessionActivity,
  ) => void;
  emitUsage: (managed: HotSession) => void;
  emitSessionUpsert: (managed: HotSession) => void;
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
  const discovered = await deps.enginesService.listEngines(true);
  const availableEngines = discovered.filter((e) => e.available);
  const runningIds = deps.getRunningIds();
  const results: ReconcileEngineSummary[] = [];

  // Backfill continuations registry for any existing multi-segment records so
  // sibling Morse processes and subsequent reconciles never duplicate them.
  for (const record of await readSessionRecords(deps.store)) {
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

  const totalSessions = (await readSessionRecords(deps.store)).length;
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
 * Ensures newly discovered child subagent sessions exist in `store` and emits
 * `session/upsert` so the sidebar nests them immediately under the parent and
 * clicking "Open →" loads them without requiring a manual reconcile.
 */
async function materializeSubagentRecords(
  deps: {
    store?: Pick<SessionStore, 'read' | 'write'>;
    globalEvents$?: EventChannel<RuntimeEvent>;
  },
  parent: HotSession,
  tasks: readonly SessionBackgroundTask[] | undefined,
  forceEmitAll: boolean,
): Promise<void> {
  if (!tasks || tasks.length === 0 || !deps.store) {
    return;
  }
  const nowMs = Date.now();
  for (const task of tasks) {
    if (task.kind !== 'subagent' || !task.childSessionId || !task.engineTaskId) {
      continue;
    }
    const existing = await deps.store.read(task.childSessionId);
    const createdAtMs = task.startedAt ? Date.parse(task.startedAt) : nowMs;
    const updatedAtMs = task.completedAt ? Date.parse(task.completedAt) : nowMs;
    let record: MorseSessionRecord;
    let wrote = false;
    if (!existing) {
      record = {
        version: 2,
        id: task.childSessionId,
        title: task.title || 'Subagent',
        cwd: parent.record.cwd,
        engineRef: {
          engine: parent.record.engineRef.engine,
          sessionId: task.engineTaskId,
        },
        parentId: parent.record.id,
        subagent: true,
        origin: 'subagent',
        messageCount: 0,
        createdAt: Number.isFinite(createdAtMs) ? createdAtMs : nowMs,
        updatedAt: Number.isFinite(updatedAtMs) ? updatedAtMs : nowMs,
      };
      await deps.store.write(record);
      wrote = true;
    } else {
      const nextTitle =
        task.title &&
        (!existing.title ||
          existing.title === 'Untitled session' ||
          existing.title === 'Subagent')
          ? task.title
          : existing.title;
      const needsUpdate =
        existing.parentId !== parent.record.id ||
        existing.subagent !== true ||
        nextTitle !== existing.title;
      if (needsUpdate) {
        record = {
          ...existing,
          title: nextTitle,
          parentId: parent.record.id,
          subagent: true,
          origin: existing.origin ?? 'subagent',
          updatedAt: Math.max(
            existing.updatedAt,
            Number.isFinite(updatedAtMs) ? updatedAtMs : nowMs,
          ),
        };
        await deps.store.write(record);
        wrote = true;
      } else {
        record = existing;
      }
    }
    if ((wrote || forceEmitAll) && deps.globalEvents$) {
      deps.globalEvents$.next({
        type: 'session/upsert',
        data: {
          ...toSessionSummary(record),
          streaming: task.status === 'running',
        },
      });
    }
  }
}

/**
 * Queries the engine's own real-time background-task/process API independently
 * of transcript caching or streaming state. When the engine returns an array,
 * it is the sole authoritative owner of `managed.backgroundTasks`.
 *
 * Returns `true` if the engine provided an authoritative live list.
 */
export async function syncHotSessionBackgroundTasks(
  deps: Pick<ReconcilerDeps, 'enginesService' | 'emitSessionUpsert' | 'isShuttingDown'> &
    Partial<Pick<ReconcilerDeps, 'store' | 'globalEvents$'>>,
  managed: HotSession,
): Promise<boolean> {
  if (deps.isShuttingDown() || !deps.enginesService.listBackgroundTasks) {
    return false;
  }
  if (managed.bgSyncInFlight) {
    managed.bgSyncDirty = true;
    return true;
  }
  managed.bgSyncInFlight = true;
  let authoritative = false;
  try {
    do {
      managed.bgSyncDirty = false;
      const live = await deps.enginesService.listBackgroundTasks(
        managed.record.engineRef.engine,
        managed.record.engineRef.sessionId,
        { file: managed.record.engineRef.file, cwd: managed.record.cwd },
      );
      if (live === undefined) {
        return false;
      }
      authoritative = true;
      const activeBg = filterActiveBackgroundTasks(live);
      const prevBackground = Boolean(managed.backgroundActive);
      const nextBackground = Boolean(activeBg.backgroundActive);
      const prevSubagents = managed.activeSubagents;
      const nextSubagents = activeBg.activeSubagents;
      const nextTasks = activeBg.backgroundTasks;
      const changed =
        prevBackground !== nextBackground ||
        prevSubagents !== nextSubagents ||
        hasBackgroundTasksChanged(managed.backgroundTasks, nextTasks);
      if (changed) {
        managed.backgroundActive = nextBackground ? true : undefined;
        managed.activeSubagents = nextSubagents;
        managed.backgroundTasks = nextTasks;
        deps.emitSessionUpsert(managed);
      }
      await materializeSubagentRecords(deps, managed, nextTasks, changed);
    } while (managed.bgSyncDirty && !deps.isShuttingDown());
  } finally {
    managed.bgSyncInFlight = false;
  }
  return authoritative;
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
  managed: HotSession,
  options?: { onlyAppends?: boolean },
): Promise<void> {
  if (
    managed.streaming ||
    managed.turn.isAborting ||
    isAcpExternalActive(managed)
  ) {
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
  if (local === managed.lastDiskSnapshot) {
    return;
  }
  managed.lastDiskSnapshot = local;

  try {
    const activeIdx = computeActiveSegmentIndex(managed.record);
    const nextActiveMessages = decorateSegmentMessages(
      local.messages,
      activeIdx,
      managed.record.engineRef.engine,
    );
    const suppressedByStop = managed.turn.shouldSuppressDiskStreaming(
      nextActiveMessages,
      Boolean(local.streaming),
    );
    if (local.backgroundTasks && local.backgroundTasks.length > 0) {
      const activeBg = filterActiveBackgroundTasks(local.backgroundTasks);
      managed.backgroundActive = activeBg.backgroundActive;
      managed.activeSubagents = activeBg.activeSubagents;
      managed.backgroundTasks = activeBg.backgroundTasks;
    } else {
      managed.backgroundActive = local.backgroundActive ? true : undefined;
      managed.activeSubagents =
        local.activeSubagents !== undefined && local.activeSubagents > 0
          ? local.activeSubagents
          : undefined;
      managed.backgroundTasks = undefined;
    }
    if (suppressedByStop) {
      managed.externalStreaming = false;
      managed.externalSource = undefined;
      return;
    }
    const diskStreaming = diskMayOwnTurn(managed) && Boolean(local.streaming);
    if (nextActiveMessages.length === 0) {
      managed.externalStreaming = diskStreaming;
      managed.externalSource = diskStreaming ? 'disk' : undefined;
      return;
    }
    managed.externalStreaming = diskStreaming;
    managed.externalSource = diskStreaming ? 'disk' : undefined;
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
  } catch (error) {
    // A failed apply must not mark this snapshot as reconciled, or the
    // session would never retry until the transcript file changes again.
    managed.lastDiskSnapshot = undefined;
    throw error;
  }
}

/**
 * True when a disk snapshot is allowed to raise an external turn for this
 * session. A live {@link EngineSession} binding owns the turn lifecycle through
 * `HotSession.turn`, so its word is final: a transcript can be arbitrarily
 * stale and must never resurrect a settled turn.
 */
function diskMayOwnTurn(managed: Pick<HotSession, 'engineSession'>): boolean {
  return managed.engineSession === undefined;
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
  managed: HotSession,
  options?: SyncHotSessionOptions,
): Promise<boolean> {
  const silentStreaming = managed.streaming && isSilentStreamingTurn(managed);
  if (
    (managed.streaming && !silentStreaming) ||
    managed.turn.isAborting ||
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
    if (local === managed.lastDiskSnapshot) {
      return true;
    }
    managed.lastDiskSnapshot = local;

    const liveAuthoritative = await syncHotSessionBackgroundTasks(deps, managed);
    const id = managed.record.id;
    const prevExternal = Boolean(managed.externalStreaming);
    const nextExternal = diskMayOwnTurn(managed) && Boolean(local.streaming);
    const hasDiskTasks = Boolean(
      local.backgroundTasks && local.backgroundTasks.length > 0,
    );
    const activeBg = filterActiveBackgroundTasks(local.backgroundTasks);
    const prevBackground = Boolean(managed.backgroundActive);
    const nextBackground = liveAuthoritative
      ? prevBackground
      : hasDiskTasks
        ? Boolean(activeBg.backgroundActive)
        : Boolean(local.backgroundActive);
    const prevSubagents = managed.activeSubagents;
    const nextSubagents = liveAuthoritative
      ? prevSubagents
      : hasDiskTasks
        ? activeBg.activeSubagents
        : local.activeSubagents !== undefined && local.activeSubagents > 0
          ? local.activeSubagents
          : undefined;
    const nextTasks = liveAuthoritative
      ? managed.backgroundTasks
      : hasDiskTasks
        ? activeBg.backgroundTasks
        : undefined;

    const activeIdx = computeActiveSegmentIndex(managed.record);
    const nextActiveMessages = decorateSegmentMessages(
      local.messages,
      activeIdx,
      managed.record.engineRef.engine,
    );
    const suppressedByStop = managed.turn.shouldSuppressDiskStreaming(
      nextActiveMessages,
      Boolean(local.streaming),
    );
    const prevActiveLen = Math.max(
      0,
      managed.messages.length - managed.activeSegmentStartIndex,
    );
    if (silentStreaming && nextActiveMessages.length < prevActiveLen) {
      return true;
    }
    const nextLast = nextActiveMessages.at(-1);
    const diff =
      !suppressedByStop && nextActiveMessages.length > 0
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

    if (suppressedByStop) {
      if (usageChanged && local.usage) {
        managed.usage = { ...(managed.usage ?? {}), ...local.usage };
        deps.emitUsage(managed);
      }
      if (backgroundChanged) {
        managed.backgroundActive = nextBackground ? true : undefined;
        managed.activeSubagents = nextSubagents;
        managed.backgroundTasks = nextTasks;
        deps.emitSessionUpsert(managed);
      }
      return true;
    }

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

    if (!silentStreaming && nextExternal && !prevExternal) {
      managed.externalStreaming = true;
      managed.externalSource = 'disk';
      deps.emitSessionUpsert(managed);
      deps.emitActivity(managed, deriveExternalActivity(id, nextLast));
    } else if (
      !silentStreaming &&
      nextExternal &&
      prevExternal &&
      options?.allowDuringAcpSettle
    ) {
      managed.externalSource = 'disk';
    }

    if (messagesChanged) {
      const preservedBg = liveAuthoritative
        ? {
            backgroundActive: managed.backgroundActive,
            activeSubagents: managed.activeSubagents,
            backgroundTasks: managed.backgroundTasks,
          }
        : undefined;
      applyDiskHistorySnapshot(managed, local, nextActiveMessages);
      if (preservedBg) {
        managed.backgroundActive = preservedBg.backgroundActive;
        managed.activeSubagents = preservedBg.activeSubagents;
        managed.backgroundTasks = preservedBg.backgroundTasks;
      }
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
      if (nextExternal || silentStreaming) {
        deps.emitActivity(managed, deriveExternalActivity(id, nextLast));
      }
      deps.emitSessionUpsert(managed);

      // If an entire autonomous wake turn completed between two polls (never
      // observed as streaming=true), emit turn/done only when real assistant
      // output arrived — never for silent system/delivery-mirror notices.
      if (
        !silentStreaming &&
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

    if (!silentStreaming && !nextExternal && prevExternal) {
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
  } catch (error) {
    // Keep the retry loop alive when applying a snapshot fails mid-way.
    managed.lastDiskSnapshot = undefined;
    throw error;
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
  > &
    Partial<Pick<ReconcilerDeps, 'globalEvents$'>>,
  record: MorseSessionRecord,
): Promise<HotSession> {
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
    managed.appendMessages(decorated);
    await deps.attachments.hydrate(managed.record.id, managed.messages);
    managed.currentModelId = local.currentModelId ?? activeSeg.modelId;
    managed.currentModeId = local.currentModeId;
    managed.currentThinkingLevel = local.currentThinkingLevel;
    managed.usage = local.usage;
    const diskStreaming = diskMayOwnTurn(managed) && Boolean(local.streaming);
    managed.externalStreaming = diskStreaming;
    managed.externalSource = diskStreaming ? 'disk' : undefined;
    managed.backgroundActive = local.backgroundActive ? true : undefined;
    managed.activeSubagents =
      local.activeSubagents !== undefined && local.activeSubagents > 0
        ? local.activeSubagents
        : undefined;
    managed.backgroundTasks = undefined;
    if (local.backgroundTasks && local.backgroundTasks.length > 0) {
      const activeBg = filterActiveBackgroundTasks(local.backgroundTasks);
      managed.backgroundActive = activeBg.backgroundActive;
      managed.activeSubagents = activeBg.activeSubagents;
      managed.backgroundTasks = activeBg.backgroundTasks;
    }
    if (deps.enginesService.listBackgroundTasks) {
      const live = await deps.enginesService.listBackgroundTasks(
        activeSeg.engine,
        activeSeg.sessionId,
        { file: activeSeg.file, cwd: record.cwd },
      );
      if (live !== undefined) {
        const activeBg = filterActiveBackgroundTasks(live);
        managed.backgroundActive = activeBg.backgroundActive;
        managed.activeSubagents = activeBg.activeSubagents;
        managed.backgroundTasks = activeBg.backgroundTasks;
      }
    }
    await materializeSubagentRecords(deps, managed, managed.backgroundTasks, false);
    managed.lastDiskSnapshot = local;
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
  managed.replaceMessageRange(
    managed.activeSegmentStartIndex,
    activeRaw.length,
    decorated,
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
