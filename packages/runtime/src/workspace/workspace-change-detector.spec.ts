import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WorkspaceChangedEvent } from '@morse/protocol';
import type { HotSession } from '../sessions/hot-session.js';
import type { ToolTraceEvent } from '../sessions/session-stream-handler.js';
import { WorkspaceChangeDetector } from './workspace-change-detector.js';

function makeEvent(
  cwd: string,
  title: string,
  rawPayload: unknown,
  sessionId = 's1',
): ToolTraceEvent {
  return {
    session: { record: { id: sessionId, cwd } } as HotSession,
    phase: 'update',
    step: { id: 't1', kind: 'tool', title, status: 'completed' },
    rawPayload,
  };
}

describe('WorkspaceChangeDetector', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('coalesces rapid edits and merges scopes/dirs/paths into one event', () => {
    const emitted: WorkspaceChangedEvent[] = [];
    const detector = new WorkspaceChangeDetector({
      debounceMs: 300,
      maxWaitMs: 1_500,
      onChange: (event) => emitted.push(event),
    });

    detector.observe(
      makeEvent('/repo', 'Edit', {
        kind: 'edit',
        rawInput: { path: '/repo/src/a.ts' },
      }),
    );
    vi.advanceTimersByTime(150);
    detector.observe(
      makeEvent('/repo', 'Write', {
        kind: 'edit',
        rawInput: { path: '/repo/docs/b.md' },
      }),
    );

    expect(emitted).toHaveLength(0);
    vi.advanceTimersByTime(300);
    expect(emitted).toHaveLength(1);
    expect(emitted[0]?.cwd).toBe('/repo');
    expect(emitted[0]?.scopes).toEqual(
      expect.arrayContaining(['git-status', 'fs']),
    );
    expect(emitted[0]?.dirs).toEqual(expect.arrayContaining(['src', 'docs']));
    expect(emitted[0]?.paths).toEqual(
      expect.arrayContaining(['src/a.ts', 'docs/b.md']),
    );
  });

  it('flushes under continuous bursts once maxWaitMs elapses', () => {
    const emitted: WorkspaceChangedEvent[] = [];
    const detector = new WorkspaceChangeDetector({
      debounceMs: 300,
      maxWaitMs: 500,
      onChange: (event) => emitted.push(event),
    });

    detector.observe(
      makeEvent('/repo', 'Edit', { kind: 'edit', rawInput: { path: 'a.ts' } }),
    );
    vi.advanceTimersByTime(250);
    detector.observe(
      makeEvent('/repo', 'Edit', { kind: 'edit', rawInput: { path: 'b.ts' } }),
    );
    vi.advanceTimersByTime(250);
    expect(emitted).toHaveLength(1);
  });

  it('clears pending timers on dispose', () => {
    const emitted: WorkspaceChangedEvent[] = [];
    const detector = new WorkspaceChangeDetector({
      debounceMs: 300,
      onChange: (event) => emitted.push(event),
    });

    detector.observe(
      makeEvent('/repo', 'Write', { kind: 'edit', rawInput: { path: 'a.ts' } }),
    );
    detector.dispose();
    vi.advanceTimersByTime(1_000);
    expect(emitted).toHaveLength(0);
  });
});
