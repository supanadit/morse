import { TestBed } from '@angular/core/testing';
import type { SessionDetail, SessionSummary } from '@morse/protocol';
import { vi } from 'vitest';
import { SessionApiService } from '@core/api/session-api.service';
import { SessionStore } from './session.store';
import { SessionMessageActionsService } from './session-message-actions.service';

function makeSummary(overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id: 's1',
    engineId: 'opencode',
    cwd: '/tmp/repo',
    title: 'First',
    createdAt: '2026-12-20T00:00:00.000Z',
    updatedAt: '2026-12-20T00:00:00.000Z',
    ...overrides,
  };
}

function makeDetail(overrides: Partial<SessionDetail> = {}): SessionDetail {
  return {
    ...makeSummary(),
    messages: [
      {
        id: 'm1',
        role: 'user',
        text: 'Hello',
        createdAt: '2026-12-20T00:00:00.000Z',
      },
    ],
    totalMessages: 1,
    hasMoreMessages: false,
    firstMessageIndex: 0,
    ...overrides,
  };
}

describe('SessionStore', () => {
  let api: {
    listSessions: ReturnType<typeof vi.fn>;
    getSession: ReturnType<typeof vi.fn>;
    removeQueuedPrompt: ReturnType<typeof vi.fn>;
    editSessionMessage: ReturnType<typeof vi.fn>;
    setSessionMode: ReturnType<typeof vi.fn>;
    subscribeSessionEvents: ReturnType<typeof vi.fn>;
    subscribeGlobalSessionEvents: ReturnType<typeof vi.fn>;
  };
  let store: SessionStore;
  let messageActions: SessionMessageActionsService;

  beforeEach(() => {
    api = {
      listSessions: vi.fn().mockResolvedValue([makeSummary()]),
      getSession: vi.fn().mockResolvedValue(makeDetail()),
      removeQueuedPrompt: vi.fn(),
      editSessionMessage: vi.fn(),
      setSessionMode: vi.fn(),
      subscribeSessionEvents: vi.fn().mockReturnValue(() => {}),
      subscribeGlobalSessionEvents: vi.fn().mockReturnValue(() => {}),
    };

    TestBed.configureTestingModule({
      providers: [
        SessionStore,
        { provide: SessionApiService, useValue: api },
      ],
    });
    store = TestBed.inject(SessionStore);
    messageActions = TestBed.inject(SessionMessageActionsService);
  });

  it('loads sessions and keeps upsertSessionSummary sorted by updatedAt descending', async () => {
    await store.loadSessions();
    expect(store.sessions()).toHaveLength(1);

    store.upsertSessionSummary(
      makeSummary({
        id: 's2',
        title: 'Newer',
        updatedAt: '2026-12-21T00:00:00.000Z',
      }),
    );
    expect(store.sessions().map((s) => s.id)).toEqual(['s2', 's1']);
  });

  it('selects a session, applies queue state, and toggles streaming clock', async () => {
    api.getSession.mockResolvedValue(
      makeDetail({
        streaming: true,
        queue: [
          {
            id: 'q1',
            text: 'Follow up',
            createdAt: '2026-12-20T00:00:05.000Z',
          },
        ],
      }),
    );

    await store.selectSession('s1');
    expect(store.activeSession()?.id).toBe('s1');
    expect(store.streaming()).toBe(true);
    expect(store.activeWorkingStartedAt()).toBeDefined();
    expect(store.activeQueue().map((q) => q.id)).toEqual(['q1']);

    store.handleSessionStreamEvent('s1', { type: 'turn/done' });
    expect(store.streaming()).toBe(false);
    expect(store.activeWorkingStartedAt()).toBeUndefined();
  });

  it('applies session/snapshot stream events as authoritative state', () => {
    store.activeSession.set(makeDetail({ streaming: true }));
    store.streaming.set(true);

    const snapshot = makeDetail({
      streaming: false,
      messages: [
        {
          id: 'm1',
          role: 'user',
          text: 'Hello',
          createdAt: '2026-12-20T00:00:00.000Z',
        },
        {
          id: 'a1',
          role: 'assistant',
          text: 'Done',
          createdAt: '2026-12-20T00:00:02.000Z',
        },
      ],
      totalMessages: 2,
    });
    store.handleSessionStreamEvent('s1', {
      type: 'session/snapshot',
      detail: snapshot,
    });

    expect(store.activeSession()?.messages.map((m) => m.text)).toEqual([
      'Hello',
      'Done',
    ]);
    expect(store.activeSession()?.streaming).toBe(false);
    expect(store.streaming()).toBe(false);
  });

  it('does not infer a live turn from a transcript message carrying a running step', () => {
    store.activeSession.set(makeDetail({ streaming: false }));
    store.streaming.set(false);

    store.handleSessionStreamEvent('s1', {
      type: 'session/message',
      message: {
        id: 'a1',
        role: 'assistant',
        text: '',
        createdAt: '2026-12-20T00:00:02.000Z',
        steps: [
          { id: 'call-1', kind: 'tool', title: 'Bash', status: 'running' },
        ],
      },
    });

    expect(store.activeSession()?.messages.some((m) => m.id === 'a1')).toBe(
      true,
    );
    expect(store.streaming()).toBe(false);
    expect(store.activeWorkingStartedAt()).toBeUndefined();
  });

  it('handles session/activity and turn/error stream events', () => {
    store.activeSession.set(makeDetail());
    store.handleSessionStreamEvent('s1', {
      type: 'session/activity',
      activity: { sessionId: 's1', status: 'thinking', detail: 'Thinking...' },
    });
    expect(store.streaming()).toBe(true);
    expect(store.activity()?.detail).toBe('Thinking...');

    store.handleSessionStreamEvent('s1', {
      type: 'turn/error',
      message: 'Boom',
    });
    expect(store.streaming()).toBe(false);
    expect(store.activity()).toBeNull();
    expect(store.errorMessage()).toBe('Boom');
  });

  it('applies incremental session/message-delta events without dropping prior segments', () => {
    const initial = makeDetail({
      messages: [
        {
          id: 'm1',
          role: 'user',
          text: 'Hello',
          createdAt: '2026-12-20T00:00:00.000Z',
        },
        {
          id: 'a1',
          role: 'assistant',
          text: '',
          segments: [
            {
              kind: 'steps',
              steps: [
                {
                  id: 'th-1',
                  kind: 'thought',
                  title: 'Thinking',
                  content: 'Plan',
                  preview: 'Plan',
                  status: 'running',
                },
              ],
            },
          ],
          createdAt: '2026-12-20T00:00:01.000Z',
        },
      ],
    });
    store.activeSession.set(initial);

    store.handleSessionStreamEvent('s1', {
      type: 'session/message-delta',
      delta: {
        kind: 'thought_delta',
        messageId: 'a1',
        stepId: 'th-1',
        chunk: 'ning',
        preview: 'Planning',
        status: 'running',
      },
    });

    expect(store.streaming()).toBe(true);
    expect(store.activeOutputChars()).toBe(8);
    expect(store.activeSession()?.messages[1]?.segments?.[0]).toMatchObject({
      kind: 'steps',
      steps: [{ id: 'th-1', content: 'Planning', preview: 'Planning' }],
    });

    store.handleSessionStreamEvent('s1', {
      type: 'session/message-delta',
      delta: {
        kind: 'text_delta',
        messageId: 'a1',
        chunk: 'Ready!',
        completedThoughts: [{ id: 'th-1', durationMs: 50 }],
      },
    });
    expect(store.activeSession()?.messages[1]?.text).toBe('Ready!');
    expect(store.activeOutputChars()).toBe(14);
  });

  it('rolls back optimistic queue removal on API failure', async () => {
    store.activeSession.set(makeDetail());
    store.applyQueueState({
      sessionId: 's1',
      queue: [
        { id: 'q1', text: 'One', createdAt: '2026-12-20T00:00:00.000Z' },
        { id: 'q2', text: 'Two', createdAt: '2026-12-20T00:00:01.000Z' },
      ],
    });
    api.removeQueuedPrompt.mockRejectedValue(new Error('network fail'));

    await store.removeQueued('q1');
    expect(store.activeQueue().map((q) => q.id)).toEqual(['q1', 'q2']);
    expect(store.errorMessage()).toBe('network fail');
  });

  it('rolls back optimistic editUserMessage on API failure', async () => {
    const initial = makeDetail();
    store.activeSession.set(initial);
    api.editSessionMessage.mockRejectedValue(new Error('edit failed'));

    await messageActions.editUserMessage(initial.messages[0]!, 'Updated');
    expect(store.activeSession()?.messages[0]?.text).toBe('Hello');
    expect(store.streaming()).toBe(false);
    expect(store.errorMessage()).toBe('edit failed');
  });

  it('rolls back selectedMode and composer controls when setMode fails', async () => {
    store.activeSession.set(
      makeDetail({ engineId: 'hermes', currentModeId: 'session' }),
    );
    store.selectedMode.set('session');
    api.setSessionMode.mockRejectedValue(
      new Error('Mode changes apply when the session is idle; try again after this turn.'),
    );

    await store.setMode('workspace_session');
    expect(store.selectedMode()).toBe('session');
    expect(store.errorMessage()).toBe(
      'Mode changes apply when the session is idle; try again after this turn.',
    );
  });
});
