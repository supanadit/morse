import type { EngineSessionSummary } from '../engine/session.js';
import { deriveSessionId } from './identity.js';
import {
  isInternalHandoffTitle,
  recordSegments,
  toSessionRecord,
  type MorseSessionRecord,
} from './record.js';
import { readSessionRecords, type SessionStore } from './store.js';

export interface ReconcilePlan {
  upserts: MorseSessionRecord[];
  upsertTokens: ReadonlyMap<string, string>;
  removals: string[];
}

export type SessionIdentityNormalizer = (
  sessionIdOrFile: string,
) => string | undefined;

export interface ReconcilePlanOptions {
  /** Currently active/running Morse session ids that must never be pruned. */
  running?: ReadonlySet<string>;
  /**
   * When true, removes stored records for this engine that were absent from `reported`.
   * Defaults to `false` so capped or partial ACP session listings never wipe older
   * `~/.morse/sessions` history.
   */
  pruneMissing?: boolean;
  /** Ids the user explicitly deleted; engine reports for these are ignored. */
  tombstones?: ReadonlySet<string>;
  /**
   * Derived engine-session ids owned by continuation segments of multi-engine
   * sessions (`derivedSegmentId -> parentMorseId`); never surfaced standalone.
   */
  continuations?: ReadonlyMap<string, string>;
  /**
   * Optional per-engine legacy session id normalizers (`engineId -> fn`), e.g.
   * matching legacy file-path session records to UUID ids without duplicating.
   */
  identityNormalizers?: Readonly<Record<string, SessionIdentityNormalizer>>;
  /** Clock override for deterministic tests. */
  nowMs?: number;
}

export interface ReconcileResult extends ReconcilePlan {
  engineId: string;
  reported: number;
}

interface OwnedSegmentEntry {
  record: MorseSessionRecord;
  isActiveSegment: boolean;
}

interface StoredSessionIndex {
  storedById: Map<string, MorseSessionRecord>;
  legacyByNormalizedKey: Map<string, MorseSessionRecord>;
  ownedSegmentById: Map<string, OwnedSegmentEntry>;
  ownedSegmentByNormalizedKey: Map<string, OwnedSegmentEntry>;
  shadowedDuplicateIds: Set<string>;
}

type IncomingResolution =
  | { kind: 'skip' }
  | { kind: 'archived'; recordId: string }
  | { kind: 'upsert'; existing?: MorseSessionRecord };

const EMPTY_NORMALIZERS: Readonly<Record<string, SessionIdentityNormalizer>> =
  {};

/**
 * Pure reconcile planner: merges an engine's reported session list with existing
 * `~/.morse/sessions` records while preserving:
 * - User-pinned titles (`titlePinned`)
 * - Fork / subagent lineage (`parentId`, `subagent`)
 * - Multi-engine segment chains and continuation ownership
 * - Per-engine legacy session identity normalization via `identityNormalizers`
 */
export function planReconcile(
  engineId: string,
  reported: readonly EngineSessionSummary[],
  records: readonly MorseSessionRecord[],
  tokens: ReadonlyMap<string, string>,
  options: ReconcilePlanOptions = {},
): ReconcilePlan {
  const nowMs = options.nowMs ?? Date.now();
  const normalizers = options.identityNormalizers ?? EMPTY_NORMALIZERS;
  const index = buildStoredSessionIndex(records, normalizers, options.running);

  const present = new Set<string>();
  const upserts: MorseSessionRecord[] = [];
  const upsertTokens = new Map<string, string>();

  for (const info of reported) {
    const resolution = resolveIncomingSession(
      engineId,
      info,
      index,
      normalizers,
      options,
    );
    if (resolution.kind === 'skip') {
      continue;
    }
    if (resolution.kind === 'archived') {
      present.add(resolution.recordId);
      continue;
    }

    const existing = resolution.existing;
    const next = toSessionRecord(engineId, info, existing, nowMs);
    present.add(next.id);

    const nextToken = computeReportToken(next);
    const unchanged =
      existing !== undefined &&
      existing.version === next.version &&
      (tokens.get(next.id) === nextToken || recordsEquivalent(existing, next));

    if (!unchanged) {
      upserts.push(next);
      upsertTokens.set(next.id, nextToken);
    }
  }

  const removals = collectSessionRemovals(
    engineId,
    records,
    present,
    index,
    options,
  );

  return { upserts, upsertTokens, removals };
}

