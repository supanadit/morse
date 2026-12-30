import type { Engine, EngineSession, MorseSessionRecord } from '@morse/core';
import type { SessionDetail, SessionMessage } from '@morse/protocol';
import { describe, expect, it, vi } from 'vitest';
import { EventChannel, type RuntimeEvent } from '../errors.js';
import { HotSession } from './hot-session.js';
import {
  editSessionMessage,
  forkSessionMessage,
  type MutationDeps,
} from './session-mutations.js';

function makeManaged(): HotSession {
  const record: MorseSessionRecord = {
    version: 2,
    id: 'sess-1',
    title: 'Original',
    cwd: '/repo',
    engineRef: { engine: 'codex', sessionId: 'c1' },
    createdAt: 1,
    updatedAt: 1,
    messageCount: 2,
  };
  const managed = new HotSession({ record });
  managed.appendMessages([
    { id: 'u1', role: 'user', text: 'first prompt', createdAt: '2026-01-01T00:00:00.000Z' },
    { id: 'a1', role: 'assistant', text: 'first reply', createdAt: '2026-01-01T00:00:01.000Z' },
  ]);
  managed.segmentEstimatedCounts = [2];
  return managed;
}

function makeDeps(
  managed: HotSession,
  engineOverrides: Partial<Engine> = {},
): MutationDeps {
  const forkedEngineSession = {
    id: 'forked-1',
    models: [],
    modes: [],
    thinkingLevels: [],
  } as unknown as EngineSession;

  const engine = {
    id: 'codex',
    name: 'Codex',
    capabilities: { messageFork: true, messageEdit: true },
    createSession: vi.fn().mockResolvedValue(forkedEngineSession),
    forkSession: vi.fn().mockResolvedValue(forkedEngineSession),
    revertSession: vi.fn().mockResolvedValue(undefined),
    ...engineOverrides,
  } as unknown as Engine;

  return {
    enginesService: {
      getOrStartEngine: vi.fn().mockResolvedValue(engine),
    },
    store: { write: vi.fn().mockResolvedValue(undefined) },
    defaultCwd: () => '/repo',
    ensureHotSession: vi.fn().mockResolvedValue(managed),
    refreshHotSessionFromDisk: vi.fn().mockResolvedValue(undefined),
    attachHotSession: vi.fn(
      (record: MorseSessionRecord, engineSession: EngineSession) =>
        new HotSession({ record, engineSession }),
    ),
    emitSessionUpsert: vi.fn(),
    toDetail: vi.fn(() => ({} as SessionDetail)),
    sendPrompt: vi.fn().mockResolvedValue({} as SessionMessage),
  };
}

describe('session-mutations', () => {
  it('forks from the first message of the active segment by creating a fresh session', async () => {
    const managed = makeManaged();
    const deps = makeDeps(managed);

    const res = await forkSessionMessage(deps, 'sess-1', { messageId: 'u1' });

    expect(res.seedText).toBe('first prompt');
    expect(deps.store.write).toHaveBeenCalledTimes(1);
    expect(deps.emitSessionUpsert).toHaveBeenCalledTimes(1);
  });

  it('rejects editing when a turn is already streaming', async () => {
    const managed = makeManaged();
    managed.streaming = true;
    const deps = makeDeps(managed);

    await expect(
      editSessionMessage(deps, 'sess-1', { messageId: 'u1', text: 'updated' }),
    ).rejects.toThrow(/already running/i);
  });

  it('reverts and re-sends prompt text when editing a valid user message', async () => {
    const managed = makeManaged();
    const deps = makeDeps(managed);

    await editSessionMessage(deps, 'sess-1', {
      messageId: 'u1',
      text: 'edited prompt',
    });

    expect(managed.messages).toHaveLength(0);
    expect(deps.sendPrompt).toHaveBeenCalledWith('sess-1', {
      text: 'edited prompt',
    });
  });
});
