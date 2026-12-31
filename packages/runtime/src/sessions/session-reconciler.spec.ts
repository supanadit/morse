import type { MorseSessionRecord } from '@morse/core';
import { describe, expect, it, vi } from 'vitest';
import { HotSession, type StoppedBackgroundTaskOverride } from './hot-session.js';
import { EventChannel, type RuntimeEvent } from '../errors.js';
import {
  applyDiskHistorySnapshot,
  diffActiveSegmentUpdate,
  hasBackgroundTasksChanged,
  mergeStoppedBackgroundTaskOverrides,
} from './session-disk-sync.js';
import {
  refreshHotSessionFromDisk,
  resumeColdSession,
  syncHotSessionFromDisk,
} from './session-reconciler.js';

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

  it('preserves stopped background task overrides across stale disk snapshots and prunes once disk catches up', () => {
    const overrides = new Map<string, StoppedBackgroundTaskOverride>([
      [
        't1',
        { status: 'killed', completedAt: '2026-12-29T00:00:00.000Z' },
      ],
      [
        't2',
        { status: 'completed', completedAt: '2026-12-29T00:00:01.000Z' },
      ],
    ]);

    // While disk still says t1 and t2 are running, overrides hold them ended.
    const stale = mergeStoppedBackgroundTaskOverrides(
      [
        { id: 't1', kind: 'process', title: 'watch', status: 'running' },
        { id: 't2', kind: 'process', title: 'old', status: 'running' },
        { id: 't3', kind: 'process', title: 'live', status: 'running' },
      ],
      overrides,
    );
    expect(stale.backgroundActive).toBe(true);
    expect(stale.activeSubagents).toBe(1);
    expect(stale.backgroundTasks?.map((t) => [t.id, t.status])).toEqual([
      ['t1', 'killed'],
      ['t2', 'completed'],
      ['t3', 'running'],
    ]);
    expect(overrides.size).toBe(2);

    // Once disk reports t1 exited and drops t2, both overrides are pruned.
    const caughtUp = mergeStoppedBackgroundTaskOverrides(
      [
        {
          id: 't1',
          kind: 'process',
          title: 'watch',
          status: 'failed',
          exitCode: 3,
        },
      ],
      overrides,
    );
    expect(caughtUp.backgroundActive).toBeUndefined();
    expect(caughtUp.activeSubagents).toBeUndefined();
    expect(caughtUp.backgroundTasks?.[0]).toMatchObject({
      id: 't1',
      status: 'failed',
      exitCode: 3,
    });
    expect(overrides.size).toBe(0);
  });

  it('does not flip a stopped task back to running during refreshHotSessionFromDisk', async () => {
    const managed = makeManaged(makeRecord());
    managed.backgroundTasks = [
      { id: 't1', kind: 'process', title: 'watch', status: 'killed' },
    ];
    managed.stoppedBackgroundTasks = new Map([
      ['t1', { status: 'killed', completedAt: '2026-12-29T00:00:00.000Z' }],
    ]);

    await refreshHotSessionFromDisk(
      {
        enginesService: {
          readSessionHistory: vi.fn().mockResolvedValue({
            messages: [],
            backgroundActive: true,
            activeSubagents: 1,
            backgroundTasks: [
              { id: 't1', kind: 'process', title: 'watch', status: 'running' },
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
    expect(managed.backgroundTasks?.[0]).toMatchObject({
      id: 't1',
      status: 'killed',
      completedAt: '2026-12-29T00:00:00.000Z',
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
});
