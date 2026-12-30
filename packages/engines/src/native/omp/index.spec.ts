import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  OmpNative,
  parseOmpModelsOutput,
  parseOmpUsageOutput,
} from './index.js';

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((d) => rm(d, { recursive: true, force: true })),
  );
});

describe('OmpNative', () => {
  it('parses omp models --json and skips non-chat auxiliary kinds', () => {
    const raw = JSON.stringify({
      models: [
        {
          provider: 'local',
          kind: 'stt',
          id: 'whisper-base',
          selector: 'local/whisper-base',
          name: 'Whisper Base',
        },
        {
          provider: 'anthropic',
          kind: 'chat',
          id: 'claude-sonnet-4',
          selector: 'anthropic/claude-sonnet-4',
          name: 'Claude Sonnet 4',
          contextWindow: 200_000,
          maxTokens: 16_384,
          input: ['text', 'image'],
        },
      ],
    });

    expect(parseOmpModelsOutput(raw)).toEqual([
      {
        id: 'anthropic/claude-sonnet-4',
        name: 'Claude Sonnet 4',
        provider: 'anthropic',
        contextWindow: 200_000,
        outputLimit: 16_384,
        capabilities: ['text', 'image'],
      },
    ]);
  });

  it('parses omp usage --json reports into normalized EngineQuota', () => {
    const raw = JSON.stringify({
      generatedAt: Date.UTC(2026, 11, 25, 10, 0, 0),
      reports: [
        {
          provider: 'anthropic',
          account: 'work',
          plan: 'Max',
          windows: [
            {
              id: '5h',
              name: '5-hour window',
              window: '5h',
              usedPercent: 25,
              resetAt: '2026-12-25T15:00:00.000Z',
            },
            {
              id: 'weekly',
              name: 'Weekly window',
              window: 'weekly',
              remainingFraction: 0.8,
            },
          ],
        },
      ],
    });

    expect(parseOmpUsageOutput(raw)).toEqual({
      engineId: 'omp',
      fetchedAt: '2026-12-25T10:00:00.000Z',
      groups: [
        {
          name: 'anthropic (work)',
          description: 'Max',
          buckets: [
            {
              id: '5h',
              name: '5-hour window',
              window: '5h',
              remainingFraction: 0.75,
              resetTime: '2026-12-25T15:00:00.000Z',
            },
            {
              id: 'weekly',
              name: 'Weekly window',
              window: 'weekly',
              remainingFraction: 0.8,
            },
          ],
        },
      ],
    });
    expect(parseOmpUsageOutput(JSON.stringify({ reports: [] }))).toBeUndefined();
  });

  it('lists persisted sessions from ~/.omp/agent/sessions', async () => {
    const home = await mkdtemp(join(tmpdir(), 'morse-omp-native-'));
    tempDirs.push(home);
    const sessionsDir = join(home, '.omp', 'agent', 'sessions', 'repo');
    await mkdir(sessionsDir, { recursive: true });
    await writeFile(
      join(sessionsDir, '2026-12-25_omp-sess-1.jsonl'),
      [
        JSON.stringify({
          type: 'session',
          id: 'omp-sess-1',
          cwd: '/tmp/repo',
          timestamp: '2026-12-25T09:00:00.000Z',
        }),
        JSON.stringify({
          type: 'message',
          id: 'u1',
          timestamp: '2026-12-25T09:01:00.000Z',
          message: { role: 'user', content: 'Refactor engine' },
        }),
      ].join('\n'),
    );

    const native = new OmpNative();
    const env = { HOME: home };
    expect(native.resolveConfigDirs(env)).toEqual({
      configDirs: [join(home, '.omp', 'agent')],
      dataDirs: [join(home, '.omp', 'agent', 'sessions')],
    });
    const sessions = await native.listSessions({ cwd: '/tmp/repo' }, env);
    expect(sessions).toHaveLength(1);
    expect(sessions[0]).toMatchObject({
      sessionId: 'omp-sess-1',
      cwd: '/tmp/repo',
      title: 'Refactor engine',
    });
  });
});
