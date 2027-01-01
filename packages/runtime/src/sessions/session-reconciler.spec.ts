import type { EngineSession, MorseSessionRecord } from '@morse/core';
import { describe, expect, it, vi } from 'vitest';
import { HotSession } from './hot-session.js';
import { EventChannel, type RuntimeEvent } from '../errors.js';
import {
  applyDiskHistorySnapshot,
  captureActiveSegmentBaseline,
  diffActiveSegmentUpdate,
  filterActiveBackgroundTasks,
  hasBackgroundTasksChanged,
} from './session-disk-sync.js';
import {
  refreshHotSessionFromDisk,
  resumeColdSession,
  syncHotSessionBackgroundTasks,
  syncHotSessionFromDisk,
} from './session-reconciler.js';
import { toSessionSummary } from './session-projection.js';
import { handleEngineEvent } from './session-stream-handler.js';

function makeRecord(overrides: Partial<MorseSessionRecord> = {}): MorseSessionRecord {
  return {
    version: 2,
    id: 'sess-1',
    title: 'Test',
    cwd: '/repo',
    engineRef: { engine: 'codex', sessionId: 'c1' },
    createdAt: 1,
    updatedAt: 1,
    messageCount: 0,
    ...overrides,
  };
}

function makeManaged(record: MorseSessionRecord): HotSession {
  const managed = new HotSession({ record });
  managed.segmentEstimatedCounts = [0];
  return managed;
}

