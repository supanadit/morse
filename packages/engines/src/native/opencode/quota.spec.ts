import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  fetchOpenCodeQuota,
  parseOpenCodeUsagePayload,
  type OpenCodeQuotaExec,
  type OpenCodeQuotaFetch,
} from './quota.js';

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((d) => rm(d, { recursive: true, force: true })),
  );
});

describe('OpenCode Go quota', () => {
  it('normalizes experimental server API /api/experimental/usage/limits payload', () => {
    const quota = parseOpenCodeUsagePayload(
      {
        workspace: { id: 'ws_1', name: 'Personal' },
        go: {
          rolling: {
            percent: 30,
            limited: false,
            resetsAt: '2026-12-25T15:00:00.000Z',
          },
          weekly: {
            percent: 100,
            limited: true,
            resetsAt: '2026-12-28T00:00:00.000Z',
          },
          monthly: {
            percent: 45,
            limited: false,
            resetsAt: '2027-01-01T00:00:00.000Z',
          },
        },
        budgets: {},
      },
      '2026-12-25T10:00:00.000Z',
    );

    expect(quota).toEqual({
      engineId: 'opencode',
      fetchedAt: '2026-12-25T10:00:00.000Z',
      groups: [
        {
          name: 'OpenCode Go',
          description: 'Personal',
          buckets: [
            {
              id: 'rolling',
              name: '5-hour limit',
              description: '30% used',
              window: '5h',
              remainingFraction: 0.7,
              resetTime: '2026-12-25T15:00:00.000Z',
            },
            {
              id: 'weekly',
              name: 'Weekly limit',
              description: '100% used · rate-limited',
              window: 'weekly',
              remainingFraction: 0,
              resetTime: '2026-12-28T00:00:00.000Z',
            },
            {
              id: 'monthly',
              name: 'Monthly limit',
              description: '45% used',
              window: 'monthly',
              remainingFraction: 0.55,
              resetTime: '2027-01-01T00:00:00.000Z',
            },
          ],
        },
      ],
    });
  });

  it('normalizes direct /inference/go/v1/usage payload and handles rate-limited status', () => {
    const quota = parseOpenCodeUsagePayload(
      {
        usage: {
          rolling: {
            status: 'ok',
            percent: 25,
            resetsAt: '2026-12-25T15:00:00.000Z',
          },
          weekly: {
            status: 'rate-limited',
            percent: 98,
            resetsAt: '2026-12-28T00:00:00.000Z',
          },
        },
      },
      '2026-12-25T10:00:00.000Z',
    );

    expect(quota?.groups[0]?.buckets).toEqual([
      {
        id: 'rolling',
        name: '5-hour limit',
        description: '25% used',
        window: '5h',
        remainingFraction: 0.75,
        resetTime: '2026-12-25T15:00:00.000Z',
      },
      {
        id: 'weekly',
        name: 'Weekly limit',
        description: '98% used · rate-limited',
        window: 'weekly',
        remainingFraction: 0,
        resetTime: '2026-12-28T00:00:00.000Z',
      },
    ]);
  });

  it('returns undefined when no OpenCode Go meters are present', () => {
    expect(parseOpenCodeUsagePayload({ go: null, budgets: {} })).toBeUndefined();
    expect(parseOpenCodeUsagePayload({})).toBeUndefined();
    expect(parseOpenCodeUsagePayload(null)).toBeUndefined();
  });

  it('prefers opencode api GET /api/experimental/usage/limits before HTTP fallback', async () => {
    const execCalls: Array<{ file: string; args: string[] }> = [];
    const execFileFn: OpenCodeQuotaExec = async (file, args) => {
      execCalls.push({ file, args });
      return {
        stdout: JSON.stringify({
          go: {
            rolling: {
              percent: 10,
              limited: false,
              resetsAt: '2026-12-25T15:00:00.000Z',
            },
          },
        }),
      };
    };
    const fetchFn: OpenCodeQuotaFetch = async () => {
      throw new Error('should not call HTTP fallback');
    };

    const quota = await fetchOpenCodeQuota({
      command: '/usr/bin/opencode',
      env: { OPENCODE_GO_API_KEY: 'oc_sk_unused' },
      execFileFn,
      fetchFn,
    });

    expect(execCalls).toEqual([
      {
        file: '/usr/bin/opencode',
        args: ['api', 'GET', '/api/experimental/usage/limits'],
      },
    ]);
    expect(quota?.groups[0]?.buckets[0]?.remainingFraction).toBeCloseTo(0.9);
  });

  it('returns undefined when experimental API reports no Go subscription and no explicit Go key is set', async () => {
    const quota = await fetchOpenCodeQuota({
      env: { OPENCODE_API_KEY: 'oc_sk_generic' },
      execFileFn: async () => ({
        stdout: JSON.stringify({ go: null, budgets: {} }),
      }),
      fetchFn: async () => {
        throw new Error('should not fetch');
      },
    });

    expect(quota).toBeUndefined();
  });

  it('falls back to auth.json preferring opencode-go over opencode when CLI API fails', async () => {
    const xdgData = await mkdtemp(join(tmpdir(), 'morse-opencode-auth-'));
    tempDirs.push(xdgData);
    const ocDir = join(xdgData, 'opencode');
    await mkdir(ocDir, { recursive: true });
    await writeFile(
      join(ocDir, 'auth.json'),
      JSON.stringify({
        opencode: { type: 'api', key: 'oc_sk_generic' },
        'opencode-go': { type: 'api', key: 'oc_sk_go_test' },
      }),
    );

    const calls: Array<{ url: string; auth: string | null }> = [];
    const fetchFn: OpenCodeQuotaFetch = async (url, init) => {
      const headers = new Headers(init?.headers);
      calls.push({ url, auth: headers.get('authorization') });
      return new Response(
        JSON.stringify({
          usage: {
            monthly: { status: 'ok', percent: 40 },
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    };

    const quota = await fetchOpenCodeQuota({
      env: { XDG_DATA_HOME: xdgData },
      execFileFn: async () => {
        throw new Error('opencode api unsupported');
      },
      fetchFn,
    });

    expect(calls).toEqual([
      {
        url: 'https://opencode.ai/inference/go/v1/usage',
        auth: 'Bearer oc_sk_go_test',
      },
    ]);
    expect(quota?.groups[0]?.buckets[0]?.remainingFraction).toBeCloseTo(0.6);
  });

  it('throws on 401/403 for explicit Go key and returns undefined for generic key or unauthenticated BYOK', async () => {
    await expect(
      fetchOpenCodeQuota({
        env: { OPENCODE_GO_API_KEY: 'oc_sk_bad' },
        execFileFn: async () => {
          throw new Error('no cli');
        },
        fetchFn: async () => new Response('unauthorized', { status: 401 }),
      }),
    ).rejects.toThrow('OpenCode Go is not authenticated');

    expect(
      await fetchOpenCodeQuota({
        env: { OPENCODE_API_KEY: 'oc_sk_payg' },
        execFileFn: async () => {
          throw new Error('no cli');
        },
        fetchFn: async () => new Response('forbidden', { status: 403 }),
      }),
    ).toBeUndefined();

    expect(
      await fetchOpenCodeQuota({
        env: { XDG_DATA_HOME: '/nonexistent-opencode-dir' },
        execFileFn: async () => {
          throw new Error('no cli');
        },
        fetchFn: async () => {
          throw new Error('should not fetch');
        },
      }),
    ).toBeUndefined();
  });
});
