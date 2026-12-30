import { existsSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

const DEFAULT_BUSY_TIMEOUT_MS = 250;

/**
 * Caches read-only `DatabaseSync` handles keyed by resolved file path so
 * repeated history/session polls avoid reopening SQLite files and re-running
 * `sqlite_master` / `PRAGMA table_info` schema checks on every call.
 */
export class CachedSqliteDb {
  private db: DatabaseSync | undefined;
  private dbPath: string | undefined;
  private cachedTables: Set<string> | undefined;
  private readonly cachedColumns = new Map<string, Set<string>>();
  private readonly resetListeners = new Set<() => void>();

  constructor(private readonly busyTimeoutMs = DEFAULT_BUSY_TIMEOUT_MS) {}

  onReset(listener: () => void): () => void {
    this.resetListeners.add(listener);
    return () => {
      this.resetListeners.delete(listener);
    };
  }

  reset(): void {
    if (this.db) {
      try {
        this.db.close();
      } catch {
        // Ignore close errors when rotating a cached read-only handle.
      }
    }
    this.db = undefined;
    this.dbPath = undefined;
    this.cachedTables = undefined;
    this.cachedColumns.clear();
    for (const listener of this.resetListeners) {
      listener();
    }
  }

  open(dbPath: string): DatabaseSync | undefined {
    if (this.db && this.dbPath === dbPath) {
      if (existsSync(dbPath)) {
        return this.db;
      }
      this.reset();
      return undefined;
    }

    if (this.db && this.dbPath !== dbPath) {
      this.reset();
    }

    if (!existsSync(dbPath)) {
      return undefined;
    }

    try {
      const handle = new DatabaseSync(dbPath, { readOnly: true });
      try {
        handle.exec(`PRAGMA busy_timeout = ${this.busyTimeoutMs}`);
      } catch {
        // Ignore pragma failures on read-only handles.
      }
      this.db = handle;
      this.dbPath = dbPath;
      return handle;
    } catch {
      return undefined;
    }
  }

  tableNames(db: DatabaseSync): Set<string> {
    if (db === this.db && this.cachedTables) {
      return this.cachedTables;
    }
    const tables = readTableNames(db);
    if (db === this.db) {
      this.cachedTables = tables;
    }
    return tables;
  }

  columnNames(db: DatabaseSync, table: string): Set<string> {
    if (db === this.db) {
      const hit = this.cachedColumns.get(table);
      if (hit) {
        return hit;
      }
    }
    const columns = readColumnNames(db, table);
    if (db === this.db) {
      this.cachedColumns.set(table, columns);
    }
    return columns;
  }
}

export function readTableNames(db: DatabaseSync): Set<string> {
  try {
    const rows = db
      .prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`)
      .all() as Array<{ name: string }>;
    return new Set(rows.map((r) => r.name));
  } catch {
    return new Set();
  }
}

export function readColumnNames(db: DatabaseSync, table: string): Set<string> {
  try {
    const rows = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{
      name: string;
    }>;
    return new Set(rows.map((r) => r.name));
  } catch {
    return new Set();
  }
}