/**
 * Scans an engine's sessions and merges them into the {@link SessionStore}.
 */
export async function reconcileSessions(deps: {
  engineId: string;
  scan: () => Promise<readonly EngineSessionSummary[]>;
  store: SessionStore;
  running?: ReadonlySet<string>;
  pruneMissing?: boolean;
  tombstones?: ReadonlySet<string>;
  continuations?: ReadonlyMap<string, string>;
  identityNormalizers?: Readonly<Record<string, SessionIdentityNormalizer>>;
  onProgress?: (done: number, total: number) => void;
}): Promise<ReconcileResult> {
  const reported = await deps.scan();
  const records = await readSessionRecords(deps.store);
  const tokens = await deps.store.tokens();
  const continuations =
    deps.continuations ?? (await deps.store.continuations?.());
  const plan = planReconcile(deps.engineId, reported, records, tokens, {
    running: deps.running,
    pruneMissing: deps.pruneMissing,
    tombstones: deps.tombstones,
    continuations,
    identityNormalizers: deps.identityNormalizers,
  });

  const total = plan.upserts.length + plan.removals.length;
  let done = 0;
  const report = (count: number): void => {
    if (count === 0) return;
    done += count;
    deps.onProgress?.(done, total);
  };

  const { store } = deps;
  if (store.writeMany) {
    await store.writeMany(plan.upserts, plan.upsertTokens);
    report(plan.upserts.length);
  } else {
    for (const record of plan.upserts) {
      await store.write(record, plan.upsertTokens.get(record.id));
      report(1);
    }
  }

  if (store.removeMany) {
    await store.removeMany(plan.removals);
    report(plan.removals.length);
  } else {
    for (const id of plan.removals) {
      await store.remove(id);
      report(1);
    }
  }

  return {
    engineId: deps.engineId,
    reported: reported.length,
    ...plan,
  };
}

function normalizeEngineKey(
  normalizers: Readonly<Record<string, SessionIdentityNormalizer>>,
  targetEngine: string,
  sessionId: string,
  file?: string,
): string | undefined {
  const normalizer = normalizers[targetEngine];
  if (!normalizer) {
    return undefined;
  }
  const raw = normalizer(sessionId) ?? (file ? normalizer(file) : undefined);
  return raw ? raw.toLowerCase() : undefined;
}

function isMultiSegmentRoot(record: MorseSessionRecord): boolean {
  return record.segments !== undefined && record.segments.length > 1;
}

function preferCanonicalRecord(
  candidate: MorseSessionRecord,
  current: MorseSessionRecord,
  normalizedKey: string,
  running?: ReadonlySet<string>,
): boolean {
  const candMulti = isMultiSegmentRoot(candidate);
  const currMulti = isMultiSegmentRoot(current);
  if (candMulti !== currMulti) return candMulti;

  const candRunning = running?.has(candidate.id) === true;
  const currRunning = running?.has(current.id) === true;
  if (candRunning !== currRunning) return candRunning;

  const candPinned = candidate.titlePinned === true;
  const currPinned = current.titlePinned === true;
  if (candPinned !== currPinned) return candPinned;

  const candCanonical =
    candidate.engineRef.sessionId.toLowerCase() === normalizedKey;
  const currCanonical =
    current.engineRef.sessionId.toLowerCase() === normalizedKey;
  if (candCanonical !== currCanonical) return candCanonical;

  if (candidate.messageCount !== current.messageCount) {
    return candidate.messageCount > current.messageCount;
  }

  return candidate.updatedAt > current.updatedAt;
}

