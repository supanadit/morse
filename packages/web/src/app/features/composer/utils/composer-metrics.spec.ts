import { describe, expect, it } from 'vitest';
import {
  computeThroughputSample,
  formatSpeedSummary,
  formatWorkingElapsed,
  type ThroughputSample,
} from './composer-metrics';

describe('composer-metrics', () => {
  it('formats elapsed working duration cleanly', () => {
    expect(formatWorkingElapsed(undefined, 1000)).toBe('0.0s');
    expect(formatWorkingElapsed(1000, 1400)).toBe('0.4s');
    expect(formatWorkingElapsed(1000, 6200)).toBe('5.2s');
    expect(formatWorkingElapsed(1000, 76_000)).toBe('1m 15s');
  });

  it('computes rolling token/s throughput once minimum window elapses', () => {
    const samples: ThroughputSample[] = [];
    expect(computeThroughputSample(samples, 0, 0)).toBeUndefined();
    expect(computeThroughputSample(samples, 250, 40)).toBeUndefined();
    // 1000ms elapsed, 400 chars = 100 tokens => 100 t/s
    expect(computeThroughputSample(samples, 1000, 400)).toBe(100);
  });

  it('formats speed summary from output tokens and rate', () => {
    expect(formatSpeedSummary(undefined)).toBeNull();
    expect(
      formatSpeedSummary({
        outputTokens: 320,
        speed: { lastTokensPerSecond: 42.34 },
      } as never),
    ).toBe('↓320 · 42.3 t/s');
  });
});
