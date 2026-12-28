import { describe, expect, it } from 'vitest';
import { resolveAcpCompactCommand } from './engine.js';

describe('resolveAcpCompactCommand', () => {
  it('resolves the advertised compact command', () => {
    expect(resolveAcpCompactCommand('claude', [{ name: 'compact' }])).toBe(
      'compact',
    );
  });

  it('resolves engine-specific aliases such as Hermes /compress', () => {
    expect(resolveAcpCompactCommand('hermes', [{ name: 'compress' }])).toBe(
      'compress',
    );
    expect(resolveAcpCompactCommand('hermes', [{ name: 'compact' }])).toBe(
      'compact',
    );
    expect(resolveAcpCompactCommand('hermes', [{ name: 'help' }])).toBeUndefined();
  });

  it('excludes engines handled by native compaction tiers', () => {
    expect(resolveAcpCompactCommand('pi', [{ name: 'compact' }])).toBeUndefined();
    expect(resolveAcpCompactCommand('opencode', [])).toBe('compact');
  });
});
