import type { DatabaseSync } from 'node:sqlite';
import { CachedSqliteDb } from '../shared/sqlite.js';

const agentDbs = new Map<string, CachedSqliteDb>();

function getOrCreateCache(dbPath: string): CachedSqliteDb {
  let cache = agentDbs.get(dbPath);
  if (!cache) {
    cache = new CachedSqliteDb();
    agentDbs.set(dbPath, cache);
  }
  return cache;
}

export function getOpenClawDb(dbPath: string): DatabaseSync | undefined {
  return getOrCreateCache(dbPath).open(dbPath);
}

export function getOpenClawColumnNames(
  db: DatabaseSync,
  dbPath: string,
  table: string,
): Set<string> {
  return getOrCreateCache(dbPath).columnNames(db, table);
}
