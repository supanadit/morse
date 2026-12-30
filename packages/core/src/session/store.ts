import {
  appendFileSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import type { MorseSessionRecord } from './record.js';

export interface SessionStore {
  list(): Promise<MorseSessionRecord[]>;
  /**
   * Live, uncloned records for in-process projections (listings, reconcile
   * plans). Consumers must treat them as immutable and must not retain them
   * across writes; use {@link list} for anything that mutates or leaves the
   * process. Falls back to {@link list} when a store does not implement it.
   */
  peekAll?(): Promise<readonly MorseSessionRecord[]>;
  read(id: string): Promise<MorseSessionRecord | undefined>;
  write(record: MorseSessionRecord, token?: string): Promise<void>;
  remove(id: string): Promise<void>;
  tokens(): Promise<ReadonlyMap<string, string>>;
  /** Ids the user explicitly deleted; reconcile must never re-add them. */
  tombstones(): Promise<ReadonlySet<string>>;
  markDeleted(id: string): Promise<void>;
  /**
   * Derived engine-session ids owned by continuation segments of multi-engine
   * sessions (`derivedSegmentId -> parentMorseId`). Reconcile and sidebar
   * listing must never surface these as standalone sessions.
   */
  continuations?(): Promise<ReadonlyMap<string, string>>;
  markContinuation?(derivedId: string, parentSessionId: string): Promise<void>;
  reload?(): Promise<void>;
  /**
   * Writes a batch of records with one index append for the whole batch.
   * Falls back to per-record `write` when a store does not implement it.
   */
  writeMany?(
    records: readonly MorseSessionRecord[],
    tokens?: ReadonlyMap<string, string>,
  ): Promise<void>;
  /** Removes a batch of ids with a single index rewrite for the whole batch. */
  removeMany?(ids: readonly string[]): Promise<void>;
  /** Records a batch of tombstones with one file read/modify/write. */
  markDeletedMany?(ids: readonly string[]): Promise<void>;
}

/**
 * Records for in-process projections: clone-free when the store supports
 * {@link SessionStore.peekAll}, otherwise a defensive copy via `list()`.
 */
export function readSessionRecords(
  store: Pick<SessionStore, 'list' | 'peekAll'>,
): Promise<readonly MorseSessionRecord[]> {
  return store.peekAll?.() ?? store.list();
}

const RECORDS_DIR = 'records';
const INDEX_FILE = 'index.jsonl';
const TOMBSTONES_FILE = 'deleted.json';
const CONTINUATIONS_FILE = 'continuations.json';
const COMPACT_LINES = 2_048;

interface IndexLine {
  token?: string;
  record: MorseSessionRecord;
}

function cloneSessionRecord(record: MorseSessionRecord): MorseSessionRecord {
  return {
    ...record,
    engineRef: { ...record.engineRef },
    ...(record.segments
      ? {
          segments: record.segments.map((segment) => ({
            ...segment,
            ...(segment.handoff ? { handoff: { ...segment.handoff } } : {}),
          })),
        }
      : {}),
  };
}

function fileMtimeMs(path: string): number {
  try {
    return statSync(path).mtimeMs;
  } catch {
    return 0;
  }
}

function writeFileAtomic(
  target: string,
  content: string,
  tempPath: string,
): void {
  try {
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(tempPath, content, 'utf8');
    renameSync(tempPath, target);
  } catch (error) {
    try {
      rmSync(tempPath, { force: true });
    } catch {
      // Preserve the original write/rename error.
    }
    throw error;
  }
}

export interface FileSessionStoreOptions {
  /**
   * Optional diagnostic callback invoked when a non-fatal best-effort operation
   * fails (e.g. skipping a corrupt record/index line, index append failure, or
   * startup compaction failure).
   */
  onError?: (context: string, error: unknown) => void;
}

/**
 * File-backed {@link SessionStore} compatible with Morse v1 (`master`) `~/.morse/sessions`:
 * - `records/<2-char-shard>/<id>.json` (atomic temp-file + rename)
 * - `index.jsonl` (append-only `{ token?, record }` lines, compacted on load when overgrown)
 */
export class FileSessionStore implements SessionStore {
  private records: Map<string, MorseSessionRecord>;
  private tokenByMorseId: Map<string, string>;
  private deletedIds: Set<string>;
  private continuationParents: Map<string, string>;
  private indexLines = 0;
  private tempSequence = 0;
  /** mtime of `deleted.json` last read, so unchanged files are not re-parsed. */
  private tombstonesMtimeMs = -1;
  /** mtime of `continuations.json` last read. */
  private continuationsMtimeMs = -1;
  private readonly recordsDir: string;
  private readonly indexFile: string;
  private readonly tombstonesFile: string;
  private readonly continuationsFile: string;
  private readonly onError?: (context: string, error: unknown) => void;

  constructor(rootDir: string, options: FileSessionStoreOptions = {}) {
    this.onError = options.onError;
    this.recordsDir = join(rootDir, RECORDS_DIR);
    this.indexFile = join(rootDir, INDEX_FILE);
    this.tombstonesFile = join(rootDir, TOMBSTONES_FILE);
    this.continuationsFile = join(rootDir, CONTINUATIONS_FILE);
    const loaded = this.load();
    this.records = loaded.records;
    this.tokenByMorseId = loaded.tokens;
    this.indexLines = loaded.indexLines;
    this.deletedIds = this.loadTombstones();
    this.continuationParents = this.loadContinuations();
  }

  async list(): Promise<MorseSessionRecord[]> {
    return [...this.records.values()].map(cloneSessionRecord);
  }

  async peekAll(): Promise<readonly MorseSessionRecord[]> {
    return [...this.records.values()];
  }

  async read(id: string): Promise<MorseSessionRecord | undefined> {
    const record = this.records.get(id);
    return record ? cloneSessionRecord(record) : undefined;
  }

  async write(record: MorseSessionRecord, token?: string): Promise<void> {
    await this.writeMany(
      [record],
      token === undefined ? undefined : new Map([[record.id, token]]),
    );
  }

  async writeMany(
    records: readonly MorseSessionRecord[],
    tokens?: ReadonlyMap<string, string>,
  ): Promise<void> {
    for (const record of records) {
      this.assertRecordId(record);
    }

    // Write every record before clearing tombstones: a failed batch must not
    // un-delete sessions whose record never reached the disk.
    const tombstones = this.freshTombstones();
    const lines = records.map((record) =>
      this.commitRecord(record, tokens?.get(record.id)),
    );

    let resurrected = false;
    for (const record of records) {
      if (tombstones.delete(record.id)) {
        resurrected = true;
      }
    }
    if (resurrected) {
      this.persistTombstones(tombstones);
    }

    this.appendIndex(lines);
  }

  async remove(id: string): Promise<void> {
    await this.removeMany([id]);
  }

  async removeMany(ids: readonly string[]): Promise<void> {
    const removable = new Set<string>();
    for (const id of ids) {
      if (this.records.has(id)) removable.add(id);
    }
    if (removable.size === 0) {
      return;
    }

    // Rewrite the index first: a failed write must leave memory untouched.
    this.rewriteIndex(this.records, this.tokenByMorseId, removable);
    for (const id of removable) {
      rmSync(this.recordPath(id), { force: true });
      this.records.delete(id);
      this.tokenByMorseId.delete(id);
    }
  }

  async tokens(): Promise<ReadonlyMap<string, string>> {
    return this.tokenByMorseId;
  }

  async tombstones(): Promise<ReadonlySet<string>> {
    // Always re-read: deletions made by another Morse process must be honoured.
    // Callers get a snapshot: later writes mutate the store's own set in place.
    this.deletedIds = this.loadTombstones();
    return new Set(this.deletedIds);
  }

  async markDeleted(id: string): Promise<void> {
    await this.markDeletedMany([id]);
  }

  async markDeletedMany(ids: readonly string[]): Promise<void> {
    const tombstones = this.freshTombstones();
    let added = false;
    for (const id of ids) {
      if (!id || tombstones.has(id)) continue;
      tombstones.add(id);
      added = true;
    }
    if (added) {
      this.persistTombstones(tombstones);
    }
  }

  async continuations(): Promise<ReadonlyMap<string, string>> {
    // Always re-read: continuation segments written by another Morse process
    // (e.g. VS Code extension vs web server) must be honoured immediately.
    // Callers get a snapshot: later writes mutate the store's own map in place.
    this.continuationParents = this.loadContinuations();
    return new Map(this.continuationParents);
  }

  async markContinuation(
    derivedId: string,
    parentSessionId: string,
  ): Promise<void> {
    if (!derivedId || !parentSessionId || derivedId === parentSessionId) return;
    const map = this.freshContinuations();
    if (map.get(derivedId) === parentSessionId) return;
    map.set(derivedId, parentSessionId);
    this.persistContinuations(map);
  }

  async reload(): Promise<void> {
    const loaded = this.load();
    this.records = loaded.records;
    this.tokenByMorseId = loaded.tokens;
    this.indexLines = loaded.indexLines;
    this.deletedIds = this.loadTombstones();
    this.continuationParents = this.loadContinuations();
  }

  private loadContinuations(): Map<string, string> {
    this.continuationsMtimeMs = fileMtimeMs(this.continuationsFile);
    try {
      const parsed: unknown = JSON.parse(
        readFileSync(this.continuationsFile, 'utf8'),
      );
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const out = new Map<string, string>();
        for (const [key, value] of Object.entries(
          parsed as Record<string, unknown>,
        )) {
          if (typeof value === 'string' && key && value && key !== value) {
            out.set(key, value);
          }
        }
        return out;
      }
    } catch {
      // No continuations file yet, or it is unreadable.
    }
    return new Map<string, string>();
  }

  /**
   * Continuations as last read, re-parsed only when `continuations.json` was
   * touched by another Morse process since.
   */
  private freshContinuations(): Map<string, string> {
    if (fileMtimeMs(this.continuationsFile) !== this.continuationsMtimeMs) {
      this.continuationParents = this.loadContinuations();
    }
    return this.continuationParents;
  }

  private nextTempPath(target: string): string {
    this.tempSequence += 1;
    return `${target}.${process.pid}.${this.tempSequence}.tmp`;
  }

  private persistContinuations(
    continuations: ReadonlyMap<string, string>,
  ): void {
    const obj: Record<string, string> = {};
    for (const [key, value] of continuations.entries()) {
      obj[key] = value;
    }
    writeFileAtomic(
      this.continuationsFile,
      JSON.stringify(obj),
      this.nextTempPath(this.continuationsFile),
    );
    this.continuationsMtimeMs = fileMtimeMs(this.continuationsFile);
    this.continuationParents = new Map(continuations);
  }

  private loadTombstones(): Set<string> {
    this.tombstonesMtimeMs = fileMtimeMs(this.tombstonesFile);
    try {
      const parsed: unknown = JSON.parse(
        readFileSync(this.tombstonesFile, 'utf8'),
      );
      if (Array.isArray(parsed)) {
        return new Set(
          parsed.filter((value): value is string => typeof value === 'string'),
        );
      }
    } catch {
      // No tombstone file yet, or it is unreadable.
    }
    return new Set<string>();
  }

  /**
   * Tombstones as last read, re-parsed only when `deleted.json` was touched by
   * another Morse process since. Every record write consults this set to clear
   * a stale tombstone when the user resurrects a session.
   */
  private freshTombstones(): Set<string> {
    if (fileMtimeMs(this.tombstonesFile) !== this.tombstonesMtimeMs) {
      this.deletedIds = this.loadTombstones();
    }
    return this.deletedIds;
  }

  private persistTombstones(tombstones: Set<string>): void {
    writeFileAtomic(
      this.tombstonesFile,
      JSON.stringify([...tombstones]),
      this.nextTempPath(this.tombstonesFile),
    );
    this.tombstonesMtimeMs = fileMtimeMs(this.tombstonesFile);
    this.deletedIds = tombstones;
  }

  private recordPath(id: string): string {
    return join(this.recordsDir, id.slice(0, 2), `${id}.json`);
  }

  private load(): {
    records: Map<string, MorseSessionRecord>;
    tokens: Map<string, string>;
    indexLines: number;
  } {
    const records = new Map<string, MorseSessionRecord>();
    let shards: string[] = [];
    try {
      shards = readdirSync(this.recordsDir);
    } catch {
      // First run with no records directory yet.
    }

    for (const shard of shards) {
      let files: string[] = [];
      try {
        files = readdirSync(join(this.recordsDir, shard));
      } catch {
        continue;
      }
      for (const file of files) {
        if (!file.endsWith('.json')) {
          continue;
        }
        const record = this.readRecordFile(shard, file);
        if (record !== undefined) {
          records.set(record.id, record);
        }
      }
    }

    const tokens = new Map<string, string>();
    let indexLines = 0;
    for (const line of this.readIndex()) {
      indexLines += 1;
      const record = line.record;
      if (typeof record.id !== 'string' || record.id.length === 0) {
        continue;
      }
      if (line.token !== undefined) {
        tokens.set(record.id, line.token);
      }
    }

    if (indexLines > COMPACT_LINES && indexLines > records.size * 2) {
      try {
        this.rewriteIndex(records, tokens);
        indexLines = records.size;
      } catch (error) {
        this.onError?.('compactIndex', error);
      }
    }

    return { records, tokens, indexLines };
  }

  private readIndex(): IndexLine[] {
    let raw: string;
    try {
      raw = readFileSync(this.indexFile, 'utf8');
    } catch {
      return [];
    }

    const lines: IndexLine[] = [];
    for (const line of raw.split('\n')) {
      if (line.length === 0) {
        continue;
      }
      try {
        const parsed: unknown = JSON.parse(line);
        if (parsed !== null && typeof parsed === 'object') {
          const candidate = parsed as IndexLine;
          if (typeof candidate.record === 'object' && candidate.record !== null) {
            lines.push(candidate);
          }
        }
      } catch (error) {
        this.onError?.('readIndexLine', error);
      }
    }
    return lines;
  }

  private readRecordFile(
    shard: string,
    file: string,
  ): MorseSessionRecord | undefined {
    let raw: string;
    try {
      raw = readFileSync(join(this.recordsDir, shard, file), 'utf8');
    } catch {
      return undefined;
    }

    try {
      const parsed: unknown = JSON.parse(raw);
      if (parsed !== null && typeof parsed === 'object') {
        const record = parsed as MorseSessionRecord;
        if (typeof record.id === 'string' && record.id.length > 0) {
          return record;
        }
      }
    } catch (error) {
      this.onError?.(`readRecordFile:${shard}/${file}`, error);
    }
    return undefined;
  }

  private writeRecordFile(record: MorseSessionRecord): void {
    const target = this.recordPath(record.id);
    writeFileAtomic(target, JSON.stringify(record), this.nextTempPath(target));
  }

  private assertRecordId(record: MorseSessionRecord): void {
    if (typeof record.id !== 'string' || record.id.length === 0) {
      throw new Error('A session record needs an id to be stored.');
    }
  }

  private commitRecord(
    record: MorseSessionRecord,
    token: string | undefined,
  ): IndexLine {
    this.assertRecordId(record);
    const id = record.id;
    const stored = cloneSessionRecord(record);
    this.writeRecordFile(stored);

    const nextToken = token ?? this.tokenByMorseId.get(id);
    if (nextToken !== undefined) {
      this.tokenByMorseId.set(id, nextToken);
    }
    this.records.set(id, stored);
    return {
      ...(nextToken === undefined ? {} : { token: nextToken }),
      record: stored,
    };
  }

  private appendIndex(lines: readonly IndexLine[]): void {
    if (lines.length === 0) {
      return;
    }
    try {
      mkdirSync(dirname(this.indexFile), { recursive: true });
      appendFileSync(
        this.indexFile,
        lines.map((line) => `${JSON.stringify(line)}\n`).join(''),
        'utf8',
      );
      this.indexLines += lines.length;
    } catch (error) {
      this.onError?.('appendIndex', error);
    }
  }

  private rewriteIndex(
    records: ReadonlyMap<string, MorseSessionRecord>,
    tokens: ReadonlyMap<string, string>,
    removed?: ReadonlySet<string>,
  ): void {
    const lines: string[] = [];
    for (const record of records.values()) {
      if (removed?.has(record.id)) continue;
      const token = tokens.get(record.id);
      lines.push(
        JSON.stringify({
          ...(token === undefined ? {} : { token }),
          record,
        }),
      );
    }
    writeFileAtomic(
      this.indexFile,
      lines.length === 0 ? '' : `${lines.join('\n')}\n`,
      this.nextTempPath(this.indexFile),
    );
    this.indexLines = lines.length;
  }
}

