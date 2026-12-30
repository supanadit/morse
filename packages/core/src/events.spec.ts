import { describe, expect, it } from 'vitest';
import { ListenerSet } from './events.js';

describe('ListenerSet', () => {
  it('does not notify listeners added during an emit but still notifies removed ones', () => {
    const set = new ListenerSet<number>();
    const seen: string[] = [];
    const late = (): void => {
      seen.push('late');
    };
    let offSecond = (): void => {};

    set.add(() => {
      seen.push('first');
      offSecond();
      set.add(late);
    });
    offSecond = set.add(() => seen.push('second'));

    set.emit(1);
    expect(seen).toEqual(['first', 'second']);

    set.emit(2);
    expect(seen).toEqual(['first', 'second', 'first', 'late']);
  });

  it('restores delivery after clear()', () => {
    const set = new ListenerSet<number>();
    const seen: number[] = [];
    set.add((value) => seen.push(value));

    set.emit(1);
    set.clear();
    expect(set.size).toBe(0);
    set.emit(2);

    set.add((value) => seen.push(value * 10));
    set.emit(3);
    expect(seen).toEqual([1, 30]);
  });

  it('unsubscribing twice is idempotent', () => {
    const set = new ListenerSet<number>();
    const off = set.add(() => {});
    off();
    off();
    expect(set.size).toBe(0);
  });
});
