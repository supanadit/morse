import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { resolveXdgDataHome } from '../adapter.js';

let cachedDb: DatabaseSync | undefined;
let cachedDbPath: string | undefined;
const resetListeners = new Set<() => void>();

/**
 * Registers a listener invoked whenever the cached OpenCode SQLite handle is
 * rotated or invalidated (e.g. when `XDG_DATA_HOME` changes).
 */
export function onOpenCodeDbReset(listener: () => void): () => void {
  resetListeners.add(listener);
  return () => {
    resetListeners.delete(listener);
  };
}

export function resetOpenCodeDbCache(): void {
  if (cachedDb) {
    try {
      cachedDb.close();
    } catch {
      // Ignore close errors when rotating the cached read-only handle.
    }
  }
  cachedDb = undefined;
  cachedDbPath = undefined;
  for (const listener of resetListeners) {
    listener();
  }
}

export function resolveOpenCodeDbPath(
  env: NodeJS.ProcessEnv = process.env,
): string {
  return join(resolveXdgDataHome(env), 'opencode', 'opencode.db');
}

export function getOpenCodeDb(
  env: NodeJS.ProcessEnv = process.env,
): DatabaseSync | undefined {
  const dbPath = resolveOpenCodeDbPath(env);
  if (cachedDb && cachedDbPath === dbPath) {
    if (existsSync(dbPath)) {
      return cachedDb;
    }
    resetOpenCodeDbCache();
    return undefined;
  }

  if (cachedDb && cachedDbPath !== dbPath) {
    resetOpenCodeDbCache();
  }

  if (!existsSync(dbPath)) {
    return undefined;
  }
  cachedDb = new DatabaseSync(dbPath, { readOnly: true });
  cachedDbPath = dbPath;
  return cachedDb;
}
