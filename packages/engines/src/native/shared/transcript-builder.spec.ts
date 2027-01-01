import { afterEach, describe, expect, it, vi } from 'vitest';
import type { EngineSessionHistory } from '@morse/core';
import { TranscriptBuilder } from './transcript-builder.js';

function buildSteeredTurn(): TranscriptBuilder {
  const transcript = new TranscriptBuilder();
  transcript.pushUser({
    id: 'u1',
    text: 'run the tests',
    createdAt: '2026-01-01T00:00:00.000Z',
  });
  transcript.ensureAssistant({ id: 'a1', createdAt: '2026-01-01T00:00:01.000Z' });
  transcript.addToolStep('call-abandoned', {
    id: 'call-abandoned',
    kind: 'tool',
    title: 'Bash',
    status: 'running',
  });
  // The user steers while the tool runs; pi ends that turn with no result.
  transcript.pushUser({
    id: 'u2',
    text: 'never mind',
    createdAt: '2026-01-01T00:00:02.000Z',
  });
  transcript.ensureAssistant({ id: 'a2', createdAt: '2026-01-01T00:00:03.000Z' });
  transcript.appendAssistantText('Stopped.', { separateParagraphs: true });
  return transcript;
}

function buildTailToolTurn(): TranscriptBuilder {
  const transcript = new TranscriptBuilder();
  transcript.pushUser({
    id: 'u1',
    text: 'run the tests',
    createdAt: '2026-01-01T00:00:00.000Z',
  });
  transcript.ensureAssistant({ id: 'a1', createdAt: '2026-01-01T00:00:01.000Z' });
  transcript.addToolStep('call-tail', {
    id: 'call-tail',
    kind: 'tool',
    title: 'Bash',
    status: 'running',
  });
  return transcript;
}

function allSteps(history: EngineSessionHistory | undefined) {
  return history?.messages.flatMap((message) => message.steps ?? []) ?? [];
}

afterEach(() => {
  vi.useRealTimers();
});

describe('TranscriptBuilder', () => {
  it('fails a tool call that a later turn proves abandoned', () => {
    const history = buildSteeredTurn().build();

    expect(allSteps(history).map((step) => [step.id, step.status])).toEqual([
      ['call-abandoned', 'failed'],
    ]);
    expect(history?.streaming).toBeUndefined();
  });

  it('keeps a tail tool call running without claiming a live turn', () => {
    const history = buildTailToolTurn().build();

    expect(allSteps(history).map((step) => step.status)).toEqual(['running']);
    expect(history?.streaming).toBeUndefined();
  });

  it('projects identical history regardless of when it is read', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:01:00.000Z'));
    const early = buildSteeredTurn().build();

    vi.setSystemTime(new Date('2026-01-01T00:12:00.000Z'));
    const late = buildSteeredTurn().build();

    expect(late).toEqual(early);
  });
});
