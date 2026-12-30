import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { CachedSqliteDb } from '../shared/sqlite.js';
import { resolveHermesHome } from './paths.js';

const hermesDb = new CachedSqliteDb();

export function resolveHermesDbPath(
  env: NodeJS.ProcessEnv = process.env,
): string {
  return join(resolveHermesHome(env), 'state.db');
}

export function getHermesDb(
  env: NodeJS.ProcessEnv = process.env,
): DatabaseSync | undefined {
  return hermesDb.open(resolveHermesDbPath(env));
}

export function getHermesTableNames(db: DatabaseSync): Set<string> {
  return hermesDb.tableNames(db);
}

export function getHermesColumnNames(
  db: DatabaseSync,
  table: string,
): Set<string> {
  return hermesDb.columnNames(db, table);
}
