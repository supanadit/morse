import type { MorseSessionRecord } from '@morse/core';
import { describe, expect, it, vi } from 'vitest';
import { EventChannel, type RuntimeEvent } from '../errors.js';
import { HotSession } from './hot-session.js';
import {
  applyReplayEvent,
  cancelPendingInteractions,
  findHotSessionByEngineSessionId,
  handleEngineEvent,
  isAcpExternalActive,
  isSilentStreamingTurn,
  SILENT_ACP_STREAM_QUIET_MS,
} from './session-stream-handler.js';

function makeSession(id: string, streaming = false): HotSession {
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
  const managed = new HotSession({ record });
  managed.streaming = streaming;
  return managed;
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

  it('emits initial session/message then compact session/message-delta events without raw session/update spam', () => {
    const managed = makeSession('a', true);
    const emitted: RuntimeEvent[] = [];
    managed.events$.subscribe((ev) => emitted.push(ev));
    const deps = {
      enginesService: {},
      emitActivity: vi.fn(),
      emitUsage: vi.fn(),
    };

    handleEngineEvent(deps, managed, {
      type: 'session/update',
      payload: {
        sessionUpdate: 'agent_thought_chunk',
        content: { type: 'text', text: 'First ' },
      },
    });
    handleEngineEvent(deps, managed, {
      type: 'session/update',
      payload: {
        sessionUpdate: 'agent_thought_chunk',
        content: { type: 'text', text: 'thought' },
      },
    });
    handleEngineEvent(deps, managed, {
      type: 'session/update',
      payload: {
        sessionUpdate: 'tool_call',
        toolCallId: 'tool-1',
        title: 'read src/a.ts',
        kind: 'read',
        status: 'in_progress',
      },
    });
    handleEngineEvent(deps, managed, {
      type: 'session/update',
      payload: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'Done!' },
      },
    });

    expect(emitted.map((e) => e.type)).toEqual([
      'session/message',
      'session/message-delta',
      'session/message-delta',
      'session/message-delta',
    ]);
    expect(emitted[0]?.data).not.toHaveProperty('steps');
    expect(emitted[0]?.data).not.toHaveProperty('thinking');
    expect(emitted[1]?.data).toMatchObject({
      kind: 'thought_delta',
      chunk: 'thought',
    });
    expect(emitted[2]?.data).toMatchObject({
      kind: 'step_upsert',
      step: { id: 'tool-1', title: 'Read', preview: 'src/a.ts' },
    });
    expect(
      (emitted[2]?.data as { completedThoughts?: unknown[] }).completedThoughts,
    ).toHaveLength(1);
    expect(emitted[3]?.data).toMatchObject({
      kind: 'text_delta',
      chunk: 'Done!',
    });
  });

  it('accepts unsolicited ACP wake updates when enabled without merging into previous turn', () => {
    const managed = makeSession('a', false);
    managed.allowUnsolicitedUpdates = true;
    managed.appendMessage({
      id: 'prev-a',
      role: 'assistant',
      text: 'Earlier reply',
      createdAt: '2026-01-01T00:00:00.000Z',
    });
    managed.activeAssistantMessageId = 'prev-a';

    const emitted: RuntimeEvent[] = [];
    managed.events$.subscribe((ev) => emitted.push(ev));
    const emitActivity = vi.fn();
    const emitSessionUpsert = vi.fn();
    const scheduleExternalSettle = vi.fn();

    handleEngineEvent(
      {
        enginesService: {},
        emitActivity,
        emitUsage: vi.fn(),
        emitSessionUpsert,
        scheduleExternalSettle,
      },
      managed,
      {
        type: 'session/update',
        sessionId: 'eng-a',
        payload: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'Wake result' },
        },
      },
    );

    expect(managed.externalStreaming).toBe(true);
    expect(managed.externalSource).toBe('acp');
    expect(isAcpExternalActive(managed)).toBe(true);
    expect(managed.messages).toHaveLength(2);
    expect(managed.messages[0]?.text).toBe('Earlier reply');
    expect(managed.messages[1]?.text).toBe('Wake result');
    expect(emitSessionUpsert).toHaveBeenCalledTimes(1);
    expect(emitActivity).toHaveBeenCalledWith(managed, {
      sessionId: 'a',
      status: 'typing',
      detail: 'Writing...',
    });
    expect(scheduleExternalSettle).toHaveBeenCalledTimes(1);
    expect(emitted.map((e) => e.type)).toEqual(['session/message']);
  });

  it('detects silent OpenClaw streaming turns and resets on live chunks', () => {
    const managed = makeSession('oc', true);
    managed.record.engineRef.engine = 'openclaw';
    managed.turnStartedAtMs = 1_000;

    expect(isSilentStreamingTurn(managed, 1_000 + SILENT_ACP_STREAM_QUIET_MS - 1)).toBe(false);
    expect(isSilentStreamingTurn(managed, 1_000 + SILENT_ACP_STREAM_QUIET_MS)).toBe(true);

    // Non-OpenClaw engines do not trigger silent disk fallback.
    const codex = makeSession('cx', true);
    codex.turnStartedAtMs = 1_000;
    expect(isSilentStreamingTurn(codex, 1_000 + SILENT_ACP_STREAM_QUIET_MS * 2)).toBe(false);

    // Receiving a live chunk updates lastEngineEventAt and clears silence.
    handleEngineEvent(
      {
        enginesService: {},
        emitActivity: vi.fn(),
        emitUsage: vi.fn(),
      },
      managed,
      {
        type: 'session/update',
        sessionId: 'eng-oc',
        payload: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'Working...' },
        },
      },
    );
    expect(managed.lastEngineEventAt).toBeDefined();
    expect(isSilentStreamingTurn(managed, managed.lastEngineEventAt! + 1_000)).toBe(false);
  });

  it('drops trailing unsolicited ACP updates while an abort fence is active', () => {
    const managed = makeSession('a', false);
    managed.allowUnsolicitedUpdates = true;
    managed.turn.setAbortingPromptSeq(3);
    const emitActivity = vi.fn();
    const emitSessionUpsert = vi.fn();
    const scheduleExternalSettle = vi.fn();

    handleEngineEvent(
      {
        enginesService: {},
        emitActivity,
        emitUsage: vi.fn(),
        emitSessionUpsert,
        scheduleExternalSettle,
      },
      managed,
      {
        type: 'session/update',
        sessionId: 'eng-a',
        payload: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'tool-1',
          title: 'schedule',
          status: 'in_progress',
        },
      },
    );

    expect(managed.externalStreaming).toBeUndefined();
    expect(managed.messages).toHaveLength(0);
    expect(emitActivity).not.toHaveBeenCalled();
    expect(emitSessionUpsert).not.toHaveBeenCalled();
    expect(scheduleExternalSettle).not.toHaveBeenCalled();

    // Once the cancelled prompt settles and clears the fence, future updates flow.
    managed.turn.setAbortingPromptSeq(undefined);
    handleEngineEvent(
      {
        enginesService: {},
        emitActivity,
        emitUsage: vi.fn(),
        emitSessionUpsert,
        scheduleExternalSettle,
      },
      managed,
      {
        type: 'session/update',
        sessionId: 'eng-a',
        payload: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'New wake' },
        },
      },
    );
    expect(managed.externalStreaming).toBe(true);
    expect(managed.messages).toHaveLength(1);
    expect(managed.messages[0]?.text).toBe('New wake');
  });
});
