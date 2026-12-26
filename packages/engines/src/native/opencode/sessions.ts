import type {
  EngineSessionListOptions,
  EngineSessionSummary,
} from '@morse/core';
import type { DatabaseSync } from 'node:sqlite';
import type { EngineSessionLineage } from '../adapter.js';
import { getOpenCodeDb } from './db.js';

export type OpenCodeSessionLineage = EngineSessionLineage;

export function listOpenCodeSessions(
  options?: EngineSessionListOptions,
  env: NodeJS.ProcessEnv = process.env,
): EngineSessionSummary[] | undefined {
  const db = getOpenCodeDb(env);
  if (!db) {
    return undefined;
  }
  return listOpenCodeSessionsFromDb(db, options);
}

export function listOpenCodeSessionsFromDb(
  db: DatabaseSync,
  options?: EngineSessionListOptions,
): EngineSessionSummary[] | undefined {
  const table = resolveOpenCodeSessionTable(db);
  if (!table) {
    return undefined;
  }

  const columns = new Set(
    (
      db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>
    ).map((c) => c.name),
  );
  if (!columns.has('id')) {
    return undefined;
  }

  const cwdCol = columns.has('directory')
    ? 'directory'
    : columns.has('cwd')
      ? 'cwd'
      : undefined;
  const titleCol = columns.has('title') ? 'title' : undefined;
  const updatedCol = columns.has('time_updated')
    ? 'time_updated'
    : columns.has('updated_at')
      ? 'updated_at'
      : columns.has('time_created')
        ? 'time_created'
        : undefined;
  const parentCol = columns.has('parent_id') ? 'parent_id' : undefined;
  const forkCol = columns.has('fork_session_id')
    ? 'fork_session_id'
    : undefined;
  const archivedCol = columns.has('time_archived')
    ? 'time_archived'
    : undefined;

  const selectCols = [
    'id',
    cwdCol ? `${cwdCol} AS cwd` : `'' AS cwd`,
    titleCol ? `${titleCol} AS title` : `NULL AS title`,
    updatedCol ? `${updatedCol} AS updated` : `NULL AS updated`,
    parentCol ? `${parentCol} AS parent_id` : `NULL AS parent_id`,
    forkCol ? `${forkCol} AS fork_session_id` : `NULL AS fork_session_id`,
  ];

  const whereParts: string[] = [];
  if (archivedCol) {
    whereParts.push(`${archivedCol} IS NULL`);
  }
  const whereClause =
    whereParts.length > 0 ? `WHERE ${whereParts.join(' AND ')}` : '';
  const orderClause = updatedCol ? `ORDER BY ${updatedCol} DESC` : '';

  const rows = db
    .prepare(
      `SELECT ${selectCols.join(', ')} FROM ${table} ${whereClause} ${orderClause}`,
    )
    .all() as Array<{
    id: string;
    cwd: string | null;
    title: string | null;
    updated: number | string | null;
    parent_id: string | null;
    fork_session_id: string | null;
  }>;

  const filterCwd = options?.cwd?.trim();
  const summaries: EngineSessionSummary[] = [];

  for (const row of rows) {
    if (!row.id) continue;
    const cwd = typeof row.cwd === 'string' ? row.cwd : '';
    if (filterCwd && cwd !== filterCwd) continue;
    const updatedAt = toIsoTimestamp(row.updated);
    const title =
      typeof row.title === 'string' && row.title.trim().length > 0
        ? row.title.trim()
        : undefined;

    const summary: EngineSessionSummary = {
      sessionId: row.id,
      cwd,
      ...(title ? { title } : {}),
      ...(updatedAt ? { updatedAt } : {}),
    };

    if (row.parent_id) {
      summary.parentSessionId = row.parent_id;
      summary.subagent = true;
      summary.origin = 'subagent';
    } else if (row.fork_session_id) {
      summary.parentSessionId = row.fork_session_id;
      summary.origin = 'fork';
    }

    summaries.push(summary);
  }

  return summaries;
}

export function readOpenCodeSessionLineage(
  env: NodeJS.ProcessEnv = process.env,
): Map<string, OpenCodeSessionLineage> {
  const db = getOpenCodeDb(env);
  if (!db) {
    return new Map();
  }
  return readOpenCodeSessionLineageFromDb(db);
}

export function readOpenCodeSessionLineageFromDb(
  db: DatabaseSync,
): Map<string, OpenCodeSessionLineage> {
  const result = new Map<string, OpenCodeSessionLineage>();
  try {
    const rows = db
      .prepare(
        `SELECT id, parent_id, fork_session_id
         FROM session_v2
         WHERE (parent_id IS NOT NULL AND parent_id != '')
            OR (fork_session_id IS NOT NULL AND fork_session_id != '')`,
      )
      .all() as Array<{
      id: string;
      parent_id: string | null;
      fork_session_id: string | null;
    }>;

    for (const row of rows) {
      if (row.parent_id) {
        result.set(row.id, {
          parentSessionId: row.parent_id,
          subagent: true,
          origin: 'subagent',
        });
      } else if (row.fork_session_id) {
        result.set(row.id, {
          parentSessionId: row.fork_session_id,
          origin: 'fork',
        });
      }
    }
  } catch {
    // Older OpenCode schemas may not have session_v2.
  }
  return result;
}

function resolveOpenCodeSessionTable(
  db: DatabaseSync,
): 'session_v2' | 'session' | undefined {
  try {
    const tables = db
      .prepare(
        `SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('session_v2', 'session')`,
      )
      .all() as Array<{ name: string }>;
    const names = new Set(tables.map((t) => t.name));
    if (names.has('session_v2')) return 'session_v2';
    if (names.has('session')) return 'session';
  } catch {
    // Ignore schema lookup errors.
  }
  return undefined;
}

function toIsoTimestamp(
  value: number | string | null | undefined,
): string | undefined {
  if (typeof value === 'string' && value.trim()) {
    const parsed = Date.parse(value);
    return Number.isNaN(parsed) ? undefined : new Date(parsed).toISOString();
  }
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    const ms = value < 1e12 ? value * 1000 : value;
    const d = new Date(ms);
    return Number.isNaN(d.getTime()) ? undefined : d.toISOString();
  }
  return undefined;
}
