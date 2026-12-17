import { it, expect, vi } from 'vitest';
import { Interactions } from './interactions.js';

it('denies cancelled file changes and expires unanswered approvals once', () => {
  vi.useFakeTimers();
  try {
    const prompts = new Interactions();
    const reply = vi.fn();
    const req = prompts.open('item/fileChange/requestApproval', { reason: 'edit' }, reply)!;
    expect(req.kind).toBe('confirm');
    prompts.respond({ requestId: req.requestId, cancelled: true, confirmed: true });
    prompts.open('item/commandExecution/requestApproval', { command: 'pwd' }, reply);
    vi.advanceTimersByTime(300000);
    prompts.cancel();
    expect(reply.mock.calls).toEqual([[{ decision: 'decline' }], [{ decision: 'decline' }]]);
  } finally {
    vi.useRealTimers();
  }
});

it('returns only the requested input fields to the caller', () => {
  const prompts = new Interactions(),
    reply = vi.fn();
  const req = prompts.open(
    'item/tool/requestUserInput',
    { questions: [{ id: 'q', question: 'Choose', options: [{ label: 'A' }] }] },
    reply,
  )!;
  prompts.respond({ requestId: req.requestId, values: { q: 'A', other: 'ignored' } });
  expect(reply).toHaveBeenCalledWith({ answers: { q: { answers: ['A'] } } });
});
