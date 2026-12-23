import { describe, expect, it } from 'vitest';
import { parseAntigravityQuotaOutput } from './antigravity.js';

describe('parseAntigravityQuotaOutput', () => {
  it('parses grouped quota buckets and clamps remaining fractions', () => {
    const sample = JSON.stringify({
      status: 'SUCCESS',
      command: {
        name: 'usage',
        data: {
          description: 'Within each group, models share a weekly limit.',
          groups: [
            {
              name: 'Gemini Models',
              description: 'Gemini Neon, Gemini Carbon',
              buckets: [
                {
                  id: 'gemini-weekly',
                  name: 'Weekly Limit Remaining',
                  window: 'weekly',
                  remaining_fraction: 0.957,
                  reset_time: '2026-12-29T07:20:37Z',
                },
                {
                  id: 'gemini-5h',
                  name: 'Five Hour Limit Remaining',
                  window: '5h',
                  remaining_fraction: 1.2,
                },
              ],
            },
            {
              name: 'Claude and GPT models',
              buckets: [
                {
                  id: '3p-weekly',
                  name: 'Weekly Limit Remaining',
                  window: 'weekly',
                  remaining_fraction: 0.1056,
                  reset_time: '2026-12-23T10:30:21Z',
                },
              ],
            },
          ],
        },
      },
    });

    const quota = parseAntigravityQuotaOutput(sample, '2026-12-23T02:54:00Z');
    expect(quota).toEqual({
      engineId: 'agy',
      description: 'Within each group, models share a weekly limit.',
      fetchedAt: '2026-12-23T02:54:00Z',
      groups: [
        {
          name: 'Gemini Models',
          description: 'Gemini Neon, Gemini Carbon',
          buckets: [
            {
              id: 'gemini-weekly',
              name: 'Weekly Limit Remaining',
              window: 'weekly',
              remainingFraction: 0.957,
              resetTime: '2026-12-29T07:20:37Z',
            },
            {
              id: 'gemini-5h',
              name: 'Five Hour Limit Remaining',
              window: '5h',
              remainingFraction: 1,
            },
          ],
        },
        {
          name: 'Claude and GPT models',
          buckets: [
            {
              id: '3p-weekly',
              name: 'Weekly Limit Remaining',
              window: 'weekly',
              remainingFraction: 0.1056,
              resetTime: '2026-12-23T10:30:21Z',
            },
          ],
        },
      ],
    });
  });

  it('returns undefined for invalid JSON or missing groups', () => {
    expect(parseAntigravityQuotaOutput('not-json')).toBeUndefined();
    expect(parseAntigravityQuotaOutput('{}')).toBeUndefined();
    expect(
      parseAntigravityQuotaOutput(
        JSON.stringify({ command: { name: 'usage', data: { groups: [] } } }),
      ),
    ).toBeUndefined();
  });
});
