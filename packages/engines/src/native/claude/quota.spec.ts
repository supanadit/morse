import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  fetchClaudeQuota,
  parseClaudeUsagePayload,
  type ClaudeQuotaFetch,
} from './quota.js';

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((d) => rm(d, { recursive: true, force: true })),
  );
});

describe('Claude quota', () => {
  it('normalizes five_hour, seven_day, model limits, and extra_usage', () => {
    const quota = parseClaudeUsagePayload(
      {
        five_hour: {
          utilization: 40,
          resets_at: '2026-12-25T15:00:00.000Z',
        },
        seven_day: {
          utilization: 20,
          resets_at: '2026-12-30T00:00:00.000Z',
        },
        seven_day_sonnet: {
          utilization: 10,
          resets_at: '2026-12-30T00:00:00.000Z',
        },
        extra_usage: {
          is_enabled: true,
          used_credits: 500,
          monthly_limit: 2000,
          utilization: 25,
        },
      },
      '2026-12-25T10:00:00.000Z',
    );

    expect(quota).toEqual({
      engineId: 'claude',
      fetchedAt: '2026-12-25T10:00:00.000Z',
      groups: [
        {
          name: 'Usage limits',
          buckets: [
            {
              id: 'five-hour',
              name: '5-hour limit',
              description: '40% used',
              window: '5h',
              remainingFraction: 0.6,
              resetTime: '2026-12-25T15:00:00.000Z',
            },
            {
              id: 'seven-day',
              name: 'Weekly limit',
              description: '20% used',
              window: 'weekly',
              remainingFraction: 0.8,
              resetTime: '2026-12-30T00:00:00.000Z',
            },
          ],
        },
        {
          name: 'Model limits',
          buckets: [
            {
              id: 'seven-day-sonnet',
              name: 'Sonnet weekly limit',
              description: '10% used',
              window: 'weekly',
              remainingFraction: 0.9,
              resetTime: '2026-12-30T00:00:00.000Z',
            },
          ],
        },
        {
          name: 'Extra usage',
          buckets: [
            {
              id: 'extra-usage',
              name: 'Monthly extra usage',
              description: '$5.00 of $20.00 used',
              window: 'monthly',
              remainingFraction: 0.75,
            },
          ],
        },
      ],
    });
  });

  it('reads OAuth token from ~/.claude/.credentials.json and sends beta header', async () => {
    const claudeDir = await mkdtemp(join(tmpdir(), 'morse-claude-cred-'));
    tempDirs.push(claudeDir);
    await mkdir(claudeDir, { recursive: true });
    await writeFile(
      join(claudeDir, '.credentials.json'),
      JSON.stringify({
        claudeAiOauth: { accessToken: 'sk-ant-oat-test' },
      }),
    );

    const calls: Array<{ url: string; auth: string | null; beta: string | null }> = [];
    const fetchFn: ClaudeQuotaFetch = async (url, init) => {
      const headers = new Headers(init?.headers);
      calls.push({
        url,
        auth: headers.get('authorization'),
        beta: headers.get('anthropic-beta'),
      });
      return new Response(
        JSON.stringify({
          five_hour: { utilization: 15, resets_at: '2026-12-25T15:00:00.000Z' },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    };

    const quota = await fetchClaudeQuota({
      env: { CLAUDE_CONFIG_DIR: claudeDir },
      fetchFn,
    });

    expect(quota?.engineId).toBe('claude');
    expect(quota?.groups[0]?.buckets[0]?.remainingFraction).toBeCloseTo(0.85);
    expect(calls).toEqual([
      {
        url: 'https://api.anthropic.com/api/oauth/usage',
        auth: 'Bearer sk-ant-oat-test',
        beta: 'oauth-2025-04-20',
      },
    ]);
  });

  it('returns undefined for API-key-only users and throws when unauthenticated', async () => {
    const fetchFn: ClaudeQuotaFetch = async () => {
      throw new Error('should not fetch');
    };

    expect(
      await fetchClaudeQuota({
        env: {
          CLAUDE_CONFIG_DIR: '/nonexistent-claude-dir',
          ANTHROPIC_API_KEY: 'sk-ant-api-123',
        },
        fetchFn,
      }),
    ).toBeUndefined();

    await expect(
      fetchClaudeQuota({
        env: { CLAUDE_CONFIG_DIR: '/nonexistent-claude-dir' },
        fetchFn,
      }),
    ).rejects.toThrow('Claude Code is not authenticated');

    await expect(
      fetchClaudeQuota({
        env: { CLAUDE_CODE_OAUTH_TOKEN: 'expired' },
        fetchFn: async () => new Response('unauthorized', { status: 401 }),
      }),
    ).rejects.toThrow('Claude Code is not authenticated');
  });
});
