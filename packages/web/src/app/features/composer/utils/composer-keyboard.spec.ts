import { describe, expect, it } from 'vitest';
import { cycleIndex } from './composer-keyboard';

describe('cycleIndex', () => {
  it('wraps forward and backward across the list bounds', () => {
    expect(cycleIndex(0, 3, 1)).toBe(1);
    expect(cycleIndex(2, 3, 1)).toBe(0);
    expect(cycleIndex(0, 3, -1)).toBe(2);
  });

  it('returns 0 for empty lists', () => {
    expect(cycleIndex(4, 0, 1)).toBe(0);
    expect(cycleIndex(4, 0, -1)).toBe(0);
  });
});
