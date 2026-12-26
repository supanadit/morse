import { describe, expect, it } from 'vitest';
import { safeParseSse } from './host-transport.service';

describe('safeParseSse', () => {
  it('parses valid JSON MessageEvent data', () => {
    const ev = new MessageEvent('message', {
      data: JSON.stringify({ type: 'ok', count: 3 }),
    });
    expect(safeParseSse<{ type: string; count: number }>(ev)).toEqual({
      type: 'ok',
      count: 3,
    });
  });

  it('returns undefined on malformed JSON instead of throwing', () => {
    const ev = new MessageEvent('message', { data: '{invalid json' });
    expect(safeParseSse(ev)).toBeUndefined();
  });
});
