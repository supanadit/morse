import { appendFileSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DEFAULT_PORT, parseArgs, parsePort, splitFlag } from './args.js';
import { readAppendedBytes, tailLog } from './logs.js';
import { isPortFree, resolvePort } from './network.js';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'morse-web-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('args', () => {
  it('splits inline flags with = and leaves positional args untouched', () => {
    expect(splitFlag('--port=3020')).toEqual(['--port', '3020']);
    expect(splitFlag('-p=8080')).toEqual(['-p', '8080']);
    expect(splitFlag('start=foo')).toEqual(['start=foo', undefined]);
  });

  it('parses valid ports and rejects out-of-range or non-integer values', () => {
    expect(parsePort('4399', '--port')).toBe(4399);
    expect(() => parsePort('0', '--port')).toThrow(/Invalid port/);
    expect(() => parsePort('70000', '--port')).toThrow(/Invalid port/);
    expect(() => parsePort('abc', '--port')).toThrow(/Invalid port/);
  });

  it('parses commands and flags cleanly', () => {
    const opts = parseArgs(['restart', '--port=3020', '--lan', '--force', '--json']);
    expect(opts.command).toBe('restart');
    expect(opts.port).toBe(3020);
    expect(opts.lan).toBe(true);
    expect(opts.force).toBe(true);
    expect(opts.json).toBe(true);
  });

  it('parses --all as terminate-instead-of-park, off by default', () => {
    expect(parseArgs(['stop']).all).toBe(false);
    const opts = parseArgs(['stop', '--all']);
    expect(opts.command).toBe('stop');
    expect(opts.all).toBe(true);
  });

  it('defaults command to start and rejects missing flag values or unknown args', () => {
    expect(parseArgs([]).command).toBe('start');
    expect(() => parseArgs(['--port'])).toThrow(/needs a value/);
    expect(() => parseArgs(['--nope'])).toThrow(/Unknown argument/);
  });
});

describe('byte-safe log reading', () => {
  it('reads appended bytes accurately even after multi-byte UTF-8 characters', () => {
    const dir = makeTempDir();
    const logFile = join(dir, 'server.log');
    writeFileSync(logFile, 'morse — v2.0.0 🚀 ready…\n', 'utf8');
    const initialOffset = statSync(logFile).size;

    const appended = 'listening on http://127.0.0.1:4399\n';
    appendFileSync(logFile, appended, 'utf8');

    const result = readAppendedBytes(logFile, initialOffset);
    expect(result.chunk).toBe(appended);
    expect(result.nextOffset).toBe(statSync(logFile).size);

    // No new bytes returns empty chunk without advancing
    expect(readAppendedBytes(logFile, result.nextOffset)).toEqual({
      chunk: '',
      nextOffset: result.nextOffset,
    });

    // Truncated/rotated file resets offset to 0 and reads from beginning
    writeFileSync(logFile, 'rotated\n', 'utf8');
    expect(readAppendedBytes(logFile, result.nextOffset)).toEqual({
      chunk: 'rotated\n',
      nextOffset: statSync(logFile).size,
    });
  });

  it('tails the requested number of lines and returns empty string when missing', () => {
    const dir = makeTempDir();
    const logFile = join(dir, 'server.log');
    expect(tailLog(logFile)).toBe('');
    writeFileSync(logFile, 'l1\nl2\nl3\nl4\n', 'utf8');
    expect(tailLog(logFile, 3)).toBe('l3\nl4');
  });
});

describe('network helpers', () => {
  it('detects occupied ports and rejects explicit occupied port requests', async () => {
    const blocker = createServer();
    await new Promise<void>((resolve) => blocker.listen(0, '127.0.0.1', resolve));
    const port = (blocker.address() as AddressInfo).port;
    try {
      expect(await isPortFree('127.0.0.1', port)).toBe(false);
      await expect(resolvePort('127.0.0.1', port, undefined)).rejects.toThrow(/already in use/);
      await expect(resolvePort('127.0.0.1', undefined, port)).rejects.toThrow(/MORSE_PORT/);
      const free = await resolvePort('127.0.0.1', undefined, undefined, port);
      expect(free).toBeGreaterThan(port);
      expect(free).toBeLessThanOrEqual(port + 50);
      expect(DEFAULT_PORT).toBe(4399);
    } finally {
      await new Promise<void>((resolve) => blocker.close(() => resolve()));
    }
  });
});
