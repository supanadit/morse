import { deriveSessionId, type MorseSessionRecord } from '@morse/core';
import type { SessionDetail } from '@morse/protocol';
import { describe, expect, it, vi } from 'vitest';
import { EventChannel, type RuntimeEvent } from '../errors.js';
import { HotSession } from './hot-session.js';
import {
  prepareSwitchEngineForSession,
  registerSegmentContinuation,
  type EngineSwitchDeps,
} from './session-engine-switch.js';

function makeSession(): HotSession {
  const record: MorseSessionRecord = {
    id: 'parent-1',
    title: 'Test',
    cwd: '/repo',
    engineRef: { engine: 'claude', sessionId: 'c1' },
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    messageCount: 2,
  };
  const managed = new HotSession({ record });
  managed.appendMessages([
    { id: 'u1', role: 'user', text: 'hello', createdAt: '2026-01-01T00:00:00.000Z' },
    { id: 'a1', role: 'assistant', text: 'world', createdAt: '2026-01-01T00:00:01.000Z' },
  ]);
  managed.segmentEstimatedCounts = [2];
  return managed;
}

function makeDeps(managed: HotSession): EngineSwitchDeps {
  return {
    enginesService: { getOrStartEngine: vi.fn() },
    store: {
      write: vi.fn().mockResolvedValue(undefined),
      read: vi.fn().mockResolvedValue(undefined),
      remove: vi.fn().mockResolvedValue(undefined),
      markContinuation: vi.fn().mockResolvedValue(undefined),
    },
    logger: { warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() },
    defaultCwd: () => '/repo',
    ensureHotSession: vi.fn().mockResolvedValue(managed),
    refreshHotSessionFromDisk: vi.fn().mockResolvedValue(undefined),
    loadAllRemainingSegments: vi.fn().mockResolvedValue(undefined),
    ensureLiveEngineSession: vi.fn(),
    cancelPendingInteractions: vi.fn(),
    handleEngineEvent: vi.fn(),
    syncRecordMessageCounts: vi.fn(),
    emitUsage: vi.fn(),
    emitSessionUpsert: vi.fn(),
    toDetail: vi.fn(() => ({} as SessionDetail)),
  };
}

describe('session-engine-switch', () => {
  it('returns none tier when contextMode is none', async () => {
    const managed = makeSession();
    const deps = makeDeps(managed);

    const res = await prepareSwitchEngineForSession(deps, 'parent-1', {
      targetEngineId: 'codex',
      contextMode: 'none',
    });

    expect(res.tier).toBe('none');
    expect(res.summary).toBe('');
    expect(res.fromEngineId).toBe('claude');
    expect(res.toEngineId).toBe('codex');
  });

  it('rejects switching while a turn is streaming', async () => {
    const managed = makeSession();
    managed.streaming = true;
    const deps = makeDeps(managed);

    await expect(
      prepareSwitchEngineForSession(deps, 'parent-1', {
        targetEngineId: 'codex',
      }),
    ).rejects.toThrow(/currently running/i);
  });

  it('marks continuation and removes orphan record when segment id differs from parent', async () => {
    const seg = { engine: 'codex', sessionId: 'child-codex' };
    const derived = deriveSessionId(seg);
    const markContinuation = vi.fn().mockResolvedValue(undefined);
    const remove = vi.fn().mockResolvedValue(undefined);

    await registerSegmentContinuation(
      {
        read: vi.fn().mockResolvedValue({ id: derived } as MorseSessionRecord),
        remove,
        markContinuation,
      },
      seg,
      'parent-1',
    );

    expect(markContinuation).toHaveBeenCalledWith(derived, 'parent-1');
    expect(remove).toHaveBeenCalledWith(derived);
  });
});
