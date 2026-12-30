import { readFileSync, statSync } from 'node:fs';

export interface FileIdentity {
  mtimeMs: number;
  size: number;
}

const MAX_CACHE_ENTRIES = 256;

function fileIdentity(filePath: string): FileIdentity | undefined {
  try {
    const stat = statSync(filePath);
    return { mtimeMs: stat.mtimeMs, size: stat.size };
  } catch {
    return undefined;
  }
}

/**
 * Caches a parsed transcript against its file identity (`mtimeMs` + `size`) so a
 * repeated `readHistory` on an unchanged file costs one `stat` instead of a
 * full read and parse. Callers must treat the returned value as immutable: the
 * identical instance is handed out on every hit.
 *
 * An in-place rewrite that preserves both `size` and `mtimeMs` is
 * indistinguishable from "unchanged" — the same assumption `JsonlSummaryCache`
 * already makes for session summaries.
 */
export class HistorySnapshotCache<T> {
  private readonly entries = new Map<
    string,
    { mtimeMs: number; size: number; value: T }
  >();

  /**
   * `cacheable` may veto caching for values whose meaning decays with wall-clock
   * time (e.g. a `streaming: true` history that must re-evaluate its window).
   */
  read(
    filePath: string,
    build: (identity: FileIdentity, raw: string) => T | undefined,
    cacheable: (value: T) => boolean = () => true,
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
      cached.size === identity.size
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
      this.store(filePath, identity, value);
    } else {
      this.entries.delete(filePath);
    }
    return value;
  }

  clear(): void {
    this.entries.clear();
  }

  private store(filePath: string, identity: FileIdentity, value: T): void {
    if (this.entries.size >= MAX_CACHE_ENTRIES && !this.entries.has(filePath)) {
      const oldest = this.entries.keys().next().value;
      if (oldest !== undefined) {
        this.entries.delete(oldest);
      }
    }
    this.entries.set(filePath, {
      mtimeMs: identity.mtimeMs,
      size: identity.size,
      value,
    });
  }
}
