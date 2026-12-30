import type { MorseSessionRecord } from '@morse/core';
import type { SessionMessage } from '@morse/protocol';
import { describe, expect, it } from 'vitest';
import { HotSession } from './hot-session.js';
import {
  computeSessionUsage,
  computeTotalVirtualMessageCount,
  computeUnloadedPrefixCount,
  recordSessionTurnSpeed,
  sliceVirtualMessages,
  toSessionSummary,
} from './session-projection.js';

const msg = (
  id: string,
  role: SessionMessage['role'],
  text: string,
): SessionMessage => ({
  id,
  role,
  text,
  createdAt: '2026-12-27T00:00:00.000Z',
});

describe('session-projection', () => {
  it('computes unloaded prefix counts and slices virtual message pages', () => {
    const state = {
      loadedFromSegment: 2,
      segmentEstimatedCounts: [5, 3, 4],
      messages: [msg('d1', 'handoff', ''), msg('u1', 'user', 'hi'), msg('a1', 'assistant', 'ok')],
    };

    // Unloaded segment 0 (5 msgs + 1 divider) + segment 1 (3 msgs) = 9
    expect(computeUnloadedPrefixCount(state)).toBe(9);
    expect(computeTotalVirtualMessageCount(state)).toBe(12);

    const page = sliceVirtualMessages(state, { limit: 2 });
    expect(page.messages.map((m) => m.id)).toEqual(['u1', 'a1']);
    expect(page.firstMessageIndex).toBe(10);
    expect(page.totalMessages).toBe(12);
    expect(page.hasMoreMessages).toBe(true);

    const beforeIdPage = sliceVirtualMessages(state, { beforeId: 'a1', limit: 2 });
    expect(beforeIdPage.messages.map((m) => m.id)).toEqual(['d1', 'u1']);
    expect(beforeIdPage.firstMessageIndex).toBe(9);
  });

  it('projects summaries, counts tool calls, and records turn speed', () => {
    const record: MorseSessionRecord = {
      version: 2,
      id: 'opencode:s1',
      title: 'Test',
      cwd: '/repo',
      engineRef: { engine: 'opencode', sessionId: 's1' },
      createdAt: 1000,
      updatedAt: 2000,
      messageCount: 1,
    };

    const summary = toSessionSummary(record, {
      loadedFromSegment: 0,
      segmentEstimatedCounts: [2],
      messages: [msg('u1', 'user', 'hi'), msg('a1', 'assistant', 'yo')],
      streaming: true,
    });
    expect(summary.messageCount).toBe(2);
    expect(summary.active).toBe(true);
    expect(summary.streaming).toBe(true);

    const usage = computeSessionUsage({
      messages: [
        msg('u1', 'user', 'hi'),
        {
          ...msg('a1', 'assistant', 'done'),
          steps: [
            { id: 't1', kind: 'thought', title: 'Thinking' },
            { id: 't2', kind: 'tool', title: 'Read' },
          ],
        },
      ],
      usage: { outputTokens: 100 },
    });
    expect(usage).toMatchObject({
      totalMessages: 2,
      userMessages: 1,
      assistantMessages: 1,
      toolCalls: 1,
      outputTokens: 100,
    });

    // A mid-transcript role flip (range replacement that keeps the tail) must
    // invalidate the memoized counts.
    const live = new HotSession({
      record: {
        version: 2,
        id: 'memo',
        title: 'Memo',
        cwd: '/repo',
        engineRef: { engine: 'codex', sessionId: 'memo' },
        createdAt: 1,
        updatedAt: 1,
        messageCount: 3,
      },
    });
    live.appendMessages([
      msg('u1', 'user', 'one'),
      msg('a1', 'assistant', 'two'),
      msg('u2', 'user', 'three'),
    ]);
    expect(computeSessionUsage(live)).toMatchObject({
      userMessages: 2,
      assistantMessages: 1,
    });

    live.replaceMessageRange(1, 1, [msg('c1', 'compaction', 'summary')]);
    expect(computeSessionUsage(live)).toMatchObject({
      userMessages: 2,
      assistantMessages: 0,
      totalMessages: 3,
    });

    // Memoized counts must follow in-place transcript mutations.
    const plain = {
      messages: [msg('u1', 'user', 'hi'), msg('a1', 'assistant', 'streaming')],
      usage: {},
    };
    expect(computeSessionUsage(plain).toolCalls).toBe(0);

    plain.messages.at(-1)!.steps = [{ id: 't1', kind: 'tool', title: 'Run' }];
    expect(computeSessionUsage(plain).toolCalls).toBe(1);

    plain.messages.push(msg('u2', 'user', 'next'));
    expect(computeSessionUsage(plain).userMessages).toBe(2);

    plain.messages[plain.messages.length - 1] = {
      ...msg('c2', 'compaction', 'summary'),
    };
    const rewritten = computeSessionUsage(plain);
    expect(rewritten.userMessages).toBe(1);
    expect(rewritten.totalMessages).toBe(3);

    const speedTarget = {
      turnStartedAtMs: 1000,
      turnStartOutputTokens: 0,
      usage: { outputTokens: 100 },
    };
    recordSessionTurnSpeed(speedTarget, 3000);
    expect(speedTarget.usage?.speed).toMatchObject({
      avgTokensPerSecond: 50,
      peakTokensPerSecond: 50,
      slowestTokensPerSecond: 50,
      lastTokensPerSecond: 50,
    });
  });
});
