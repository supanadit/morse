import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { QueuedPromptItem, SessionQueueState } from '@morse/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import { SessionQueueManager } from './session-queue-manager.js';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'morse-queue-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('SessionQueueManager', () => {
  it('enqueues, reorders, removes, and persists queue state across instances', async () => {
    const dir = makeTempDir();
    const file = join(dir, 'queues.json');
    const emitted: SessionQueueState[] = [];

    const qm = new SessionQueueManager(file, {
      canDrain: () => false,
      onQueueChanged: (state) => emitted.push(state),
      dispatchItem: async () => {},
      dispatchOverride: async () => {},
      dispatchContinueAnswer: async () => {},
    });

    qm.enqueue('s1', { text: 'first' });
    const afterSecond = qm.enqueue('s1', { text: 'second' });
    const [first, second] = afterSecond.queue;

    const reordered = qm.reorder('s1', second!.id, first!.id);
    expect(reordered.queue.map((i) => i.text)).toEqual(['second', 'first']);

    await qm.flush();

    const reloaded = new SessionQueueManager(file, {
      canDrain: () => false,
      onQueueChanged: () => {},
      dispatchItem: async () => {},
      dispatchOverride: async () => {},
      dispatchContinueAnswer: async () => {},
    });
    expect(reloaded.getState('s1').queue.map((i) => i.text)).toEqual([
      'second',
      'first',
    ]);

    const afterRemove = qm.remove('s1', second!.id);
    expect(afterRemove.queue.map((i) => i.text)).toEqual(['first']);
    expect(emitted.length).toBeGreaterThanOrEqual(3);
  });

  it('pauses on failed dispatch and re-queues the failed item at head', async () => {
    const dispatched: QueuedPromptItem[] = [];
    let shouldFail = true;

    const qm = new SessionQueueManager(undefined, {
      canDrain: () => true,
      onQueueChanged: () => {},
      dispatchItem: async (_id, item) => {
        if (shouldFail) {
          throw new Error('boom');
        }
        dispatched.push(item);
      },
      dispatchOverride: async () => {},
      dispatchContinueAnswer: async () => {},
    });

    qm.enqueue('s1', { text: 'retry me' });
    await new Promise((r) => setTimeout(r, 10));
    expect(qm.getState('s1').paused).toBe('failed');
    expect(qm.getState('s1').queue.map((i) => i.text)).toEqual(['retry me']);

    shouldFail = false;
    await qm.continue('s1');
    expect(dispatched.map((i) => i.text)).toEqual(['retry me']);
    expect(qm.getState('s1').queue).toEqual([]);
  });

  it('respects stop requests when consuming turn failure pauses', () => {
    const qm = new SessionQueueManager(undefined, {
      canDrain: () => false,
      onQueueChanged: () => {},
      dispatchItem: async () => {},
      dispatchOverride: async () => {},
      dispatchContinueAnswer: async () => {},
    });

    qm.requestStop('s1');
    expect(qm.consumeStopAndPause('s1')).toBe('stopped');
    expect(qm.consumeStopAndPause('s1')).toBe('failed');
    expect(qm.getState('s1').paused).toBe('failed');
    qm.resume('s1');
    expect(qm.getState('s1').paused).toBeUndefined();
  });
});
