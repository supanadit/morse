import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  listCodexSessions,
  parseCodexConfigToml,
  parseCodexRateLimitsResponse,
  readCodexSessionHistory,
} from './index.js';

const tempDirs: string[] = [];

function createTempCodexHome(): string {
  const dir = mkdtempSync(join(tmpdir(), 'morse-codex-history-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('CodexNative', () => {
  it('parses top-level model settings from config.toml', () => {
    const config = parseCodexConfigToml(`
# User preferences
model = "gpt-5-codex"
model_provider = "openai"
model_reasoning_effort = "high"

[profiles.fast]
model = "o4-mini"
`);
    expect(config).toEqual({
      model: 'gpt-5-codex',
      modelProvider: 'openai',
      reasoningEffort: 'high',
    });
  });

  it('normalizes Codex account/rateLimits/read multi-bucket responses into EngineQuota', () => {
    const quota = parseCodexRateLimitsResponse(
      {
        rateLimits: {},
        rateLimitsByLimitId: {
          codex: {
            limitId: 'codex',
            limitName: 'Codex',
            planType: 'pro',
            primary: {
              usedPercent: 30,
              windowDurationMins: 300,
              resetsAt: 1798190000,
            },
            secondary: {
              usedPercent: 12,
              windowDurationMins: 10080,
              resetsAt: 1798500000,
            },
            credits: {
              hasCredits: true,
              unlimited: false,
              balance: '$24.50',
            },
            individualLimit: {
              used: '15.00',
              limit: '100.00',
              remainingPercent: 85,
              resetsAt: 1798700000,
              unit: 'usd',
            },
          },
        },
      },
      '2026-12-25T10:00:00.000Z',
    );

    expect(quota).toEqual({
      engineId: 'codex',
      description: 'Pro Plan',
      fetchedAt: '2026-12-25T10:00:00.000Z',
      groups: [
        {
          name: 'Codex',
          description: 'Credits balance: $24.50',
          buckets: [
            {
              id: 'codex-primary',
              name: '5h limit',
              description: '30% used',
              window: '5h',
              remainingFraction: 0.7,
              resetTime: new Date(1798190000 * 1000).toISOString(),
            },
            {
              id: 'codex-secondary',
              name: 'weekly limit',
              description: '12% used',
              window: 'weekly',
              remainingFraction: 0.88,
              resetTime: new Date(1798500000 * 1000).toISOString(),
            },
            {
              id: 'codex-spend',
              name: 'Spend limit',
              description: '15.00 of 100.00 USD used',
              remainingFraction: 0.85,
              resetTime: new Date(1798700000 * 1000).toISOString(),
            },
          ],
        },
      ],
    });
  });

  it('returns undefined when no rate limit buckets exist', () => {
    expect(parseCodexRateLimitsResponse({})).toBeUndefined();
    expect(
      parseCodexRateLimitsResponse({ rateLimits: { planType: 'free' } }),
    ).toBeUndefined();
  });
});

describe('Codex local session scanner & history reader', () => {
  it('lists Codex rollout sessions and reads messages, tools, reasoning, usage, and compaction', () => {
    const codexHome = createTempCodexHome();
    const dayDir = join(codexHome, 'sessions', '2026', '12', '25');
    mkdirSync(dayDir, { recursive: true });

    const sessionId = '019c1234-5678-7000-8000-abcdef123456';
    const rolloutPath = join(
      dayDir,
      `rollout-2026-12-25T10-00-00-${sessionId}.jsonl`,
    );
    const lines = [
      {
        timestamp: '2026-12-25T10:00:00.000Z',
        type: 'session_meta',
        payload: {
          id: sessionId,
          cwd: '/tmp/codex-project',
          originator: 'codex_cli_rs',
        },
      },
      {
        timestamp: '2026-12-25T10:00:01.000Z',
        type: 'turn_context',
        payload: {
          cwd: '/tmp/codex-project',
          model: 'gpt-5.3-codex',
          effort: 'high',
        },
      },
      {
        timestamp: '2026-12-25T10:00:02.000Z',
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'user',
          content: [
            {
              type: 'input_text',
              text: '<environment_context>\n  <cwd>/tmp/codex-project</cwd>\n</environment_context>',
            },
          ],
        },
      },
      {
        timestamp: '2026-12-25T10:00:03.000Z',
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'user',
          content: [{ type: 'input_text', text: 'Fix the flaky test' }],
        },
      },
      {
        timestamp: '2026-12-25T10:00:04.000Z',
        type: 'response_item',
        payload: {
          type: 'reasoning',
          summary: [{ type: 'summary_text', text: 'Inspecting test runner' }],
        },
      },
      {
        timestamp: '2026-12-25T10:00:05.000Z',
        type: 'response_item',
        payload: {
          type: 'function_call',
          call_id: 'call_1',
          name: 'shell_command',
          arguments: JSON.stringify({ command: 'npm test' }),
        },
      },
      {
        timestamp: '2026-12-25T10:00:06.000Z',
        type: 'response_item',
        payload: {
          type: 'function_call_output',
          call_id: 'call_1',
          output: JSON.stringify({
            output: 'All tests passed',
            metadata: { exit_code: 0 },
          }),
        },
      },
      {
        timestamp: '2026-12-25T10:00:07.000Z',
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'assistant',
          content: [{ type: 'output_text', text: 'Fixed the test suite.' }],
        },
      },
      {
        timestamp: '2026-12-25T10:00:08.000Z',
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: {
            model_context_window: 200000,
            total_token_usage: {
              input_tokens: 4000,
              cached_input_tokens: 1000,
              output_tokens: 500,
              reasoning_output_tokens: 150,
            },
            last_token_usage: {
              input_tokens: 2500,
              cached_input_tokens: 500,
            },
          },
        },
      },
      {
        timestamp: '2026-12-25T10:01:00.000Z',
        type: 'event_msg',
        payload: {
          type: 'context_compacted',
          message: 'Compacted earlier turns',
        },
      },
    ];
    writeFileSync(
      rolloutPath,
      lines.map((l) => JSON.stringify(l)).join('\n') + '\n',
      'utf8',
    );

    const env = { CODEX_HOME: codexHome };
    const listed = listCodexSessions(undefined, env);
    expect(listed).toHaveLength(1);
    expect(listed![0]).toMatchObject({
      sessionId,
      cwd: '/tmp/codex-project',
      title: 'Fix the flaky test',
    });

    const history = readCodexSessionHistory(sessionId, { env });
    expect(history).toBeDefined();
    expect(history!.currentModelId).toBe('gpt-5.3-codex');
    expect(history!.currentThinkingLevel).toBe('high');
    expect(history!.messages.map((m) => m.role)).toEqual([
      'user',
      'assistant',
      'compaction',
    ]);
    expect(history!.messages[0]!.text).toBe('Fix the flaky test');
    const assistant = history!.messages[1]!;
    expect(assistant.text).toBe('Fixed the test suite.');
    expect(assistant.steps).toHaveLength(2);
    expect(assistant.steps![0]).toMatchObject({
      kind: 'thought',
      content: 'Inspecting test runner',
    });
    expect(assistant.steps![1]).toMatchObject({
      kind: 'tool',
      title: 'shell_command',
      preview: 'npm test',
      output: 'All tests passed',
      status: 'completed',
    });
    expect(history!.messages[2]).toMatchObject({
      role: 'compaction',
      text: 'Compacted earlier turns',
    });
    expect(history!.usage).toEqual({
      contextTokens: 3000,
      contextWindow: 200000,
      inputTokens: 4000,
      outputTokens: 500,
      cacheReadTokens: 1000,
      reasoningTokens: 150,
    });
  });

  it('returns undefined when Codex sessions directory does not exist', () => {
    const emptyHome = createTempCodexHome();
    expect(listCodexSessions(undefined, { CODEX_HOME: emptyHome })).toBeUndefined();
  });

  it('maps <subagent_notification> wakes to system notices and keeps a tail tool call running without claiming a live turn', () => {
    const codexHome = createTempCodexHome();
    const dayDir = join(codexHome, 'sessions', '2026', '12', '25');
    mkdirSync(dayDir, { recursive: true });

    const sessionId = '019c1234-5678-7000-8000-abcdef999999';
    const rolloutPath = join(dayDir, `rollout-${sessionId}.jsonl`);
    const lines = [
      {
        timestamp: '2026-12-25T10:00:00.000Z',
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'user',
          content: [{ type: 'input_text', text: 'Delegate analysis' }],
        },
      },
      {
        timestamp: '2026-12-25T10:00:05.000Z',
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'user',
          content: [
            {
              type: 'input_text',
              text: '<subagent_notification>{"agent_nickname":"researcher","status":{"completed":"done"}}</subagent_notification>',
            },
          ],
        },
      },
      {
        timestamp: '2026-12-25T10:00:06.000Z',
        type: 'response_item',
        payload: {
          type: 'function_call',
          call_id: 'call_live',
          name: 'shell_command',
          arguments: JSON.stringify({ command: 'npm run check' }),
        },
      },
    ];
    writeFileSync(
      rolloutPath,
      lines.map((l) => JSON.stringify(l)).join('\n') + '\n',
      'utf8',
    );

    const history = readCodexSessionHistory(sessionId, {
      env: { CODEX_HOME: codexHome },
    });
    expect(history?.streaming).toBeUndefined();
    expect(history?.messages.map((m) => [m.role, m.systemKind])).toEqual([
      ['user', undefined],
      ['system', 'wake'],
      ['assistant', undefined],
    ]);
    expect(history?.messages[1]?.text).toBe('Subagent researcher: completed');
    expect(history?.messages[2]?.steps?.[0]?.status).toBe('running');
  });
});
