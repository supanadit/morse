import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import {
  readOpenCodeSessionHistoryFromDb,
  readOpenCodeSessionLineageFromDb,
} from './opencode-history.js';
import { readPiSessionHistory } from './pi-history.js';

describe('engine history readers', () => {
  it('extracts OpenCode 2.x tool input, state.content output, exit code, and timing', () => {
    const db = new DatabaseSync(':memory:');
    db.exec(`
      CREATE TABLE session_message (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        type TEXT NOT NULL,
        time_created INTEGER NOT NULL,
        data TEXT NOT NULL
      );
      CREATE TABLE session_part (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        message_id TEXT NOT NULL,
        ordinal INTEGER NOT NULL,
        type TEXT NOT NULL,
        call_id TEXT,
        time_created INTEGER NOT NULL,
        data TEXT NOT NULL
      );
    `);

    db.prepare(
      `INSERT INTO session_message (id, session_id, seq, type, time_created, data)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(
      'u1',
      'sess-oc-1',
      1,
      'user',
      1000,
      JSON.stringify({ text: 'Check logs' }),
    );

    db.prepare(
      `INSERT INTO session_message (id, session_id, seq, type, time_created, data)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(
      'a1',
      'sess-oc-1',
      2,
      'assistant',
      2000,
      JSON.stringify({
        content: [
          { type: 'reasoning', text: 'Let me inspect the logs.' },
          {
            type: 'tool',
            id: 'call-1',
            name: 'shell',
            time: { created: 2000, ran: 2100, completed: 3600 },
            state: {
              status: 'completed',
              input: { command: 'ls -la /var/log' },
              content: [{ type: 'text', text: 'total 12\naccess.log' }],
              metadata: { exit: 0 },
            },
          },
          {
            type: 'tool',
            id: 'call-2',
            name: 'shell',
            time: { created: 4000, ran: 4050, completed: 4550 },
            state: {
              status: 'error',
              input: { command: 'false' },
              content: [],
              metadata: { exit: 1 },
            },
          },
        ],
      }),
    );

    const history = readOpenCodeSessionHistoryFromDb(db, 'sess-oc-1');
    expect(history).toBeDefined();
    expect(history?.messages).toHaveLength(2);
    const assistant = history!.messages[1]!;
    expect(assistant.steps).toHaveLength(3);

    const tool1 = assistant.steps![1]!;
    expect(tool1).toMatchObject({
      id: 'call-1',
      kind: 'tool',
      title: 'Run',
      preview: 'ls -la /var/log',
      output: 'total 12\naccess.log',
      status: 'completed',
      startedAt: 2100,
      durationMs: 1500,
    });
    expect(tool1.input).toContain('"command": "ls -la /var/log"');

    const tool2 = assistant.steps![2]!;
    expect(tool2).toMatchObject({
      id: 'call-2',
      kind: 'tool',
      status: 'failed',
      output: 'Command exited with code 1',
      startedAt: 4050,
      durationMs: 500,
    });
  });

  it('extracts Pi JSONL toolCall input, toolResult output, and duration', () => {
    const dir = mkdtempSync(join(tmpdir(), 'morse-pi-hist-'));
    try {
      const file = join(dir, '2026-12-14_pi-1.jsonl');
      const lines = [
        JSON.stringify({
          type: 'message',
          id: 'u1',
          timestamp: '2026-12-14T10:00:00.000Z',
          message: { role: 'user', content: 'Read file' },
        }),
        JSON.stringify({
          type: 'message',
          id: 'a1',
          timestamp: '2026-12-14T10:00:01.000Z',
          message: {
            role: 'assistant',
            timestamp: 1000,
            content: [
              {
                type: 'toolCall',
                id: 'tc-1',
                name: 'read',
                arguments: { path: '/tmp/foo.ts' },
              },
            ],
          },
        }),
        JSON.stringify({
          type: 'message',
          id: 'tr1',
          timestamp: '2026-12-14T10:00:02.250Z',
          message: {
            role: 'toolResult',
            toolCallId: 'tc-1',
            isError: false,
            timestamp: 2250,
            content: [{ type: 'text', text: 'export const x = 1;' }],
          },
        }),
      ];
      writeFileSync(file, lines.join('\n'), 'utf8');

      const history = readPiSessionHistory('pi-1', { file });
      expect(history).toBeDefined();
      const step = history!.messages[1]!.steps![0]!;
      expect(step).toMatchObject({
        id: 'tc-1',
        kind: 'tool',
        title: 'Read',
        preview: '/tmp/foo.ts',
        output: 'export const x = 1;',
        status: 'completed',
        startedAt: 1000,
        durationMs: 1250,
      });
      expect(step.input).toContain('"/tmp/foo.ts"');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reads OpenCode session_v2 subagent and fork lineage', () => {
    const db = new DatabaseSync(':memory:');
    db.exec(`
      CREATE TABLE session_v2 (
        id TEXT PRIMARY KEY,
        parent_id TEXT,
        fork_session_id TEXT
      );
      INSERT INTO session_v2 (id, parent_id, fork_session_id) VALUES
        ('ses_root', NULL, NULL),
        ('ses_sub', 'ses_root', NULL),
        ('ses_fork', NULL, 'ses_root');
    `);

    const lineage = readOpenCodeSessionLineageFromDb(db);
    expect(lineage.get('ses_root')).toBeUndefined();
    expect(lineage.get('ses_sub')).toEqual({
      parentSessionId: 'ses_root',
      subagent: true,
      origin: 'subagent',
    });
    expect(lineage.get('ses_fork')).toEqual({
      parentSessionId: 'ses_root',
      origin: 'fork',
    });
  });
});
