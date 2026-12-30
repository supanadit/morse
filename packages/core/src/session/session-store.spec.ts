import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { morseDataDir, morseSessionsDir } from './data-dir.js';
import { deriveSessionId } from './identity.js';
import type { MorseSessionRecord } from './record.js';
import { planReconcile, reconcileSessions } from './reconcile.js';
import {
  FileSessionStore,
  InMemorySessionStore,
  readSessionRecords,
} from './store.js';

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'morse-core-session-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('session identity & data-dir', () => {
  it('derives the exact same FNV-1a id as Morse v1 (~/.morse)', () => {
    // Verified against real ~/.morse/sessions/index.jsonl records from master v0.34.0
    const piId = deriveSessionId({
      engine: 'pi',
      sessionId:
        '/home/supanadit/.pi/agent/sessions/--home-supanadit-Workspaces-Eigen-PHP-jiraya--/2026-10-02T05-35-04-654Z_01a0fb1b-e5ce-713d-a5f4-c41571605d63.jsonl',
    });
    expect(piId).toBe('000uolf08t227l');

    const opencodeId = deriveSessionId({
      engine: 'opencode',
      sessionId: 'ses_e12eea987ffeyP32bMWa9tyt8K',
    });
    expect(opencodeId).toBe('001i8ea1mujqp8');
  });

  it('respects MORSE_HOME override', () => {
    expect(morseDataDir({ MORSE_HOME: '/tmp/custom-morse' })).toBe(
      '/tmp/custom-morse',
    );
    expect(morseSessionsDir({ MORSE_HOME: '/tmp/custom-morse' })).toBe(
      join('/tmp/custom-morse', 'sessions'),
    );
  });
});

