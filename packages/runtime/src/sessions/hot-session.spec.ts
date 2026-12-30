import type { MorseSessionRecord } from '@morse/core';
import type { SessionMessage } from '@morse/protocol';
import { describe, expect, it } from 'vitest';
import { HotSession } from './hot-session.js';

function makeRecord(id = 'sess-1'): MorseSessionRecord {
  return {
    version: 2,
    id,
    title: 'Test',
    cwd: '/repo',
    engineRef: { engine: 'codex', sessionId: `eng-${id}` },
    createdAt: 1,
    updatedAt: 1,
    messageCount: 0,
  };
}

function makeMessage(id: string, text = id): SessionMessage {
  return { id, role: 'assistant', text, createdAt: '2026-01-01T00:00:00.000Z' };
}

describe('HotSession transcript index', () => {
  it('finds appended and prepended messages in O(1) regardless of position', () => {
    const session = new HotSession({ record: makeRecord() });
    session.appendMessages([makeMessage('a'), makeMessage('b'), makeMessage('c')]);
    session.prependMessages([makeMessage('head')]);

    expect(session.messages.map((m) => m.id)).toEqual(['head', 'a', 'b', 'c']);
    for (const id of ['head', 'a', 'b', 'c']) {
      expect(session.findMessage(id)?.id).toBe(id);
    }
    expect(session.findMessage(undefined)).toBeUndefined();
    expect(session.findMessage('missing')).toBeUndefined();
  });

  it('re-indexes replaced ranges and truncations', () => {
    const session = new HotSession({ record: makeRecord() });
    session.appendMessages([makeMessage('a'), makeMessage('b'), makeMessage('c')]);

    session.replaceMessageRange(1, 2, [makeMessage('b', 'b2'), makeMessage('d')]);
    expect(session.messages.map((m) => m.id)).toEqual(['a', 'b', 'd']);
    expect(session.findMessage('c')).toBeUndefined();
    expect(session.findMessage('b')?.text).toBe('b2');
    expect(session.findMessage('d')?.id).toBe('d');

    session.truncateFrom(2);
    expect(session.messages.map((m) => m.id)).toEqual(['a', 'b']);
    expect(session.findMessage('d')).toBeUndefined();
  });

  it('drops the stale id when a message is replaced in place', () => {
    const session = new HotSession({ record: makeRecord() });
    session.appendMessages([makeMessage('a'), makeMessage('b')]);

    session.replaceMessage(1, makeMessage('b2', 'renamed'));
    expect(session.findMessage('b')).toBeUndefined();
    expect(session.findMessage('b2')?.text).toBe('renamed');

    session.replaceMessage(1, makeMessage('b2', 'updated'));
    expect(session.findMessage('b2')?.text).toBe('updated');
    expect(session.messages).toHaveLength(2);
  });

  it('keeps the index aligned when a trailing message is rewritten in place', () => {
    const session = new HotSession({ record: makeRecord() });
    session.appendMessage(makeMessage('u1'));
    session.appendMessage(makeMessage('a1'));

    session.replaceMessage(1, {
      id: 'a1',
      role: 'compaction',
      text: 'summary',
      createdAt: '2026-01-01T00:00:01.000Z',
    });

    expect(session.messages.at(-1)?.role).toBe('compaction');
    expect(session.findMessage('a1')?.role).toBe('compaction');
  });
});
