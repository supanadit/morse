import { appendFileSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DEFAULT_PORT, parseArgs, parsePort, splitFlag } from './args.js';
import { formatUrl, isPortFree, probeHostFor, resolvePort } from './network.js';
import {
  readAppendedBytes,
  readState,
  removeState,
  tailLog,
  writeState,
  type ServerState,
} from './state.js';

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

  it('defaults command to start and rejects missing flag values or unknown args', () => {
    expect(parseArgs([]).command).toBe('start');
    expect(() => parseArgs(['--port'])).toThrow(/needs a value/);
    expect(() => parseArgs(['--nope'])).toThrow(/Unknown argument/);
  });
});

describe('state and byte-safe log reading', () => {
  it('writes, reads, validates, and removes ServerState', () => {
    const dir = makeTempDir();
    const stateFile = join(dir, 'nested', 'server.json');
    const state: ServerState = {
      pid: 1234,
      port: DEFAULT_PORT,
      host: '127.0.0.1',
      url: 'http://127.0.0.1:4399',
      startedAt: '2026-12-27T00:00:00.000Z',
      logFile: join(dir, 'server.log'),
      instance: 'abc',
    };

    expect(readState(stateFile)).toBeNull();
    writeState(stateFile, state);
    expect(readState(stateFile)).toEqual(state);

    writeFileSync(stateFile, JSON.stringify({ pid: 'bad' }), 'utf8');
    expect(readState(stateFile)).toBeNull();

    removeState(stateFile);
    expect(readState(stateFile)).toBeNull();
  });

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
  it('maps wildcard hosts to loopback and formats IPv4/IPv6 URLs', () => {
    expect(probeHostFor('0.0.0.0')).toBe('127.0.0.1');
    expect(probeHostFor('::')).toBe('127.0.0.1');
    expect(probeHostFor('10.0.0.5')).toBe('10.0.0.5');

    expect(formatUrl('0.0.0.0', 4399)).toBe('http://127.0.0.1:4399');
    expect(formatUrl('127.0.0.1', 3020)).toBe('http://127.0.0.1:3020');
    expect(formatUrl('::1', 3020)).toBe('http://[::1]:3020');
  });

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
    } finally {
      await new Promise<void>((resolve) => blocker.close(() => resolve()));
    }
  });
});