function buildStoredSessionIndex(
  records: readonly MorseSessionRecord[],
  normalizers: Readonly<Record<string, SessionIdentityNormalizer>>,
  running?: ReadonlySet<string>,
): StoredSessionIndex {
  const storedById = new Map<string, MorseSessionRecord>();
  const legacyByNormalizedKey = new Map<string, MorseSessionRecord>();
  const ownedSegmentById = new Map<string, OwnedSegmentEntry>();
  const ownedSegmentByNormalizedKey = new Map<string, OwnedSegmentEntry>();
  const shadowedDuplicateIds = new Set<string>();

  for (const record of records) {
    storedById.set(record.id, record);
    const normalizedRecordKey = normalizeEngineKey(
      normalizers,
      record.engineRef.engine,
      record.engineRef.sessionId,
      record.engineRef.file,
    );
    if (normalizedRecordKey) {
      const compositeKey = `${record.engineRef.engine}\u0000${normalizedRecordKey}`;
      const prev = legacyByNormalizedKey.get(compositeKey);
      if (!prev) {
        legacyByNormalizedKey.set(compositeKey, record);
      } else if (prev.id !== record.id) {
        const candidateWins = preferCanonicalRecord(
          record,
          prev,
          normalizedRecordKey,
          running,
        );
        const winner = candidateWins ? record : prev;
        const loser = candidateWins ? prev : record;
        legacyByNormalizedKey.set(compositeKey, winner);
        if (!isMultiSegmentRoot(loser) && running?.has(loser.id) !== true) {
          shadowedDuplicateIds.add(loser.id);
        }
      }
    }
  }

  for (const record of records) {
    if (shadowedDuplicateIds.has(record.id)) {
      continue;
    }
    const segments = recordSegments(record);
    for (let i = 0; i < segments.length; i += 1) {
      const seg = segments[i]!;
      const isActiveSegment = i === segments.length - 1;
      const segDerivedId = deriveSessionId({
        engine: seg.engine,
        sessionId: seg.sessionId,
      });
      if (!ownedSegmentById.has(segDerivedId) || isActiveSegment) {
        ownedSegmentById.set(segDerivedId, { record, isActiveSegment });
      }
      if (normalizers[seg.engine]) {
        const segKey =
          normalizeEngineKey(normalizers, seg.engine, seg.sessionId, seg.file) ??
          seg.sessionId.toLowerCase();
        const key = `${seg.engine}\u0000${segKey}`;
        if (!ownedSegmentByNormalizedKey.has(key) || isActiveSegment) {
          ownedSegmentByNormalizedKey.set(key, { record, isActiveSegment });
        }
      }
    }
  }

  return {
    storedById,
    legacyByNormalizedKey,
    ownedSegmentById,
    ownedSegmentByNormalizedKey,
    shadowedDuplicateIds,
  };
}

