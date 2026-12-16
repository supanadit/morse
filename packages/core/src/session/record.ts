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
  createdAt: number;
  updatedAt: number;
  messageCount: number;
  parentId?: string;
  subagent?: boolean;
  origin?: 'fork' | 'edit' | 'subagent';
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

/**
 * Resolves the title to keep after an engine report: user-pinned titles always win.
 */
export function titleForReport(
  record: Pick<MorseSessionRecord, 'title' | 'titlePinned'>,
  reported: string | undefined,
): string {
  if (record.titlePinned === true) {
    return record.title;
  }
  const trimmed = reported?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : record.title;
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
