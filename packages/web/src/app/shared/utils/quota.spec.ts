import { describe, expect, it } from 'vitest';
import {
  formatQuotaPercent,
  formatQuotaUpdatedAgo,
  formatResetClock,
  formatResetCountdown,
  quotaLevel,
} from './quota';

describe('quota formatting helpers', () => {
  it('formats percentages and threshold levels for remaining quota', () => {
    expect(formatQuotaPercent(0.957)).toBe('95.7%');
    expect(formatQuotaPercent(1)).toBe('100%');
    expect(formatQuotaPercent(0.1056)).toBe('10.6%');
    expect(quotaLevel(0.95)).toBe('ok');
    expect(quotaLevel(0.2)).toBe('warn');
    expect(quotaLevel(0.1)).toBe('danger');
  });

  it('formats reset countdowns relative to now', () => {
    const now = Date.parse('2026-12-23T02:54:00Z');
    expect(formatResetCountdown('2026-12-29T07:20:00Z', now)).toBe(
      'Resets in 6d 4h',
    );
    expect(formatResetCountdown('2026-12-23T07:32:00Z', now)).toBe(
      'Resets in 4h 38m',
    );
    expect(formatResetCountdown('2026-12-23T02:50:00Z', now)).toBe(
      'Resets soon',
    );
    expect(formatResetCountdown(undefined, now)).toBeUndefined();
  });

  it('formats local reset clocks and updated-ago labels', () => {
    const now = Date.parse('2026-12-23T02:54:00Z');
    expect(formatResetClock('2026-12-23T07:32:00Z', now)).toBeTruthy();
    expect(formatResetClock(undefined, now)).toBeUndefined();
    expect(formatQuotaUpdatedAgo('2026-12-23T02:53:40Z', now)).toBe(
      'Updated just now',
    );
    expect(formatQuotaUpdatedAgo('2026-12-23T02:49:00Z', now)).toBe(
      'Updated 5m ago',
    );
  });
});