function resolveIncomingSession(
  engineId: string,
  info: EngineSessionSummary,
  index: StoredSessionIndex,
  normalizers: Readonly<Record<string, SessionIdentityNormalizer>>,
  options: ReconcilePlanOptions,
): IncomingResolution {
  const directId = deriveSessionId({
    engine: engineId,
    sessionId: info.sessionId,
  });
  const engineNormalizer = normalizers[engineId];
  const normalizedRawKey = engineNormalizer
    ? (engineNormalizer(info.sessionId) ?? info.sessionId).toLowerCase()
    : undefined;
  const normalizedCompositeKey = normalizedRawKey
    ? `${engineId}\u0000${normalizedRawKey}`
    : undefined;
  const normalizedDerivedId =
    normalizedRawKey && normalizedRawKey !== info.sessionId.toLowerCase()
      ? deriveSessionId({ engine: engineId, sessionId: normalizedRawKey })
      : undefined;

  const continuationParentId =
    options.continuations?.get(directId) ??
    (normalizedDerivedId
      ? options.continuations?.get(normalizedDerivedId)
      : undefined);

  let owned =
    index.ownedSegmentById.get(directId) ??
    (normalizedCompositeKey
      ? index.ownedSegmentByNormalizedKey.get(normalizedCompositeKey)
      : undefined);

  if (!owned && continuationParentId) {
    const parentRecord = index.storedById.get(continuationParentId);
    if (!parentRecord) {
      // Known continuation segment whose parent record is not loaded in this
      // process yet: never create a duplicate standalone session.
      return { kind: 'skip' };
    }
    const parentActiveId = deriveSessionId({
      engine: parentRecord.engineRef.engine,
      sessionId: parentRecord.engineRef.sessionId,
    });
    owned = {
      record: parentRecord,
      isActiveSegment:
        parentActiveId === directId ||
        (normalizedDerivedId !== undefined &&
          parentActiveId === normalizedDerivedId),
    };
  }

  if (owned && !owned.isActiveSegment) {
    // Archived segment of a multi-engine chain: never duplicate as a separate
    // session or overwrite the active segment's metadata.
    return { kind: 'archived', recordId: owned.record.id };
  }

  const directExisting = index.shadowedDuplicateIds.has(directId)
    ? undefined
    : index.storedById.get(directId);
  const existing =
    owned?.record ??
    directExisting ??
    (normalizedCompositeKey
      ? index.legacyByNormalizedKey.get(normalizedCompositeKey)
      : undefined);

  // Belt-and-suspenders: if an engine reports a brand-new standalone session
  // whose auto-title is a Morse handoff-context wrapper, never surface it as
  // a standalone session in the sidebar.
  if (!existing && isInternalHandoffTitle(info.title)) {
    return { kind: 'skip' };
  }

  if (
    options.tombstones?.has(directId) === true ||
    (existing !== undefined && options.tombstones?.has(existing.id) === true)
  ) {
    return { kind: 'skip' };
  }

  return { kind: 'upsert', existing };
}

function collectSessionRemovals(
  engineId: string,
  records: readonly MorseSessionRecord[],
  present: ReadonlySet<string>,
  index: StoredSessionIndex,
  options: ReconcilePlanOptions,
): string[] {
  const removalSet = new Set<string>();
  for (const record of records) {
    if (options.running?.has(record.id) === true) {
      continue;
    }
    const isMultiSegmentRoot =
      record.segments !== undefined && record.segments.length > 1;
    if (isMultiSegmentRoot) {
      continue;
    }
    const continuationParent = options.continuations?.get(record.id);
    const ownedByOther = index.ownedSegmentById.get(record.id);
    if (
      (continuationParent && continuationParent !== record.id) ||
      (ownedByOther && ownedByOther.record.id !== record.id) ||
      (record.engineRef.engine === engineId &&
        index.shadowedDuplicateIds.has(record.id)) ||
      isInternalHandoffTitle(record.title)
    ) {
      removalSet.add(record.id);
    }
  }

  if (options.pruneMissing === true) {
    for (const record of records) {
      if (
        record.engineRef.engine === engineId &&
        !present.has(record.id) &&
        options.running?.has(record.id) !== true
      ) {
        removalSet.add(record.id);
      }
    }
  }

  return [...removalSet];
}

function computeReportToken(record: MorseSessionRecord): string {
  return `${record.updatedAt}:${record.title}:${record.cwd}:${record.parentId ?? ''}:${record.subagent ? '1' : '0'}:${record.origin ?? ''}`;
}

function recordsEquivalent(
  a: MorseSessionRecord,
  b: MorseSessionRecord,
): boolean {
  return (
    a.title === b.title &&
    a.cwd === b.cwd &&
    a.updatedAt === b.updatedAt &&
    a.titlePinned === b.titlePinned &&
    a.parentId === b.parentId &&
    a.subagent === b.subagent &&
    a.origin === b.origin
  );
}
