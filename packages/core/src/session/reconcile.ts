import type { EngineSessionSummary } from '../engine/session.js';
import { deriveSessionId, extractLegacyPiUuid } from './identity.js';
import {
  isInternalHandoffTitle,
  recordSegments,
  toSessionRecord,
  type MorseSessionRecord,
} from './record.js';
import type { SessionStore } from './store.js';

export interface ReconcilePlan {
  upserts: MorseSessionRecord[];
  upsertTokens: ReadonlyMap<string, string>;
  removals: string[];
}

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
  /** Clock override for deterministic tests. */
  nowMs?: number;
}

export interface ReconcileResult extends ReconcilePlan {
  engineId: string;
  reported: number;
}

/**
 * Pure reconcile planner: merges an engine's reported session list with existing
 * `~/.morse/sessions` records while preserving:
 * - User-pinned titles (`titlePinned`)
 * - Fork / subagent lineage (`parentId`, `subagent`)
 * - Legacy Pi `.jsonl` record identities (matched by UUID suffix so `pi-acp`
 *   never duplicates or overwrites v1 Pi records)
 */
export function planReconcile(
  engineId: string,
  reported: readonly EngineSessionSummary[],
  records: readonly MorseSessionRecord[],
  tokens: ReadonlyMap<string, string>,
  options: ReconcilePlanOptions = {},
): ReconcilePlan {
  const nowMs = options.nowMs ?? Date.now();
  const storedById = new Map<string, MorseSessionRecord>();
  const legacyPiByUuid = new Map<string, MorseSessionRecord>();
  const ownedSegmentById = new Map<
    string,
    { record: MorseSessionRecord; isActiveSegment: boolean }
  >();
  const ownedPiSegmentByUuid = new Map<
    string,
    { record: MorseSessionRecord; isActiveSegment: boolean }
  >();

  for (const record of records) {
    storedById.set(record.id, record);
    if (record.engineRef.engine === 'pi') {
      const uuid =
        extractLegacyPiUuid(record.engineRef.sessionId) ??
        (record.engineRef.file
          ? extractLegacyPiUuid(record.engineRef.file)
          : undefined);
      if (uuid) {
        legacyPiByUuid.set(uuid.toLowerCase(), record);
      }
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
      if (seg.engine === 'pi') {
        const uuid =
          extractLegacyPiUuid(seg.sessionId) ??
          (seg.file ? extractLegacyPiUuid(seg.file) : undefined) ??
          seg.sessionId;
        if (uuid) {
          const key = uuid.toLowerCase();
          if (!ownedPiSegmentByUuid.has(key) || isActiveSegment) {
            ownedPiSegmentByUuid.set(key, { record, isActiveSegment });
          }
        }
      }
    }
  }

  const present = new Set<string>();
  const upserts: MorseSessionRecord[] = [];
  const upsertTokens = new Map<string, string>();

  for (const info of reported) {
    const directId = deriveSessionId({
      engine: engineId,
      sessionId: info.sessionId,
    });
    const normalizedPiKey =
      engineId === 'pi'
        ? (extractLegacyPiUuid(info.sessionId) ?? info.sessionId).toLowerCase()
        : undefined;
    const normalizedPiDerivedId =
      normalizedPiKey && normalizedPiKey !== info.sessionId.toLowerCase()
        ? deriveSessionId({ engine: 'pi', sessionId: normalizedPiKey })
        : undefined;

    const continuationParentId =
      options.continuations?.get(directId) ??
      (normalizedPiDerivedId
        ? options.continuations?.get(normalizedPiDerivedId)
        : undefined);

    let owned =
      ownedSegmentById.get(directId) ??
      (normalizedPiKey ? ownedPiSegmentByUuid.get(normalizedPiKey) : undefined);

    if (!owned && continuationParentId) {
      const parentRecord = storedById.get(continuationParentId);
      if (!parentRecord) {
        // Known continuation segment whose parent record is not loaded in this
        // process yet: never create a duplicate standalone session.
        continue;
      }
      const parentActiveId = deriveSessionId({
        engine: parentRecord.engineRef.engine,
        sessionId: parentRecord.engineRef.sessionId,
      });
      owned = {
        record: parentRecord,
        isActiveSegment:
          parentActiveId === directId ||
          (normalizedPiDerivedId !== undefined &&
            parentActiveId === normalizedPiDerivedId),
      };
    }

    if (owned && !owned.isActiveSegment) {
      // Archived segment of a multi-engine chain: never duplicate as a separate
      // session or overwrite the active segment's metadata.
      present.add(owned.record.id);
      continue;
    }

    const existing =
      owned?.record ??
      storedById.get(directId) ??
      (normalizedPiKey ? legacyPiByUuid.get(normalizedPiKey) : undefined);

    // Belt-and-suspenders: if an engine reports a brand-new standalone session
    // whose auto-title is a Morse handoff-context wrapper, never surface it as
    // a standalone session in the sidebar.
    if (!existing && isInternalHandoffTitle(info.title)) {
      continue;
    }

    if (
      options.tombstones?.has(directId) === true ||
      (existing !== undefined && options.tombstones?.has(existing.id) === true)
    ) {
      continue;
    }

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
    const ownedByOther = ownedSegmentById.get(record.id);
    if (
      (continuationParent && continuationParent !== record.id) ||
      (ownedByOther && ownedByOther.record.id !== record.id) ||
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

  return { upserts, upsertTokens, removals: [...removalSet] };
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
  onProgress?: (done: number, total: number) => void;
}): Promise<ReconcileResult> {
  const reported = await deps.scan();
  const records = await deps.store.list();
  const tokens = await deps.store.tokens();
  const continuations =
    deps.continuations ?? (await deps.store.continuations?.());
  const plan = planReconcile(deps.engineId, reported, records, tokens, {
    running: deps.running,
    pruneMissing: deps.pruneMissing,
    tombstones: deps.tombstones,
    continuations,
  });

  const total = plan.upserts.length + plan.removals.length;
  let done = 0;
  const tick = (): void => {
    done += 1;
    deps.onProgress?.(done, total);
  };

  for (const record of plan.upserts) {
    await deps.store.write(record, plan.upsertTokens.get(record.id));
    tick();
  }
  for (const id of plan.removals) {
    await deps.store.remove(id);
    tick();
  }

  return {
    engineId: deps.engineId,
    reported: reported.length,
    ...plan,
  };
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
