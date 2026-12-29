import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { EngineHermes } from '../acp/hermes.js';
import {
  readHermesSessionHistory,
  readHermesSessionHistoryFromDb,
} from './hermes-history.js';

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

  it('derives streaming from active session_admissions and backgroundActive from worker_executions', () => {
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
    db.prepare(
      `INSERT INTO worker_executions (parent_session_id, status) VALUES (?, 'running'), (?, 'pending')`,
    ).run('hermes-live', 'hermes-live');

    const active = readHermesSessionHistoryFromDb(db, 'hermes-live');
    expect(active?.streaming).toBe(true);
    expect(active?.backgroundActive).toBe(true);
    expect(active?.activeSubagents).toBe(2);
    expect(active?.messages[0]?.steps?.[0]?.status).toBe('running');

    // Admission ends, worker still running → idle turn with backgroundActive
    db.prepare(`UPDATE session_admissions SET status = 'completed' WHERE session_id = ?`).run('hermes-live');
    const bgOnly = readHermesSessionHistoryFromDb(db, 'hermes-live');
    expect(bgOnly?.streaming).toBeUndefined();
    expect(bgOnly?.backgroundActive).toBe(true);
    expect(bgOnly?.activeSubagents).toBe(2);
    expect(bgOnly?.backgroundTasks).toHaveLength(2);
    expect(bgOnly?.backgroundTasks?.every((t) => t.kind === 'subagent' && t.status === 'running')).toBe(true);
    expect(bgOnly?.messages[0]?.steps?.[0]?.status).toBe('completed');
    db.close();
  });

  it('tracks sleeping background terminal processes until process_complete wake arrives', () => {
    const db = createHermesTestDb();
    db.prepare(`INSERT INTO sessions (id, source, started_at) VALUES ('h-bg', 'local', 1000)`).run();
    db.prepare(
      `INSERT INTO messages (session_id, role, content, tool_calls, timestamp)
       VALUES ('h-bg', 'assistant', 'Starting build', ?, 1001)`,
    ).run(
      JSON.stringify([
        { id: 'bg-1', function: { name: 'terminal', arguments: JSON.stringify({ command: 'npm run build', background: true }) } },
      ]),
    );
    db.prepare(
      `INSERT INTO messages (session_id, role, content, tool_call_id, timestamp)
       VALUES ('h-bg', 'tool', 'Started background pid 99', 'bg-1', 1002)`,
    ).run();

    const sleeping = readHermesSessionHistoryFromDb(db, 'h-bg');
    expect(sleeping?.streaming).toBeUndefined();
    expect(sleeping?.backgroundActive).toBe(true);
    expect(sleeping?.backgroundTasks).toHaveLength(1);
    expect(sleeping?.backgroundTasks?.[0]).toMatchObject({
      kind: 'process',
      title: 'npm run build',
      status: 'running',
    });

    db.prepare(
      `INSERT INTO messages (session_id, role, content, timestamp, display_kind, display_metadata)
       VALUES ('h-bg', 'user', 'raw', 2000, 'process_complete', ?)`,
    ).run(JSON.stringify({ display_text: 'Build finished', exit_code: 0 }));

    const finished = readHermesSessionHistoryFromDb(db, 'h-bg');
    expect(finished?.backgroundActive).toBeUndefined();
    expect(finished?.backgroundTasks?.[0]).toMatchObject({
      kind: 'process',
      status: 'completed',
      exitCode: 0,
    });
    db.close();
  });

  it('reconciles background terminal proc_id exited via process_manage wait/list and cleans Subagent: CONTEXT: titles', () => {
    const db = createHermesTestDb();
    db.exec(`ALTER TABLE sessions ADD COLUMN title TEXT;`);
    db.prepare(`INSERT INTO sessions (id, source, started_at) VALUES ('h-pm', 'local', 1000)`).run();
    db.prepare(
      `INSERT INTO sessions (id, parent_session_id, source, title, started_at, ended_at)
       VALUES ('h-pm-child', 'h-pm', 'subagent', 'Subagent: CONTEXT:', 1001, 1005)`,
    ).run();

    db.prepare(
      `INSERT INTO messages (session_id, role, content, tool_calls, timestamp)
       VALUES ('h-pm', 'assistant', 'Starting bg loop', ?, 1001)`,
    ).run(
      JSON.stringify([
        { id: 't1', function: { name: 'terminal', arguments: JSON.stringify({ command: 'for i in $(seq 1 6); do sleep 5; done', background: true }) } },
      ]),
    );
    db.prepare(
      `INSERT INTO messages (session_id, role, content, tool_call_id, tool_name, timestamp)
       VALUES ('h-pm', 'tool', ?, 't1', 'terminal', 1002)`,
    ).run(
      JSON.stringify({
        output: 'Background process started',
        session_id: 'proc_f72aa1705f41',
        pid: 1423817,
        exit_code: 0,
      }),
    );

    // Still running while only polled
    db.prepare(
      `INSERT INTO messages (session_id, role, content, tool_call_id, tool_name, timestamp)
       VALUES ('h-pm', 'tool', ?, 'pm-poll', 'process_manage', 1010)`,
    ).run(
      JSON.stringify({
        session_id: 'proc_f72aa1705f41',
        status: 'running',
        uptime_seconds: 6,
      }),
    );

    const mid = readHermesSessionHistoryFromDb(db, 'h-pm');
    expect(mid?.backgroundActive).toBe(true);
    const midProc = mid?.backgroundTasks?.find((t) => t.kind === 'process');
    expect(midProc).toMatchObject({
      status: 'running',
      engineTaskId: 'proc_f72aa1705f41',
      pid: 1423817,
      currentActivity: 'Running (6s)',
    });
    const midSub = mid?.backgroundTasks?.find((t) => t.kind === 'subagent');
    expect(midSub?.title).toBe('Delegated subagent');
    expect(midSub?.status).toBe('completed');

    // Wait returns exited -> must transition to completed and clear backgroundActive!
    db.prepare(
      `INSERT INTO messages (session_id, role, content, tool_call_id, tool_name, timestamp)
       VALUES ('h-pm', 'tool', ?, 'pm-wait', 'process_manage', 1035)`,
    ).run(
      JSON.stringify({
        status: 'exited',
        command: 'for i in $(seq 1 6); do sleep 5; done',
        exit_code: 0,
        completion_reason: 'exited',
      }),
    );

    const done = readHermesSessionHistoryFromDb(db, 'h-pm');
    expect(done?.backgroundActive).toBeUndefined();
    const doneProc = done?.backgroundTasks?.find((t) => t.kind === 'process');
    expect(doneProc).toMatchObject({
      status: 'completed',
      exitCode: 0,
      engineTaskId: 'proc_f72aa1705f41',
    });
    db.close();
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

  it('reconciles exited background processes from Hermes logs/process-results/*.json', () => {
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
          {
            id: 't-ok',
            function: {
              name: 'terminal',
              arguments: JSON.stringify({
                command: 'npm test',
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
          exit_code: 0,
        }),
      );
      db.prepare(
        `INSERT INTO messages (session_id, role, content, tool_call_id, tool_name, timestamp)
         VALUES ('h-res', 'tool', ?, 't-ok', 'terminal', 1003)`,
      ).run(
        JSON.stringify({
          output: 'Background process started',
          session_id: 'proc_ok456',
          pid: 2222,
          exit_code: 0,
        }),
      );
      db.close();

      // Before result files exist, both stay running.
      const before = readHermesSessionHistory('h-res', { HERMES_HOME: home });
      expect(before?.backgroundActive).toBe(true);
      expect(before?.activeSubagents).toBe(2);

      // Write authoritative completion files as Hermes does on exit.
      writeFileSync(
        join(resultsDir, 'proc_fail123.json'),
        JSON.stringify({
          id: 'proc_fail123',
          exit_code: 3,
          completion_reason: 'exited',
          output: 'FAILURE_DETECTED\n',
        }),
      );
      writeFileSync(
        join(resultsDir, 'proc_ok456.json'),
        JSON.stringify({
          id: 'proc_ok456',
          exit_code: 0,
          completion_reason: 'exited',
          output: 'ok\n',
        }),
      );

      const after = readHermesSessionHistory('h-res', { HERMES_HOME: home });
      expect(after?.backgroundActive).toBeUndefined();
      expect(after?.activeSubagents).toBeUndefined();
      expect(after?.backgroundTasks).toHaveLength(2);
      expect(
        after?.backgroundTasks?.find((t) => t.engineTaskId === 'proc_fail123'),
      ).toMatchObject({
        status: 'failed',
        exitCode: 3,
        currentActivity: undefined,
      });
      expect(
        after?.backgroundTasks?.find((t) => t.engineTaskId === 'proc_ok456'),
      ).toMatchObject({
        status: 'completed',
        exitCode: 0,
        currentActivity: undefined,
      });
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
