import { closeSync, existsSync, openSync, readFileSync, readSync, statSync } from 'node:fs';

export const DEFAULT_HEAD_BYTES = 64 * 1024;
export const DEFAULT_TAIL_BYTES = 32 * 1024;
const MAX_SNAPSHOT_CACHE_ENTRIES = 256;
const MAX_SUMMARY_CACHE_ENTRIES = 2_000;
const MAX_PATH_CACHE_ENTRIES = 2_000;

export interface FileIdentity {
  mtimeMs: number;
  size: number;
}

export interface BoundedFileSlice {
  lines: string[];
  truncated: boolean;
  size: number;
  mtimeMs: number;
}

function fileIdentity(filePath: string): FileIdentity | undefined {
  try {
    const stat = statSync(filePath);
    return { mtimeMs: stat.mtimeMs, size: stat.size };
  } catch {
    return undefined;
  }
}

function setBounded<K, V>(
  map: Map<K, V>,
  key: K,
  value: V,
  maxEntries: number,
): void {
  if (map.size >= maxEntries && !map.has(key)) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) {
      map.delete(oldest);
    }
  }
  map.set(key, value);
}

/**
 * Reads at most `maxBytes` from the beginning of a JSONL file without loading
 * the full file into memory. Drops any partial trailing line when truncated.
 */
export function readJsonlHead(
  filePath: string,
  maxBytes = DEFAULT_HEAD_BYTES,
): BoundedFileSlice | undefined {
  const identity = fileIdentity(filePath);
  if (!identity) {
    return undefined;
  }

  const readLen = Math.min(identity.size, maxBytes);
  if (readLen <= 0) {
    return { lines: [], truncated: false, size: identity.size, mtimeMs: identity.mtimeMs };
  }

  const buf = Buffer.allocUnsafe(readLen);
  let fd: number | undefined;
  let bytesRead = 0;
  try {
    fd = openSync(filePath, 'r');
    bytesRead = readSync(fd, buf, 0, readLen, 0);
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close errors.
      }
    }
  }

  const truncated = identity.size > bytesRead;
  const lines = buf.toString('utf8', 0, bytesRead).split('\n');
  if (truncated && lines.length > 1) {
    lines.pop();
  }
  return { lines, truncated, size: identity.size, mtimeMs: identity.mtimeMs };
}

/**
 * Reads at most `maxBytes` from the end of a JSONL file, dropping any partial
 * leading line so callers only inspect complete JSON lines.
 */
export function readJsonlTail(
  filePath: string,
  fileSize: number,
  maxBytes = DEFAULT_TAIL_BYTES,
): string[] {
  if (fileSize <= 0) return [];
  const start = Math.max(0, fileSize - maxBytes);
  const readLen = fileSize - start;
  const buf = Buffer.allocUnsafe(readLen);
  let fd: number | undefined;
  let bytesRead = 0;
  try {
    fd = openSync(filePath, 'r');
    bytesRead = readSync(fd, buf, 0, readLen, start);
  } catch {
    return [];
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close errors.
      }
    }
  }

  const lines = buf.toString('utf8', 0, bytesRead).split('\n');
  if (start > 0 && lines.length > 1) {
    lines.shift();
  }
  return lines;
}

interface CacheEntry<T> {
  mtimeMs: number;
  size: number;
  value: T;
}

/**
 * `(mtimeMs, size)`-keyed cache for JSONL session summaries so repeated
 * reconciles skip re-reading unchanged files.
 */
export class JsonlSummaryCache<T> {
  private readonly map = new Map<string, CacheEntry<T>>();

  get(
    filePath: string,
  ): { hit: true; value: T } | { hit: false; mtimeMs?: number; size?: number } {
    const identity = fileIdentity(filePath);
    if (!identity) {
      this.map.delete(filePath);
      return { hit: false };
    }
    const cached = this.map.get(filePath);
    if (
      cached &&
      cached.mtimeMs === identity.mtimeMs &&
      cached.size === identity.size
    ) {
      return { hit: true, value: cached.value };
    }
    return { hit: false, mtimeMs: identity.mtimeMs, size: identity.size };
  }

  set(filePath: string, mtimeMs: number, size: number, value: T): void {
    setBounded(this.map, filePath, { mtimeMs, size, value }, MAX_SUMMARY_CACHE_ENTRIES);
  }
}

/**
 * Caches a parsed transcript against its file identity (`mtimeMs` + `size`) so
 * a repeated `readHistory` on an unchanged file costs one `stat`. Callers must
 * treat the returned value as immutable.
 */
export class HistorySnapshotCache<T> {
  private readonly entries = new Map<string, CacheEntry<T>>();

  read(
    filePath: string,
    build: (identity: FileIdentity, raw: string) => T | undefined,
    cacheable: (value: T) => boolean = () => true,
    stillFresh?: (value: T, identity: FileIdentity) => boolean,
  ): T | undefined {
    const identity = fileIdentity(filePath);
    if (!identity) {
      this.entries.delete(filePath);
      return undefined;
    }

    const cached = this.entries.get(filePath);
    if (
      cached &&
      cached.mtimeMs === identity.mtimeMs &&
      cached.size === identity.size &&
      (!stillFresh || stillFresh(cached.value, identity))
    ) {
      return cached.value;
    }

    let raw: string;
    try {
      raw = readFileSync(filePath, 'utf8');
    } catch {
      this.entries.delete(filePath);
      return undefined;
    }

    const value = build(identity, raw);
    if (value === undefined) {
      this.entries.delete(filePath);
      return undefined;
    }
    if (cacheable(value)) {
      setBounded(
        this.entries,
        filePath,
        { mtimeMs: identity.mtimeMs, size: identity.size, value },
        MAX_SNAPSHOT_CACHE_ENTRIES,
      );
    } else {
      this.entries.delete(filePath);
    }
    return value;
  }

  clear(): void {
    this.entries.clear();
  }
}

/**
 * Caches `(sessionsRoot, sessionId) -> filePath` lookups so repeated
 * `readHistory` polls avoid rescanning project/session directories before
 * reaching `HistorySnapshotCache`.
 */
export class SessionPathCache {
  private readonly paths = new Map<string, string>();

  resolve(
    root: string,
    sessionId: string,
    scan: () => string | undefined,
  ): string | undefined {
    const key = `${root}\0${sessionId}`;
    const cached = this.paths.get(key);
    if (cached) {
      if (existsSync(cached)) {
        return cached;
      }
      this.paths.delete(key);
    }
    const found = scan();
    if (found) {
      setBounded(this.paths, key, found, MAX_PATH_CACHE_ENTRIES);
    }
    return found;
  }

  clear(): void {
    this.paths.clear();
  }
}
