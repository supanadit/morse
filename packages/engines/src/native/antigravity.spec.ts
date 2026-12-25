import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  parseAntigravityQuotaOutput,
  readAntigravitySessionHistory,
} from './antigravity.js';

const tempDirs: string[] = [];

function createTempHome(): string {
  const dir = mkdtempSync(join(tmpdir(), 'morse-agy-history-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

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

describe('readAntigravitySessionHistory', () => {
  it('parses user prompts, tool traces, compaction checkpoints, and hides raw /compact before CHECKPOINT', () => {
    const home = createTempHome();
    const sessionId = 'conv-123';
    const logsDir = join(
      home,
      '.gemini',
      'antigravity-cli',
      'brain',
      sessionId,
      '.system_generated',
      'logs',
    );
    mkdirSync(logsDir, { recursive: true });

    const lines = [
      {
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-12-25T06:14:10Z',
        content:
          '<USER_REQUEST>\nHello Antigravity\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nIgnored\n</ADDITIONAL_METADATA>',
      },
      {
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-25T06:14:11Z',
        model: 'gemini-4-neon-high',
        input_tokens: 1000,
        cache_read_tokens: 500,
        output_tokens: 120,
        thinking: 'Checking workspace files.',
        tool_calls: [
          {
            name: 'read_file',
            args: { Path: '"/tmp/test.ts"' },
          },
        ],
      },
      {
        step_index: 2,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'DONE',
        created_at: '2026-12-25T06:14:12Z',
        content:
          'Created At: 2026-12-25T13:14:12+07:00\nCompleted At: 2026-12-25T13:14:13+07:00\nexport const x = 1;',
      },
      {
        step_index: 3,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-25T06:14:14Z',
        model: 'gemini-4-neon-high',
        input_tokens: 1200,
        cache_read_tokens: 800,
        output_tokens: 80,
        content: 'All done!',
      },
      {
        step_index: 4,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-12-25T06:58:59Z',
        content: '<USER_REQUEST>\n/compact\n</USER_REQUEST>',
      },
      {
        step_index: 5,
        source: 'SYSTEM',
        type: 'CHECKPOINT',
        status: 'DONE',
        created_at: '2026-12-25T06:58:59Z',
        input_tokens: 2397,
        cache_read_tokens: 357755,
        output_tokens: 3980,
        content: '# Resuming from a compaction\n\nSummary body here.',
      },
      {
        step_index: 6,
        source: 'SYSTEM',
        type: 'SYSTEM_MESSAGE',
        status: 'DONE',
        created_at: '2026-12-25T07:01:11Z',
        content: 'Internal notice',
      },
      {
        step_index: 7,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-12-25T07:01:12Z',
        content:
          '<CONTEXT_SUMMARY>\nPrevious summary\n</CONTEXT_SUMMARY><USER_REQUEST>\nFollow-up question\n</USER_REQUEST>',
      },
    ];

    writeFileSync(
      join(logsDir, 'transcript_full.jsonl'),
      lines.map((l) => JSON.stringify(l)).join('\n') + '\n',
      'utf8',
    );

    const history = readAntigravitySessionHistory(sessionId, {
      env: { HOME: home },
    });
    expect(history).toBeDefined();
    expect(history!.messages.map((m) => m.role)).toEqual([
      'user',
      'assistant',
      'compaction',
      'user',
    ]);

    expect(history!.messages[0]!.text).toBe('Hello Antigravity');

    const assistant = history!.messages[1]!;
    expect(assistant.text).toBe('All done!');
    expect(assistant.model).toBe('gemini-4-neon');
    expect(assistant.thinkingLevel).toBe('high');
    expect(assistant.steps).toHaveLength(2);
    expect(assistant.steps![0]).toMatchObject({
      kind: 'thought',
      content: 'Checking workspace files.',
      status: 'completed',
    });
    expect(assistant.steps![1]).toMatchObject({
      kind: 'tool',
      title: 'read_file',
      preview: '/tmp/test.ts',
      output: 'export const x = 1;',
      status: 'completed',
    });

    const compaction = history!.messages[2]!;
    expect(compaction).toMatchObject({
      role: 'compaction',
      text: '# Resuming from a compaction\n\nSummary body here.',
      tokensBefore: 360152,
    });

    expect(history!.messages[3]!.text).toBe('Follow-up question');
    expect(history!.usage).toEqual({
      inputTokens: 2200,
      outputTokens: 200,
      cacheReadTokens: 1300,
    });
  });

  it('falls back to compact transcript.jsonl when transcript_full.jsonl is absent', () => {
    const home = createTempHome();
    const sessionId = 'conv-compact-only';
    const logsDir = join(
      home,
      '.gemini',
      'antigravity-cli',
      'brain',
      sessionId,
      '.system_generated',
      'logs',
    );
    mkdirSync(logsDir, { recursive: true });
    writeFileSync(
      join(logsDir, 'transcript.jsonl'),
      JSON.stringify({
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-12-25T06:00:00Z',
        content: '<USER_REQUEST>\nCompact only\n</USER_REQUEST>',
      }) + '\n',
      'utf8',
    );

    const history = readAntigravitySessionHistory(sessionId, {
      env: { HOME: home },
    });
    expect(history?.messages).toHaveLength(1);
    expect(history?.messages[0]?.text).toBe('Compact only');
  });
});
