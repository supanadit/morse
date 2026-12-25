import { mkdtempSync, rmSync, writeFileSync, appendFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  JsonlSummaryCache,
  readJsonlHead,
  readJsonlTail,
} from './jsonl-head.js';

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'morse-jsonl-head-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('jsonl-head bounded readers & cache', () => {
  it('reads bounded head and tail of a large JSONL file without torn lines', () => {
    const dir = createTempDir();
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
    // Every returned head line must be valid JSON (partial trailing line dropped).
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
    const dir = createTempDir();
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
});
