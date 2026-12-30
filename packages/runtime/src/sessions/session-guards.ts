import type { MorseSessionRecord } from '@morse/core';
import { BadRequestError } from '../errors.js';

export type SessionMutationOperation =
  | 'prompt'
  | 'compact'
  | 'switch'
  | 'fork'
  | 'edit';

/** Operation-specific wording for the "a turn is running" rejection. */
const STREAMING_MESSAGE: Readonly<Record<SessionMutationOperation, string>> = {
  prompt: 'A turn is already running in this session.',
  compact: 'Cannot compact while a turn is currently running.',
  switch: 'Cannot switch engine while a turn is currently running.',
  fork: 'Cannot fork while a turn is running in this session.',
  edit: 'A turn is already running in this session.',
};

/**
 * Rejects mutations of subagent transcripts and of sessions with a live turn.
 * Forking is exempt from the subagent rule: forking a subagent copies its
 * history rather than writing to it.
 */
export function assertSessionMutable(
  state: {
    record: Pick<MorseSessionRecord, 'subagent'>;
    streaming: boolean;
    externalStreaming?: boolean;
  },
  operation: SessionMutationOperation,
): void {
  if (operation !== 'fork' && state.record.subagent === true) {
    throw new BadRequestError('Subagent sessions are read-only.');
  }
  if (state.streaming || state.externalStreaming) {
    throw new BadRequestError(STREAMING_MESSAGE[operation]);
  }
}
