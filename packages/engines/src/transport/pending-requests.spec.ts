import { describe, expect, it, vi } from 'vitest';
import { PendingRequestMap } from './pending-requests.js';

describe('PendingRequestMap', () => {
  it('resolves and rejects tracked requests and clears size', async () => {
    const pending = new PendingRequestMap<number, string>();
    const okPromise = pending.track(1, 'req-1');
    const errPromise = pending.track(2, 'req-2');

    expect(pending.size).toBe(2);
    expect(pending.resolve(1, 'done')).toBe(true);
    expect(pending.resolve(999, 'missing')).toBe(false);
    expect(pending.reject(2, new Error('boom'))).toBe(true);
    expect(pending.size).toBe(0);

    await expect(okPromise).resolves.toBe('done');
    await expect(errPromise).rejects.toThrow('boom');
  });

  it('rejects requests that exceed timeoutMs and clears timers on resolve', async () => {
    vi.useFakeTimers();
    try {
      const pending = new PendingRequestMap<string, string>();
      const slow = pending.track('slow', 'ACP request "ping"', 50);
      const fast = pending.track('fast', 'ACP request "fast"', 50);

      pending.resolve('fast', 'ok');
      await expect(fast).resolves.toBe('ok');

      vi.advanceTimersByTime(50);
      await expect(slow).rejects.toThrow(
        'ACP request "ping" timed out after 50ms.',
      );
      expect(pending.size).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('rejects all pending requests on disconnect', async () => {
    const pending = new PendingRequestMap<number, string>();
    const a = pending.track(1, 'a');
    const b = pending.track(2, 'b');

    pending.rejectAll(new Error('disconnected'));
    expect(pending.size).toBe(0);
    await expect(a).rejects.toThrow('disconnected');
    await expect(b).rejects.toThrow('disconnected');
  });
});
