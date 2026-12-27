import { describe, expect, it } from 'vitest';
import {
  buildCliInvocation,
  quoteWindowsCmdArg,
} from './spawn-cli.js';

describe('spawn-cli', () => {
  it('passes arguments directly on POSIX platforms', () => {
    const inv = buildCliInvocation('codex', ['--flag', 'hello world'], {}, 'linux');
    expect(inv).toEqual({
      file: 'codex',
      args: ['--flag', 'hello world'],
      windowsHide: false,
    });
  });

  it('spawns .exe binaries directly on Windows with windowsHide', () => {
    const inv = buildCliInvocation(
      'C:\\tools\\codex.exe',
      ['--mode', 'rpc'],
      {},
      'win32',
    );
    expect(inv.file).toBe('C:\\tools\\codex.exe');
    expect(inv.args).toEqual(['--mode', 'rpc']);
    expect(inv.windowsHide).toBe(true);
    expect(inv.windowsVerbatimArguments).toBeUndefined();
  });

  it('wraps .cmd shims through cmd.exe without shell: true', () => {
    const inv = buildCliInvocation(
      'C:\\npm\\opencode.cmd',
      ['api', 'GET', '/a b'],
      { ComSpec: 'C:\\Windows\\System32\\cmd.exe' },
      'win32',
    );
    expect(inv.file).toBe('C:\\Windows\\System32\\cmd.exe');
    expect(inv.args[0]).toBe('/d');
    expect(inv.args[1]).toBe('/s');
    expect(inv.args[2]).toBe('/c');
    expect(inv.args[3]).toBe('"C:\\npm\\opencode.cmd api GET "/a b""');
    expect(inv.windowsHide).toBe(true);
    expect(inv.windowsVerbatimArguments).toBe(true);
  });

  it('quotes arguments containing cmd.exe metacharacters', () => {
    expect(quoteWindowsCmdArg('plain')).toBe('plain');
    expect(quoteWindowsCmdArg('')).toBe('""');
    expect(quoteWindowsCmdArg('a b')).toBe('"a b"');
    expect(quoteWindowsCmdArg('a"b')).toBe('"a""b"');
    expect(quoteWindowsCmdArg('foo&bar')).toBe('"foo&bar"');
  });
});
