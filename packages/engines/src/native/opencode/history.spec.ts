import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import {
  listOpenCodeSessionsFromDb,
  readOpenCodeSessionHistoryFromDb,
  readOpenCodeSessionLineageFromDb,
} from './index.js';

describe('OpenCode history reader', () => {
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

  it('lists non-archived OpenCode session_v2 sessions with lineage and cwd filtering', () => {
    const db = new DatabaseSync(':memory:');
    db.exec(`
      CREATE TABLE session_v2 (
        id TEXT PRIMARY KEY,
        directory TEXT,
        title TEXT,
        time_updated INTEGER,
        parent_id TEXT,
        fork_session_id TEXT,
        time_archived INTEGER
      );
      INSERT INTO session_v2 (id, directory, title, time_updated, parent_id, fork_session_id, time_archived) VALUES
        ('ses_1', '/tmp/a', 'First task', 1766640000000, NULL, NULL, NULL),
        ('ses_2', '/tmp/a', 'Subagent task', 1766640100000, 'ses_1', NULL, NULL),
        ('ses_3', '/tmp/b', 'Other repo', 1766640200000, NULL, NULL, NULL),
        ('ses_arch', '/tmp/a', 'Archived', 1766640300000, NULL, NULL, 1766640300000);
    `);

    const all = listOpenCodeSessionsFromDb(db);
    expect(all?.map((s) => s.sessionId)).toEqual(['ses_3', 'ses_2', 'ses_1']);
    expect(all?.[1]).toMatchObject({
      sessionId: 'ses_2',
      cwd: '/tmp/a',
      parentSessionId: 'ses_1',
      subagent: true,
      origin: 'subagent',
    });

    const filtered = listOpenCodeSessionsFromDb(db, { cwd: '/tmp/a' });
    expect(filtered?.map((s) => s.sessionId)).toEqual(['ses_2', 'ses_1']);
  });

  it('reports backgroundActive and activeSubagents when child subagent sessions are busy while parent is idle', () => {
    const db = new DatabaseSync(':memory:');
    db.exec(`
      CREATE TABLE session_v2 (
        id TEXT PRIMARY KEY,
        parent_id TEXT,
        time_busy INTEGER,
        time_idle INTEGER,
        time_compacting INTEGER
      );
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
      `INSERT INTO session_v2 (id, parent_id, time_busy, time_idle, time_compacting) VALUES
        ('ses_parent', NULL, 1000, 2000, NULL),
        ('ses_sub_1', 'ses_parent', 3000, 1000, NULL),
        ('ses_sub_2', 'ses_parent', 4000, NULL, NULL),
        ('ses_sub_done', 'ses_parent', 1000, 2000, NULL)`,
    ).run();
    db.prepare(
      `INSERT INTO session_message (id, session_id, seq, type, time_created, data)
       VALUES ('u1', 'ses_parent', 1, 'user', 1000, ?)`,
    ).run(JSON.stringify({ text: 'Spawn researchers' }));

    const insertDone = db.prepare(
      `INSERT INTO session_v2 (id, parent_id, time_busy, time_idle, time_compacting)
       VALUES (?, 'ses_parent', ?, ?, NULL)`,
    );
    for (let i = 0; i < 35; i += 1) {
      insertDone.run(`ses_done_${i}`, 5000 + i, 6000 + i);
    }

    const history = readOpenCodeSessionHistoryFromDb(db, 'ses_parent');
    expect(history?.streaming).toBeUndefined();
    expect(history?.backgroundActive).toBe(true);
    expect(history?.activeSubagents).toBe(2);
    // Running subagents come first even when 35 newer completed rows exist.
    const running = history?.backgroundTasks?.filter((t) => t.status === 'running') ?? [];
    const completed = history?.backgroundTasks?.filter((t) => t.status === 'completed') ?? [];
    expect(running).toHaveLength(2);
    expect(completed.length).toBeGreaterThan(0);
    expect(history?.backgroundTasks?.[0]?.kind).toBe('subagent');
    expect(history?.backgroundTasks?.[0]?.childSessionId).toBeTruthy();

    // A brand-new child session with 0 messages still resolves from session_v2.
    const emptyRunning = readOpenCodeSessionHistoryFromDb(db, 'ses_sub_2');
    expect(emptyRunning).toEqual({ messages: [], streaming: true });
    const emptyDone = readOpenCodeSessionHistoryFromDb(db, 'ses_sub_done');
    expect(emptyDone).toEqual({ messages: [] });
    db.close();
  });
});
