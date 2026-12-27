import type { MorseSessionRecord } from '@morse/core';
import { describe, expect, it, vi } from 'vitest';
import { EventChannel, type RuntimeEvent } from '../errors.js';
import {
  applyReplayEvent,
  cancelPendingInteractions,
  findHotSessionByEngineSessionId,
  handleEngineEvent,
  type StreamSessionState,
} from './session-stream-handler.js';

function makeSession(
  id: string,
  streaming = false,
): StreamSessionState {
  const record: MorseSessionRecord = {
    version: 2,
    id,
    title: 'Test',
    cwd: '/repo',
    engineRef: { engine: 'codex', sessionId: `eng-${id}` },
    createdAt: 1,
    updatedAt: 1,
    messageCount: 0,
  };
  return {
    record,
    messages: [],
    events$: new EventChannel<RuntimeEvent>(),
    streaming,
  };
}

describe('session-stream-handler', () => {
  it('matches sole streaming session when engineSessionId is omitted', () => {
    const s1 = makeSession('a', false);
    const s2 = makeSession('b', true);
    const sessions = new Map([
      ['a', s1],
      ['b', s2],
    ]);

    expect(findHotSessionByEngineSessionId(sessions, undefined)).toBe(s2);
    expect(findHotSessionByEngineSessionId(sessions, 'eng-a')).toBe(s1);
  });

  it('ignores non-usage streaming chunks when not streaming', () => {
    const managed = makeSession('a', false);
    const emitActivity = vi.fn();

    handleEngineEvent(
      { enginesService: {}, emitActivity, emitUsage: vi.fn() },
      managed,
      {
        type: 'update',
        payload: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'banner' },
        },
      },
    );

    expect(managed.messages).toHaveLength(0);
    expect(emitActivity).not.toHaveBeenCalled();
  });

  it('captures hidden handoff output without polluting transcript', () => {
    const managed = makeSession('a', true);
    managed.handoffCapture = { text: '' };

    handleEngineEvent(
      { enginesService: {}, emitActivity: vi.fn(), emitUsage: vi.fn() },
      managed,
      {
        type: 'update',
        payload: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'summary part' },
        },
      },
    );

    expect(managed.handoffCapture.text).toBe('summary part');
    expect(managed.messages).toHaveLength(0);
  });

  it('replays user and assistant text chunks into transcript messages', () => {
    const managed = makeSession('a', false);

    applyReplayEvent(managed, {
      type: 'update',
      payload: {
        sessionUpdate: 'user_message_chunk',
        content: { type: 'text', text: 'hi' },
      },
    });
    applyReplayEvent(managed, {
      type: 'update',
      payload: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'hello' },
      },
    });

    expect(managed.messages).toHaveLength(2);
    expect(managed.messages[0]?.role).toBe('user');
    expect(managed.messages[0]?.text).toBe('hi');
    expect(managed.messages[1]?.role).toBe('assistant');
    expect(managed.messages[1]?.text).toBe('hello');
  });

  it('cancels pending interactions and clears the map', () => {
    const managed = makeSession('a', true);
    const resolve = vi.fn();
    managed.pendingInteractions = new Map([
      [
        'i1',
        {
          interaction: {
            id: 'i1',
            sessionId: 'a',
            kind: 'permission',
            title: 'Allow?',
            createdAt: '2026-01-01T00:00:00.000Z',
          },
          resolve,
        },
      ],
    ]);

    cancelPendingInteractions(managed);

    expect(resolve).toHaveBeenCalledWith({ action: 'cancel' });
    expect(managed.pendingInteractions.size).toBe(0);
  });
});
