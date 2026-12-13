import { NotFoundException } from '@nestjs/common';
import {
  Engine,
  EngineSession,
  InMemorySessionStore,
  UNTITLED_SESSION,
  deriveSessionId,
  type EngineCapabilities,
  type EngineEvent,
  type EngineSessionListOptions,
  type EngineSessionOptions,
  type EngineSessionSummary,
} from '@morse/core';
import { firstValueFrom, take, toArray } from 'rxjs';
import { describe, expect, it } from 'vitest';
import type { EnginesService } from '../engines/engines.service.js';
import { SessionsService } from './sessions.service.js';

class FakeSession extends EngineSession {
  public aborted = false;
  public closed = false;

  async prompt(text: string): Promise<void> {
    this.emit({
      type: 'session/update',
      sessionId: this.id,
      payload: { sessionUpdate: 'agent_message_chunk', text: `Echo: ${text}` },
    });
  }

  async abort(): Promise<void> {
    this.aborted = true;
  }

  async close(): Promise<void> {
    this.closed = true;
    this.clearListeners();
  }
}

class FakeEngine extends Engine {
  readonly id = 'fake';
  readonly name = 'Fake';
  readonly transport = 'acp';
  readonly command = 'fake';
  readonly capabilities: EngineCapabilities = {
    streaming: true,
    modes: false,
    models: false,
    resume: true,
    messageEdit: false,
    messageFork: false,
    multiPhase: false,
  };

  listedSessions: EngineSessionSummary[] = [];
  replayOnLoad: EngineEvent[] = [];

  async start(): Promise<void> {}
  async stop(): Promise<void> {}

  async createSession(options: EngineSessionOptions): Promise<EngineSession> {
    return new FakeSession('sess-1', options.cwd, this);
  }

  async loadSession(sessionId: string, cwd: string): Promise<EngineSession> {
    const session = new FakeSession(sessionId, cwd, this);
    session.replayEvents.push(...this.replayOnLoad);
    return session;
  }

  async listSessions(
    _options?: EngineSessionListOptions,
  ): Promise<EngineSessionSummary[]> {
    return this.listedSessions;
  }

  onEvent(_handler: (event: EngineEvent) => void): () => void {
    return () => {};
  }
}

function createFakeEnginesService(engine: FakeEngine): EnginesService {
  return {
    listEngines: async () => [
      {
        id: engine.id,
        name: engine.name,
        transport: engine.transport,
        available: true,
        capabilities: engine.capabilities,
      },
    ],
    getOrStartEngine: async () => engine,
  } as unknown as EnginesService;
}

describe('SessionsService', () => {
  it('creates sessions with derived ids, streams prompt updates, renames, aborts, and deletes', async () => {
    const fakeEngine = new FakeEngine();
    const store = new InMemorySessionStore();
    const service = new SessionsService(
      createFakeEnginesService(fakeEngine),
      store,
    );

    const created = await service.createSession({
      engineId: 'fake',
      cwd: '/tmp/workspace',
    });
    const expectedId = deriveSessionId({
      engine: 'fake',
      sessionId: 'sess-1',
    });
    expect(created.id).toBe(expectedId);
    expect(created.title).toBe(UNTITLED_SESSION);
    expect(await service.listSessions()).toHaveLength(1);

    const streamedPromise = firstValueFrom(
      service.streamEvents(expectedId).pipe(take(9), toArray()),
    );

    const sent = await service.sendPrompt(expectedId, { text: 'Hello' });
    expect(sent.role).toBe('user');
    expect(sent.text).toBe('Hello');

    const events = await streamedPromise;
    expect(events.map((e) => e.type)).toEqual([
      'session/message',
      'session/usage',
      'session/activity',
      'session/activity',
      'session/message',
      'session/update',
      'session/usage',
      'session/activity',
      'turn/done',
    ]);

    const detail = await service.getSession(expectedId);
    expect(detail.title).toBe('Hello');
    expect(detail.messages.map((m) => [m.role, m.text])).toEqual([
      ['user', 'Hello'],
      ['assistant', 'Echo: Hello'],
    ]);

    const renamed = await service.renameSession(expectedId, {
      title: 'Custom Title',
    });
    expect(renamed.title).toBe('Custom Title');
    expect(renamed.titlePinned).toBe(true);

    await service.abortSession(expectedId);
    await service.deleteSession(expectedId);
    await expect(service.getSession(expectedId)).rejects.toThrow(
      NotFoundException,
    );
  });

  it('reconciles past sessions, lists/filters them, and lazily resumes with replay', async () => {
    const fakeEngine = new FakeEngine();
    fakeEngine.listedSessions = [
      {
        sessionId: 'past-1',
        cwd: '/work/alpha',
        title: 'Past Alpha Chat',
        updatedAt: '2026-12-10T12:00:00.000Z',
      },
      {
        sessionId: 'past-2',
        cwd: '/work/beta',
        title: 'Past Beta Chat',
        updatedAt: '2026-12-11T12:00:00.000Z',
      },
    ];
    fakeEngine.replayOnLoad = [
      {
        type: 'session/update',
        sessionId: 'past-1',
        payload: { sessionUpdate: 'user_message_chunk', text: 'Hi past' },
      },
      {
        type: 'session/update',
        sessionId: 'past-1',
        payload: { sessionUpdate: 'agent_thought_chunk', text: 'pondering' },
      },
      {
        type: 'session/update',
        sessionId: 'past-1',
        payload: { sessionUpdate: 'agent_message_chunk', text: 'Hello back' },
      },
    ];

    const store = new InMemorySessionStore();
    const service = new SessionsService(
      createFakeEnginesService(fakeEngine),
      store,
    );

    const reconciled = await service.reconcileAllSessions();
    expect(reconciled.totalSessions).toBe(2);
    expect(reconciled.engines[0]).toMatchObject({
      engineId: 'fake',
      reported: 2,
      upserted: 2,
      removed: 0,
    });

    const all = await service.listSessions();
    expect(all.map((s) => s.title)).toEqual([
      'Past Beta Chat',
      'Past Alpha Chat',
    ]);

    const filtered = await service.listSessions({ q: 'alpha' });
    expect(filtered).toHaveLength(1);
    expect(filtered[0]?.cwd).toBe('/work/alpha');

    const resumed = await service.getSession(filtered[0]!.id);
    expect(resumed.messages).toHaveLength(2);
    expect(resumed.messages[0]).toMatchObject({ role: 'user', text: 'Hi past' });
    expect(resumed.messages[1]).toMatchObject({
      role: 'assistant',
      thinking: 'pondering',
      text: 'Hello back',
    });

    // Shutdown closes hot sessions without deleting persisted records
    await service.onModuleDestroy();
    expect(await store.list()).toHaveLength(2);
  });
});
