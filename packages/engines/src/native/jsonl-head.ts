import { closeSync, openSync, readSync, statSync } from 'node:fs';

export const DEFAULT_HEAD_BYTES = 64 * 1024;
export const DEFAULT_TAIL_BYTES = 32 * 1024;
const MAX_CACHE_ENTRIES = 2_000;

export interface BoundedFileSlice {
  lines: string[];
  truncated: boolean;
  size: number;
  mtimeMs: number;
}

/**
 * Reads at most `maxBytes` from the beginning of a JSONL file without loading
 * the full file into memory. When the file exceeds `maxBytes`, any partial
 * trailing line is dropped so callers only inspect complete JSON lines.
 */
export function readJsonlHead(
  filePath: string,
  maxBytes = DEFAULT_HEAD_BYTES,
): BoundedFileSlice | undefined {
  let stat;
  try {
    stat = statSync(filePath);
  } catch {
    return undefined;
  }

  const readLen = Math.min(stat.size, maxBytes);
  if (readLen <= 0) {
    return { lines: [], truncated: false, size: stat.size, mtimeMs: stat.mtimeMs };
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

  const truncated = stat.size > bytesRead;
  const text = buf.toString('utf8', 0, bytesRead);
  const lines = text.split('\n');
  if (truncated && lines.length > 1) {
    lines.pop();
  }
  return { lines, truncated, size: stat.size, mtimeMs: stat.mtimeMs };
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
 * Lightweight `(mtimeMs, size)`-keyed cache for JSONL session summaries so
 * repeated reconciles skip re-reading unchanged files completely.
 */
export class JsonlSummaryCache<T> {
  private readonly map = new Map<string, CacheEntry<T>>();

  get(filePath: string): { hit: true; value: T } | { hit: false; mtimeMs?: number; size?: number } {
    let stat;
    try {
      stat = statSync(filePath);
    } catch {
      this.map.delete(filePath);
      return { hit: false };
    }
    const cached = this.map.get(filePath);
    if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
      return { hit: true, value: cached.value };
    }
    return { hit: false, mtimeMs: stat.mtimeMs, size: stat.size };
  }

  set(filePath: string, mtimeMs: number, size: number, value: T): void {
    if (this.map.size >= MAX_CACHE_ENTRIES && !this.map.has(filePath)) {
      const oldest = this.map.keys().next().value;
      if (oldest !== undefined) {
        this.map.delete(oldest);
      }
    }
    this.map.set(filePath, { mtimeMs, size, value });
  }
}
