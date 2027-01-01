import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { listClaudeSessions, readClaudeSessionHistory } from './history.js';

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((d) => rm(d, { recursive: true, force: true })),
  );
});

describe('Claude history reader', () => {
  it('reads user, thinking, tool_use/tool_result, assistant text, and usage from ~/.claude/projects JSONL', async () => {
    const claudeDir = await mkdtemp(join(tmpdir(), 'morse-claude-hist-'));
    tempDirs.push(claudeDir);
    const projectDir = join(claudeDir, 'projects', '-tmp-repo');
    await mkdir(projectDir, { recursive: true });

    const sessionFile = join(projectDir, 'sess-claude-1.jsonl');
    await writeFile(
      sessionFile,
      [
        JSON.stringify({
          type: 'user',
          uuid: 'u1',
          sessionId: 'sess-claude-1',
          cwd: '/tmp/repo',
          timestamp: '2026-12-25T10:00:00.000Z',
          message: { role: 'user', content: 'Inspect package.json' },
        }),
        JSON.stringify({
          type: 'assistant',
          uuid: 'a1',
          sessionId: 'sess-claude-1',
          cwd: '/tmp/repo',
          timestamp: '2026-12-25T10:00:01.000Z',
          message: {
            role: 'assistant',
            model: 'claude-opus-4-6',
            usage: { input_tokens: 100, output_tokens: 40, cache_read_input_tokens: 20 },
            content: [
              { type: 'thinking', thinking: 'Checking package.json' },
              {
                type: 'tool_use',
                id: 'tu-1',
                name: 'Read',
                input: { file_path: 'package.json' },
              },
            ],
          },
        }),
        JSON.stringify({
          type: 'user',
          uuid: 'u2',
          sessionId: 'sess-claude-1',
          cwd: '/tmp/repo',
          timestamp: '2026-12-25T10:00:02.000Z',
          message: {
            role: 'user',
            content: [
              {
                type: 'tool_result',
                tool_use_id: 'tu-1',
                is_error: false,
                content: '{"name":"morse"}',
              },
            ],
          },
        }),
        JSON.stringify({
          type: 'assistant',
          uuid: 'a2',
          sessionId: 'sess-claude-1',
          cwd: '/tmp/repo',
          timestamp: '2026-12-25T10:00:03.000Z',
          message: {
            role: 'assistant',
            model: 'claude-opus-4-6',
            content: [{ type: 'text', text: 'The package is morse.' }],
          },
        }),
      ].join('\n'),
    );

    const env = { CLAUDE_CONFIG_DIR: claudeDir };
    const sessions = listClaudeSessions({ cwd: '/tmp/repo' }, env);
    expect(sessions).toHaveLength(1);
    expect(sessions[0]).toMatchObject({
      sessionId: 'sess-claude-1',
      cwd: '/tmp/repo',
      title: 'Inspect package.json',
    });

    const history = readClaudeSessionHistory('sess-claude-1', { env });
    expect(history).toBeDefined();
    expect(history?.currentModelId).toBe('claude-opus-4-6');
    expect(history?.usage).toEqual({
      inputTokens: 100,
      outputTokens: 40,
      cacheReadTokens: 20,
      cacheWriteTokens: undefined,
    });
    expect(history?.messages).toHaveLength(2);
    const assistant = history!.messages[1]!;
    expect(assistant.text).toBe('The package is morse.');
    expect(assistant.steps?.[1]).toMatchObject({
      id: 'tu-1',
      kind: 'tool',
      title: 'Read',
      preview: 'package.json',
      output: '{"name":"morse"}',
      status: 'completed',
    });
  });

  it('maps <task-notification> wake rows to system notices and keeps a tail tool_use running without claiming a live turn', async () => {
    const claudeDir = await mkdtemp(join(tmpdir(), 'morse-claude-wake-'));
    tempDirs.push(claudeDir);
    const projectDir = join(claudeDir, 'projects', '-tmp-repo');
    await mkdir(projectDir, { recursive: true });

    const sessionFile = join(projectDir, 'sess-claude-wake.jsonl');
    await writeFile(
      sessionFile,
      [
        JSON.stringify({
          type: 'user',
          uuid: 'u1',
          sessionId: 'sess-claude-wake',
          cwd: '/tmp/repo',
          timestamp: '2026-12-25T10:00:00.000Z',
          message: { role: 'user', content: 'Run tests in background' },
        }),
        JSON.stringify({
          type: 'assistant',
          uuid: 'a1',
          sessionId: 'sess-claude-wake',
          cwd: '/tmp/repo',
          timestamp: '2026-12-25T10:00:01.000Z',
          message: {
            role: 'assistant',
            content: [{ type: 'text', text: 'Started tests in background.' }],
          },
        }),
        JSON.stringify({
          type: 'user',
          uuid: 'u-wake',
          sessionId: 'sess-claude-wake',
          cwd: '/tmp/repo',
          timestamp: '2026-12-25T10:01:00.000Z',
          message: {
            role: 'user',
            content:
              '<task-notification><task-id>bg-1</task-id><status>completed</status><summary>vitest suite finished</summary></task-notification>',
          },
        }),
        JSON.stringify({
          type: 'assistant',
          uuid: 'a2',
          sessionId: 'sess-claude-wake',
          cwd: '/tmp/repo',
          timestamp: '2026-12-25T10:01:02.000Z',
          message: {
            role: 'assistant',
            content: [
              {
                type: 'tool_use',
                id: 'tu-live',
                name: 'Bash',
                input: { command: 'git status' },
              },
            ],
          },
        }),
      ].join('\n'),
    );

    const history = readClaudeSessionHistory('sess-claude-wake', {
      env: { CLAUDE_CONFIG_DIR: claudeDir },
    });
    expect(history?.streaming).toBeUndefined();
    expect(history?.messages.map((m) => [m.role, m.systemKind])).toEqual([
      ['user', undefined],
      ['assistant', undefined],
      ['system', 'wake'],
      ['assistant', undefined],
    ]);
    expect(history?.messages[2]?.text).toBe('vitest suite finished (completed)');
    expect(history?.messages[3]?.steps?.[0]).toMatchObject({
      id: 'tu-live',
      status: 'running',
    });
    expect(history?.backgroundActive).toBeUndefined();
    expect(history?.backgroundTasks).toBeUndefined();
  });

  it('does not synthesize backgroundTasks from run_in_background tool calls', async () => {
    const claudeDir = await mkdtemp(join(tmpdir(), 'morse-claude-no-bg-'));
    tempDirs.push(claudeDir);
    const projectDir = join(claudeDir, 'projects', '-tmp-repo');
    await mkdir(projectDir, { recursive: true });

    const sessionFile = join(projectDir, 'sess-claude-no-bg.jsonl');
    await writeFile(
      sessionFile,
      [
        JSON.stringify({
          type: 'assistant',
          uuid: 'a1',
          sessionId: 'sess-claude-no-bg',
          cwd: '/tmp/repo',
          timestamp: '2026-12-25T10:00:01.000Z',
          message: {
            role: 'assistant',
            content: [
              {
                type: 'tool_use',
                id: 'tu-bg',
                name: 'Bash',
                input: { command: 'npm run build', run_in_background: true },
              },
            ],
          },
        }),
        JSON.stringify({
          type: 'user',
          uuid: 'u1',
          sessionId: 'sess-claude-no-bg',
          cwd: '/tmp/repo',
          timestamp: '2026-12-25T10:00:02.000Z',
          message: {
            role: 'user',
            content: [
              {
                type: 'tool_result',
                tool_use_id: 'tu-bg',
                is_error: false,
                content: 'task_id: bg-123\noutput_file: /tmp/bg-123.log',
              },
            ],
          },
        }),
      ].join('\n'),
    );

    const history = readClaudeSessionHistory('sess-claude-no-bg', {
      env: { CLAUDE_CONFIG_DIR: claudeDir },
    });
    expect(history?.backgroundActive).toBeUndefined();
    expect(history?.activeSubagents).toBeUndefined();
    expect(history?.backgroundTasks).toBeUndefined();
  });
});
