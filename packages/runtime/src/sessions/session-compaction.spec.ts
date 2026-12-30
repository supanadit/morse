import type { EnginesRuntime } from '../engines/engines-runtime.js';
import type { MorseSessionRecord } from '@morse/core';
import { describe, expect, it, vi } from 'vitest';
import { HotSession } from './hot-session.js';
import {
  finalizeTurnCompaction,
  type CompactionDeps,
} from './session-compaction.js';

function makeRecord(): MorseSessionRecord {
  return {
    version: 2,
    id: 'sess-1',
    title: 'Compaction',
    cwd: '/repo',
    engineRef: { engine: 'hermes', sessionId: 'h-1' },
    createdAt: 1,
    updatedAt: 1,
    messageCount: 2,
  };
}

function makeSession(): HotSession {
  const session = new HotSession({ record: makeRecord() });
  session.appendMessages([
    {
      id: 'u1',
      role: 'user',
      text: '/compress',
      createdAt: '2026-01-01T00:00:00.000Z',
    },
    {
      id: 'a1',
      role: 'assistant',
      text: 'Context compressed: 42k -> 8k tokens',
      createdAt: '2026-01-01T00:00:01.000Z',
    },
  ]);
  session.activeAssistantMessageId = 'a1';
  return session;
}

function makeDeps(
  readSessionHistory: CompactionDeps['enginesService']['readSessionHistory'],
): CompactionDeps {
  return {
    enginesService: {
      readSessionHistory,
    } as unknown as EnginesRuntime,
    logger: { warn: vi.fn() },
    defaultCwd: () => '/repo',
    activeSegmentIndex: () => 0,
    ensureLiveEngineSession: vi.fn(),
    emitActivity: vi.fn(),
    runHiddenHandoffPrompt: vi.fn(),
    relayToEngineSegment: vi.fn(),
  } as unknown as CompactionDeps;
}

describe('finalizeTurnCompaction', () => {
  it('rewrites the pending assistant message from engine-native compaction storage', async () => {
    const session = makeSession();
    const resolveSummary = vi.fn().mockResolvedValue({
      summary: '## Summary\nCompacted by Hermes',
      tokensBefore: 12345,
    });

    await finalizeTurnCompaction(makeDeps(vi.fn().mockResolvedValue(undefined)), session, {
      assistantId: 'a1',
      resolveSummary,
    });

    expect(resolveSummary).toHaveBeenCalledWith(
      'Context compressed: 42k -> 8k tokens',
    );
    const compaction = session.findMessage('a1');
    expect(compaction?.role).toBe('compaction');
    expect(compaction?.text).toBe('## Summary\nCompacted by Hermes');
    expect(compaction?.tokensBefore).toBe(12345);
    expect(session.activeAssistantMessageId).toBeUndefined();
  });

  it('prefers a compaction already persisted to local history over the resolver', async () => {
    const session = makeSession();
    const resolveSummary = vi.fn();
    const readSessionHistory = vi.fn().mockResolvedValue({
      messages: [
        {
          id: 'c1',
          role: 'compaction',
          text: 'Persisted summary',
          createdAt: '2026-01-01T00:00:02.000Z',
        },
      ],
    });

    await finalizeTurnCompaction(makeDeps(readSessionHistory), session, {
      assistantId: 'a1',
      resolveSummary,
    });

    expect(resolveSummary).not.toHaveBeenCalled();
    expect(session.findMessage('c1')?.text).toBe('Persisted summary');
    expect(session.findMessage('a1')?.role).toBe('assistant');
  });
});
