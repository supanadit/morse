import type { MorseSessionRecord } from '@morse/core';
import { describe, expect, it, vi } from 'vitest';
import { EventChannel, type RuntimeEvent } from '../errors.js';
import {
  applyDiskHistorySnapshot,
  diffActiveSegmentUpdate,
  hasBackgroundTasksChanged,
} from './session-disk-sync.js';
import {
  refreshHotSessionFromDisk,
  resumeColdSession,
  syncHotSessionFromDisk,
  type ReconcileSessionState,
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

function makeManaged(record: MorseSessionRecord): ReconcileSessionState {
  return {
    record,
    messages: [],
    loadedFromSegment: 0,
    activeSegmentStartIndex: 0,
    segmentEstimatedCounts: [0],
    events$: new EventChannel<RuntimeEvent>(),
    streaming: false,
  };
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
    const target = {
      messages: [],
      activeSegmentStartIndex: 0,
      usage: { contextTokens: 10, contextWindow: 1000 },
    };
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

  it('defers disk sync while an unsolicited ACP wake stream is actively flowing', async () => {
    const managed = makeManaged(makeRecord());
    managed.externalStreaming = true;
    managed.externalSource = 'acp';
    managed.lastExternalEventAt = Date.now();
    managed.messages.push({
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
    managed.messages.push({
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
});
