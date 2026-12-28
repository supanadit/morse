import { describe, expect, it } from 'vitest';
import { parseHermesInjectedContext } from './hermes-injected-context';

const FULL_BLOCK = [
  '[PRIOR CONTEXT — for reference only; not a new message]',
  'Done. Removed both, including their cluster and user entries.',
  '',
  '[END OF PRIOR CONTEXT — COMPACTION SUMMARY BELOW]',
  '',
  '[CONTEXT COMPACTION — REFERENCE ONLY] Earlier turns were compacted into the summary below. This is a handoff preamble that should not be shown.',
  '## Historical Task Snapshot',
  'User asked: prune dead kube contexts.',
  '',
  '## Goal',
  'Keep the local kubeconfig accurate.',
  '',
  '--- END OF CONTEXT SUMMARY — respond to the message below, not the summary above ---',
].join('\n');

describe('parseHermesInjectedContext', () => {
  it('returns a single text part when no markers are present', () => {
    const text = 'Just a normal assistant reply.';
    expect(parseHermesInjectedContext(text)).toEqual([
      { kind: 'text', text },
    ]);
  });

  it('extracts both prior context and the compaction summary', () => {
    expect(parseHermesInjectedContext(FULL_BLOCK)).toEqual([
      {
        kind: 'context',
        priorContext:
          'Done. Removed both, including their cluster and user entries.',
        summary: [
          '## Historical Task Snapshot',
          'User asked: prune dead kube contexts.',
          '',
          '## Goal',
          'Keep the local kubeconfig accurate.',
        ].join('\n'),
      },
    ]);
  });

  it('does not strip text before the summary heading when it is not a preamble', () => {
    const block = [
      '[CONTEXT COMPACTION — REFERENCE ONLY]',
      'Summary line without headings.',
      '--- END OF CONTEXT SUMMARY — respond to the message below, not the summary above ---',
    ].join('\n');
    expect(parseHermesInjectedContext(block)).toEqual([
      {
        kind: 'context',
        summary: 'Summary line without headings.',
      },
    ]);
  });

  it('keeps surrounding assistant text as separate text parts', () => {
    const text = [
      'Before the injected block.',
      '',
      FULL_BLOCK,
      '',
      'After the injected block.',
    ].join('\n');
    const parts = parseHermesInjectedContext(text);
    expect(parts).toHaveLength(3);
    expect(parts[0]).toEqual({
      kind: 'text',
      text: 'Before the injected block.',
    });
    expect(parts[1]?.kind).toBe('context');
    expect(parts[2]).toEqual({
      kind: 'text',
      text: 'After the injected block.',
    });
  });

  it('treats an unclosed injected block as context instead of raw text', () => {
    const partial = [
      '[CONTEXT COMPACTION — REFERENCE ONLY] Earlier turns were compacted.',
      '## Goal',
      'Still streaming...',
    ].join('\n');
    expect(parseHermesInjectedContext(partial)).toEqual([
      {
        kind: 'context',
        summary: '## Goal\nStill streaming...',
      },
    ]);
  });

  it('ignores markers that appear mid-line', () => {
    const text =
      'The log printed [CONTEXT COMPACTION — REFERENCE ONLY] but that is just prose.';
    expect(parseHermesInjectedContext(text)).toEqual([
      { kind: 'text', text },
    ]);
  });

  it('ignores markers quoted inside a fenced code block', () => {
    const text = [
      'The merged layout is the wrapper we saw:',
      '',
      '```text',
      '[PRIOR CONTEXT — for reference only; not a new message]',
      '<first tail row content>',
      '[END OF PRIOR CONTEXT — COMPACTION SUMMARY BELOW]',
      '',
      '[CONTEXT COMPACTION — REFERENCE ONLY] ...',
      '--- END OF CONTEXT SUMMARY — respond to the message below, not the summary above ---',
      '```',
      '',
      'Continues as normal prose.',
    ].join('\n');
    expect(parseHermesInjectedContext(text)).toEqual([
      { kind: 'text', text },
    ]);
  });

  it('handles CRLF input', () => {
    const crlf = FULL_BLOCK.replace(/\n/g, '\r\n');
    const parts = parseHermesInjectedContext(crlf);
    expect(parts).toHaveLength(1);
    expect(parts[0]?.kind).toBe('context');
  });
});
