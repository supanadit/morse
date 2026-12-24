import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  fetchCommandCodeQuota,
  parseCommandCodeQuotaPayload,
  type CommandCodeQuotaPayload,
  type CommandCodeQuotaFetch,
} from './command-code.js';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

const basePayload: CommandCodeQuotaPayload = {
  whoami: {
    success: true,
    org: { id: null, login: null },
    user: { userName: 'sample' },
    orgLimits: null,
  },
  credits: {
    credits: {
      monthlyCredits: 6.45,
      purchasedCredits: 0,
      freeCredits: 0,
    },
    windowLimits: {
      limited: true,
      fiveHour: {
        used: 0.75,
        cap: 3,
        exceeded: false,
        resetAt: Date.UTC(2026, 11, 25, 10, 0, 0),
      },
      weekly: {
        used: 1.5,
        cap: 6,
        exceeded: false,
        resetAt: Date.UTC(2026, 11, 29, 10, 0, 0),
      },
    },
  },
  subscription: {
    success: true,
    data: {
      status: 'active',
      planId: 'individual-go-v1',
      currentPeriodStart: '2026-12-16T15:14:16.000Z',
      currentPeriodEnd: '2027-01-16T15:14:16.000Z',
    },
  },
  summary: {
    totalCount: 693,
    totalCost: 3.55,
    periodBasis: 'billing-period',
  },
};

describe('parseCommandCodeQuotaPayload', () => {
  it('maps credits, window limits, and plan metadata into quota groups', () => {
    const quota = parseCommandCodeQuotaPayload(
      basePayload,
      '2026-12-24T12:00:00.000Z',
    );

    expect(quota).toBeDefined();
    expect(quota?.engineId).toBe('command-code');
    expect(quota?.description).toBe('Go Plan · active');
    expect(quota?.fetchedAt).toBe('2026-12-24T12:00:00.000Z');
    expect(quota?.groups).toHaveLength(2);

    const [creditsGroup, limitsGroup] = quota!.groups;
    expect(creditsGroup.name).toBe('Go Plan');
    expect(creditsGroup.description).toBe('active · 693 requests this month');
    expect(creditsGroup.buckets).toHaveLength(1);
    const creditsBucket = creditsGroup.buckets[0];
    expect(creditsBucket.id).toBe('credits');
    expect(creditsBucket.name).toBe('Credits · $6.45 of $10.00');
    expect(creditsBucket.remainingFraction).toBeCloseTo(0.645);
    expect(creditsBucket.resetTime).toBe('2027-01-16T15:14:16.000Z');

    expect(limitsGroup.name).toBe('Usage limits');
    expect(limitsGroup.buckets).toEqual([
      {
        id: 'five-hour',
        name: '5-hour limit',
        description: '$0.75 of $3.00 used',
        window: '5h',
        remainingFraction: 0.75,
        resetTime: '2026-12-25T10:00:00.000Z',
      },
      {
        id: 'weekly',
        name: 'Weekly limit',
        description: '$1.50 of $6.00 used',
        window: 'weekly',
        remainingFraction: 0.75,
        resetTime: '2026-12-29T10:00:00.000Z',
      },
    ]);
  });

  it('includes extra credits, falls back to spent when plan is inactive, and clamps', () => {
    const quota = parseCommandCodeQuotaPayload({
      credits: {
        credits: {
          monthlyCredits: 0,
          purchasedCredits: 2,
          freeCredits: 1,
        },
        windowLimits: {
          limited: true,
          fiveHour: {
            used: 4,
            cap: 3,
            exceeded: true,
            resetAt: Date.UTC(2026, 11, 25, 10, 0, 0),
          },
          weekly: {
            used: 0,
            cap: 6,
            resetAt: '2026-12-29T10:00:00.000Z',
          },
        },
      },
      subscription: {
        data: { status: 'canceled', planId: 'individual-go-v1' },
      },
      summary: { totalCount: 12, totalCost: 2.5, periodBasis: 'rolling' },
    });

    expect(quota?.groups).toHaveLength(2);
    const creditsGroup = quota!.groups[0];
    expect(creditsGroup.description).toBe('canceled · 12 requests this period');
    const creditsBucket = creditsGroup.buckets[0];
    expect(creditsBucket.name).toBe('Credits · $3.00 of $5.50');
    expect(creditsBucket.description).toBe('$3.00 extra credits');
    expect(creditsBucket.remainingFraction).toBeCloseTo(3 / 5.5);

    const [fiveHour, weekly] = quota!.groups[1].buckets;
    expect(fiveHour.remainingFraction).toBe(0);
    expect(weekly.remainingFraction).toBeCloseTo(1);
    expect(weekly.resetTime).toBe('2026-12-29T10:00:00.000Z');
  });

  it('maps org spend limits into a spend limits group', () => {
    const quota = parseCommandCodeQuotaPayload({
      whoami: {
        orgLimits: [
          {
            scope: 'model',
            modelLabel: 'Max',
            spent: 5,
            limit: 10,
            exceeded: false,
            resetAt: '2027-01-01T00:00:00.000Z',
          },
          {
            scope: 'org',
            spent: 10,
            limit: 10,
            exceeded: true,
          },
        ],
      },
    });

    expect(quota?.groups).toEqual([
      {
        name: 'Spend limits',
        buckets: [
          {
            id: 'org-limit-0',
            name: 'Max',
            description: '$5.00 of $10.00 used',
            remainingFraction: 0.5,
            resetTime: '2027-01-01T00:00:00.000Z',
          },
          {
            id: 'org-limit-1',
            name: 'Org-wide',
            description: '$10.00 of $10.00 used · limit reached',
            remainingFraction: 0,
          },
        ],
      },
    ]);
  });

  it('returns undefined when payload has no quota groups', () => {
    expect(parseCommandCodeQuotaPayload({})).toBeUndefined();
    expect(
      parseCommandCodeQuotaPayload({
        credits: { windowLimits: { limited: false } },
        whoami: { orgLimits: null },
      }),
    ).toBeUndefined();
  });
});

