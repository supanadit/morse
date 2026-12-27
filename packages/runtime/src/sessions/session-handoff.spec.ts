import type { SessionSegmentRecord } from '@morse/core';
import type { SessionMessage } from '@morse/protocol';
import { describe, expect, it } from 'vitest';
import {
  HANDOFF_CONTEXT_END,
  HANDOFF_CONTEXT_START,
  HANDOFF_REQUEST_MARKER,
  buildCompactDigest,
  buildCompactionPlusDigest,
  buildFullTranscriptHandoff,
  buildHandoffRequestPrompt,
  cleanSegmentDiskMessages,
  createHandoffDividerMessage,
  decorateSegmentMessages,
  estimateTokens,
  handoffTierLabel,
  isHighCostHandoff,
  namespaceSegmentMessageId,
  scanCompactions,
  stripHandoffContextBlock,
  wrapPromptWithHandoff,
} from './session-handoff.js';

const msg = (
  id: string,
  role: SessionMessage['role'],
  text: string,
  extra?: Partial<SessionMessage>,
): SessionMessage => ({
  id,
  role,
  text,
  createdAt: '2026-12-27T00:00:00.000Z',
  ...extra,
});

describe('session-handoff helpers', () => {
  it('estimates tokens and classifies high-cost handoffs', () => {
    expect(estimateTokens('   ')).toBe(0);
    expect(estimateTokens('hi')).toBe(1);
    expect(estimateTokens('a'.repeat(16))).toBe(4);
    expect(isHighCostHandoff(3999)).toBe(false);
    expect(isHighCostHandoff(4000)).toBe(true);
    expect(handoffTierLabel('existing-compaction')).toContain('Tier 1');
    expect(handoffTierLabel('none')).toContain('Fresh start');
  });

  it('wraps and strips handoff context blocks cleanly', () => {
    const wrapped = wrapPromptWithHandoff('Continue work', 'Summary text', 'opencode');
    expect(wrapped).toContain(HANDOFF_CONTEXT_START);
    expect(wrapped).toContain(HANDOFF_CONTEXT_END);
    expect(stripHandoffContextBlock(wrapped)).toBe('Continue work');
    expect(wrapPromptWithHandoff('Raw prompt', '   ', 'pi')).toBe('Raw prompt');
    expect(stripHandoffContextBlock('No block here')).toBe('No block here');
  });

  it('cleans internal handoff request turns and unwraps injected context', () => {
    const cleaned = cleanSegmentDiskMessages([
      msg('u1', 'user', `${HANDOFF_REQUEST_MARKER}\nSummarize please`),
      msg('a1', 'assistant', 'Hidden summary'),
      msg(
        'u2',
        'user',
        wrapPromptWithHandoff('Next question', 'Prior summary', 'claude'),
      ),
      msg('a2', 'assistant', 'Real reply'),
    ]);
    expect(cleaned.map((m) => [m.id, m.text])).toEqual([
      ['u2', 'Next question'],
      ['a2', 'Real reply'],
    ]);
  });

  it('namespaces message ids only for segments > 0 and builds divider messages', () => {
    expect(namespaceSegmentMessageId('m1', 0)).toBe('m1');
    expect(namespaceSegmentMessageId('m1', 2)).toBe('seg2:m1');
    expect(namespaceSegmentMessageId('seg2:m1', 2)).toBe('seg2:m1');

    const decorated = decorateSegmentMessages(
      [msg('m1', 'user', 'Hello')],
      1,
      'codex',
    );
    expect(decorated[0]).toMatchObject({
      id: 'seg1:m1',
      engineId: 'codex',
      segmentIndex: 1,
    });

    const fromSeg: SessionSegmentRecord = {
      engine: 'opencode',
      sessionId: 'old',
      startedAt: 1000,
      endedAt: 2000,
      handoff: {
        summary: 'Did X',
        tier: 'handoff-prompt',
        estimatedTokens: 120,
        createdAt: 2500,
      },
    };
    const toSeg: SessionSegmentRecord = {
      engine: 'claude',
      sessionId: 'new',
      startedAt: 3000,
    };
    const divider = createHandoffDividerMessage(0, fromSeg, toSeg);
    expect(divider).toMatchObject({
      id: 'handoff:0:new',
      role: 'handoff',
      text: 'Did X',
      engineId: 'claude',
      handoff: {
        fromEngineId: 'opencode',
        toEngineId: 'claude',
        tier: 'handoff-prompt',
        estimatedTokens: 120,
      },
    });
  });

  it('scans compactions and builds digests and full transcripts', () => {
    const messages = [
      msg('u1', 'user', 'Build auth'),
      msg('c1', 'compaction', 'Auth summary so far'),
      msg('u2', 'user', 'Add tests'),
      msg('a2', 'assistant', 'Added vitest tests', {
        engineId: 'codex',
        steps: [{ id: 't1', kind: 'tool', title: 'Edit' }],
      }),
    ];

    const scan = scanCompactions(messages);
    expect(scan.latest?.id).toBe('c1');
    expect(scan.isAtTip).toBe(false);
    expect(scan.afterLatest.map((m) => m.id)).toEqual(['u2', 'a2']);

    const requestPrompt = buildHandoffRequestPrompt('opencode', 'codex', 'Keep SQL notes');
    expect(requestPrompt).toContain(HANDOFF_REQUEST_MARKER);
    expect(requestPrompt).toContain('Keep SQL notes');

    const digest = buildCompactDigest(messages, { title: 'Auth task', cwd: '/repo' });
    expect(digest).toContain('Auth task');
    expect(digest).toContain('Add tests');

    const combined = buildCompactionPlusDigest('Auth summary', scan.afterLatest);
    expect(combined).toContain('Earlier Compacted Context');
    expect(combined).toContain('Turns Since Last Compaction');

    const full = buildFullTranscriptHandoff(messages, { title: 'Auth task' });
    expect(full).toContain('## Full Conversation Transcript');
    expect(full).toContain('[Compacted Summary]');
    expect(full).toContain('_[Tools used: Edit]_');
  });
});
