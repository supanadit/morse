import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  HistorySnapshotCache,
  JsonlSummaryCache,
  SessionPathCache,
  readJsonlHead,
  readJsonlTail,
} from './jsonl.js';

const tempDirs: string[] = [];

function createTempFile(content: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'morse-jsonl-'));
  tempDirs.push(dir);
  const file = join(dir, 'transcript.jsonl');
  writeFileSync(file, content);
  return file;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('HistorySnapshotCache', () => {
  it('reuses the parsed snapshot while the file identity is unchanged', () => {
    const file = createTempFile('{"a":1}\n');
    const cache = new HistorySnapshotCache<{ count: number }>();
    let builds = 0;
    const build = (_identity: unknown, raw: string) => {
      builds += 1;
      return { count: raw.split('\n').filter(Boolean).length };
    };

    const first = cache.read(file, build);
    const second = cache.read(file, build);

    expect(second).toBe(first);
    expect(first?.count).toBe(1);
    expect(builds).toBe(1);
  });

  it('rebuilds after the file grows and drops the entry when it disappears', () => {
    const file = createTempFile('{"a":1}\n');
    const cache = new HistorySnapshotCache<{ count: number }>();
    const build = (_identity: unknown, raw: string) => ({
      count: raw.split('\n').filter(Boolean).length,
    });

    expect(cache.read(file, build)?.count).toBe(1);
    writeFileSync(file, '{"a":1}\n{"a":2}\n');
    expect(cache.read(file, build)?.count).toBe(2);

    rmSync(file, { force: true });
    expect(cache.read(file, build)).toBeUndefined();
  });

  it('does not cache values the caller marks as time-sensitive', () => {
    const file = createTempFile('{"streaming":true}\n');
    const cache = new HistorySnapshotCache<{ streaming: boolean }>();
    let builds = 0;

    const read = () =>
      cache.read(
        file,
        () => {
          builds += 1;
          return { streaming: true };
        },
        (value) => !value.streaming,
      );

    read();
    read();
    expect(builds).toBe(2);
  });

  it('reuses a cached snapshot while stillFresh holds and rebuilds once stale', () => {
    const file = createTempFile('{"streaming":true}\n');
    const cache = new HistorySnapshotCache<{ streaming: boolean }>();
    let builds = 0;
    let fresh = true;

    const read = () =>
      cache.read(
        file,
        () => {
          builds += 1;
          return { streaming: fresh };
        },
        () => true,
        () => fresh,
      );

    const first = read();
    const second = read();
    expect(second).toBe(first);
    expect(builds).toBe(1);

    fresh = false;
    const third = read();
    expect(third).not.toBe(first);
    expect(third?.streaming).toBe(false);
    expect(builds).toBe(2);
  });
});

describe('readJsonlHead / readJsonlTail / JsonlSummaryCache / SessionPathCache', () => {
  it('reads bounded head and tail of a large JSONL file without torn lines', () => {
    const dir = mkdtempSync(join(tmpdir(), 'morse-jsonl-head-'));
    tempDirs.push(dir);
    const filePath = join(dir, 'large.jsonl');
    const first = JSON.stringify({ type: 'session', id: 's-big', cwd: '/tmp/big' });
    const filler = JSON.stringify({ type: 'message', text: 'x'.repeat(2048) });
    const last = JSON.stringify({ type: 'session_info', name: 'Renamed late' });

    const content = [first, ...Array.from({ length: 80 }, () => filler), last].join('\n') + '\n';
    writeFileSync(filePath, content, 'utf8');

    const head = readJsonlHead(filePath, 4096);
    expect(head).toBeDefined();
    expect(head!.truncated).toBe(true);
    expect(head!.lines.length).toBeGreaterThanOrEqual(2);
    expect(JSON.parse(head!.lines[0]!)).toEqual({
      type: 'session',
      id: 's-big',
      cwd: '/tmp/big',
    });
    for (const line of head!.lines) {
      if (line.trim()) {
        expect(() => JSON.parse(line)).not.toThrow();
      }
    }

    const tail = readJsonlTail(filePath, head!.size, 4096);
    const nonEmptyTail = tail.filter((l) => l.trim().length > 0);
    expect(nonEmptyTail.length).toBeGreaterThanOrEqual(1);
    expect(JSON.parse(nonEmptyTail.at(-1)!)).toEqual({
      type: 'session_info',
      name: 'Renamed late',
    });
  });

  it('caches summaries by (mtimeMs, size) and invalidates when file changes', () => {
    const dir = mkdtempSync(join(tmpdir(), 'morse-jsonl-summary-'));
    tempDirs.push(dir);
    const filePath = join(dir, 'cached.jsonl');
    writeFileSync(filePath, '{"id":"1"}\n', 'utf8');

    const cache = new JsonlSummaryCache<{ title: string }>();
    const first = cache.get(filePath);
    expect(first.hit).toBe(false);
    cache.set(filePath, first.mtimeMs!, first.size!, { title: 'v1' });

    const second = cache.get(filePath);
    expect(second).toEqual({ hit: true, value: { title: 'v1' } });

    appendFileSync(filePath, '{"id":"2"}\n', 'utf8');
    const third = cache.get(filePath);
    expect(third.hit).toBe(false);
  });

  it('caches session file path lookups and rescans when the file is removed', () => {
    const file = createTempFile('{"id":"s1"}\n');
    const cache = new SessionPathCache();
    let scans = 0;
    const scan = () => {
      scans += 1;
      return file;
    };

    expect(cache.resolve('/root', 's1', scan)).toBe(file);
    expect(cache.resolve('/root', 's1', scan)).toBe(file);
    expect(scans).toBe(1);

    rmSync(file, { force: true });
    expect(cache.resolve('/root', 's1', () => undefined)).toBeUndefined();
  });
});
