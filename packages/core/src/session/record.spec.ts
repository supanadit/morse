import { describe, expect, it } from 'vitest';
import { deriveSessionId } from './identity.js';
import {
  UNTITLED_SESSION,
  isInternalHandoffTitle,
  parseTimestampMs,
  recordSegments,
  titleForReport,
  toSessionRecord,
  type MorseSessionRecord,
} from './record.js';

describe('session record helpers', () => {
  it('parses finite numeric and ISO timestamps with fallback', () => {
    expect(parseTimestampMs(12345, 99)).toBe(12345);
    expect(parseTimestampMs(Number.NaN, 99)).toBe(99);
    expect(parseTimestampMs('2026-12-01T00:00:00.000Z', 99)).toBe(
      Date.parse('2026-12-01T00:00:00.000Z'),
    );
    expect(parseTimestampMs('   ', 99)).toBe(99);
    expect(parseTimestampMs('not-a-date', 99)).toBe(99);
    expect(parseTimestampMs(undefined, 99)).toBe(99);
  });

  it('detects internal handoff prompt titles even with leading whitespace', () => {
    expect(isInternalHandoffTitle('<!-- morse:handoff-context:start -->')).toBe(
      true,
    );
    expect(isInternalHandoffTitle('  <!-- morse:handoff-request -->')).toBe(
      true,
    );
    expect(isInternalHandoffTitle('Regular title')).toBe(false);
    expect(isInternalHandoffTitle(undefined)).toBe(false);
  });

  it('protects pinned, named multi-segment, and non-handoff titles', () => {
    expect(
      titleForReport({ title: 'Pinned', titlePinned: true }, 'New Title'),
    ).toBe('Pinned');
    expect(
      titleForReport(
        { title: 'Existing' },
        '<!-- morse:handoff-context:start --> secret',
      ),
    ).toBe('Existing');
    expect(titleForReport({ title: 'Existing' }, '   ')).toBe('Existing');
    expect(
      titleForReport(
        {
          title: 'Original Chain Title',
          segments: [
            { engine: 'claude', sessionId: 'c1', startedAt: 1 },
            { engine: 'codex', sessionId: 'x2', startedAt: 2 },
          ],
        },
        'Second Engine Auto Title',
      ),
    ).toBe('Original Chain Title');
    expect(
      titleForReport(
        {
          title: UNTITLED_SESSION,
          segments: [
            { engine: 'claude', sessionId: 'c1', startedAt: 1 },
            { engine: 'codex', sessionId: 'x2', startedAt: 2 },
          ],
        },
        'Discovered Title',
      ),
    ).toBe('Discovered Title');
  });

  it('synthesizes a single segment for legacy records without segments', () => {
    const legacy: Pick<
      MorseSessionRecord,
      'engineRef' | 'segments' | 'createdAt' | 'messageCount'
    > = {
      engineRef: { engine: 'pi', sessionId: 'p1', file: '/tmp/p1.jsonl' },
      createdAt: 42,
      messageCount: 7,
    };

    expect(recordSegments(legacy)).toEqual([
      {
        engine: 'pi',
        sessionId: 'p1',
        file: '/tmp/p1.jsonl',
        startedAt: 42,
        messageCount: 7,
      },
    ]);
  });

  it('projects summaries into session records preserving existing metadata', () => {
    const created = toSessionRecord(
      'opencode',
      {
        sessionId: 'ses_child',
        cwd: '/work/a',
        title: '   ',
        parentSessionId: 'ses_parent',
        subagent: true,
      },
      undefined,
      5000,
    );

    expect(created).toEqual({
      version: 2,
      id: deriveSessionId({ engine: 'opencode', sessionId: 'ses_child' }),
      title: UNTITLED_SESSION,
      cwd: '/work/a',
      engineRef: { engine: 'opencode', sessionId: 'ses_child' },
      createdAt: 5000,
      updatedAt: 5000,
      messageCount: 0,
      parentId: deriveSessionId({
        engine: 'opencode',
        sessionId: 'ses_parent',
      }),
      subagent: true,
      origin: 'subagent',
    });

    const updated = toSessionRecord(
      'opencode',
      {
        sessionId: 'ses_child',
        cwd: '',
        title: 'Ignored',
        updatedAt: '2026-12-02T00:00:00.000Z',
      },
      {
        ...created,
        title: 'Keep Me',
        titlePinned: true,
        messageCount: 9,
      },
    );

    expect(updated.title).toBe('Keep Me');
    expect(updated.titlePinned).toBe(true);
    expect(updated.cwd).toBe('/work/a');
    expect(updated.createdAt).toBe(5000);
    expect(updated.updatedAt).toBe(Date.parse('2026-12-02T00:00:00.000Z'));
    expect(updated.messageCount).toBe(9);
  });
});
