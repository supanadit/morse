import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { resolveXdgDataHome } from '../adapter.js';
import { CachedSqliteDb } from '../shared/sqlite.js';

const openCodeDb = new CachedSqliteDb();

/**
 * Registers a listener invoked whenever the cached OpenCode SQLite handle is
 * rotated or invalidated (e.g. when `XDG_DATA_HOME` changes).
 */
export function onOpenCodeDbReset(listener: () => void): () => void {
  return openCodeDb.onReset(listener);
}

export function resetOpenCodeDbCache(): void {
  openCodeDb.reset();
}

export function resolveOpenCodeDbPath(
  env: NodeJS.ProcessEnv = process.env,
): string {
  return join(resolveXdgDataHome(env), 'opencode', 'opencode.db');
}

export function getOpenCodeDb(
  env: NodeJS.ProcessEnv = process.env,
): DatabaseSync | undefined {
  return openCodeDb.open(resolveOpenCodeDbPath(env));
}

export function getOpenCodeTableColumns(
  db: DatabaseSync,
  table: string,
): Set<string> {
  return openCodeDb.columnNames(db, table);
}
