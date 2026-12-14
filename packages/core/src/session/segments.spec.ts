import type { SessionMessage } from '@morse/protocol';
import { describe, expect, it } from 'vitest';
import {
  appendAssistantStepSegment,
  appendAssistantTextSegment,
  trailingThoughtStep,
} from './segments.js';

function createAssistantMessage(): SessionMessage {
  return {
    id: 'msg-1',
    role: 'assistant',
    text: '',
    createdAt: '2026-12-13T00:00:00.000Z',
  };
}

describe('assistant message segments', () => {
  it('interleaves consecutive steps and prose responses chronologically', () => {
    const msg = createAssistantMessage();

    appendAssistantStepSegment(msg, {
      id: 't1',
      kind: 'tool',
      title: 'Run',
      status: 'completed',
    });
    appendAssistantStepSegment(msg, {
      id: 't2',
      kind: 'tool',
      title: 'Read',
      status: 'completed',
    });
    appendAssistantTextSegment(msg, 'First response.');
    appendAssistantStepSegment(msg, {
      id: 't3',
      kind: 'tool',
      title: 'Run',
      status: 'running',
    });
    appendAssistantTextSegment(msg, 'Second response.');

    expect(msg.segments).toEqual([
      {
        kind: 'steps',
        steps: [
          { id: 't1', kind: 'tool', title: 'Run', status: 'completed' },
          { id: 't2', kind: 'tool', title: 'Read', status: 'completed' },
        ],
      },
      { kind: 'text', text: 'First response.' },
      {
        kind: 'steps',
        steps: [{ id: 't3', kind: 'tool', title: 'Run', status: 'running' }],
      },
      { kind: 'text', text: 'Second response.' },
    ]);
    expect(msg.text).toBe('First response.\n\nSecond response.');
    expect(msg.steps?.map((s) => s.id)).toEqual(['t1', 't2', 't3']);
  });

  it('keeps consecutive steps grouped across whitespace-only text chunks', () => {
    const msg = createAssistantMessage();

    appendAssistantStepSegment(msg, {
      id: 't1',
      kind: 'tool',
      title: 'Run',
      status: 'completed',
    });
    appendAssistantTextSegment(msg, '\n\n');
    appendAssistantStepSegment(msg, {
      id: 't2',
      kind: 'tool',
      title: 'Grep',
      status: 'completed',
    });

    expect(msg.segments).toHaveLength(1);
    expect(msg.segments?.[0]).toEqual({
      kind: 'steps',
      steps: [
        { id: 't1', kind: 'tool', title: 'Run', status: 'completed' },
        { id: 't2', kind: 'tool', title: 'Grep', status: 'completed' },
      ],
    });
  });

  it('does not merge a new thought into an earlier thought separated by prose', () => {
    const msg = createAssistantMessage();

    appendAssistantStepSegment(msg, {
      id: 'th1',
      kind: 'thought',
      title: 'Thinking',
      content: 'First thought',
      status: 'completed',
    });
    expect(trailingThoughtStep(msg)?.id).toBe('th1');

    appendAssistantTextSegment(msg, 'Intermediate prose');
    expect(trailingThoughtStep(msg)).toBeUndefined();

    appendAssistantStepSegment(msg, {
      id: 'th2',
      kind: 'thought',
      title: 'Thinking',
      content: 'Second thought',
      status: 'running',
    });
    expect(trailingThoughtStep(msg)?.id).toBe('th2');
  });
});