describe('session-reconciler', () => {
  it('resumes cold session from local disk history without spawning an engine', async () => {
    const record = makeRecord();
    const managed = makeManaged(record);
    const getOrStartEngine = vi.fn();

    const result = await resumeColdSession(
      {
        enginesService: {
          readSessionHistory: vi.fn().mockResolvedValue({
            messages: [
              { id: 'u1', role: 'user', text: 'hi', createdAt: '2026-01-01T00:00:00.000Z' },
            ],
            currentModelId: 'gpt-5',
            streaming: true,
          }),
          getOrStartEngine,
          listEngines: vi.fn(),
        },
        attachments: { hydrate: vi.fn().mockResolvedValue(undefined) },
        store: {
          list: vi.fn(),
          read: vi.fn(),
          write: vi.fn().mockResolvedValue(undefined),
          remove: vi.fn(),
          tombstones: vi.fn(),
        },
        defaultCwd: () => '/repo',
        attachHotSession: vi.fn(() => managed),
        initializeMultiSegmentPrefix: vi.fn(),
        applyReplayEvent: vi.fn(),
        syncRecordMessageCounts: vi.fn(),
      },
      record,
    );

    expect(result).toBe(managed);
    expect(getOrStartEngine).not.toHaveBeenCalled();
    expect(managed.messages).toHaveLength(1);
    expect(managed.currentModelId).toBe('gpt-5');
    expect(managed.externalStreaming).toBe(true);
  });

  it('skips disk refresh while session is actively streaming', async () => {
    const managed = makeManaged(makeRecord());
    managed.streaming = true;
    const readSessionHistory = vi.fn();

    await refreshHotSessionFromDisk(
      {
        enginesService: {
          readSessionHistory,
          getOrStartEngine: vi.fn(),
          listEngines: vi.fn(),
        },
        attachments: { hydrate: vi.fn() },
        store: {
          list: vi.fn(),
          read: vi.fn(),
          write: vi.fn(),
          remove: vi.fn(),
          tombstones: vi.fn(),
        },
        syncRecordMessageCounts: vi.fn(),
      },
      managed,
    );

    expect(readSessionHistory).not.toHaveBeenCalled();
  });

  it('never resurrects a settled owned turn from a stale disk snapshot', async () => {
    const managed = new HotSession({
      record: makeRecord(),
      engineSession: { id: 'c1' } as unknown as EngineSession,
    });
    managed.segmentEstimatedCounts = [0];
    const emitActivity = vi.fn();

    await syncHotSessionFromDisk(
      {
        enginesService: {
          // A transcript whose tail tool call was never answered still looks
          // "in progress" to its reader; the live binding already settled.
          readSessionHistory: vi.fn().mockResolvedValue({
            messages: [
              {
                id: 'a1',
                role: 'assistant',
                text: '',
                createdAt: '2026-01-01T00:00:00.000Z',
                steps: [
                  { id: 'call-1', kind: 'tool', title: 'Bash', status: 'running' },
                ],
              },
            ],
            streaming: true,
          }),
          getOrStartEngine: vi.fn(),
          listEngines: vi.fn(),
        },
        attachments: { hydrate: vi.fn().mockResolvedValue(undefined) },
        store: {
          list: vi.fn(),
          read: vi.fn(),
          write: vi.fn().mockResolvedValue(undefined),
          remove: vi.fn(),
          tombstones: vi.fn(),
        },
        queueManager: {
          peekRaw: vi.fn(() => undefined),
          drain: vi.fn().mockResolvedValue(undefined),
        },
        globalEvents$: new EventChannel<RuntimeEvent>(),
        isShuttingDown: () => false,
        syncRecordMessageCounts: vi.fn(),
        emitActivity,
        emitUsage: vi.fn(),
        emitSessionUpsert: vi.fn(),
      },
      managed,
    );

    expect(managed.externalStreaming).toBeFalsy();
    expect(managed.streaming).toBe(false);
    expect(toSessionSummary(managed.record, managed).streaming).toBe(false);
    expect(emitActivity).not.toHaveBeenCalled();
  });

  it('still opens an external turn for a session no live binding owns', async () => {
    const managed = makeManaged(makeRecord());
    const emitActivity = vi.fn();

    await syncHotSessionFromDisk(
      {
        enginesService: {
          readSessionHistory: vi.fn().mockResolvedValue({
            messages: [],
            streaming: true,
          }),
          getOrStartEngine: vi.fn(),
          listEngines: vi.fn(),
        },
        attachments: { hydrate: vi.fn().mockResolvedValue(undefined) },
        store: {
          list: vi.fn(),
          read: vi.fn(),
          write: vi.fn().mockResolvedValue(undefined),
          remove: vi.fn(),
          tombstones: vi.fn(),
        },
        queueManager: {
          peekRaw: vi.fn(() => undefined),
          drain: vi.fn().mockResolvedValue(undefined),
        },
        globalEvents$: new EventChannel<RuntimeEvent>(),
        isShuttingDown: () => false,
        syncRecordMessageCounts: vi.fn(),
        emitActivity,
        emitUsage: vi.fn(),
        emitSessionUpsert: vi.fn(),
      },
      managed,
    );

    expect(managed.externalStreaming).toBe(true);
    expect(managed.externalSource).toBe('disk');
  });

  it('does not raise external streaming for an owned session on disk refresh', async () => {
    const managed = new HotSession({
      record: makeRecord(),
      engineSession: { id: 'c1' } as unknown as EngineSession,
    });
    managed.segmentEstimatedCounts = [0];

    await refreshHotSessionFromDisk(
      {
        enginesService: {
          readSessionHistory: vi.fn().mockResolvedValue({
            messages: [],
            streaming: true,
          }),
          getOrStartEngine: vi.fn(),
          listEngines: vi.fn(),
        },
        attachments: { hydrate: vi.fn().mockResolvedValue(undefined) },
        store: {
          list: vi.fn(),
          read: vi.fn(),
          write: vi.fn().mockResolvedValue(undefined),
          remove: vi.fn(),
          tombstones: vi.fn(),
        },
        syncRecordMessageCounts: vi.fn(),
      },
      managed,
    );

    expect(managed.externalStreaming).toBeFalsy();
  });

  it('emits turn/done and drains queue when external streaming ends', async () => {
    const managed = makeManaged(makeRecord());
    managed.externalStreaming = true;
    const globalEvents$ = new EventChannel<RuntimeEvent>();
    const drain = vi.fn().mockResolvedValue(undefined);
    const emitActivity = vi.fn();

    await syncHotSessionFromDisk(
      {
        enginesService: {
          readSessionHistory: vi.fn().mockResolvedValue({
            messages: [],
            streaming: false,
          }),
          getOrStartEngine: vi.fn(),
          listEngines: vi.fn(),
        },
        attachments: { hydrate: vi.fn().mockResolvedValue(undefined) },
        store: {
          list: vi.fn(),
          read: vi.fn(),
          write: vi.fn().mockResolvedValue(undefined),
          remove: vi.fn(),
          tombstones: vi.fn(),
        },
        queueManager: {
          peekRaw: vi.fn(() => undefined),
          drain,
        },
        globalEvents$,
        isShuttingDown: () => false,
        syncRecordMessageCounts: vi.fn(),
        emitActivity,
        emitUsage: vi.fn(),
        emitSessionUpsert: vi.fn(),
      },
      managed,
    );

    expect(managed.externalStreaming).toBe(false);
    expect(emitActivity).toHaveBeenCalledWith(managed, {
      sessionId: 'sess-1',
      status: 'idle',
    });
    expect(drain).toHaveBeenCalledWith('sess-1');
  });

  it('merges disk history usage with existing live usage fields', () => {
    const target = new HotSession({
      record: makeRecord({ id: 'merge-usage' }),
    });
    target.usage = { contextTokens: 10, contextWindow: 1000 };
    applyDiskHistorySnapshot(
      target,
      { usage: { inputTokens: 5, outputTokens: 2 } },
      [
        {
          id: 'a1',
          role: 'assistant',
          text: 'hello',
          createdAt: '2026-01-01T00:00:00.000Z',
        },
      ],
    );
    expect(target.usage).toEqual({
      contextTokens: 10,
      contextWindow: 1000,
      inputTokens: 5,
      outputTokens: 2,
    });
  });

  it('retries the same disk snapshot after an apply that throws before applying', async () => {
    const managed = makeManaged(makeRecord());
    const snapshot = {
      messages: [
        {
          id: 'm1',
          role: 'assistant' as const,
          text: 'hello',
          createdAt: '2026-01-01T00:00:00.000Z',
        },
      ],
      streaming: true,
    };
    const emitSessionUpsert = vi
      .fn()
      .mockImplementationOnce(() => {
        throw new Error('subscriber blew up');
      })
      .mockImplementation(() => {});

    const deps = {
      enginesService: {
        readSessionHistory: vi.fn().mockResolvedValue(snapshot),
      },
      attachments: { hydrate: vi.fn().mockResolvedValue(undefined) },
      store: { write: vi.fn().mockResolvedValue(undefined) },
      queueManager: { peekRaw: () => undefined, drain: vi.fn() },
      globalEvents$: new EventChannel<RuntimeEvent>(),
      isShuttingDown: () => false,
      syncRecordMessageCounts: vi.fn(),
      emitActivity: vi.fn(),
      emitUsage: vi.fn(),
      emitSessionUpsert,
    } as unknown as Parameters<typeof syncHotSessionFromDisk>[0];

    await expect(syncHotSessionFromDisk(deps, managed)).rejects.toThrow(
      'subscriber blew up',
    );
    expect(managed.messages).toHaveLength(0);

    // Same snapshot instance: the failed attempt must not be treated as applied.
    await expect(syncHotSessionFromDisk(deps, managed)).resolves.toBe(true);
    expect(managed.messages.map((message) => message.id)).toEqual(['m1']);
    expect(emitSessionUpsert).toHaveBeenCalledTimes(2);
  });

  it('defers disk sync while an unsolicited ACP wake stream is actively flowing', async () => {
    const managed = makeManaged(makeRecord());
    managed.externalStreaming = true;
    managed.externalSource = 'acp';
    managed.lastExternalEventAt = Date.now();
    managed.appendMessage({
      id: 'live-wake',
      role: 'assistant',
      text: 'Streaming wake...',
      createdAt: '2026-01-01T00:00:00.000Z',
    });

    const readSessionHistory = vi.fn().mockResolvedValue({
      messages: [],
      streaming: false,
    });

    const synced = await syncHotSessionFromDisk(
      {
        enginesService: {
          readSessionHistory,
          getOrStartEngine: vi.fn(),
          listEngines: vi.fn(),
        },
        attachments: { hydrate: vi.fn().mockResolvedValue(undefined) },
        store: {
          list: vi.fn(),
          read: vi.fn(),
          write: vi.fn().mockResolvedValue(undefined),
          remove: vi.fn(),
          tombstones: vi.fn(),
        },
        queueManager: { peekRaw: vi.fn(() => undefined), drain: vi.fn() },
        globalEvents$: new EventChannel<RuntimeEvent>(),
        isShuttingDown: () => false,
        syncRecordMessageCounts: vi.fn(),
        emitActivity: vi.fn(),
        emitUsage: vi.fn(),
        emitSessionUpsert: vi.fn(),
      },
      managed,
    );

    expect(synced).toBe(false);
    expect(readSessionHistory).not.toHaveBeenCalled();
    expect(managed.externalStreaming).toBe(true);
    expect(managed.messages).toHaveLength(1);
  });

  it('emits incremental session/message for silent mirror appends without turn/done, and fires turn/done for out-of-band assistant wakes', async () => {
    const managed = makeManaged(makeRecord({ engineRef: { engine: 'openclaw', sessionId: 'oc-1' } }));
    managed.appendMessage({
      id: 'u1',
      role: 'user',
      text: 'Hello',
      engineId: 'openclaw',
      segmentIndex: 0,
      createdAt: '2026-01-01T00:00:00.000Z',
    });

    const emitted: RuntimeEvent[] = [];
    const globalEvents$ = new EventChannel<RuntimeEvent>();
    const globalEmitted: RuntimeEvent[] = [];
    managed.events$.subscribe((ev) => emitted.push(ev));
    globalEvents$.subscribe((ev) => globalEmitted.push(ev));
    const drain = vi.fn().mockResolvedValue(undefined);

    const makeDeps = (messages: typeof managed.messages) => ({
      enginesService: {
        readSessionHistory: vi.fn().mockResolvedValue({
          messages,
          streaming: false,
          backgroundActive: true,
          activeSubagents: 1,
        }),
        getOrStartEngine: vi.fn(),
        listEngines: vi.fn(),
      },
      attachments: { hydrate: vi.fn().mockResolvedValue(undefined) },
      store: {
        list: vi.fn(),
        read: vi.fn(),
        write: vi.fn().mockResolvedValue(undefined),
        remove: vi.fn(),
        tombstones: vi.fn(),
      },
      queueManager: { peekRaw: vi.fn(() => undefined), drain },
      globalEvents$,
      isShuttingDown: () => false,
      syncRecordMessageCounts: vi.fn(),
      emitActivity: vi.fn(),
      emitUsage: vi.fn(),
      emitSessionUpsert: vi.fn(),
    });

    // 1) Silent delivery mirror append: incremental session/message, NO turn/done
    await syncHotSessionFromDisk(
      makeDeps([
        { id: 'db-u1', role: 'user', text: 'Hello', createdAt: '2026-01-01T00:00:00.000Z' },
        {
          id: 'mirror-1',
          role: 'system',
          systemKind: 'mirror',
          text: '💾 Learned: updated memory',
          createdAt: '2026-01-01T00:00:02.000Z',
        },
      ]),
      managed,
    );

    expect(emitted.map((e) => e.type)).toEqual(['session/message']);
    expect(globalEmitted).toHaveLength(0);
    expect(managed.backgroundActive).toBe(true);
    expect(managed.activeSubagents).toBe(1);
    expect(drain).not.toHaveBeenCalled();

    // 2) Fast autonomous assistant wake appended while idle: emits session/message + turn/done
    emitted.length = 0;
    await syncHotSessionFromDisk(
      makeDeps([
        { id: 'db-u1', role: 'user', text: 'Hello', createdAt: '2026-01-01T00:00:00.000Z' },
        {
          id: 'mirror-1',
          role: 'system',
          systemKind: 'mirror',
          text: '💾 Learned: updated memory',
          createdAt: '2026-01-01T00:00:02.000Z',
        },
        {
          id: 'wake-a1',
          role: 'assistant',
          text: 'Background task finished!',
          createdAt: '2026-01-01T00:00:05.000Z',
        },
      ]),
      managed,
    );

    expect(emitted.map((e) => e.type)).toEqual(['session/message', 'turn/done']);
    expect(globalEmitted.map((e) => e.type)).toEqual(['turn/done']);
    expect(drain).toHaveBeenCalledWith('sess-1');
  });

  it('detects parallel non-last step completion and ignores volatile IDs in diffActiveSegmentUpdate', () => {
    const prev = [
      {
        id: 'uuid-1',
        role: 'assistant' as const,
        text: '',
        steps: [
          { id: 's1', kind: 'tool' as const, title: 'Read', status: 'running' as const },
          { id: 's2', kind: 'tool' as const, title: 'Run', status: 'completed' as const },
        ],
        createdAt: '2026-01-01T00:00:00.000Z',
      },
    ];
    // Same content with different message ID → no change
    expect(
      diffActiveSegmentUpdate(prev, 0, [{ ...prev[0]!, id: 'db-1' }]).kind,
    ).toBe('none');

    // Earlier step s1 transitions running -> completed (last step s2 unchanged) → detected!
    const next = [
      {
        ...prev[0]!,
        steps: [
          { id: 's1', kind: 'tool' as const, title: 'Read', status: 'completed' as const, output: 'ok' },
          { id: 's2', kind: 'tool' as const, title: 'Run', status: 'completed' as const },
        ],
      },
    ];
    expect(diffActiveSegmentUpdate(prev, 0, next).kind).toBe('update_last');

    expect(
      hasBackgroundTasksChanged(
        [{ id: 't1', kind: 'process', title: 'build', status: 'running' }],
        [{ id: 't1', kind: 'process', title: 'build', status: 'completed', exitCode: 0 }],
      ),
    ).toBe(true);
    expect(
      hasBackgroundTasksChanged(
        [{ id: 't1', kind: 'process', title: 'build', status: 'running' }],
        [{ id: 't1', kind: 'process', title: 'build', status: 'running' }],
      ),
    ).toBe(false);
  });

  it('keeps running processes and all subagents while counting only running items as active', () => {
    const filtered = filterActiveBackgroundTasks([
      { id: 't1', kind: 'process', title: 'done', status: 'completed', exitCode: 0 },
      { id: 't2', kind: 'subagent', title: 'done sub', status: 'completed' },
      { id: 't3', kind: 'subagent', title: 'live sub', status: 'running' },
      { id: 't4', kind: 'timer', title: 'old timer', status: 'killed' },
    ]);
    expect(filtered.backgroundActive).toBe(true);
    expect(filtered.activeSubagents).toBe(1);
    expect(filtered.backgroundTasks?.map((t) => [t.id, t.status])).toEqual([
      ['t2', 'completed'],
      ['t3', 'running'],
    ]);

    const onlyCompletedSubagent = filterActiveBackgroundTasks([
      { id: 't2', kind: 'subagent', title: 'done sub', status: 'completed' },
    ]);
    expect(onlyCompletedSubagent.backgroundActive).toBeUndefined();
    expect(onlyCompletedSubagent.activeSubagents).toBeUndefined();
    expect(onlyCompletedSubagent.backgroundTasks?.map((t) => [t.id, t.status])).toEqual([
      ['t2', 'completed'],
    ]);

    const none = filterActiveBackgroundTasks([
      { id: 't1', kind: 'process', title: 'done', status: 'completed', exitCode: 0 },
    ]);
    expect(none.backgroundActive).toBeUndefined();
    expect(none.activeSubagents).toBeUndefined();
    expect(none.backgroundTasks).toBeUndefined();
  });

  it('clears background state immediately when refreshHotSessionFromDisk returns no running tasks', async () => {
    const managed = makeManaged(makeRecord());
    managed.backgroundActive = true;
    managed.activeSubagents = 1;
    managed.backgroundTasks = [
      { id: 't1', kind: 'process', title: 'watch', status: 'running' },
    ];

    await refreshHotSessionFromDisk(
      {
        enginesService: {
          readSessionHistory: vi.fn().mockResolvedValue({
            messages: [],
            backgroundTasks: [
              { id: 't1', kind: 'process', title: 'watch', status: 'completed' },
            ],
          }),
        },
        attachments: { hydrate: vi.fn().mockResolvedValue(undefined) },
        store: { write: vi.fn().mockResolvedValue(undefined) },
        syncRecordMessageCounts: vi.fn(),
      },
      managed,
    );

    expect(managed.backgroundActive).toBeUndefined();
    expect(managed.activeSubagents).toBeUndefined();
    expect(managed.backgroundTasks).toBeUndefined();
  });

  it('refreshes live background tasks independently of transcript snapshots', async () => {
    const managed = makeManaged(makeRecord());
    const emitSessionUpsert = vi.fn();
    const listBackgroundTasks = vi
      .fn()
      .mockResolvedValueOnce([
        { id: 'p1', kind: 'process', title: 'kubectl', status: 'running' },
        { id: 'p2', kind: 'process', title: 'old', status: 'completed' },
      ])
      .mockResolvedValueOnce([]);

    const deps = {
      enginesService: { listBackgroundTasks },
      emitSessionUpsert,
      isShuttingDown: () => false,
    };

    expect(await syncHotSessionBackgroundTasks(deps, managed)).toBe(true);
    expect(managed.backgroundActive).toBe(true);
    expect(managed.activeSubagents).toBe(1);
    expect(managed.backgroundTasks?.map((t) => t.id)).toEqual(['p1']);
    expect(emitSessionUpsert).toHaveBeenCalledTimes(1);

    expect(await syncHotSessionBackgroundTasks(deps, managed)).toBe(true);
    expect(managed.backgroundActive).toBeUndefined();
    expect(managed.activeSubagents).toBeUndefined();
    expect(managed.backgroundTasks).toBeUndefined();
    expect(emitSessionUpsert).toHaveBeenCalledTimes(2);
  });

  it('coalesces overlapping background task syncs with one trailing re-read', async () => {
    const managed = makeManaged(makeRecord());
    const emitSessionUpsert = vi.fn();
    let resolveFirst!: (value: Array<{ id: string; kind: 'process'; title: string; status: 'running' }>) => void;
    const listBackgroundTasks = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveFirst = resolve;
          }),
      )
      .mockResolvedValueOnce([]);

    const deps = {
      enginesService: { listBackgroundTasks },
      emitSessionUpsert,
      isShuttingDown: () => false,
    };

    const p1 = syncHotSessionBackgroundTasks(deps, managed);
    const p2 = syncHotSessionBackgroundTasks(deps, managed);
    const p3 = syncHotSessionBackgroundTasks(deps, managed);

    // Only one in-flight call while busy.
    expect(listBackgroundTasks).toHaveBeenCalledTimes(1);

    resolveFirst([{ id: 'p1', kind: 'process', title: 'build', status: 'running' }]);
    await Promise.all([p1, p2, p3]);

    // Exactly one trailing re-read picks up the cleared state.
    expect(listBackgroundTasks).toHaveBeenCalledTimes(2);
    expect(managed.backgroundActive).toBeUndefined();
    expect(managed.backgroundTasks).toBeUndefined();
    expect(emitSessionUpsert).toHaveBeenCalledTimes(2);
  });

  it('fires onToolEvent middleware immediately on live tool_call and tool_call_update events', () => {
    const managed = makeManaged(makeRecord());
    managed.streaming = true;
    const onToolEvent = vi.fn();

    const deps = {
      enginesService: { cacheEngineCommands: vi.fn() },
      emitActivity: vi.fn(),
      emitUsage: vi.fn(),
      onToolEvent,
    };

    handleEngineEvent(deps, managed, {
      type: 'session/update',
      sessionId: 'c1',
      payload: {
        sessionUpdate: 'tool_call',
        toolCallId: 'tc-1',
        title: 'terminal',
      },
    });
    expect(onToolEvent).toHaveBeenCalledTimes(1);
    expect(onToolEvent.mock.calls[0]?.[0]).toMatchObject({
      session: managed,
      phase: 'call',
      step: { id: 'tc-1', title: 'Terminal' },
    });

    handleEngineEvent(deps, managed, {
      type: 'session/update',
      sessionId: 'c1',
      payload: {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'tc-1',
        status: 'completed',
      },
    });
    expect(onToolEvent).toHaveBeenCalledTimes(2);
    expect(onToolEvent.mock.calls[1]?.[0]).toMatchObject({
      session: managed,
      phase: 'update',
      step: { id: 'tc-1', status: 'completed' },
    });
  });

  it('materializes newly discovered subagent records and emits session/upsert immediately', async () => {
    const managed = makeManaged(
      makeRecord({
        id: 'parent-1',
        engineRef: { engine: 'opencode', sessionId: 'ses_parent' },
      }),
    );
    const records = new Map<string, MorseSessionRecord>();
    const globalEvents$ = new EventChannel<RuntimeEvent>();
    const globalEmitted: RuntimeEvent[] = [];
    globalEvents$.subscribe((ev) => globalEmitted.push(ev));

    const listBackgroundTasks = vi
      .fn()
      .mockResolvedValueOnce([
        {
          id: 'opencode-sub-ses_child_1',
          kind: 'subagent',
          title: 'Pretend counting to ten',
          status: 'running',
          startedAt: '2027-01-01T13:08:00.000Z',
          childSessionId: 'opencode:ses_child_1',
          engineTaskId: 'ses_child_1',
        },
      ])
      .mockResolvedValueOnce([
        {
          id: 'opencode-sub-ses_child_1',
          kind: 'subagent',
          title: 'Pretend counting to ten',
          status: 'completed',
          startedAt: '2027-01-01T13:08:00.000Z',
          completedAt: '2027-01-01T13:08:10.000Z',
          childSessionId: 'opencode:ses_child_1',
          engineTaskId: 'ses_child_1',
        },
      ]);

    const deps = {
      enginesService: { listBackgroundTasks },
      store: {
        read: vi.fn(async (id: string) => records.get(id)),
        write: vi.fn(async (rec: MorseSessionRecord) => {
          records.set(rec.id, rec);
        }),
      },
      globalEvents$,
      emitSessionUpsert: vi.fn(),
      isShuttingDown: () => false,
    };

    await syncHotSessionBackgroundTasks(deps, managed);
    expect(records.get('opencode:ses_child_1')).toMatchObject({
      parentId: 'parent-1',
      subagent: true,
      origin: 'subagent',
      title: 'Pretend counting to ten',
      engineRef: { engine: 'opencode', sessionId: 'ses_child_1' },
    });
    expect(globalEmitted[0]).toMatchObject({
      type: 'session/upsert',
      data: {
        id: 'opencode:ses_child_1',
        parentId: 'parent-1',
        subagent: true,
        streaming: true,
      },
    });

    await syncHotSessionBackgroundTasks(deps, managed);
    expect(globalEmitted[1]).toMatchObject({
      type: 'session/upsert',
      data: {
        id: 'opencode:ses_child_1',
        streaming: false,
      },
    });
  });

  it('syncs disk progress during a silent OpenClaw streaming turn without ending the turn', async () => {
    const managed = makeManaged(
      makeRecord({
        engineRef: { engine: 'openclaw', sessionId: '5daab257' },
      }),
    );
    managed.streaming = true;
    managed.turnStartedAtMs = Date.now() - 20_000;
    managed.appendMessage({
      id: 'u1',
      role: 'user',
      text: 'Hello ?',
      createdAt: '2026-12-31T09:33:51.000Z',
    });

    const emitted: Array<{ type: string }> = [];
    managed.events$.subscribe((ev) => emitted.push({ type: ev.type }));
    const globalEvents$ = new EventChannel<RuntimeEvent>();
    const globalEmitted: Array<{ type: string }> = [];
    globalEvents$.subscribe((ev) => globalEmitted.push({ type: ev.type }));
    const emitActivity = vi.fn();

    await syncHotSessionFromDisk(
      {
        enginesService: {
          readSessionHistory: vi.fn().mockResolvedValue({
            streaming: true,
            messages: [
              {
                id: 'u1',
                role: 'user',
                text: 'Hello ?',
                createdAt: '2026-12-31T09:33:51.000Z',
              },
              {
                id: 'a1',
                role: 'assistant',
                text: 'Still here — the health check is mid-flight.',
                createdAt: '2026-12-31T09:33:54.000Z',
              },
            ],
          }),
        },
        attachments: { hydrate: vi.fn().mockResolvedValue(undefined) },
        store: { write: vi.fn().mockResolvedValue(undefined) },
        queueManager: { peekRaw: vi.fn(), drain: vi.fn() },
        globalEvents$,
        isShuttingDown: () => false,
        syncRecordMessageCounts: vi.fn(),
        emitActivity,
        emitUsage: vi.fn(),
        emitSessionUpsert: vi.fn(),
      },
      managed,
    );

    expect(managed.messages).toHaveLength(2);
    expect(managed.messages[1]?.text).toContain('Still here');
    expect(managed.streaming).toBe(true);
    expect(managed.externalStreaming).toBeFalsy();
    expect(emitted.map((e) => e.type)).toEqual(['session/message']);
    expect(globalEmitted).toEqual([]);
    expect(emitActivity).toHaveBeenCalled();
  });

  it('skips silent OpenClaw disk sync if disk snapshot is behind the optimistic user message', async () => {
    const managed = makeManaged(
      makeRecord({
        engineRef: { engine: 'openclaw', sessionId: '5daab257' },
      }),
    );
    managed.streaming = true;
    managed.turnStartedAtMs = Date.now() - 20_000;
    managed.appendMessage({
      id: 'u1',
      role: 'user',
      text: 'Hello ?',
      createdAt: '2026-12-31T09:33:51.000Z',
    });

    await syncHotSessionFromDisk(
      {
        enginesService: {
          readSessionHistory: vi.fn().mockResolvedValue({
            streaming: true,
            messages: [],
          }),
        },
        attachments: { hydrate: vi.fn().mockResolvedValue(undefined) },
        store: { write: vi.fn().mockResolvedValue(undefined) },
        queueManager: { peekRaw: vi.fn(), drain: vi.fn() },
        globalEvents$: new EventChannel<RuntimeEvent>(),
        isShuttingDown: () => false,
        syncRecordMessageCounts: vi.fn(),
        emitActivity: vi.fn(),
        emitUsage: vi.fn(),
        emitSessionUpsert: vi.fn(),
      },
      managed,
    );

    expect(managed.messages).toHaveLength(1);
    expect(managed.messages[0]?.text).toBe('Hello ?');
  });

  it('prevents stale RUNNING disk snapshots from resurrecting externalStreaming after stop until new output arrives', async () => {
    const managed = makeManaged(
      makeRecord({ engineRef: { engine: 'agy', sessionId: 'agy-1' } }),
    );
    managed.appendMessage({
      id: 'u1',
      role: 'user',
      text: 'Wait for CI',
      createdAt: '2026-12-25T06:00:00.000Z',
    });
    managed.appendMessage({
      id: 'a1',
      role: 'assistant',
      text: '',
      steps: [
        {
          id: 'agy-tool-1-0',
          kind: 'tool',
          title: 'schedule',
          status: 'failed',
        },
      ],
      createdAt: '2026-12-25T06:00:01.000Z',
    });
    managed.turn.setStopBaseline(
      captureActiveSegmentBaseline(
        managed.messages,
        managed.activeSegmentStartIndex,
      ),
    );

    const staleRunningSnapshot = {
      streaming: true,
      messages: [
        {
          id: 'u1',
          role: 'user' as const,
          text: 'Wait for CI',
          createdAt: '2026-12-25T06:00:00.000Z',
        },
        {
          id: 'a1',
          role: 'assistant' as const,
          text: '',
          steps: [
            {
              id: 'agy-tool-1-0',
              kind: 'tool' as const,
              title: 'schedule',
              status: 'running' as const,
            },
          ],
          createdAt: '2026-12-25T06:00:01.000Z',
        },
      ],
    };

    const readSessionHistory = vi.fn().mockResolvedValue(staleRunningSnapshot);
    const emitActivity = vi.fn();
    const emitSessionUpsert = vi.fn();

    await syncHotSessionFromDisk(
      {
        enginesService: { readSessionHistory },
        attachments: { hydrate: vi.fn().mockResolvedValue(undefined) },
        store: { write: vi.fn().mockResolvedValue(undefined) },
        queueManager: { peekRaw: vi.fn(), drain: vi.fn() },
        globalEvents$: new EventChannel<RuntimeEvent>(),
        isShuttingDown: () => false,
        syncRecordMessageCounts: vi.fn(),
        emitActivity,
        emitUsage: vi.fn(),
        emitSessionUpsert,
      },
      managed,
    );

    expect(managed.externalStreaming).toBeFalsy();
    expect(managed.messages[1]?.steps?.[0]?.status).toBe('failed');
    expect(emitActivity).not.toHaveBeenCalled();
    expect(emitSessionUpsert).not.toHaveBeenCalled();

    // refreshHotSessionFromDisk (e.g. tab switch / GET /api/sessions/:id) must also hold.
    managed.lastDiskSnapshot = undefined;
    await refreshHotSessionFromDisk(
      {
        enginesService: { readSessionHistory },
        attachments: { hydrate: vi.fn().mockResolvedValue(undefined) },
        store: { write: vi.fn().mockResolvedValue(undefined) },
        syncRecordMessageCounts: vi.fn(),
      },
      managed,
    );
    expect(managed.externalStreaming).toBe(false);
    expect(managed.messages[1]?.steps?.[0]?.status).toBe('failed');

    // A genuinely new message written after stop clears the baseline and resumes tracking.
    readSessionHistory.mockResolvedValue({
      streaming: true,
      messages: [
        ...staleRunningSnapshot.messages,
        {
          id: 'u2',
          role: 'user' as const,
          text: 'Follow up',
          createdAt: '2026-12-25T06:02:00.000Z',
        },
      ],
    });
    await syncHotSessionFromDisk(
      {
        enginesService: { readSessionHistory },
        attachments: { hydrate: vi.fn().mockResolvedValue(undefined) },
        store: { write: vi.fn().mockResolvedValue(undefined) },
        queueManager: { peekRaw: vi.fn(), drain: vi.fn() },
        globalEvents$: new EventChannel<RuntimeEvent>(),
        isShuttingDown: () => false,
        syncRecordMessageCounts: vi.fn(),
        emitActivity,
        emitUsage: vi.fn(),
        emitSessionUpsert,
      },
      managed,
    );
    expect(managed.externalStreaming).toBe(true);
    expect(managed.turn.stopBaseline).toBeUndefined();
    expect(managed.messages).toHaveLength(3);
  });
});