describe('fetchCommandCodeQuota', () => {
  it('reads auth from env and calls the billing endpoints with org and period params', async () => {
    const calls: Array<{ url: string; auth: string | null }> = [];
    const fetchFn: CommandCodeQuotaFetch = async (url, init) => {
      calls.push({
        url,
        auth: new Headers(init?.headers).get('authorization'),
      });
      if (url.endsWith('/v1/whoami?limits=1')) {
        return jsonResponse({
          ...(basePayload.whoami as Record<string, unknown>),
          org: { id: 'org-123', login: 'acme' },
        });
      }
      if (url.includes('/v1/billing/credits')) {
        return jsonResponse(basePayload.credits);
      }
      if (url.includes('/v1/billing/subscriptions')) {
        return jsonResponse(basePayload.subscription);
      }
      if (url.includes('/v1/usage/summary')) {
        return jsonResponse(basePayload.summary);
      }
      return jsonResponse({}, 404);
    };

    const quota = await fetchCommandCodeQuota({
      env: {
        COMMAND_CODE_API_KEY: 'test-key',
        COMMANDCODE_API_URL: 'https://example.test/',
      },
      fetchFn,
    });

    expect(quota?.engineId).toBe('command-code');
    expect(calls.map((c) => c.url)).toEqual([
      'https://example.test/v1/whoami?limits=1',
      'https://example.test/v1/billing/credits?orgId=org-123',
      'https://example.test/v1/billing/subscriptions?orgId=org-123',
      'https://example.test/v1/usage/summary?orgId=org-123&since=2026-12-16T15%3A14%3A16.000Z',
    ]);
    expect(calls.every((c) => c.auth === 'Bearer test-key')).toBe(true);
  });

  it('reads the API key from ~/.commandcode/auth.json', async () => {
    const home = await mkdtemp(join(tmpdir(), 'command-code-quota-'));
    try {
      await mkdir(join(home, '.commandcode'), { recursive: true });
      await writeFile(
        join(home, '.commandcode', 'auth.json'),
        JSON.stringify({ apiKey: 'file-key' }),
      );
      const authHeaders: Array<string | null> = [];
      const fetchFn: CommandCodeQuotaFetch = async (url, init) => {
        authHeaders.push(new Headers(init?.headers).get('authorization'));
        if (url.endsWith('/v1/whoami?limits=1')) {
          return jsonResponse({ success: true, org: null });
        }
        if (url.includes('/v1/billing/credits')) {
          return jsonResponse(basePayload.credits);
        }
        if (url.includes('/v1/billing/subscriptions')) {
          return jsonResponse(basePayload.subscription);
        }
        return jsonResponse(basePayload.summary);
      };

      const quota = await fetchCommandCodeQuota({
        env: { HOME: home },
        fetchFn,
      });

      expect(quota?.engineId).toBe('command-code');
      expect(authHeaders.length).toBeGreaterThan(0);
      expect(authHeaders.every((value) => value === 'Bearer file-key')).toBe(
        true,
      );
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it('throws when no auth is configured or the API rejects the key', async () => {
    const fetchFn: CommandCodeQuotaFetch = async () => {
      throw new Error('should not fetch');
    };

    await expect(
      fetchCommandCodeQuota({
        env: { HOME: '/nonexistent-command-code-home' },
        fetchFn,
      }),
    ).rejects.toThrow('Command Code is not authenticated');

    await expect(
      fetchCommandCodeQuota({
        env: { COMMAND_CODE_API_KEY: 'bad-key' },
        fetchFn: async () => new Response('unauthorized', { status: 401 }),
      }),
    ).rejects.toThrow('Command Code is not authenticated');
  });
});
