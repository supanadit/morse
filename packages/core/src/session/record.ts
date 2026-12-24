import type { EngineSessionSummary } from '../engine/session.js';
import { deriveSessionId } from './identity.js';

/**
 * Opaque reference to the engine that owns a session's conversation history.
 * Matches the v1 (`master`) `~/.morse/sessions` schema verbatim.
 */
export interface AgentEngineRef {
  engine: string;
  sessionId: string;
  file?: string;
}

export type SessionHandoffTier =
  | 'existing-compaction'
  | 'handoff-prompt'
  | 'compaction-plus-digest'
  | 'transcript-digest'
  | 'full-transcript'
  | 'none';

export interface SessionSegmentHandoff {
  summary: string;
  tier: SessionHandoffTier;
  fallbackReason?: string;
  estimatedTokens: number;
  createdAt: number;
}

export interface SessionSegmentRecord {
  engine: string;
  sessionId: string;
  file?: string;
  modelId?: string;
  startedAt: number;
  endedAt?: number;
  messageCount?: number;
  /** Handoff generated when leaving this segment for the next one. */
  handoff?: SessionSegmentHandoff;
  /** Pending handoff text to lazily prepend to the first prompt of this segment. */
  pendingHandoff?: string;
  /** Engine id that produced the pending/injected handoff for this segment. */
  handoffFromEngine?: string;
  /** True once `pendingHandoff` has been dispatched to this segment's engine. */
  handoffInjected?: boolean;
}

/**
 * Persisted Morse session record stored under `~/.morse/sessions/records/<shard>/<id>.json`.
 * Keeps 100% schema compatibility with Morse v1 (`master`) shape v2.
 */
export interface MorseSessionRecord {
  version: 2;
  id: string;
  title: string;
  titlePinned?: true;
  cwd: string;
  engineRef: AgentEngineRef;
  /**
   * Optional sequential chain of engine segments when a session switches
   * engines mid-transcript. The final entry always mirrors `engineRef`.
   */
  segments?: SessionSegmentRecord[];
  createdAt: number;
  updatedAt: number;
  messageCount: number;
  parentId?: string;
  subagent?: boolean;
  origin?: 'fork' | 'edit' | 'subagent';
}

/**
 * Returns the ordered engine segments owned by a session record, synthesizing
 * a single-element chain for legacy records without `segments`.
 */
export function recordSegments(
  record: Pick<
    MorseSessionRecord,
    'engineRef' | 'segments' | 'createdAt' | 'messageCount'
  >,
): SessionSegmentRecord[] {
  if (record.segments && record.segments.length > 0) {
    return record.segments;
  }
  return [
    {
      engine: record.engineRef.engine,
      sessionId: record.engineRef.sessionId,
      ...(record.engineRef.file ? { file: record.engineRef.file } : {}),
      startedAt: record.createdAt,
      messageCount: record.messageCount,
    },
  ];
}

export const UNTITLED_SESSION = 'Untitled session';

/**
 * Converts a timestamp string or number to epoch milliseconds.
 */
export function parseTimestampMs(
  value: string | number | undefined,
  fallback: number,
): number {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === 'string' && value.trim().length > 0) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) {
      return parsed;
    }
  }
  return fallback;
}

const INTERNAL_HANDOFF_TITLE_PREFIXES = [
  '<!-- morse:handoff-context:',
  '<!-- morse:handoff-request',
];

export function isInternalHandoffTitle(title: string | undefined): boolean {
  if (!title) return false;
  const trimmed = title.trimStart();
  return INTERNAL_HANDOFF_TITLE_PREFIXES.some((prefix) =>
    trimmed.startsWith(prefix),
  );
}

/**
 * Resolves the title to keep after an engine report: user-pinned titles always win,
 * internal Morse handoff prompts never overwrite a session title, and multi-segment
 * sessions preserve their original title once named.
 */
export function titleForReport(
  record: Pick<MorseSessionRecord, 'title' | 'titlePinned' | 'segments'>,
  reported: string | undefined,
): string {
  if (record.titlePinned === true) {
    return record.title;
  }
  const trimmed = reported?.trim();
  if (!trimmed || isInternalHandoffTitle(trimmed)) {
    return record.title;
  }
  if (
    record.segments &&
    record.segments.length > 1 &&
    record.title !== UNTITLED_SESSION
  ) {
    return record.title;
  }
  return trimmed;
}

/**
 * Projects an {@link EngineSessionSummary} into a {@link MorseSessionRecord},
 * optionally preserving fields from an existing record (pinned title, lineage,
 * legacy engineRef, messageCount, createdAt).
 */
export function toSessionRecord(
  engineId: string,
  info: EngineSessionSummary,
  existing?: MorseSessionRecord,
  nowMs: number = Date.now(),
): MorseSessionRecord {
  const engineRef: AgentEngineRef = existing
    ? { ...existing.engineRef }
    : {
        engine: engineId,
        sessionId: info.sessionId,
      };

  const id = existing ? existing.id : deriveSessionId(engineRef);
  const updatedAt = parseTimestampMs(
    info.updatedAt,
    existing?.updatedAt ?? nowMs,
  );
  const createdAt = existing?.createdAt ?? updatedAt;
  const reportedTitle = info.title?.trim();
  const title = existing
    ? titleForReport(existing, reportedTitle)
    : reportedTitle && reportedTitle.length > 0
      ? reportedTitle
      : UNTITLED_SESSION;

  const record: MorseSessionRecord = {
    version: 2,
    id,
    title,
    cwd: info.cwd || existing?.cwd || '',
    engineRef,
    ...(existing?.segments && existing.segments.length > 0
      ? { segments: existing.segments.map((seg) => ({ ...seg })) }
      : {}),
    createdAt,
    updatedAt,
    messageCount: existing?.messageCount ?? 0,
  };

  const derivedParentId =
    existing?.parentId ??
    (info.parentSessionId
      ? deriveSessionId({ engine: engineId, sessionId: info.parentSessionId })
      : undefined);
  const subagent = existing?.subagent ?? info.subagent;
  const origin =
    existing?.origin ??
    info.origin ??
    (subagent === true ? 'subagent' : undefined);

  if (existing?.titlePinned === true) {
    record.titlePinned = true;
  }
  if (derivedParentId !== undefined) {
    record.parentId = derivedParentId;
  }
  if (subagent !== undefined) {
    record.subagent = subagent;
  }
  if (origin !== undefined) {
    record.origin = origin;
  }

  return record;
}
