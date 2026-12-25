import type { EngineEvent } from '@morse/core';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { EngineClaudeStreamJson } from './claude.js';
import { StreamJsonSession } from './session.js';

const tempDirs: string[] = [];

async function createMockClaudeStreamJsonBinary(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'morse-claude-stream-'));
  tempDirs.push(dir);
  const scriptPath = join(dir, 'mock-claude.mjs');

  await writeFile(
    scriptPath,
    `#!/usr/bin/env node
import { createInterface } from 'node:readline';

const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
const sessionId = 'claude-live-1';

send({
  type: 'system',
  subtype: 'init',
  session_id: sessionId,
  model: 'claude-sonnet-4-6',
  slash_commands: ['/compact', '/clear'],
});

const rl = createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.type !== 'user') return;

  send({
    type: 'stream_event',
    session_id: sessionId,
    event: {
      type: 'content_block_delta',
      delta: { type: 'thinking_delta', thinking: 'Checking repo...' },
    },
  });
  send({
    type: 'assistant',
    session_id: sessionId,
    message: {
      content: [
        { type: 'tool_use', id: 'tu-1', name: 'Read', input: { file_path: 'README.md' } },
      ],
    },
  });
  send({
    type: 'user',
    session_id: sessionId,
    message: {
      content: [
        { type: 'tool_result', tool_use_id: 'tu-1', is_error: false, content: '# Morse' },
      ],
    },
  });
  send({
    type: 'stream_event',
    session_id: sessionId,
    event: {
      type: 'content_block_delta',
      delta: { type: 'text_delta', text: 'Read README successfully.' },
    },
  });
  send({
    type: 'result',
    subtype: 'success',
    is_error: false,
    session_id: sessionId,
    total_cost_usd: 0.012,
    usage: { input_tokens: 50, output_tokens: 20 },
  });
});
`,
  );
  await chmod(scriptPath, 0o755);
  return scriptPath;
}

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((d) => rm(d, { recursive: true, force: true })),
  );
});

describe('EngineClaudeStreamJson', () => {
  it('streams normalized events over bidirectional stream-json and lists sessions from ~/.claude/projects', async () => {
    const bin = await createMockClaudeStreamJsonBinary();
    const claudeDir = await mkdtemp(join(tmpdir(), 'morse-claude-cfg-'));
    tempDirs.push(claudeDir);

    const projDir = join(claudeDir, 'projects', '-tmp-work');
    await mkdir(projDir, { recursive: true });
    await writeFile(
      join(projDir, 'claude-live-1.jsonl'),
      JSON.stringify({
        type: 'user',
        uuid: 'u1',
        sessionId: 'claude-live-1',
        cwd: claudeDir,
        timestamp: '2026-12-25T11:00:00.000Z',
        message: { role: 'user', content: 'Summarize README' },
      }),
    );

    const engine = new EngineClaudeStreamJson({
      executablePath: bin,
      env: { ...process.env, CLAUDE_CONFIG_DIR: claudeDir },
    });
    expect(engine.transport).toBe('stream-json');
    expect(engine.getNativeConfigDirs()).toEqual({
      configDirs: [claudeDir],
      dataDirs: [join(claudeDir, 'projects')],
    });

    const engineEvents: EngineEvent[] = [];
    const sessionEvents: EngineEvent[] = [];
    engine.onEvent((e) => engineEvents.push(e));

    await engine.start();
    const session = await engine.createSession({ cwd: claudeDir });
    expect(session).toBeInstanceOf(StreamJsonSession);
    session.onEvent((e) => sessionEvents.push(e));

    await session.prompt('hello');

    expect(
      sessionEvents.map((e) => (e.payload as Record<string, unknown>)['sessionUpdate']),
    ).toEqual([
      'available_commands_update',
      'agent_thought_chunk',
      'tool_call',
      'tool_call_update',
      'agent_message_chunk',
      'usage_update',
    ]);
    expect(session.commands.map((c) => c.name)).toEqual(['compact', 'clear']);
    expect(engineEvents).toEqual(sessionEvents);

    const listed = await engine.listSessions({ cwd: claudeDir });
    expect(listed).toHaveLength(1);
    expect(listed[0]).toMatchObject({
      sessionId: 'claude-live-1',
      cwd: claudeDir,
      title: 'Summarize README',
    });

    await engine.stop();
  });
});