describe('FileSessionStore', () => {
  it('reads existing v1 ~/.morse/sessions records and persists updates atomically', async () => {
    const dir = createTempDir();
    const legacyRecord: MorseSessionRecord = {
      version: 2,
      id: '001i8ea1mujqp8',
      title: 'Existing session',
      cwd: '/work/morse',
      engineRef: {
        engine: 'opencode',
        sessionId: 'ses_e12eea987ffeyP32bMWa9tyt8K',
      },
      createdAt: 1794978698879,
      updatedAt: 1794979863678,
      messageCount: 12,
    };

    mkdirSync(join(dir, 'records', '00'), { recursive: true });
    writeFileSync(
      join(dir, 'records', '00', '001i8ea1mujqp8.json'),
      JSON.stringify(legacyRecord),
    );
    writeFileSync(
      join(dir, 'index.jsonl'),
      `${JSON.stringify({ token: '1794979863678:succeeded', record: legacyRecord })}\n`,
    );

    const store = new FileSessionStore(dir);
    expect(await store.list()).toEqual([legacyRecord]);
    expect((await store.tokens()).get('001i8ea1mujqp8')).toBe(
      '1794979863678:succeeded',
    );

    const renamed: MorseSessionRecord = {
      ...legacyRecord,
      title: 'Pinned Name',
      titlePinned: true,
    };
    await store.write(renamed);

    const reloaded = new FileSessionStore(dir);
    expect(await reloaded.read('001i8ea1mujqp8')).toEqual(renamed);
    expect((await reloaded.tokens()).get('001i8ea1mujqp8')).toBe(
      '1794979863678:succeeded',
    );

    await reloaded.remove('001i8ea1mujqp8');
    const afterRemove = new FileSessionStore(dir);
    expect(await afterRemove.list()).toEqual([]);
  });

  it('persists user-deletion tombstones and clears them when the id is written again', async () => {
    const dir = createTempDir();
    const store = new FileSessionStore(dir);
    const id = deriveSessionId({ engine: 'opencode', sessionId: 'ses_gone' });

    await store.markDeleted(id);
    const reloaded = new FileSessionStore(dir);
    expect([...(await reloaded.tombstones())]).toEqual([id]);

    const record: MorseSessionRecord = {
      version: 2,
      id,
      title: 'Resurrected',
      cwd: '/work/a',
      engineRef: { engine: 'opencode', sessionId: 'ses_gone' },
      createdAt: 1000,
      updatedAt: 1000,
      messageCount: 0,
    };
    await reloaded.write(record);
    expect([...(await new FileSessionStore(dir).tombstones())]).toEqual([]);
  });

  it('batches record writes, removals, and tombstones into single file updates', async () => {
    const dir = createTempDir();
    const store = new FileSessionStore(dir);
    const ids = ['ses_a', 'ses_b', 'ses_c'].map((sessionId) =>
      deriveSessionId({ engine: 'opencode', sessionId }),
    );
    const records = ids.map(
      (id, index): MorseSessionRecord => ({
        version: 2,
        id,
        title: `Batch ${index}`,
        cwd: '/work/a',
        engineRef: { engine: 'opencode', sessionId: `ses_${index}` },
        createdAt: 1000 + index,
        updatedAt: 1000 + index,
        messageCount: index,
      }),
    );
    const tokens = new Map(ids.map((id, index) => [id, `${index}:succeeded`]));

    await store.writeMany(records, tokens);
    const indexLines = readFileSync(join(dir, 'index.jsonl'), 'utf8')
      .split('\n')
      .filter(Boolean);
    expect(indexLines).toHaveLength(3);

    const reloaded = new FileSessionStore(dir);
    expect((await reloaded.list()).map((record) => record.id).sort()).toEqual(
      [...ids].sort(),
    );
    expect((await reloaded.tokens()).get(ids[1]!)).toBe('1:succeeded');

    await store.markDeletedMany([ids[0]!, ids[1]!]);
    expect([...(await store.tombstones())].sort()).toEqual(
      [ids[0]!, ids[1]!].sort(),
    );

    await store.writeMany([{ ...records[0]!, title: 'Resurrected' }]);
    expect([...(await new FileSessionStore(dir).tombstones())]).toEqual([
      ids[1]!,
    ]);

    await store.removeMany([ids[0]!, ids[1]!]);
    expect((await store.list()).map((record) => record.id)).toEqual([ids[2]]);
    expect(
      readFileSync(join(dir, 'index.jsonl'), 'utf8').split('\n').filter(Boolean),
    ).toHaveLength(1);

    await store.removeMany([]);
    expect((await store.list()).map((record) => record.id)).toEqual([ids[2]]);
  });

  it('projects store records without cloning and falls back to list()', async () => {
    const dir = createTempDir();
    const store = new FileSessionStore(dir);
    const record: MorseSessionRecord = {
      version: 2,
      id: deriveSessionId({ engine: 'opencode', sessionId: 'ses_peek' }),
      title: 'Peeked',
      cwd: '/work/a',
      engineRef: { engine: 'opencode', sessionId: 'ses_peek' },
      createdAt: 1000,
      updatedAt: 1000,
      messageCount: 0,
    };
    await store.write(record);

    const first = await readSessionRecords(store);
    const second = await readSessionRecords(store);
    expect(first[0]).toEqual(record);
    // Clone-free: the same stored object is handed out again.
    expect(second[0]).toBe(first[0]);

    const legacy = { list: async () => [record] };
    expect(await readSessionRecords(legacy)).toEqual([record]);
  });

  it('keeps tombstones when a batch write fails before any record is stored', async () => {
    const dir = createTempDir();
    const store = new FileSessionStore(dir);
    const ids = ['ses_keep_1', 'ses_keep_2'].map((sessionId) =>
      deriveSessionId({ engine: 'opencode', sessionId }),
    );
    await store.markDeletedMany(ids);

    writeFileSync(join(dir, 'records'), 'not-a-directory');
    await expect(
      store.writeMany(
        ids.map(
          (id, index): MorseSessionRecord => ({
            version: 2,
            id,
            title: `Failed ${index}`,
            cwd: '/work/a',
            engineRef: { engine: 'opencode', sessionId: `ses_${index}` },
            createdAt: 1000,
            updatedAt: 1000,
            messageCount: 0,
          }),
        ),
      ),
    ).rejects.toThrow();

    const reloaded = new FileSessionStore(dir);
    expect([...(await reloaded.tombstones())].sort()).toEqual([...ids].sort());
    expect(await reloaded.list()).toEqual([]);
  });

  it('hands out tombstone and continuation snapshots that later writes do not mutate', async () => {
    const dir = createTempDir();
    const store = new FileSessionStore(dir);
    const id = deriveSessionId({ engine: 'opencode', sessionId: 'ses_resurrect' });
    await store.markDeleted(id);

    const tombstones = await store.tombstones();
    await store.write({
      version: 2,
      id,
      title: 'Resurrected',
      cwd: '/work/a',
      engineRef: { engine: 'opencode', sessionId: 'ses_resurrect' },
      createdAt: 1000,
      updatedAt: 1000,
      messageCount: 0,
    });
    expect(tombstones.has(id)).toBe(true);
    expect((await store.tombstones()).has(id)).toBe(false);

    const continuations = await store.continuations();
    await store.markContinuation('derived-child', id);
    expect(continuations.has('derived-child')).toBe(false);
    expect((await store.continuations()).get('derived-child')).toBe(id);
  });

  it('rejects empty record ids and propagates write failures without mutating memory', async () => {
    const dir = createTempDir();
    const store = new FileSessionStore(dir);
    await expect(
      store.write({
        version: 2,
        id: '',
        title: 'Invalid',
        cwd: '/work/a',
        engineRef: { engine: 'opencode', sessionId: 'ses_bad' },
        createdAt: 1000,
        updatedAt: 1000,
        messageCount: 0,
      }),
    ).rejects.toThrow('id');

    // Block shard directory creation with a regular file (reliable across OSes).
    writeFileSync(join(dir, 'records'), 'not-a-directory');
    const id = deriveSessionId({ engine: 'opencode', sessionId: 'ses_fail' });
    await expect(
      store.write({
        version: 2,
        id,
        title: 'Should fail',
        cwd: '/work/a',
        engineRef: { engine: 'opencode', sessionId: 'ses_fail' },
        createdAt: 1000,
        updatedAt: 1000,
        messageCount: 0,
      }),
    ).rejects.toThrow();

    expect(await store.read(id)).toBeUndefined();
    expect(await store.list()).toEqual([]);
  });

  it('propagates tombstone, continuation, and remove failures without mutating memory', async () => {
    const dir = createTempDir();
    const store = new FileSessionStore(dir);
    const id = deriveSessionId({ engine: 'opencode', sessionId: 'ses_persist' });
    const record: MorseSessionRecord = {
      version: 2,
      id,
      title: 'Persisted',
      cwd: '/work/a',
      engineRef: { engine: 'opencode', sessionId: 'ses_persist' },
      createdAt: 1000,
      updatedAt: 1000,
      messageCount: 0,
    };
    await store.write(record);

    // Replace metadata files with directories so atomic rename fails reliably on Windows & POSIX.
    rmSync(join(dir, 'deleted.json'), { recursive: true, force: true });
    mkdirSync(join(dir, 'deleted.json'));
    await expect(store.markDeleted(id)).rejects.toThrow();
    expect([...(await store.tombstones())]).toEqual([]);

    mkdirSync(join(dir, 'continuations.json'));
    await expect(store.markContinuation('child-id', id)).rejects.toThrow();
    expect((await store.continuations()).size).toBe(0);

    rmSync(join(dir, 'index.jsonl'), { force: true });
    mkdirSync(join(dir, 'index.jsonl'));
    await expect(store.remove(id)).rejects.toThrow();
    expect(await store.read(id)).toEqual(record);
  });

  it('skips corrupt record files and torn index lines on load', async () => {
    const dir = createTempDir();
    const valid: MorseSessionRecord = {
      version: 2,
      id: 'abcd1234',
      title: 'Valid',
      cwd: '/work/a',
      engineRef: { engine: 'opencode', sessionId: 'ses_ok' },
      createdAt: 1000,
      updatedAt: 1000,
      messageCount: 1,
    };
    mkdirSync(join(dir, 'records', 'ab'), { recursive: true });
    writeFileSync(join(dir, 'records', 'ab', 'abcd1234.json'), JSON.stringify(valid));
    writeFileSync(join(dir, 'records', 'ab', 'abcorrupt.json'), '{not-json');
    writeFileSync(
      join(dir, 'index.jsonl'),
      `${JSON.stringify({ token: 'tok-1', record: valid })}\n{"torn":\n`,
    );

    const diagnostics: string[] = [];
    const store = new FileSessionStore(dir, {
      onError: (context) => diagnostics.push(context),
    });
    expect(await store.list()).toEqual([valid]);
    expect((await store.tokens()).get('abcd1234')).toBe('tok-1');
    expect(diagnostics).toContain('readRecordFile:ab/abcorrupt.json');
    expect(diagnostics).toContain('readIndexLine');

    // Force appendIndex failure without failing authoritative record write.
    rmSync(join(dir, 'index.jsonl'), { force: true });
    mkdirSync(join(dir, 'index.jsonl'));
    await store.write({ ...valid, title: 'Updated' });
    expect(diagnostics).toContain('appendIndex');
    expect((await store.read('abcd1234'))?.title).toBe('Updated');
  });

  it('isolates stored segments and handoff objects from caller mutations', async () => {
    const dir = createTempDir();
    const stores = [new InMemorySessionStore(), new FileSessionStore(dir)];

    for (const store of stores) {
      const input: MorseSessionRecord = {
        version: 2,
        id: 'segtest1',
        title: 'Chain',
        cwd: '/work/a',
        engineRef: { engine: 'codex', sessionId: 'x-2' },
        segments: [
          {
            engine: 'claude',
            sessionId: 'c-1',
            startedAt: 1000,
            endedAt: 2000,
            handoff: {
              summary: 'Original summary',
              tier: 'handoff-prompt',
              estimatedTokens: 10,
              createdAt: 2000,
            },
          },
          {
            engine: 'codex',
            sessionId: 'x-2',
            startedAt: 2000,
          },
        ],
        createdAt: 1000,
        updatedAt: 2000,
        messageCount: 3,
      };

      await store.write(input);
      input.segments![0]!.handoff!.summary = 'Mutated after write';
      input.segments!.push({ engine: 'pi', sessionId: 'p-3', startedAt: 3000 });

      const readBack = await store.read('segtest1');
      expect(readBack?.segments).toHaveLength(2);
      expect(readBack?.segments?.[0]?.handoff?.summary).toBe('Original summary');

      readBack!.segments![0]!.handoff!.summary = 'Mutated after read';
      expect((await store.read('segtest1'))?.segments?.[0]?.handoff?.summary).toBe(
        'Original summary',
      );
    }
  });
});

