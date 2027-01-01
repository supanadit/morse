import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { EngineHermes } from '../../acp/hermes.js';
import {
  listHermesBackgroundTasks,
  readHermesSessionHistory,
  readHermesSessionHistoryFromDb,
  stopHermesBackgroundTask,
  watchHermesBackgroundTasks,
} from './index.js';

function createHermesTestDb(dbPath = ':memory:'): DatabaseSync {
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE sessions (
      id TEXT PRIMARY KEY,
      parent_session_id TEXT,
      end_reason TEXT,
      source TEXT,
      created_source TEXT,
      model TEXT,
      provider TEXT,
      model_config TEXT,
      input_tokens INTEGER,
      output_tokens INTEGER,
      cache_read_tokens INTEGER,
      cache_write_tokens INTEGER,
      reasoning_tokens INTEGER,
      last_prompt_tokens INTEGER,
      estimated_cost_usd REAL,
      started_at REAL,
      ended_at REAL
    );
    CREATE TABLE messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT NOT NULL,
      role TEXT NOT NULL,
      content TEXT,
      tool_call_id TEXT,
      tool_calls TEXT,
      tool_name TEXT,
      reasoning_content TEXT,
      reasoning TEXT,
      timestamp REAL,
      active INTEGER DEFAULT 1,
      compacted INTEGER DEFAULT 0,
      display_kind TEXT,
      display_metadata TEXT,
      _compressed_summary INTEGER DEFAULT 0
    );
    CREATE TABLE session_admissions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT NOT NULL,
      status TEXT NOT NULL
    );
    CREATE TABLE worker_executions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT,
      parent_session_id TEXT,
      status TEXT NOT NULL
    );
  `);
  return db;
}

describe('Hermes history and async liveness reader', () => {
  it('maps active messages, display_kinds, tools, reasoning, usage, and skips hidden/inactive rows', () => {
    const db = createHermesTestDb();
    db.prepare(
      `INSERT INTO sessions
        (id, source, created_source, model, provider, input_tokens, output_tokens, cache_read_tokens, last_prompt_tokens, estimated_cost_usd, started_at)
       VALUES (?, 'local', 'acp', ?, ?, ?, ?, ?, ?, ?, 1000)`,
    ).run('hermes-1', 'claude-sonnet-4', 'anthropic', 1200, 350, 400, 900, 0.04);

    const insertMsg = db.prepare(
      `INSERT INTO messages
        (session_id, role, content, tool_call_id, tool_calls, reasoning_content, timestamp, active, display_kind, display_metadata, _compressed_summary)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );

    // Archived compacted row (active=0) must be skipped
    insertMsg.run('hermes-1', 'user', 'Old archived message', null, null, null, 1000, 0, null, null, 0);
    // Compressed summary row preserved in full for HermesContextBlock
    insertMsg.run(
      'hermes-1',
      'assistant',
      '[CONTEXT COMPACTION — REFERENCE ONLY]\n## Goal\nShip async wakes',
      null,
      null,
      null,
      1001,
      1,
      null,
      null,
      1,
    );
    // Hidden row must be skipped
    insertMsg.run('hermes-1', 'user', 'internal setup', null, null, null, 1002, 1, 'hidden', null, 0);
    // Normal user turn
    insertMsg.run('hermes-1', 'user', 'Start background build', null, null, null, 1003, 1, null, null, 0);
    // Assistant with reasoning + tool call
    insertMsg.run(
      'hermes-1',
      'assistant',
      'Launching the build.',
      null,
      JSON.stringify([
        {
          id: 'tc-1',
          function: { name: 'terminal', arguments: JSON.stringify({ command: 'npm run build' }) },
        },
      ]),
      'I should run the build in background.',
      1004,
      1,
      null,
      null,
      0,
    );
    // Paired tool result
    insertMsg.run('hermes-1', 'tool', 'Started background pid 42', 'tc-1', null, null, 1005, 1, null, null, 0);
    // Autonomous wake row (process_complete)
    insertMsg.run(
      'hermes-1',
      'user',
      'RAW MODEL-ONLY PROCESS COMPLETION BLOB...',
      null,
      null,
      null,
      2000,
      1,
      'process_complete',
      JSON.stringify({ display_text: 'Background process finished: npm run build (exit 0)' }),
      0,
    );
    // Autonomous wake assistant reply (must be a NEW assistant message, not merged into pre-wake)
    insertMsg.run('hermes-1', 'assistant', 'The build succeeded cleanly.', null, null, null, 2001, 1, null, null, 0);
    // Steer row shows unwrapped user text
    insertMsg.run(
      'hermes-1',
      'user',
      '[User steering message] Also run lint',
      null,
      null,
      null,
      2005,
      1,
      'steer',
      null,
      0,
    );
    // Failed turn notice
    insertMsg.run('hermes-1', 'assistant', 'Upstream 529 overloaded', null, null, null, 2006, 1, 'failed_turn', null, 0);

    const history = readHermesSessionHistoryFromDb(db, 'hermes-1');
    expect(history).toBeDefined();
    expect(history?.currentModelId).toBe('anthropic:claude-sonnet-4');
    expect(history?.streaming).toBeUndefined();
    expect(history?.usage).toEqual({
      inputTokens: 1200,
      outputTokens: 350,
      cacheReadTokens: 400,
      contextTokens: 900,
      cost: 0.04,
    });

    expect(history?.messages.map((m) => [m.role, m.systemKind])).toEqual([
      ['assistant', undefined], // compressed summary
      ['user', undefined], // Start background build
      ['assistant', undefined], // Launching the build + tool
      ['system', 'wake'], // process_complete
      ['assistant', undefined], // The build succeeded cleanly
      ['user', undefined], // Also run lint
      ['system', 'error'], // failed_turn
    ]);

    expect(history?.messages[0]?.text).toContain('[CONTEXT COMPACTION');
    expect(history?.messages[2]?.steps).toHaveLength(2);
    expect(history?.messages[2]?.steps?.[0]).toMatchObject({
      kind: 'thought',
      content: 'I should run the build in background.',
    });
    expect(history?.messages[2]?.steps?.[1]).toMatchObject({
      id: 'tc-1',
      kind: 'tool',
      title: 'Terminal',
      output: 'Started background pid 42',
      status: 'completed',
    });
    expect(history?.messages[3]).toMatchObject({
      role: 'system',
      systemKind: 'wake',
      text: 'Background process finished: npm run build (exit 0)',
    });
    expect(history?.messages[4]?.text).toBe('The build succeeded cleanly.');
    expect(history?.messages[5]?.text).toBe('Also run lint');
    expect(history?.messages[6]).toMatchObject({
      role: 'system',
      systemKind: 'error',
      text: 'Upstream 529 overloaded',
    });
    db.close();
  });

  it('derives streaming from active session_admissions without mixing backgroundTasks into readHistory', () => {
    const db = createHermesTestDb();
    db.prepare(`INSERT INTO sessions (id, source, started_at) VALUES (?, 'local', 1000)`).run('hermes-live');
    db.prepare(
      `INSERT INTO messages (session_id, role, content, tool_calls, timestamp)
       VALUES (?, 'assistant', '', ?, 1001)`,
    ).run(
      'hermes-live',
      JSON.stringify([{ id: 'tc-live', function: { name: 'exec', arguments: '{"command":"sleep 30"}' } }]),
    );
    db.prepare(`INSERT INTO session_admissions (session_id, status) VALUES (?, 'started')`).run('hermes-live');

    const active = readHermesSessionHistoryFromDb(db, 'hermes-live');
    expect(active?.streaming).toBe(true);
    expect(active?.backgroundActive).toBeUndefined();
    expect(active?.backgroundTasks).toBeUndefined();
    expect(active?.messages[0]?.steps?.[0]?.status).toBe('running');

    // Admission ends → idle turn
    db.prepare(`UPDATE session_admissions SET status = 'completed' WHERE session_id = ?`).run('hermes-live');
    const idle = readHermesSessionHistoryFromDb(db, 'hermes-live');
    expect(idle?.streaming).toBeUndefined();
    expect(idle?.backgroundActive).toBeUndefined();
    expect(idle?.backgroundTasks).toBeUndefined();
    expect(idle?.messages[0]?.steps?.[0]?.status).toBe('completed');
    db.close();
  });

  it('lists and stops live Hermes processes from processes.json and gateway active-work', async () => {
    const home = mkdtempSync(join(tmpdir(), 'hermes-live-procs-'));
    try {
      writeFileSync(
        join(home, 'processes.json'),
        JSON.stringify([
          {
            session_id: 'proc_live_1',
            command: 'kubectl get nodes -w',
            pid: 4242,
            pid_scope: 'host',
            started_at: 1700000000,
            parent_session_id: 'sess-a',
            output_log: '/tmp/proc_live_1.log',
          },
          {
            session_id: 'proc_dead_2',
            command: 'stale crashed process',
            pid: 9999,
            pid_scope: 'host',
            started_at: 1700000000,
            parent_session_id: 'sess-a',
          },
          {
            session_id: 'proc_other_3',
            command: 'other session process',
            pid: 5555,
            pid_scope: 'host',
            started_at: 1700000000,
            parent_session_id: 'sess-b',
          },
        ]),
      );

      const tasks = await listHermesBackgroundTasks('sess-a', {}, {
        home,
        isPidAlive: (pid) => pid !== 9999,
        queryActiveWork: async () => [
          {
            kind: 'process',
            process_id: 'proc_live_1',
            command: 'kubectl get nodes -w',
            pid: 4242,
            session: 'sess-a',
            elapsed_s: 12,
            exited: false,
          },
          {
            kind: 'process',
            process_id: 'proc_exited_4',
            command: 'already done',
            pid: 1234,
            session: 'sess-a',
            exited: true,
          },
          {
            kind: 'delegation',
            delegation_id: 'del_77',
            goal: 'Audit cluster',
            parent_session_id: 'sess-a',
            elapsed_s: 5,
          },
        ],
      });

      expect(tasks).toHaveLength(2);
      expect(tasks?.[0]).toMatchObject({
        id: 'hermes-proc-proc_live_1',
        kind: 'process',
        title: 'kubectl get nodes -w',
        pid: 4242,
        stoppable: 'kill',
        status: 'running',
      });
      expect(tasks?.[1]).toMatchObject({
        id: 'hermes-del-del_77',
        kind: 'subagent',
        title: 'Audit cluster',
        status: 'running',
      });

      const signaled: Array<[number, NodeJS.Signals]> = [];
      const stopRes = await stopHermesBackgroundTask('hermes-proc-proc_live_1', {
        home,
        isPidAlive: () => true,
        signalPid: (pid, sig) => signaled.push([pid, sig]),
      });
      expect(stopRes).toMatchObject({ ok: true, mode: 'kill', status: 'killed' });
      expect(signaled).toEqual([[4242, 'SIGTERM']]);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('watches atomic renames of processes.json and ignores unrelated files', async () => {
    const home = mkdtempSync(join(tmpdir(), 'hermes-watch-procs-'));
    try {
      const { renameSync } = await import('node:fs');
      let events = 0;
      const stop = watchHermesBackgroundTasks(() => {
        events += 1;
      }, {}, { home });

      try {
        // Unrelated file change must not trigger callback.
        writeFileSync(join(home, 'other.txt'), 'ignored');
        await new Promise((r) => setTimeout(r, 80));
        expect(events).toBe(0);

        // Atomic write + rename onto processes.json must fire immediately.
        writeFileSync(join(home, 'processes.json.tmp'), '[]');
        renameSync(join(home, 'processes.json.tmp'), join(home, 'processes.json'));
        await new Promise((r) => setTimeout(r, 80));
        expect(events).toBeGreaterThanOrEqual(1);
      } finally {
        stop();
      }
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('follows compression continuation chains and works via EngineHermes.readHistory', async () => {
    const home = mkdtempSync(join(tmpdir(), 'hermes-history-'));
    try {
      const db = createHermesTestDb(join(home, 'state.db'));
      db.prepare(
        `INSERT INTO sessions (id, end_reason, source, started_at) VALUES ('root-1', 'compression', 'local', 1000)`,
      ).run();
      db.prepare(
        `INSERT INTO sessions (id, parent_session_id, source, model, provider, started_at)
         VALUES ('child-2', 'root-1', 'local', 'gpt-5', 'openai', 2000)`,
      ).run();
      db.prepare(
        `INSERT INTO messages (session_id, role, content, timestamp) VALUES ('child-2', 'user', 'After compression', 2001)`,
      ).run();
      db.prepare(
        `INSERT INTO messages (session_id, role, content, timestamp) VALUES ('child-2', 'assistant', 'Still here!', 2002)`,
      ).run();
      db.close();

      const direct = readHermesSessionHistory('root-1', { HERMES_HOME: home });
      expect(direct?.currentModelId).toBe('openai:gpt-5');
      expect(direct?.messages.map((m) => m.text)).toEqual([
        'After compression',
        'Still here!',
      ]);

      const engine = new EngineHermes({ env: { ...process.env, HERMES_HOME: home } });
      expect(engine.capabilities.unsolicitedUpdates).toBe(true);
      const viaEngine = await engine.readHistory?.('root-1');
      expect(viaEngine?.messages).toHaveLength(2);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('ignores non-DB process-result files when no native DB task row exists', () => {
    const home = mkdtempSync(join(tmpdir(), 'hermes-proc-results-'));
    try {
      const resultsDir = join(home, 'logs', 'process-results');
      mkdirSync(resultsDir, { recursive: true });
      const db = createHermesTestDb(join(home, 'state.db'));
      db.prepare(
        `INSERT INTO sessions (id, source, started_at) VALUES ('h-res', 'local', 1000)`,
      ).run();
      db.prepare(
        `INSERT INTO messages (session_id, role, content, tool_calls, timestamp)
         VALUES ('h-res', 'assistant', 'Starting watchers', ?, 1001)`,
      ).run(
        JSON.stringify([
          {
            id: 't-fail',
            function: {
              name: 'terminal',
              arguments: JSON.stringify({
                command: 'bash pmps-watch.sh',
                background: true,
              }),
            },
          },
        ]),
      );
      db.prepare(
        `INSERT INTO messages (session_id, role, content, tool_call_id, tool_name, timestamp)
         VALUES ('h-res', 'tool', ?, 't-fail', 'terminal', 1002)`,
      ).run(
        JSON.stringify({
          output: 'Background process started',
          session_id: 'proc_fail123',
          pid: 1111,
        }),
      );
      db.close();

      const history = readHermesSessionHistory('h-res', { HERMES_HOME: home });
      expect(history?.backgroundActive).toBeUndefined();
      expect(history?.activeSubagents).toBeUndefined();
      expect(history?.backgroundTasks).toBeUndefined();
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('lifts Hermes @image directive lines into image attachments and cleans user text', () => {
    const home = mkdtempSync(join(tmpdir(), 'hermes-history-images-'));
    try {
      const img1 = join(home, 'img_one.png');
      const img2 = join(home, 'img_two.jpg');
      writeFileSync(img1, Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]));
      writeFileSync(img2, Buffer.from([0xff, 0xd8, 0xff, 4, 5]));

      const db = createHermesTestDb();
      db.prepare(
        `INSERT INTO sessions (id, source, started_at) VALUES ('h-img', 'local', 1000)`,
      ).run();
      const insert = db.prepare(
        `INSERT INTO messages (session_id, role, content, timestamp)
         VALUES ('h-img', 'user', ?, ?)`,
      );
      insert.run(
        `Why don't put background process on top?\n@image:${img1}\n@image:"${img2}"`,
        1001,
      );
      insert.run(`@image:${join(home, 'missing.png')}`, 1002);

      const history = readHermesSessionHistoryFromDb(db, 'h-img');
      const first = history?.messages[0];
      expect(first?.role).toBe('user');
      expect(first?.text).toBe("Why don't put background process on top?");
      expect(first?.attachments).toHaveLength(2);
      expect(first?.attachments?.[0]).toMatchObject({
        name: 'img_one.png',
        mimeType: 'image/png',
        size: 7,
      });
      expect(first?.attachments?.[0]?.dataUrl).toMatch(
        /^data:image\/png;base64,/,
      );
      expect(first?.attachments?.[1]).toMatchObject({
        name: 'img_two.jpg',
        mimeType: 'image/jpeg',
      });
      expect(first?.attachments?.[1]?.dataUrl).toMatch(
        /^data:image\/jpeg;base64,/,
      );

      const second = history?.messages[1];
      expect(second?.text).toBe('');
      expect(second?.attachments?.[0]).toMatchObject({
        name: 'missing.png',
        mimeType: 'image/png',
      });
      expect(second?.attachments?.[0]?.dataUrl).toBeUndefined();
      db.close();
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
