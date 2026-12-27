import type { MorseSessionRecord } from '@morse/core';
import type { SessionMessage } from '@morse/protocol';
import { describe, expect, it, vi } from 'vitest';
import { EventChannel, type RuntimeEvent } from '../errors.js';
import {
  ensureSegmentsLoadedForPage,
  initializeMultiSegmentPrefix,
  loadPreviousSegment,
  syncRecordMessageCounts,
  type SegmentDeps,
  type SegmentSessionState,
} from './session-segments.js';

function makeRecord(overrides: Partial<MorseSessionRecord> = {}): MorseSessionRecord {
  return {
    id: 'sess-1',
    title: 'Multi-segment',
    cwd: '/repo',
    engineRef: { engine: 'codex', sessionId: 'seg-2-id' },
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    messageCount: 2,
    segments: [
      {
        engine: 'claude',
        sessionId: 'seg-0-id',
        messageCount: 1,
        startedAt: '2026-01-01T00:00:00.000Z',
      },
      {
        engine: 'codex',
        sessionId: 'seg-1-id',
        messageCount: 1,
        startedAt: '2026-01-01T00:05:00.000Z',
      },
    ],
    ...overrides,
  };
}

function makeManaged(
  record: MorseSessionRecord,
  messages: SessionMessage[] = [],
): SegmentSessionState {
  return {
    record,
    messages,
    loadedFromSegment: 0,
    activeSegmentStartIndex: 0,
    segmentEstimatedCounts: [],
    events$: new EventChannel<RuntimeEvent>(),
    unsubscribe: () => {},
    streaming: false,
  };
}

function makeMessage(id: string, text: string): SessionMessage {
  return { id, role: 'user', text, createdAt: '2026-01-01T00:00:00.000Z' };
}

describe('session-segments', () => {
  it('initializes multi-segment prefix with a handoff divider', () => {
    const record = makeRecord();
    const managed = makeManaged(record);

    initializeMultiSegmentPrefix(managed);

    expect(managed.loadedFromSegment).toBe(1);
    expect(managed.activeSegmentStartIndex).toBe(1);
    expect(managed.segmentEstimatedCounts).toEqual([1, 1]);
    expect(managed.messages).toHaveLength(1);
    expect(managed.messages[0]?.role).toBe('handoff');
  });

  it('syncs active segment and total virtual message counts', () => {
    const record = makeRecord();
    const managed = makeManaged(record);
    initializeMultiSegmentPrefix(managed);
    managed.messages.push(makeMessage('u1', 'hi'), makeMessage('u2', 'there'));

    syncRecordMessageCounts(managed);

    expect(managed.segmentEstimatedCounts).toEqual([1, 2]);
    expect(record.segments?.[1]?.messageCount).toBe(2);
    expect(record.messageCount).toBe(4);
  });

  it('loads archived segments from local history and updates record count', async () => {
    const record = makeRecord();
    record.segments![0]!.messageCount = 0;
    const managed = makeManaged(record);
    initializeMultiSegmentPrefix(managed);
    managed.messages.push(makeMessage('active-1', 'current'));

    const write = vi.fn().mockResolvedValue(undefined);
    const deps: SegmentDeps = {
      enginesService: {
        readSessionHistory: vi.fn().mockResolvedValue({
          messages: [makeMessage('old-1', 'from seg 0')],
        }),
        getOrStartEngine: vi.fn(),
      },
      store: { write },
      defaultCwd: () => '/repo',
      applyReplayEvent: () => {},
    };

    const added = await loadPreviousSegment(deps, managed);

    expect(added).toBe(1);
    expect(managed.loadedFromSegment).toBe(0);
    expect(managed.activeSegmentStartIndex).toBe(2);
    expect(managed.messages[0]?.text).toBe('from seg 0');
    expect(record.segments?.[0]?.messageCount).toBe(1);
    expect(write).toHaveBeenCalledTimes(1);
  });

  it('ensures archived segments load when beforeId is not yet in memory', async () => {
    const record = makeRecord();
    const managed = makeManaged(record);
    initializeMultiSegmentPrefix(managed);
    managed.messages.push(makeMessage('active-1', 'current'));

    const deps: SegmentDeps = {
      enginesService: {
        readSessionHistory: vi.fn().mockResolvedValue({
          messages: [makeMessage('old-1', 'archived')],
        }),
        getOrStartEngine: vi.fn(),
      },
      store: { write: vi.fn().mockResolvedValue(undefined) },
      defaultCwd: () => '/repo',
      applyReplayEvent: () => {},
    };

    await ensureSegmentsLoadedForPage(deps, managed, {
      beforeId: 'old-1',
      limit: 5,
    });

    expect(managed.loadedFromSegment).toBe(0);
    expect(managed.messages.some((m) => m.id === 'old-1')).toBe(true);
  });
});
