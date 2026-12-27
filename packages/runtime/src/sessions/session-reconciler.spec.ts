import type { MorseSessionRecord } from '@morse/core';
import { describe, expect, it, vi } from 'vitest';
import { EventChannel, type RuntimeEvent } from '../errors.js';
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
});
