import { describe, expect, it } from 'vitest';

import type { ClientToHostMessage, HostToClientMessage } from './wire.js';
import {
  CLIENT_MESSAGE_TYPES,
  HOST_MESSAGE_TYPES,
  isClientToHostMessage,
  parseHostMessage,
} from './wire.js';

/**
 * Compiles only when `T` is `never`.
 *
 * A message type its union declares but its runtime list forgets never reaches a
 * host: `parseClientMessage` answers `undefined` and the frame is dropped without
 * a word, so the button that sends it simply appears to do nothing. This turns
 * that omission into a type error instead.
 */
function expectNothingMissing<T extends never>(...missing: T[]): void {
  // Nothing happens at runtime: the call compiles only when no type is missing.
  void missing;
}

describe('wire message lists', () => {
  it('lists every message type each direction declares', () => {
    expectNothingMissing<
      Exclude<ClientToHostMessage['type'], (typeof CLIENT_MESSAGE_TYPES)[number]>
    >();
    expectNothingMissing<
      Exclude<HostToClientMessage['type'], (typeof HOST_MESSAGE_TYPES)[number]>
    >();
  });

  it('accepts a thread delete and refuses a type nobody declared', () => {
    expect(
      isClientToHostMessage({ type: 'bot/threadDelete', payload: { id: 'thread-loom-sigil' } }),
    ).toBe(true);
    expect(isClientToHostMessage({ type: 'bot/threadNope', payload: {} })).toBe(false);
  });
});

it('rejects invalid branch flags on ready and session updates', () => {
  for (const branchSupport of [null, { beforeEntry: true }, { beforeEntry: 1, atTip: false }]) {
    const state = { branchSupport };
    expect(parseHostMessage({ type: 'session/state', payload: state })).toBeUndefined();
    expect(parseHostMessage({ type: 'host/ready', payload: { state } })).toBeUndefined();
  }
});

it('validates branch eligibility on individual and paged user rows', () => {
  const user = { kind: 'user', id: 'u', at: 1, text: 'two', canBranchBefore: false };
  for (const type of ['transcript/append', 'transcript/update', 'transcript/replace', 'transcript/prepend']) {
    const frame = (item: unknown) => ({
      type,
      payload: type === 'transcript/append' || type === 'transcript/update' ? item : { items: [item] },
    });
    expect(parseHostMessage(frame(user))).toEqual(frame(user));
    expect(parseHostMessage(frame({ ...user, canBranchBefore: 'false' }))).toBeUndefined();
  }
});