/**
 * Lightweight in-memory {@link SessionStore} for unit tests.
 */
export class InMemorySessionStore implements SessionStore {
  private readonly records = new Map<string, MorseSessionRecord>();
  private readonly tokenMap = new Map<string, string>();
  private readonly deletedIds = new Set<string>();
  private readonly continuationMap = new Map<string, string>();

  async list(): Promise<MorseSessionRecord[]> {
    return [...this.records.values()].map(cloneSessionRecord);
  }

  async peekAll(): Promise<readonly MorseSessionRecord[]> {
    return [...this.records.values()];
  }

  async read(id: string): Promise<MorseSessionRecord | undefined> {
    const record = this.records.get(id);
    return record ? cloneSessionRecord(record) : undefined;
  }

  async write(record: MorseSessionRecord, token?: string): Promise<void> {
    await this.writeMany(
      [record],
      token === undefined ? undefined : new Map([[record.id, token]]),
    );
  }

  async writeMany(
    records: readonly MorseSessionRecord[],
    tokens?: ReadonlyMap<string, string>,
  ): Promise<void> {
    for (const record of records) {
      this.records.set(record.id, cloneSessionRecord(record));
      this.deletedIds.delete(record.id);
      const token = tokens?.get(record.id);
      if (token !== undefined) {
        this.tokenMap.set(record.id, token);
      }
    }
  }

  async remove(id: string): Promise<void> {
    await this.removeMany([id]);
  }

  async removeMany(ids: readonly string[]): Promise<void> {
    for (const id of ids) {
      this.records.delete(id);
      this.tokenMap.delete(id);
    }
  }

  async tokens(): Promise<ReadonlyMap<string, string>> {
    return this.tokenMap;
  }

  async tombstones(): Promise<ReadonlySet<string>> {
    return new Set(this.deletedIds);
  }

  async markDeleted(id: string): Promise<void> {
    await this.markDeletedMany([id]);
  }

  async markDeletedMany(ids: readonly string[]): Promise<void> {
    for (const id of ids) {
      if (id) this.deletedIds.add(id);
    }
  }

  async continuations(): Promise<ReadonlyMap<string, string>> {
    return new Map(this.continuationMap);
  }

  async markContinuation(
    derivedId: string,
    parentSessionId: string,
  ): Promise<void> {
    if (derivedId && parentSessionId && derivedId !== parentSessionId) {
      this.continuationMap.set(derivedId, parentSessionId);
    }
  }
}
