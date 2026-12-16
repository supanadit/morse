import { describe, expect, it } from 'vitest';
import { canonicalCwdKey, normalizeDisplayCwd, projectBaseName } from './cwd';

describe('cwd normalization', () => {
  it('merges Windows URI-style, lowercase-drive, and backslash variants to one key', () => {
    const variants = [
      '/F:/Personal/NodeJS/morse',
      'f:\\Personal\\NodeJS\\morse',
      'F:\\Personal\\NodeJS\\morse',
      'F:/Personal/NodeJS/morse/',
      'f:/personal/nodejs/morse',
    ];

    const keys = new Set(variants.map((v) => canonicalCwdKey(v)));
    expect(keys.size).toBe(1);
    expect([...keys][0]).toBe('f:/personal/nodejs/morse');
  });

  it('normalizes Windows display paths to uppercase drive + backslashes', () => {
    expect(normalizeDisplayCwd('/F:/Personal/NodeJS/morse')).toBe(
      'F:\\Personal\\NodeJS\\morse',
    );
    expect(normalizeDisplayCwd('f:\\Personal\\NodeJS\\morse\\')).toBe(
      'F:\\Personal\\NodeJS\\morse',
    );
    expect(normalizeDisplayCwd('/C:/Users/SAP')).toBe('C:\\Users\\SAP');
    expect(normalizeDisplayCwd('/C:/')).toBe('C:\\');
  });

  it('preserves POSIX paths and case sensitivity', () => {
    expect(normalizeDisplayCwd('/home/user/Morse/')).toBe('/home/user/Morse');
    expect(canonicalCwdKey('/home/user/Morse/')).toBe('/home/user/Morse');
    expect(canonicalCwdKey('/home/user/morse')).not.toBe(
      canonicalCwdKey('/home/user/Morse'),
    );
    expect(normalizeDisplayCwd('/')).toBe('/');
    expect(canonicalCwdKey('/')).toBe('/');
  });

  it('extracts project basename cleanly across formats', () => {
    expect(projectBaseName('/F:/Personal/NodeJS/morse')).toBe('morse');
    expect(projectBaseName('C:\\Users\\SAP')).toBe('SAP');
    expect(projectBaseName('/home/user/repo/')).toBe('repo');
  });
});
