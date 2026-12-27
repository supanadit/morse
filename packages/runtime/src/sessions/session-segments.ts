import {
  recordSegments,
  type EngineEvent,
  type EngineSession,
  type MorseSessionRecord,
  type SessionStore,
} from '@morse/core';
import type { SessionMessage } from '@morse/protocol';
import type { EnginesRuntime } from '../engines/engines-runtime.js';
import { EventChannel, type RuntimeEvent } from '../errors.js';
import {
  createHandoffDividerMessage,
  decorateSegmentMessages,
} from './session-handoff.js';
import {
  computeActiveSegmentIndex,
  computeTotalVirtualMessageCount,
  computeUnloadedPrefixCount,
} from './session-projection.js';

export interface SegmentSessionState {
  record: MorseSessionRecord;
  engineSession?: EngineSession;
  messages: SessionMessage[];
  loadedFromSegment: number;
  activeSegmentStartIndex: number;
  segmentEstimatedCounts: number[];
  events$: EventChannel<RuntimeEvent>;
  unsubscribe: () => void;
  streaming: boolean;
}

export interface SegmentDeps {
  enginesService: Pick<
    EnginesRuntime,
    'readSessionHistory' | 'getOrStartEngine'
  >;
  store: Pick<SessionStore, 'write'>;
  defaultCwd: () => string;
  applyReplayEvent: (
    managed: SegmentSessionState,
    event: EngineEvent,
  ) => void;
}

/**
 * Initializes the multi-segment paging prefix on a freshly loaded session.
 * Inserts the handoff divider before the active segment when archived segments
 * exist.
 */
export function initializeMultiSegmentPrefix(
  managed: SegmentSessionState,
): void {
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

/**
 * Updates cached segment message counts and the total virtual message count on
 * the session record from the currently loaded active segment.
 */
export function syncRecordMessageCounts(managed: SegmentSessionState): void {
  const activeLen = managed.messages.length - managed.activeSegmentStartIndex;
  const activeIdx = computeActiveSegmentIndex(managed.record);
  managed.segmentEstimatedCounts[activeIdx] = activeLen;
  if (managed.record.segments && managed.record.segments.length > 0) {
    const activeSeg = managed.record.segments[activeIdx];
    if (activeSeg) {
      activeSeg.messageCount = activeLen;
    }
  }
  managed.record.messageCount = computeTotalVirtualMessageCount(managed);
}

/**
 * Loads messages for an archived segment, preferring local disk history and
 * falling back to replaying the engine session.
 */
export async function readArchivedSegmentMessages(
  deps: SegmentDeps,
  record: MorseSessionRecord,
  segIdx: number,
): Promise<SessionMessage[]> {
  const segments = recordSegments(record);
  const seg = segments[segIdx];
  if (!seg) return [];

  const local = await deps.enginesService.readSessionHistory?.(
    seg.engine,
    seg.sessionId,
    { file: seg.file, cwd: record.cwd },
  );
  if (local) {
    return decorateSegmentMessages(local.messages, segIdx, seg.engine);
  }

  try {
    const engine = await deps.enginesService.getOrStartEngine(seg.engine);
    const loaded = await engine.loadSession(
      seg.sessionId,
      record.cwd || deps.defaultCwd(),
    );
    const tempManaged: SegmentSessionState = {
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
      deps.applyReplayEvent(tempManaged, ev);
    }
    await loaded.close().catch(() => {});
    return decorateSegmentMessages(tempManaged.messages, segIdx, seg.engine);
  } catch {
    return [];
  }
}

/**
 * Prepends the next earlier archived segment (plus its handoff divider if not
 * the first segment) into the managed session's loaded messages.
 */
export async function loadPreviousSegment(
  deps: SegmentDeps,
  managed: SegmentSessionState,
): Promise<number> {
  if (managed.loadedFromSegment <= 0) {
    return 0;
  }
  const targetIdx = managed.loadedFromSegment - 1;
  const segments = recordSegments(managed.record);
  const segMsgs = await readArchivedSegmentMessages(
    deps,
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
    managed.record.messageCount = computeTotalVirtualMessageCount(managed);
    void deps.store.write(managed.record).catch(() => {});
  }
  return toPrepend.length;
}

/**
 * Loads every remaining archived segment into memory.
 */
export async function loadAllRemainingSegments(
  deps: SegmentDeps,
  managed: SegmentSessionState,
): Promise<void> {
  while (managed.loadedFromSegment > 0) {
    await loadPreviousSegment(deps, managed);
  }
}

/**
 * Ensures enough archived segments are loaded to satisfy a pagination request.
 */
export async function ensureSegmentsLoadedForPage(
  deps: SegmentDeps,
  managed: SegmentSessionState,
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
      await loadPreviousSegment(deps, managed);
      idx = managed.messages.findIndex((m) => m.id === options.beforeId);
    }
    if (idx >= 0) {
      while (
        (limit === undefined || idx < limit) &&
        managed.loadedFromSegment > 0
      ) {
        const added = await loadPreviousSegment(deps, managed);
        idx += added;
      }
      return;
    }
  }

  if (options?.before === undefined) {
    if (limit === undefined) {
      await loadAllRemainingSegments(deps, managed);
      return;
    }
    while (managed.messages.length < limit && managed.loadedFromSegment > 0) {
      await loadPreviousSegment(deps, managed);
    }
    return;
  }

  const numericBefore = Math.max(0, Math.floor(options.before));
  let prefix = computeUnloadedPrefixCount(managed);
  let localEnd = numericBefore - prefix;
  const anchorId =
    localEnd >= 0 && localEnd < managed.messages.length
      ? managed.messages[localEnd]?.id
      : undefined;

  while (
    (limit === undefined || localEnd < limit) &&
    managed.loadedFromSegment > 0
  ) {
    const added = await loadPreviousSegment(deps, managed);
    prefix = computeUnloadedPrefixCount(managed);
    if (anchorId) {
      localEnd = managed.messages.findIndex((m) => m.id === anchorId);
    } else {
      localEnd += added;
    }
  }
}
