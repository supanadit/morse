import {
  appendFileSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import type { MorseSessionRecord } from './record.js';

export interface SessionStore {
  list(): Promise<MorseSessionRecord[]>;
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

  async read(id: string): Promise<MorseSessionRecord | undefined> {
    const record = this.records.get(id);
    return record ? cloneSessionRecord(record) : undefined;
  }

  async write(record: MorseSessionRecord, token?: string): Promise<void> {
    const id = record.id;
    if (typeof id !== 'string' || id.length === 0) {
      throw new Error('A session record needs an id to be stored.');
    }

    const stored = cloneSessionRecord(record);
    this.writeRecordFile(stored);
    const nextToken = token ?? this.tokenByMorseId.get(id);
    const tombstones = this.loadTombstones();
    if (tombstones.delete(id)) {
      this.writeTombstones(tombstones);
      this.deletedIds = tombstones;
    }

    if (nextToken !== undefined) {
      this.tokenByMorseId.set(id, nextToken);
    }
    this.records.set(id, stored);
    this.appendIndex({
      ...(nextToken === undefined ? {} : { token: nextToken }),
      record: stored,
    });
  }

  async remove(id: string): Promise<void> {
    if (!this.records.has(id)) {
      return;
    }
    rmSync(this.recordPath(id), { force: true });
    const nextRecords = new Map(this.records);
    nextRecords.delete(id);
    const nextTokens = new Map(this.tokenByMorseId);
    nextTokens.delete(id);
    this.rewriteIndex(nextRecords, nextTokens);
    this.records = nextRecords;
    this.tokenByMorseId = nextTokens;
  }

  async tokens(): Promise<ReadonlyMap<string, string>> {
    return this.tokenByMorseId;
  }

  async tombstones(): Promise<ReadonlySet<string>> {
    // Re-read so deletions made by another Morse process are honoured too.
    this.deletedIds = this.loadTombstones();
    return this.deletedIds;
  }

  async markDeleted(id: string): Promise<void> {
    if (!id) return;
    const tombstones = this.loadTombstones();
    if (tombstones.has(id)) return;
    tombstones.add(id);
    this.writeTombstones(tombstones);
    this.deletedIds = tombstones;
  }

  async continuations(): Promise<ReadonlyMap<string, string>> {
    // Re-read so continuation segments written by another Morse process
    // (e.g. VS Code extension vs web server) are honoured immediately.
    this.continuationParents = this.loadContinuations();
    return this.continuationParents;
  }

  async markContinuation(
    derivedId: string,
    parentSessionId: string,
  ): Promise<void> {
    if (!derivedId || !parentSessionId || derivedId === parentSessionId) return;
    const map = this.loadContinuations();
    if (map.get(derivedId) === parentSessionId) return;
    map.set(derivedId, parentSessionId);
    this.writeContinuations(map);
    this.continuationParents = map;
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

  private nextTempPath(target: string): string {
    this.tempSequence += 1;
    return `${target}.${process.pid}.${this.tempSequence}.tmp`;
  }

  private writeContinuations(continuations: ReadonlyMap<string, string>): void {
    const obj: Record<string, string> = {};
    for (const [key, value] of continuations.entries()) {
      obj[key] = value;
    }
    writeFileAtomic(
      this.continuationsFile,
      JSON.stringify(obj),
      this.nextTempPath(this.continuationsFile),
    );
  }

  private loadTombstones(): Set<string> {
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

  private writeTombstones(tombstones: ReadonlySet<string>): void {
    writeFileAtomic(
      this.tombstonesFile,
      JSON.stringify([...tombstones]),
      this.nextTempPath(this.tombstonesFile),
    );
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

  private appendIndex(line: IndexLine): void {
    try {
      mkdirSync(dirname(this.indexFile), { recursive: true });
      appendFileSync(this.indexFile, `${JSON.stringify(line)}\n`, 'utf8');
      this.indexLines += 1;
    } catch (error) {
      this.onError?.('appendIndex', error);
    }
  }

  private rewriteIndex(
    records: ReadonlyMap<string, MorseSessionRecord>,
    tokens: ReadonlyMap<string, string>,
  ): void {
    const lines = [...records.values()]
      .map((record) => {
        const token = tokens.get(record.id);
        return JSON.stringify({
          ...(token === undefined ? {} : { token }),
          record,
        });
      })
      .join('\n');
    writeFileAtomic(
      this.indexFile,
      lines.length === 0 ? '' : `${lines}\n`,
      this.nextTempPath(this.indexFile),
    );
    this.indexLines = records.size;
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

  async read(id: string): Promise<MorseSessionRecord | undefined> {
    const record = this.records.get(id);
    return record ? cloneSessionRecord(record) : undefined;
  }

  async write(record: MorseSessionRecord, token?: string): Promise<void> {
    this.records.set(record.id, cloneSessionRecord(record));
    this.deletedIds.delete(record.id);
    if (token !== undefined) {
      this.tokenMap.set(record.id, token);
    }
  }

  async remove(id: string): Promise<void> {
    this.records.delete(id);
    this.tokenMap.delete(id);
  }

  async tokens(): Promise<ReadonlyMap<string, string>> {
    return this.tokenMap;
  }

  async tombstones(): Promise<ReadonlySet<string>> {
    return this.deletedIds;
  }

  async markDeleted(id: string): Promise<void> {
    if (id) this.deletedIds.add(id);
  }

  async continuations(): Promise<ReadonlyMap<string, string>> {
    return this.continuationMap;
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
