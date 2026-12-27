import type {
  SessionDetail,
  SessionMessage,
  SessionSummary,
} from '@morse/protocol';
import {
  applySessionInteractionRequested,
  applySessionInteractionResolved,
  applySessionMessageDelta,
  applySessionQueueState,
  collectSessionTreeIds,
  countAssistantOutputChars,
  hasRunningTraceStep,
  mergeSessionControlsUpdate,
  removeOptimisticUserMessage,
  setSessionStreamingFlag,
  upsertSessionMessage,
  upsertSessionSummaryInList,
} from './session-reducers';

const makeSummary = (overrides: Partial<SessionSummary> = {}): SessionSummary => ({
  id: 'sess-1',
  engineId: 'opencode',
  cwd: '/repo',
  title: 'Session 1',
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z',
  ...overrides,
});

const makeDetail = (overrides: Partial<SessionDetail> = {}): SessionDetail => ({
  ...makeSummary(),
  messages: [],
  ...overrides,
});

const makeMessage = (overrides: Partial<SessionMessage> = {}): SessionMessage => ({
  id: 'm1',
  role: 'user',
  text: 'Hello',
  createdAt: '2026-12-01T00:00:00.000Z',
  ...overrides,
});

describe('session-reducers', () => {
  it('upsertSessionSummaryInList inserts, replaces, and sorts newest-first', () => {
    const older = makeSummary({
      id: 'a',
      updatedAt: '2026-12-01T01:00:00.000Z',
    });
    const newer = makeSummary({
      id: 'b',
      updatedAt: '2026-12-01T03:00:00.000Z',
    });

    const inserted = upsertSessionSummaryInList([older], newer);
    expect(inserted.map((s) => s.id)).toEqual(['b', 'a']);

    const updatedOlder = makeSummary({
      id: 'a',
      title: 'Renamed',
      updatedAt: '2026-12-01T05:00:00.000Z',
    });
    const replaced = upsertSessionSummaryInList(inserted, updatedOlder);
    expect(replaced.map((s) => s.id)).toEqual(['a', 'b']);
    expect(replaced[0]!.title).toBe('Renamed');
  });

  it('setSessionStreamingFlag preserves reference when unchanged', () => {
    const list = [makeSummary({ id: 'a', streaming: false })];
    expect(setSessionStreamingFlag(list, 'a', false)).toBe(list);
    expect(setSessionStreamingFlag(list, 'missing', true)).toBe(list);

    const updated = setSessionStreamingFlag(list, 'a', true);
    expect(updated).not.toBe(list);
    expect(updated[0]!.streaming).toBe(true);
  });

  it('collectSessionTreeIds returns root and all forked descendants', () => {
    const sessions = [
      makeSummary({ id: 'root' }),
      makeSummary({ id: 'child-1', parentId: 'root' }),
      makeSummary({ id: 'child-2', parentId: 'root' }),
      makeSummary({ id: 'grandchild', parentId: 'child-1' }),
      makeSummary({ id: 'unrelated' }),
    ];
    const ids = collectSessionTreeIds(sessions, 'root');
    expect([...ids].sort()).toEqual(['child-1', 'child-2', 'grandchild', 'root']);
  });

  it('mergeSessionControlsUpdate keeps existing catalogs when update omits them', () => {
    const current = makeDetail({
      currentModelId: 'm1',
      models: [{ id: 'm1', name: 'Model 1' }],
      modes: [{ id: 'build', name: 'Build' }],
    });
    const updated = makeDetail({
      currentModelId: 'm2',
      currentThinkingLevel: 'high',
      models: [],
    });
    const merged = mergeSessionControlsUpdate(current, updated);
    expect(merged.currentModelId).toBe('m2');
    expect(merged.currentThinkingLevel).toBe('high');
    expect(merged.models).toEqual([{ id: 'm1', name: 'Model 1' }]);
    expect(merged.modes).toEqual([{ id: 'build', name: 'Build' }]);
  });

  it('handles pending interaction request deduplication and resolution', () => {
    const interaction: NonNullable<SessionDetail['pendingInteractions']>[number] = {
      id: 'int-1',
      sessionId: 'sess-1',
      kind: 'permission',
      title: 'Allow?',
      createdAt: '2026-12-01T00:00:00.000Z',
    };

    const s0 = makeDetail();
    const s1 = applySessionInteractionRequested(s0, interaction);
    expect(s1.pendingInteractions).toEqual([interaction]);
    expect(applySessionInteractionRequested(s1, interaction)).toBe(s1);

    expect(applySessionInteractionResolved(s0, 'int-1')).toBe(s0);
    const s2 = applySessionInteractionResolved(s1, 'int-1');
    expect(s2.pendingInteractions).toEqual([]);
  });

  it('applySessionQueueState updates queue and paused flag', () => {
    const queue = [
      { id: 'q1', text: 'Next', createdAt: '2026-12-01T00:00:00.000Z' },
    ];
    const updated = applySessionQueueState(makeDetail(), {
      sessionId: 'sess-1',
      queue,
      paused: 'failed',
    });
    expect(updated.queue).toEqual(queue);
    expect(updated.queuePaused).toBe('failed');
  });

  it('removeOptimisticUserMessage removes message, turn, and decrements totalMessages', () => {
    const session = makeDetail({
      messages: [makeMessage({ id: 'opt-1', text: 'Draft' })],
      turns: [{ id: 'opt-1', text: 'Draft', messageIndex: 0 }],
      totalMessages: 5,
    });
    expect(removeOptimisticUserMessage(session, 'missing')).toBe(session);

    const updated = removeOptimisticUserMessage(session, 'opt-1');
    expect(updated.messages).toEqual([]);
    expect(updated.turns).toEqual([]);
    expect(updated.totalMessages).toBe(4);
  });

  it('upsertSessionMessage replaces optimistic user message, syncs turns, and promotes title', () => {
    const session = makeDetail({
      title: 'New Session',
      messages: [makeMessage({ id: 'optimistic-user-1', text: 'Hello world' })],
      turns: [{ id: 'optimistic-user-1', text: 'Hello world', messageIndex: 0 }],
      totalMessages: 1,
    });

    const confirmed = makeMessage({
      id: 'user-real-1',
      role: 'user',
      text: 'Hello confirmed world',
    });
    const updated = upsertSessionMessage(
      session,
      confirmed,
      'optimistic-user-',
    );
    expect(updated.messages).toEqual([confirmed]);
    expect(updated.turns).toEqual([
      { id: 'user-real-1', text: 'Hello confirmed world', messageIndex: 0 },
    ]);
    expect(updated.totalMessages).toBe(1);
    expect(updated.title).toBe('Hello confirmed world');
  });

  it('upsertSessionMessage appends new user message and creates turn entry', () => {
    const session = makeDetail({
      title: 'Pinned',
      titlePinned: true,
      messages: [],
      totalMessages: 0,
    });
    const msg = makeMessage({ id: 'u2', role: 'user', text: 'Second turn' });
    const updated = upsertSessionMessage(session, msg, 'optimistic-user-');
    expect(updated.messages).toEqual([msg]);
    expect(updated.totalMessages).toBe(1);
    expect(updated.turns).toEqual([
      { id: 'u2', text: 'Second turn', messageIndex: 0 },
    ]);
    expect(updated.title).toBe('Pinned');
  });

  it('countAssistantOutputChars sums assistant text and thinking lengths from legacy and compacted messages', () => {
    const total = countAssistantOutputChars([
      makeMessage({ role: 'user', text: 'ignored' }),
      makeMessage({ role: 'assistant', text: 'hello', thinking: 'hmm' }),
      makeMessage({
        role: 'assistant',
        text: '!',
        segments: [
          {
            kind: 'steps',
            steps: [
              { id: 'th1', kind: 'thought', title: 'Thinking', content: 'abcd' },
              { id: 't1', kind: 'tool', title: 'Read', output: 'ignored' },
            ],
          },
          { kind: 'text', text: '!' },
        ],
      }),
    ]);
    expect(total).toBe(13);
  });

  it('applySessionMessageDelta updates active segment while preserving untouched segment references', () => {
    const completedSeg = {
      kind: 'steps' as const,
      steps: [
        {
          id: 'done-1',
          kind: 'tool' as const,
          title: 'Read',
          status: 'completed' as const,
        },
      ],
    };
    const textSeg = { kind: 'text' as const, text: 'Checked file.' };
    const activeSeg = {
      kind: 'steps' as const,
      steps: [
        {
          id: 'th-1',
          kind: 'thought' as const,
          title: 'Thinking',
          content: 'Step 1 ',
          preview: 'Step 1',
          status: 'running' as const,
          startedAt: 100,
        },
      ],
    };
    const session = makeDetail({
      messages: [
        makeMessage({
          id: 'a1',
          role: 'assistant',
          text: 'Checked file.',
          segments: [completedSeg, textSeg, activeSeg],
        }),
      ],
    });

    expect(
      applySessionMessageDelta(session, {
        kind: 'text_delta',
        messageId: 'missing',
        chunk: 'x',
      }),
    ).toBeNull();

    const afterThought = applySessionMessageDelta(session, {
      kind: 'thought_delta',
      messageId: 'a1',
      stepId: 'th-1',
      chunk: 'more',
      preview: 'Step 1 more',
      status: 'running',
    })!;
    expect(afterThought.messages[0]?.segments?.[0]).toBe(completedSeg);
    expect(afterThought.messages[0]?.segments?.[1]).toBe(textSeg);
    expect(afterThought.messages[0]?.segments?.[2]).toMatchObject({
      kind: 'steps',
      steps: [{ id: 'th-1', content: 'Step 1 more', preview: 'Step 1 more' }],
    });
    expect(hasRunningTraceStep(afterThought.messages[0]!)).toBe(true);

    const afterTool = applySessionMessageDelta(afterThought, {
      kind: 'step_upsert',
      messageId: 'a1',
      completedThoughts: [{ id: 'th-1', durationMs: 250 }],
      step: {
        id: 'tool-2',
        kind: 'tool',
        title: 'Run',
        status: 'running',
        startedAt: 400,
      },
    })!;
    expect(afterTool.messages[0]?.segments?.[0]).toBe(completedSeg);
    expect(afterTool.messages[0]?.segments?.[2]).toMatchObject({
      kind: 'steps',
      steps: [
        { id: 'th-1', status: 'completed', durationMs: 250 },
        { id: 'tool-2', title: 'Run', status: 'running' },
      ],
    });

    const afterFinalize = applySessionMessageDelta(afterTool, {
      kind: 'finalize_steps',
      messageId: 'a1',
      updates: [{ id: 'tool-2', status: 'completed', durationMs: 120 }],
    })!;
    expect(afterFinalize.messages[0]?.segments?.[0]).toBe(completedSeg);
    expect(hasRunningTraceStep(afterFinalize.messages[0]!)).toBe(false);

    const afterText = applySessionMessageDelta(afterFinalize, {
      kind: 'text_delta',
      messageId: 'a1',
      chunk: 'All done.',
    })!;
    expect(afterText.messages[0]?.text).toBe('Checked file.\n\nAll done.');
    expect(afterText.messages[0]?.segments?.[0]).toBe(completedSeg);
    expect(afterText.messages[0]?.segments?.[3]).toEqual({
      kind: 'text',
      text: 'All done.',
    });
  });
});