describe('reconcileSessions', () => {
  it('matches pi-acp UUID sessions to legacy Pi .jsonl records without duplicating', async () => {
    const store = new InMemorySessionStore();
    const legacyPiPath =
      '/home/supanadit/.pi/agent/sessions/--proj--/2026-10-02T05-35-04-654Z_01a0fb1b-e5ce-713d-a5f4-c41571605d63.jsonl';
    const legacyPiRecord: MorseSessionRecord = {
      version: 2,
      id: deriveSessionId({ engine: 'pi', sessionId: legacyPiPath }),
      title: 'My Pinned Pi Session',
      titlePinned: true,
      cwd: '/work/proj',
      engineRef: {
        engine: 'pi',
        sessionId: legacyPiPath,
        file: legacyPiPath,
      },
      createdAt: 1_700_000_000_000,
      updatedAt: 1_700_000_000_000,
      messageCount: 42,
      subagent: false,
    };
    await store.write(legacyPiRecord, '1700000000000:42');

    const result = await reconcileSessions({
      engineId: 'pi',
      store,
      identityNormalizers: {
        pi: (raw) =>
          /_([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i.exec(
            raw,
          )?.[1],
      },
      scan: async () => [
        {
          sessionId: '01a0fb1b-e5ce-713d-a5f4-c41571605d63',
          cwd: '/work/proj',
          title: 'Engine Reported Title',
          updatedAt: '2026-12-10T10:00:00.000Z',
        },
        {
          sessionId: '01a23653-e38b-77a1-948c-a11cd8a3eecc',
          cwd: '/work/morse',
          title: 'Brand New ACP Pi Session',
          updatedAt: '2026-12-11T10:00:00.000Z',
        },
      ],
    });

    expect(result.reported).toBe(2);
    const all = await store.list();
    expect(all).toHaveLength(2);

    const matched = await store.read(legacyPiRecord.id);
    expect(matched?.title).toBe('My Pinned Pi Session');
    expect(matched?.titlePinned).toBe(true);
    expect(matched?.engineRef.sessionId).toBe(legacyPiPath);
    expect(matched?.engineRef.file).toBe(legacyPiPath);
    expect(matched?.messageCount).toBe(42);
  });

  it('preserves older records by default (non-destructive reconcile) and respects running set when pruning', () => {
    const existing: MorseSessionRecord[] = [
      {
        version: 2,
        id: deriveSessionId({ engine: 'opencode', sessionId: 'ses_keep' }),
        title: 'Kept',
        cwd: '/work/a',
        engineRef: { engine: 'opencode', sessionId: 'ses_keep' },
        createdAt: 1000,
        updatedAt: 1000,
        messageCount: 2,
      },
      {
        version: 2,
        id: deriveSessionId({ engine: 'opencode', sessionId: 'ses_old' }),
        title: 'Old',
        cwd: '/work/a',
        engineRef: { engine: 'opencode', sessionId: 'ses_old' },
        createdAt: 500,
        updatedAt: 500,
        messageCount: 5,
      },
    ];

    const nonPruning = planReconcile(
      'opencode',
      [{ sessionId: 'ses_keep', cwd: '/work/a', title: 'Kept' }],
      existing,
      new Map(),
    );
    expect(nonPruning.removals).toEqual([]);

    const pruningWithRunning = planReconcile(
      'opencode',
      [{ sessionId: 'ses_keep', cwd: '/work/a', title: 'Kept' }],
      existing,
      new Map(),
      {
        pruneMissing: true,
        running: new Set([existing[1].id]),
      },
    );
    expect(pruningWithRunning.removals).toEqual([]);

    const pruning = planReconcile(
      'opencode',
      [{ sessionId: 'ses_keep', cwd: '/work/a', title: 'Kept' }],
      existing,
      new Map(),
      { pruneMissing: true },
    );
    expect(pruning.removals).toEqual([existing[1].id]);
  });

  it('populates subagent parentId and origin on new and existing records during reconcile', () => {
    const parentId = deriveSessionId({ engine: 'opencode', sessionId: 'ses_parent' });
    const childId = deriveSessionId({ engine: 'opencode', sessionId: 'ses_child' });
    const existing: MorseSessionRecord[] = [
      {
        version: 2,
        id: childId,
        title: 'Subagent 1',
        cwd: '/work/a',
        engineRef: { engine: 'opencode', sessionId: 'ses_child' },
        createdAt: 1000,
        updatedAt: 1000,
        messageCount: 0,
      },
    ];
    const staleTokens = new Map([[childId, '1000:Subagent 1:/work/a']]);

    const plan = planReconcile(
      'opencode',
      [
        {
          sessionId: 'ses_child',
          cwd: '/work/a',
          title: 'Subagent 1',
          updatedAt: new Date(1000).toISOString(),
          parentSessionId: 'ses_parent',
          subagent: true,
          origin: 'subagent',
        },
      ],
      existing,
      staleTokens,
    );

    expect(plan.upserts).toHaveLength(1);
    expect(plan.upserts[0]).toMatchObject({
      id: childId,
      parentId,
      subagent: true,
      origin: 'subagent',
    });
  });

  it('skips engine reports for sessions the user explicitly deleted', async () => {
    const store = new InMemorySessionStore();
    const deletedId = deriveSessionId({
      engine: 'opencode',
      sessionId: 'ses_deleted',
    });
    const keptId = deriveSessionId({
      engine: 'opencode',
      sessionId: 'ses_kept',
    });
    await store.markDeleted(deletedId);

    const result = await reconcileSessions({
      engineId: 'opencode',
      store,
      tombstones: await store.tombstones(),
      scan: async () => [
        {
          sessionId: 'ses_deleted',
          cwd: '/work/a',
          title: 'Deleted',
          updatedAt: '2026-12-10T10:00:00.000Z',
        },
        {
          sessionId: 'ses_kept',
          cwd: '/work/a',
          title: 'Kept',
          updatedAt: '2026-12-10T10:00:00.000Z',
        },
      ],
    });

    expect(result.reported).toBe(2);
    expect(result.upserts.map((record) => record.id)).toEqual([keptId]);
    expect((await store.list()).map((record) => record.id)).toEqual([keptId]);
  });

  it('does not duplicate archived or active segments of a multi-engine session during reconcile', () => {
    const rootId = deriveSessionId({ engine: 'claude', sessionId: 'c-1' });
    const existing: MorseSessionRecord[] = [
      {
        version: 2,
        id: rootId,
        title: 'Multi-engine task',
        cwd: '/work/proj',
        engineRef: { engine: 'codex', sessionId: 'x-2' },
        segments: [
          {
            engine: 'claude',
            sessionId: 'c-1',
            startedAt: 1000,
            endedAt: 2000,
            messageCount: 4,
            handoff: {
              summary: 'Summary from claude',
              tier: 'handoff-prompt',
              estimatedTokens: 12,
              createdAt: 2000,
            },
          },
          {
            engine: 'codex',
            sessionId: 'x-2',
            startedAt: 2000,
            messageCount: 2,
          },
        ],
        createdAt: 1000,
        updatedAt: 2000,
        messageCount: 7,
      },
    ];

    // Scanning the old engine (claude) reports c-1: must NOT duplicate or overwrite.
    const claudePlan = planReconcile(
      'claude',
      [
        {
          sessionId: 'c-1',
          cwd: '/work/proj',
          title: 'Old Claude Title',
          updatedAt: new Date(1500).toISOString(),
        },
      ],
      existing,
      new Map(),
    );
    expect(claudePlan.upserts).toEqual([]);
    expect(claudePlan.removals).toEqual([]);

    // Scanning the active engine (codex) reports x-2: must update rootId in place,
    // keeping segments intact and never creating a separate codex record.
    const codexPlan = planReconcile(
      'codex',
      [
        {
          sessionId: 'x-2',
          cwd: '/work/proj',
          title: 'Multi-engine task',
          updatedAt: new Date(3000).toISOString(),
        },
      ],
      existing,
      new Map(),
    );
    expect(codexPlan.upserts).toHaveLength(1);
    expect(codexPlan.upserts[0]!.id).toBe(rootId);
    expect(codexPlan.upserts[0]!.engineRef).toEqual({
      engine: 'codex',
      sessionId: 'x-2',
    });
    expect(codexPlan.upserts[0]!.segments).toHaveLength(2);
  });

  it('persists continuations.json like tombstones, suppresses leaked handoff sessions, and preserves original parent title', async () => {
    const dir = createTempDir();
    const store = new FileSessionStore(dir);
    const parentId = deriveSessionId({ engine: 'pi', sessionId: 'pi-root' });
    const contId = deriveSessionId({ engine: 'agy', sessionId: 'agy-cont-1' });
    const leakedId = deriveSessionId({ engine: 'agy', sessionId: 'agy-leaked' });

    await store.markContinuation(contId, parentId);
    const reloaded = new FileSessionStore(dir);
    expect((await reloaded.continuations()).get(contId)).toBe(parentId);

    const parentRecord: MorseSessionRecord = {
      version: 2,
      id: parentId,
      title: 'Apa project ini ?',
      cwd: '/work/phpv',
      engineRef: { engine: 'agy', sessionId: 'agy-cont-1' },
      segments: [
        { engine: 'pi', sessionId: 'pi-root', startedAt: 1000, endedAt: 2000 },
        { engine: 'agy', sessionId: 'agy-cont-1', startedAt: 2000 },
      ],
      createdAt: 1000,
      updatedAt: 2000,
      messageCount: 4,
    };
    const leakedRecord: MorseSessionRecord = {
      version: 2,
      id: leakedId,
      title: '<!-- morse:handoff-context:start --> summary',
      cwd: '/work/phpv',
      engineRef: { engine: 'agy', sessionId: 'agy-leaked' },
      createdAt: 1500,
      updatedAt: 1500,
      messageCount: 2,
    };

    const plan = planReconcile(
      'agy',
      [
        {
          sessionId: 'agy-cont-1',
          cwd: '/work/phpv',
          title: '<!-- morse:handoff-context:start --> The following handoff...',
          updatedAt: new Date(3000).toISOString(),
        },
        {
          sessionId: 'agy-unknown-handoff',
          cwd: '/work/phpv',
          title: '<!-- morse:handoff-context:start --> Unregistered handoff',
          updatedAt: new Date(3000).toISOString(),
        },
      ],
      [parentRecord, leakedRecord],
      new Map(),
      { continuations: await reloaded.continuations() },
    );

    // Parent record updates timestamp ONLY — original title is preserved (never overwritten by handoff marker).
    expect(plan.upserts).toHaveLength(1);
    expect(plan.upserts[0]!.id).toBe(parentId);
    expect(plan.upserts[0]!.title).toBe('Apa project ini ?');

    // Previously leaked standalone handoff record is automatically scheduled for removal!
    expect(plan.removals).toEqual([leakedId]);

    // Even when a sibling process does not have parentRecord in memory yet,
    // continuations.json prevents creating a standalone duplicate!
    const staleProcessPlan = planReconcile(
      'agy',
      [
        {
          sessionId: 'agy-cont-1',
          cwd: '/work/phpv',
          title: 'Any normal title',
          updatedAt: new Date(3000).toISOString(),
        },
      ],
      [],
      new Map(),
      { continuations: await reloaded.continuations() },
    );
    expect(staleProcessPlan.upserts).toEqual([]);
  });

  it('supports custom per-engine identity normalizers without hardcoding engine ids in core', () => {
    const legacyId = deriveSessionId({
      engine: 'custom-cli',
      sessionId: 'legacy:/tmp/session-abc123.log',
    });
    const existing: MorseSessionRecord[] = [
      {
        version: 2,
        id: legacyId,
        title: 'Custom Pinned',
        titlePinned: true,
        cwd: '/work/proj',
        engineRef: {
          engine: 'custom-cli',
          sessionId: 'legacy:/tmp/session-abc123.log',
        },
        createdAt: 1000,
        updatedAt: 1000,
        messageCount: 5,
      },
    ];

    const plan = planReconcile(
      'custom-cli',
      [
        {
          sessionId: 'abc123',
          cwd: '/work/proj',
          title: 'Reported Title',
          updatedAt: new Date(2000).toISOString(),
        },
      ],
      existing,
      new Map(),
      {
        identityNormalizers: {
          'custom-cli': (raw) =>
            raw.match(/session-([^.]+)\.log$/)?.[1] ?? undefined,
        },
      },
    );

    expect(plan.upserts).toHaveLength(1);
    expect(plan.upserts[0]!.id).toBe(legacyId);
    expect(plan.upserts[0]!.title).toBe('Custom Pinned');
    expect(plan.upserts[0]!.engineRef.sessionId).toBe(
      'legacy:/tmp/session-abc123.log',
    );
  });

  it('deduplicates stored alias records sharing a normalized identity (e.g. OpenClaw bare UUID vs agent:main:acp-bridge:<uuid>)', () => {
    const bareId = '5f4860ef-be86-417a-8cbe-3a2c1c11be23';
    const bridgeKey = `agent:main:acp-bridge:${bareId}`;
    const canonicalRecord: MorseSessionRecord = {
      version: 2,
      id: deriveSessionId({ engine: 'openclaw', sessionId: bareId }),
      title: 'Research the difference between Hermes and OpenClaw',
      cwd: '/home/dev',
      engineRef: { engine: 'openclaw', sessionId: bareId },
      createdAt: 1000,
      updatedAt: 2000,
      messageCount: 6,
    };
    const duplicateRecord: MorseSessionRecord = {
      version: 2,
      id: deriveSessionId({ engine: 'openclaw', sessionId: bridgeKey }),
      title: bridgeKey,
      cwd: '/home/dev',
      engineRef: { engine: 'openclaw', sessionId: bridgeKey },
      createdAt: 2000,
      updatedAt: 2500,
      messageCount: 0,
    };

    const plan = planReconcile(
      'openclaw',
      [
        {
          sessionId: bareId,
          cwd: '/home/dev',
          updatedAt: new Date(3000).toISOString(),
        },
      ],
      // Put duplicate first to verify order-independence
      [duplicateRecord, canonicalRecord],
      new Map(),
      {
        identityNormalizers: {
          openclaw: (raw) =>
            /^(?:agent:[^:\s]+:)?acp-bridge:(.+)$/i.exec(raw)?.[1] ?? raw,
        },
      },
    );

    expect(plan.removals).toEqual([duplicateRecord.id]);
    expect(plan.upserts).toHaveLength(1);
    expect(plan.upserts[0]!.id).toBe(canonicalRecord.id);
    expect(plan.upserts[0]!.title).toBe(
      'Research the difference between Hermes and OpenClaw',
    );
    expect(plan.upserts[0]!.engineRef.sessionId).toBe(bareId);
  });
});
