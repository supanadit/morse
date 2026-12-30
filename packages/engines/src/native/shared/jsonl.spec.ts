import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { HistorySnapshotCache } from './jsonl.js';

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
});
