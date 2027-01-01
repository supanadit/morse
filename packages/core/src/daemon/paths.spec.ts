import { describe, expect, it } from 'vitest';
import { daemonUrl, morseControlPath, morseDaemonPaths, probeHostFor } from './paths.js';

describe('daemon paths', () => {
  it('derives state, log and control locations from MORSE_HOME', () => {
    const paths = morseDaemonPaths({ MORSE_HOME: '/tmp/morse-home' }, 'linux');
    expect(paths.dataDir).toBe('/tmp/morse-home');
    expect(paths.stateFile).toBe('/tmp/morse-home/server.json');
    expect(paths.logFile).toBe('/tmp/morse-home/logs/server.log');
    expect(paths.controlPath).toBe('/tmp/morse-home/run/control.sock');
  });

  it('isolates named pipes per data dir on Windows', () => {
    const first = morseControlPath({ MORSE_HOME: 'C:\\a' }, 'win32');
    const second = morseControlPath({ MORSE_HOME: 'C:\\b' }, 'win32');
    expect(first).toMatch(/^\\\\\.\\pipe\\morse-control-[0-9a-f]{12}$/);
    expect(first).not.toBe(second);
    expect(morseControlPath({ MORSE_HOME: 'C:\\a' }, 'win32')).toBe(first);
  });

  it('maps wildcard bindings to loopback and formats IPv4/IPv6 URLs', () => {
    expect(probeHostFor('0.0.0.0')).toBe('127.0.0.1');
    expect(probeHostFor('::')).toBe('127.0.0.1');
    expect(probeHostFor('10.0.0.5')).toBe('10.0.0.5');

    expect(daemonUrl('0.0.0.0', 4399)).toBe('http://127.0.0.1:4399');
    expect(daemonUrl('127.0.0.1', 3020)).toBe('http://127.0.0.1:3020');
    expect(daemonUrl('::1', 3020)).toBe('http://[::1]:3020');
  });
});
