import { mkdtempSync, mkdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  parseAntigravityQuotaOutput,
  readAntigravitySessionHistory,
} from './index.js';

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

  it('keeps streaming true past 15s for active RUNNING steps and maps non-explicit reactive wakeups to system', () => {
    const home = createTempHome();
    const sessionId = 'conv-async-wake';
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
    const filePath = join(logsDir, 'transcript_full.jsonl');
    const lines = [
      {
        step_index: 0,
        source: 'SYSTEM',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-12-25T06:00:00Z',
        content: 'Background task finished with exit code 0',
      },
      {
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'RUNNING',
        created_at: '2026-12-25T06:00:01Z',
        thinking: 'Analyzing background task output...',
      },
    ];
    writeFileSync(
      filePath,
      lines.map((l) => JSON.stringify(l)).join('\n') + '\n',
      'utf8',
    );
    // Simulate a 45-second thinking/tool pause (> old 15s cliff, < 10m ceiling)
    const past = new Date(Date.now() - 45_000);
    utimesSync(filePath, past, past);

    const history = readAntigravitySessionHistory(sessionId, {
      env: { HOME: home },
    });
    expect(history?.streaming).toBe(true);
    expect(history?.messages[0]).toMatchObject({
      role: 'system',
      systemKind: 'wake',
      text: 'Background task finished with exit code 0',
    });
  });

  it('does not discover background tasks from run_command, invoke_subagent, or schedule tool outputs', () => {
    const home = createTempHome();
    const sessionId = 'conv-bg-trace';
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
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-25T06:00:00Z',
        tool_calls: [
          {
            name: 'run_command',
            args: { CommandLine: '"npm run test"', toolSummary: '"Run test suite"' },
          },
          {
            name: 'schedule',
            args: { DurationSeconds: '300', Prompt: '"Check deploy"' },
          },
        ],
      },
      {
        step_index: 1,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'DONE',
        created_at: '2026-12-25T06:00:01Z',
        content:
          'Tool is running as a background task with task id: conv-bg-trace/task-9\nTask logs are available at: file:///tmp/task-9.log',
      },
      {
        step_index: 2,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'DONE',
        created_at: '2026-12-25T06:00:02Z',
        content: 'Scheduled timer with task id: timer-1',
      },
    ];
    writeFileSync(
      join(logsDir, 'transcript_full.jsonl'),
      lines.map((l) => JSON.stringify(l)).join('\n') + '\n',
      'utf8',
    );

    const history = readAntigravitySessionHistory(sessionId, { env: { HOME: home } });
    expect(history?.backgroundActive).toBeUndefined();
    expect(history?.activeSubagents).toBeUndefined();
    expect(history?.backgroundTasks).toBeUndefined();
  });

  it('ignores regex snippets and unanchored background-task text in run_command output', () => {
    const home = createTempHome();
    const sessionId = 'conv-bg-false-positive';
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
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-25T06:00:00Z',
        tool_calls: [
          {
            name: 'run_command',
            args: { CommandLine: '"rg background task"', toolSummary: '"Search source"' },
          },
          {
            name: 'run_command',
            args: { CommandLine: '"echo fake"', toolSummary: '"Echo fake task"' },
          },
          {
            name: 'run_command',
            args: { CommandLine: '"bad id"', toolSummary: '"Invalid id syntax"' },
          },
        ],
      },
      {
        step_index: 1,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'DONE',
        created_at: '2026-12-25T06:00:01Z',
        content:
          'Command exited with code 0.\n\nCommand output:\npackages/engines/src/native/antigravity/history.ts\n590: /running as a background task with task id:\\s*([^\\s.,]+)/i.exec(output);',
      },
      {
        step_index: 2,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'DONE',
        created_at: '2026-12-25T06:00:02Z',
        content:
          'Command exited with code 0.\n\nCommand output:\nTool is running as a background task with task id: fake-task-1',
      },
      {
        step_index: 3,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'DONE',
        created_at: '2026-12-25T06:00:03Z',
        content:
          'Tool is running as a background task with task id: \\s*([^\\s.,]+)',
      },
    ];
    writeFileSync(
      join(logsDir, 'transcript_full.jsonl'),
      lines.map((l) => JSON.stringify(l)).join('\n') + '\n',
      'utf8',
    );

    const history = readAntigravitySessionHistory(sessionId, { env: { HOME: home } });
    expect(history?.backgroundActive).toBeUndefined();
    expect(history?.backgroundTasks).toBeUndefined();
  });

  it('treats canceled planner tool calls as failed instead of still streaming', () => {
    const home = createTempHome();
    const sessionId = 'conv-canceled-tools';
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
        created_at: '2026-12-25T06:00:00Z',
        content: '<USER_REQUEST>\nDo work\n</USER_REQUEST>',
      },
      {
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'CANCELED',
        created_at: '2026-12-25T06:00:01Z',
        thinking: 'Designing a fix...',
        tool_calls: [
          { name: 'write_file', args: { Path: '"/tmp/a.ts"', Content: '"x"' } },
          { name: 'edit_file', args: { Path: '"/tmp/b.ts"' } },
        ],
      },
    ];
    const filePath = join(logsDir, 'transcript_full.jsonl');
    writeFileSync(
      filePath,
      lines.map((l) => JSON.stringify(l)).join('\n') + '\n',
      'utf8',
    );

    const history = readAntigravitySessionHistory(sessionId, { env: { HOME: home } });
    expect(history?.streaming).toBeUndefined();
    const assistant = history?.messages.find((m) => m.role === 'assistant');
    const toolSteps =
      assistant?.segments
        ?.find((seg) => seg.kind === 'steps')
        ?.steps.filter((step) => step.kind === 'tool') ?? [];
    expect(toolSteps).toHaveLength(2);
    expect(toolSteps.every((step) => step.status === 'failed')).toBe(true);
  });

  it('reuses the cached snapshot for an unchanged RUNNING transcript until the staleness window expires', () => {
    const home = createTempHome();
    const sessionId = 'conv-cached-running';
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
    const filePath = join(logsDir, 'transcript_full.jsonl');
    const lines = [
      {
        step_index: 0,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-25T06:00:00Z',
        tool_calls: [{ name: 'schedule', args: { DurationSeconds: '120' } }],
      },
      {
        step_index: 1,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'RUNNING',
        created_at: '2026-12-25T06:00:01Z',
        content: 'Tool is running as a background task.',
      },
    ];
    writeFileSync(
      filePath,
      lines.map((l) => JSON.stringify(l)).join('\n') + '\n',
      'utf8',
    );

    const first = readAntigravitySessionHistory(sessionId, { env: { HOME: home } });
    const second = readAntigravitySessionHistory(sessionId, { env: { HOME: home } });
    expect(first?.streaming).toBe(true);
    expect(second).toBe(first);

    // Move mtime past the 10-minute staleness ceiling without changing size.
    const expired = new Date(Date.now() - 11 * 60_000);
    utimesSync(filePath, expired, expired);
    const third = readAntigravitySessionHistory(sessionId, { env: { HOME: home } });
    expect(third).not.toBe(first);
    expect(third?.streaming).toBeUndefined();
  });
});
