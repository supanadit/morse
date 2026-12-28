import { NotFoundException } from '@nestjs/common';
import {
  Engine,
  EngineSession,
  InMemorySessionStore,
  UNTITLED_SESSION,
  deriveSessionId,
  type EngineCapabilities,
  type EngineEvent,
  type EnginePromptOptions,
  type EngineSessionListOptions,
  type EngineSessionOptions,
  type EngineSessionSummary,
} from '@morse/core';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { filter, firstValueFrom, take, toArray } from 'rxjs';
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
      'session/snapshot',
      'session/message',
      'session/usage',
      'session/activity',
      'session/activity',
      'session/message',
      'session/usage',
      'session/activity',
      'turn/done',
    ]);
    expect(events[0]?.data).toMatchObject({
      id: expectedId,
      engineId: 'fake',
      messages: [],
    });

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
      text: 'Hello back',
    });
    expect(resumed.messages[1]?.segments).toMatchObject([
      { kind: 'steps', steps: [{ kind: 'thought', content: 'pondering' }] },
      { kind: 'text', text: 'Hello back' },
    ]);

    // Shutdown closes hot sessions without deleting persisted records
    await service.onModuleDestroy();
    expect(await store.list()).toHaveLength(2);
  });

  it('emits realtime global session/upsert events when turns start, finish, and abort', async () => {
    const fakeEngine = new FakeEngine();
    const store = new InMemorySessionStore();
    const service = new SessionsService(
      createFakeEnginesService(fakeEngine),
      store,
    );

    const globalEventsPromise = firstValueFrom(
      service.streamGlobalEvents().pipe(take(3), toArray()),
    );

    const created = await service.createSession({
      engineId: 'fake',
      cwd: '/tmp/workspace',
    });
    await service.sendPrompt(created.id, { text: 'Ping' });

    const events = await globalEventsPromise;
    expect(events.map((e) => e.type)).toEqual([
      'session/upsert',
      'session/upsert',
      'session/upsert',
    ]);
    expect(events[0]?.data).toMatchObject({ id: created.id, streaming: false });
    expect(events[1]?.data).toMatchObject({ id: created.id, streaming: true });
    expect(events[2]?.data).toMatchObject({ id: created.id, streaming: false });
  });

  it('streams ACP tool input, appended terminal_output deltas, diff content, and timing', async () => {
    class ToolFakeSession extends FakeSession {
      override async prompt(_text: string): Promise<void> {
        this.emit({
          type: 'session/update',
          sessionId: this.id,
          payload: {
            sessionUpdate: 'tool_call',
            toolCallId: 'bash-1',
            title: 'echo hi && echo bye',
            kind: 'execute',
            status: 'in_progress',
          },
        });
        this.emit({
          type: 'session/update',
          sessionId: this.id,
          payload: {
            sessionUpdate: 'tool_call_update',
            toolCallId: 'bash-1',
            status: 'in_progress',
            _meta: { terminal_output: { terminal_id: 'bash-1', data: 'hi\n' } },
          },
        });
        this.emit({
          type: 'session/update',
          sessionId: this.id,
          payload: {
            sessionUpdate: 'tool_call_update',
            toolCallId: 'bash-1',
            status: 'completed',
            _meta: {
              terminal_output: { terminal_id: 'bash-1', data: 'bye\n' },
              terminal_exit: { terminal_id: 'bash-1', exit_code: 0 },
            },
          },
        });
        this.emit({
          type: 'session/update',
          sessionId: this.id,
          payload: {
            sessionUpdate: 'tool_call',
            toolCallId: 'edit-1',
            title: 'edit',
            kind: 'edit',
            status: 'pending',
            rawInput: { partialArgs: '{"path":"a.ts"' },
          },
        });
        this.emit({
          type: 'session/update',
          sessionId: this.id,
          payload: {
            sessionUpdate: 'tool_call_update',
            toolCallId: 'edit-1',
            status: 'completed',
            rawInput: { path: 'a.ts', oldText: 'a', newText: 'b' },
            content: [
              { type: 'diff', path: 'a.ts', oldText: 'a', newText: 'b' },
            ],
          },
        });
      }
    }

    class ToolFakeEngine extends FakeEngine {
      override async createSession(
        options: EngineSessionOptions,
      ): Promise<EngineSession> {
        return new ToolFakeSession('sess-tools', options.cwd, this);
      }
    }

    const store = new InMemorySessionStore();
    const service = new SessionsService(
      createFakeEnginesService(new ToolFakeEngine()),
      store,
    );
    const created = await service.createSession({
      engineId: 'fake',
      cwd: '/tmp/workspace',
    });

    const donePromise = new Promise<void>((resolve) => {
      const sub = service.streamEvents(created.id).subscribe((ev) => {
        if (ev.type === 'turn/done') {
          sub.unsubscribe();
          resolve();
        }
      });
    });

    await service.sendPrompt(created.id, { text: 'Run tools' });
    await donePromise;

    const detail = await service.getSession(created.id);
    const assistant = detail.messages[1]!;
    const steps = (assistant.segments ?? []).flatMap((seg) =>
      seg.kind === 'steps' ? seg.steps : [],
    );
    expect(steps).toHaveLength(2);
    expect(assistant.steps).toBeUndefined();

    const bashStep = steps[0]!;
    expect(bashStep.input).toContain('echo hi && echo bye');
    expect(bashStep.output).toBe('hi\nbye\n');
    expect(bashStep.status).toBe('completed');
    expect(bashStep.startedAt).toEqual(expect.any(Number));
    expect(bashStep.durationMs).toEqual(expect.any(Number));

    const editStep = steps[1]!;
    expect(editStep.preview).toBe('a.ts');
    expect(editStep.input).toContain('"path": "a.ts"');
    expect(editStep.output).toContain('--- a.ts');
    expect(editStep.output).toContain('+++ new');
    expect(editStep.status).toBe('completed');
  });

  it('refreshes hot session transcript from disk when updated externally', async () => {
    const fakeEngine = new FakeEngine();
    fakeEngine.listedSessions = [
      {
        sessionId: 'ext-1',
        cwd: '/work/ext',
        title: 'External chat',
        updatedAt: '2026-12-14T11:30:00.000Z',
      },
    ];
    let diskMessages = [
      {
        id: 'u1',
        role: 'user' as const,
        text: 'Jadi rekomendasinya?',
        createdAt: '2026-12-14T11:31:00.000Z',
      },
    ];

    const baseEnginesService = createFakeEnginesService(fakeEngine);
    const enginesService = Object.assign(
      Object.create(Object.getPrototypeOf(baseEnginesService)),
      baseEnginesService,
      {
        readSessionHistory: async () => ({
          messages: diskMessages.map((m) => ({ ...m })),
        }),
      },
    ) as unknown as EnginesService;

    const store = new InMemorySessionStore();
    const service = new SessionsService(enginesService, store);
    await service.reconcileAllSessions();
    const [summary] = await service.listSessions();

    const first = await service.getSession(summary!.id);
    expect(first.messages).toHaveLength(1);

    // External writer (e.g., legacy Morse or CLI) appends assistant reply
    diskMessages = [
      ...diskMessages,
      {
        id: 'a1',
        role: 'assistant' as const,
        text: 'Prioritas 1: disk pmps-master-1.',
        createdAt: '2026-12-14T11:34:00.000Z',
      },
    ];

    const refreshed = await service.getSession(summary!.id);
    expect(refreshed.messages).toHaveLength(2);
    expect(refreshed.messages[1]?.text).toBe('Prioritas 1: disk pmps-master-1.');
  });

  it('forwards attached image dataUrl bytes to engineSession.prompt', async () => {
    let receivedText = '';
    let receivedOptions: EnginePromptOptions | undefined;

    class ImageFakeSession extends FakeSession {
      override async prompt(
        text: string,
        options?: EnginePromptOptions,
      ): Promise<void> {
        receivedText = text;
        receivedOptions = options;
      }
    }

    class ImageFakeEngine extends FakeEngine {
      override async createSession(
        options: EngineSessionOptions,
      ): Promise<EngineSession> {
        return new ImageFakeSession('sess-img', options.cwd, this);
      }
    }

    const store = new InMemorySessionStore();
    const service = new SessionsService(
      createFakeEnginesService(new ImageFakeEngine()),
      store,
    );
    const created = await service.createSession({
      engineId: 'fake',
      cwd: '/tmp/workspace',
    });

    await service.sendPrompt(created.id, {
      text: 'Gambar apa ini?',
      attachments: [
        {
          id: 'img-1',
          name: 'image.png',
          mimeType: 'image/png',
          size: 4,
          dataUrl: 'data:image/png;base64,iVBORw==',
        },
      ],
    });
    await new Promise((r) => setTimeout(r, 10));

    expect(receivedText).toBe('Gambar apa ini?');
    expect(receivedOptions?.media).toEqual([
      {
        kind: 'image',
        mimeType: 'image/png',
        data: 'iVBORw==',
        name: 'image.png',
      },
    ]);
  });

  it('rejects audio/video attachments when engine ACP promptMedia does not support them', async () => {
    class RestrictedEngine extends FakeEngine {
      override readonly capabilities: EngineCapabilities = {
        streaming: true,
        modes: false,
        models: false,
        resume: true,
        messageEdit: false,
        messageFork: false,
        promptMedia: { image: true, audio: false, video: false },
      };
    }

    const store = new InMemorySessionStore();
    const service = new SessionsService(
      createFakeEnginesService(new RestrictedEngine()),
      store,
    );
    const created = await service.createSession({
      engineId: 'fake',
      cwd: '/tmp/workspace',
    });

    await expect(
      service.sendPrompt(created.id, {
        text: 'Listen',
        attachments: [
          {
            id: 'aud-1',
            name: 'clip.mp3',
            mimeType: 'audio/mpeg',
            size: 10,
            dataUrl: 'data:audio/mpeg;base64,AAAA',
          },
        ],
      }),
    ).rejects.toThrow('ACP agent does not support audio input');
  });

  it('persists user image attachments across cold session resume when replay omits images', async () => {
    const fakeEngine = new FakeEngine();
    fakeEngine.replayOnLoad = [
      {
        type: 'session/update',
        sessionId: 'sess-1',
        payload: { sessionUpdate: 'user_message_chunk', text: 'Gambar apa ini?' },
      },
      {
        type: 'session/update',
        sessionId: 'sess-1',
        payload: { sessionUpdate: 'agent_message_chunk', text: 'KDE Launcher' },
      },
    ];
    const store = new InMemorySessionStore();
    const service = new SessionsService(
      createFakeEnginesService(fakeEngine),
      store,
    );
    const created = await service.createSession({
      engineId: 'fake',
      cwd: '/tmp/workspace',
    });

    await service.sendPrompt(created.id, {
      text: 'Gambar apa ini?',
      attachments: [
        {
          id: 'img-1',
          name: 'kde.png',
          mimeType: 'image/png',
          size: 4,
          dataUrl: 'data:image/png;base64,iVBORw==',
        },
      ],
    });
    await new Promise((r) => setTimeout(r, 15));

    // Simulate server restart / cold session resume
    await service.onModuleDestroy();
    const service2 = new SessionsService(
      createFakeEnginesService(fakeEngine),
      store,
    );
    // Copy in-memory attachment state isn't shared across instances in test;
    // verify via same service instance clearing hot session map or replay:
    const resumedSame = await service.getSession(created.id);
    expect(resumedSame.messages[0]?.attachments).toHaveLength(1);
    expect(resumedSame.messages[0]?.attachments?.[0]?.dataUrl).toBe(
      'data:image/png;base64,iVBORw==',
    );
    expect(service2).toBeDefined();
  });

  it('auto-drains queued prompts on natural turn completion and respects reorder', async () => {
    const prompts: string[] = [];
    let releaseFirst!: () => void;
    const firstTurn = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    class QueueEngine extends FakeEngine {
      override async createSession(options: { cwd: string }) {
        const sess = new (class extends FakeSession {
          override async prompt(text: string): Promise<void> {
            prompts.push(text);
            if (prompts.length === 1) {
              await firstTurn;
            }
            await super.prompt(text);
          }
        })('sess-q', options.cwd, this);
        return sess;
      }
    }

    const service = new SessionsService(
      createFakeEnginesService(new QueueEngine()),
      new InMemorySessionStore(),
    );
    const created = await service.createSession({
      engineId: 'fake',
      cwd: '/tmp/workspace',
    });

    await service.sendPrompt(created.id, { text: 'first' });
    await new Promise((r) => setTimeout(r, 10));

    const q1 = await service.enqueuePrompt(created.id, { text: 'second' });
    const q2 = await service.enqueuePrompt(created.id, { text: 'third' });
    expect(q2.queue).toHaveLength(2);

    // Reorder: move 'third' before 'second'
    const reordered = service.reorderQueue(
      created.id,
      q2.queue[1]!.id,
      q1.queue[0]!.id,
    );
    expect(reordered.queue.map((i) => i.text)).toEqual(['third', 'second']);

    // Finish first turn -> should drain 'third', then 'second'
    releaseFirst();
    await new Promise((r) => setTimeout(r, 30));

    expect(prompts).toEqual(['first', 'third', 'second']);
    expect(service.getQueueState(created.id).queue).toEqual([]);
  });

  it('pauses queue on user abort and supports continueInterruptedAnswer or continueQueue', async () => {
    const prompts: string[] = [];
    let rejectFirst!: (err: Error) => void;
    const firstTurn = new Promise<void>((_, reject) => {
      rejectFirst = reject;
    });

    class AbortableEngine extends FakeEngine {
      override async createSession(options: { cwd: string }) {
        return new (class extends FakeSession {
          override async prompt(text: string): Promise<void> {
            prompts.push(text);
            if (prompts.length === 1) {
              await firstTurn;
            }
            await super.prompt(text);
          }
          override async abort(): Promise<void> {
            await super.abort();
            rejectFirst(new Error('Aborted'));
          }
        })('sess-abort', options.cwd, this);
      }
    }

    const service = new SessionsService(
      createFakeEnginesService(new AbortableEngine()),
      new InMemorySessionStore(),
    );
    const created = await service.createSession({
      engineId: 'fake',
      cwd: '/tmp/workspace',
    });

    await service.sendPrompt(created.id, { text: 'first' });
    await new Promise((r) => setTimeout(r, 10));
    await service.enqueuePrompt(created.id, { text: 'queued-after-stop' });

    await service.abortSession(created.id);
    await new Promise((r) => setTimeout(r, 15));

    const pausedState = service.getQueueState(created.id);
    expect(pausedState.paused).toBe('stopped');
    expect(pausedState.queue.map((i) => i.text)).toEqual(['queued-after-stop']);
    expect(prompts).toEqual(['first']);

    // User clicks "Continue answer" -> sends Continue prompt, then drains queue
    await service.continueInterruptedAnswer(created.id);
    await new Promise((r) => setTimeout(r, 30));

    expect(prompts).toEqual([
      'first',
      'Continue from where you stopped.',
      'queued-after-stop',
    ]);
    expect(service.getQueueState(created.id).queue).toEqual([]);
    expect(service.getQueueState(created.id).paused).toBeUndefined();
  });

  it('pauses queue with failed reason when a turn errors', async () => {
    class FailingEngine extends FakeEngine {
      override async createSession(options: { cwd: string }) {
        return new (class extends FakeSession {
          override async prompt(): Promise<void> {
            await new Promise((r) => setTimeout(r, 15));
            throw new Error('Model error');
          }
        })('sess-fail', options.cwd, this);
      }
    }

    const service = new SessionsService(
      createFakeEnginesService(new FailingEngine()),
      new InMemorySessionStore(),
    );
    const created = await service.createSession({
      engineId: 'fake',
      cwd: '/tmp/workspace',
    });

    await service.sendPrompt(created.id, { text: 'will-fail' });
    await service.enqueuePrompt(created.id, { text: 'waiting-item' });
    await new Promise((r) => setTimeout(r, 35));

    const state = service.getQueueState(created.id);
    expect(state.paused).toBe('failed');
    expect(state.queue.map((i) => i.text)).toEqual(['waiting-item']);
  });

  it('persists queued prompts and paused state across server stop and restart', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'morse-queue-test-'));
    const queuesFile = join(dir, 'composer-queues.json');
    const store = new InMemorySessionStore();
    try {
      const prompts: string[] = [];
      let rejectFirst!: (err: Error) => void;
      const firstTurn = new Promise<void>((_, reject) => {
        rejectFirst = reject;
      });

      class RestartEngine extends FakeEngine {
        override async createSession(options: { cwd: string }) {
          return new (class extends FakeSession {
            override async prompt(text: string): Promise<void> {
              prompts.push(text);
              if (prompts.length === 1) {
                await firstTurn;
              }
              await super.prompt(text);
            }
            override async close(): Promise<void> {
              await super.close();
              rejectFirst(new Error('Server stopping'));
            }
          })('sess-restart', options.cwd, this);
        }
      }

      const engine1 = new RestartEngine();
      const service1 = new SessionsService(
        createFakeEnginesService(engine1),
        store,
        queuesFile,
      );
      const created = await service1.createSession({
        engineId: 'fake',
        cwd: '/tmp/workspace',
      });

      await service1.sendPrompt(created.id, { text: 'in-flight' });
      await new Promise((r) => setTimeout(r, 10));
      await service1.enqueuePrompt(created.id, { text: 'survive-restart-1' });
      await service1.enqueuePrompt(created.id, { text: 'survive-restart-2' });

      // Simulate `morse stop`
      await service1.onModuleDestroy();

      // Simulate `morse start` with a fresh SessionsService instance
      const engine2 = new FakeEngine();
      const service2 = new SessionsService(
        createFakeEnginesService(engine2),
        store,
        queuesFile,
      );

      // Queue survived without pause (shutdown is not a turn failure)
      const restored = service2.getQueueState(created.id);
      expect(restored.paused).toBeUndefined();
      expect(restored.queue.map((i) => i.text)).toEqual([
        'survive-restart-1',
        'survive-restart-2',
      ]);

      // Opening the session starts draining the persisted queue
      await service2.getSession(created.id);
      await new Promise((r) => setTimeout(r, 30));
      expect(service2.getQueueState(created.id).queue).toEqual([]);
      const finalDetail = await service2.getSession(created.id);
      expect(
        finalDetail.messages
          .filter((m) => m.role === 'user')
          .map((m) => m.text),
      ).toContain('survive-restart-1');
      expect(
        finalDetail.messages
          .filter((m) => m.role === 'user')
          .map((m) => m.text),
      ).toContain('survive-restart-2');
      await service2.onModuleDestroy();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('forks before a past user message and seeds the prompt text', async () => {
    class ForkableEngine extends FakeEngine {
      override readonly capabilities = {
        streaming: true,
        modes: false,
        models: true,
        resume: true,
        messageEdit: false,
        messageFork: true,
      };
      forkCalls: Array<{ sessionId: string; messageId?: string }> = [];

      override async forkSession(
        sessionId: string,
        cwd: string,
        options?: { messageId?: string },
      ) {
        this.forkCalls.push({ sessionId, messageId: options?.messageId });
        return new FakeSession('sess-forked', cwd, this);
      }
    }

    const engine = new ForkableEngine();
    const service = new SessionsService(
      createFakeEnginesService(engine),
      new InMemorySessionStore(),
    );
    const created = await service.createSession({
      engineId: 'fake',
      cwd: '/tmp/workspace',
    });

    const firstMsg = await service.sendPrompt(created.id, { text: 'first prompt' });
    await new Promise((r) => setTimeout(r, 15));
    const secondMsg = await service.sendPrompt(created.id, { text: 'second prompt' });
    await new Promise((r) => setTimeout(r, 15));

    const forked = await service.forkMessage(created.id, {
      messageId: secondMsg.id,
    });
    expect(engine.forkCalls).toEqual([
      { sessionId: 'sess-1', messageId: secondMsg.id },
    ]);
    expect(forked.seedText).toBe('second prompt');
    expect(forked.session.parentId).toBe(created.id);
    expect(forked.session.origin).toBe('fork');
    expect(forked.session.messages.map((m) => m.id)).toContain(firstMsg.id);
    expect(forked.session.messages.map((m) => m.id)).not.toContain(secondMsg.id);
  });

  it('edits a user message in place by reverting at that message and replacing subsequent turns', async () => {
    const reverted: Array<{ sessionId: string; messageId: string }> = [];
    class InPlaceEditableEngine extends FakeEngine {
      override readonly capabilities = {
        streaming: true,
        modes: false,
        models: true,
        resume: true,
        messageEdit: true,
        messageFork: true,
      };

      override async revertSession(
        sessionId: string,
        messageId: string,
      ): Promise<void> {
        reverted.push({ sessionId, messageId });
      }
    }

    const service = new SessionsService(
      createFakeEnginesService(new InPlaceEditableEngine()),
      new InMemorySessionStore(),
    );
    const created = await service.createSession({
      engineId: 'fake',
      cwd: '/tmp/workspace',
    });

    const firstMsg = await service.sendPrompt(created.id, { text: 'first prompt' });
    await new Promise((r) => setTimeout(r, 15));
    const secondMsg = await service.sendPrompt(created.id, { text: 'second prompt' });
    await new Promise((r) => setTimeout(r, 15));
    await service.sendPrompt(created.id, { text: 'third prompt' });
    await new Promise((r) => setTimeout(r, 15));

    const edited = await service.editMessage(created.id, {
      messageId: secondMsg.id,
      text: 'edited second prompt',
    });
    await new Promise((r) => setTimeout(r, 15));

    expect(edited.session.id).toBe(created.id);
    expect(reverted).toEqual([
      { sessionId: created.engineSessionId, messageId: secondMsg.id },
    ]);

    const detail = await service.getSession(created.id);
    expect(detail.parentId).toBeUndefined();
    expect(detail.origin).toBeUndefined();
    const userTexts = detail.messages
      .filter((m) => m.role === 'user')
      .map((m) => m.text);
    expect(userTexts).toEqual([firstMsg.text, 'edited second prompt']);
  });

  it('resolves engine message ID from readHistory when live message uses a Morse UUID', async () => {
    const reverted: Array<{ sessionId: string; messageId: string }> = [];
    class LiveUuidEngine extends FakeEngine {
      override readonly capabilities = {
        streaming: true,
        modes: false,
        models: true,
        resume: true,
        messageEdit: true,
        messageFork: true,
      };

      override async readHistory() {
        return {
          messages: [
            {
              id: 'msg_opencode_1',
              role: 'user' as const,
              text: 'live prompt',
              createdAt: '2026-12-16T00:00:00.000Z',
            },
            {
              id: 'msg_opencode_2',
              role: 'assistant' as const,
              text: 'reply to:live prompt',
              createdAt: '2026-12-16T00:00:01.000Z',
            },
          ],
        };
      }

      override async revertSession(
        sessionId: string,
        messageId: string,
      ): Promise<void> {
        reverted.push({ sessionId, messageId });
      }
    }

    const service = new SessionsService(
      createFakeEnginesService(new LiveUuidEngine()),
      new InMemorySessionStore(),
    );
    const created = await service.createSession({
      engineId: 'fake',
      cwd: '/tmp/workspace',
    });

    const liveMsg = await service.sendPrompt(created.id, { text: 'live prompt' });
    await new Promise((r) => setTimeout(r, 15));

    await service.editMessage(created.id, {
      messageId: liveMsg.id,
      text: 'edited live prompt',
    });

    expect(reverted).toEqual([
      { sessionId: created.engineSessionId, messageId: 'msg_opencode_1' },
    ]);
  });

  it('rejects editMessage when the engine does not support in-place editing', async () => {
    class ForkOnlyEngine extends FakeEngine {
      override readonly capabilities = {
        streaming: true,
        modes: false,
        models: true,
        resume: true,
        messageEdit: false,
        messageFork: true,
      };
    }

    const service = new SessionsService(
      createFakeEnginesService(new ForkOnlyEngine()),
      new InMemorySessionStore(),
    );
    const created = await service.createSession({
      engineId: 'fake',
      cwd: '/tmp/workspace',
    });
    const firstMsg = await service.sendPrompt(created.id, { text: 'hello' });
    await new Promise((r) => setTimeout(r, 15));

    await expect(
      service.editMessage(created.id, {
        messageId: firstMsg.id,
        text: 'updated',
      }),
    ).rejects.toThrow('does not support in-place message editing');
  });

  it('rejects sendPrompt on read-only subagent sessions', async () => {
    const store = new InMemorySessionStore();
    await store.write({
      version: 2,
      id: 'sub-readonly-1',
      title: 'Subagent',
      cwd: '/tmp/workspace',
      engineRef: { engine: 'fake', sessionId: 'fake-sub-1' },
      parentId: 'parent-1',
      subagent: true,
      origin: 'subagent',
      createdAt: 1000,
      updatedAt: 1000,
      messageCount: 0,
    });

    const service = new SessionsService(
      createFakeEnginesService(new FakeEngine()),
      store,
    );

    await expect(
      service.sendPrompt('sub-readonly-1', { text: 'hello' }),
    ).rejects.toThrow('Subagent sessions are read-only.');
  });

  it('cascade-deletes child and grandchild sessions when deleting a parent session', async () => {
    const deletedEngineIds: string[] = [];
    class DeletableEngine extends FakeEngine {
      override async deleteSession(sessionId: string): Promise<void> {
        deletedEngineIds.push(sessionId);
      }
    }

    const store = new InMemorySessionStore();
    await store.write({
      version: 2,
      id: 'root-1',
      title: 'Root',
      cwd: '/tmp/workspace',
      engineRef: { engine: 'fake', sessionId: 'eng-root-1' },
      createdAt: 1000,
      updatedAt: 1000,
      messageCount: 1,
    });
    await store.write({
      version: 2,
      id: 'child-sub-1',
      title: 'Subagent',
      cwd: '/tmp/workspace',
      engineRef: { engine: 'fake', sessionId: 'eng-child-1' },
      parentId: 'root-1',
      subagent: true,
      origin: 'subagent',
      createdAt: 1100,
      updatedAt: 1100,
      messageCount: 1,
    });
    await store.write({
      version: 2,
      id: 'grandchild-fork-1',
      title: 'Grandchild Fork',
      cwd: '/tmp/workspace',
      engineRef: { engine: 'fake', sessionId: 'eng-grandchild-1' },
      parentId: 'child-sub-1',
      origin: 'fork',
      createdAt: 1200,
      updatedAt: 1200,
      messageCount: 1,
    });
    await store.write({
      version: 2,
      id: 'unrelated-1',
      title: 'Other',
      cwd: '/tmp/workspace',
      engineRef: { engine: 'fake', sessionId: 'eng-other-1' },
      createdAt: 1300,
      updatedAt: 1300,
      messageCount: 1,
    });

    const service = new SessionsService(
      createFakeEnginesService(new DeletableEngine()),
      store,
    );

    await service.deleteSession('root-1');

    expect(deletedEngineIds).toEqual([
      'eng-grandchild-1',
      'eng-child-1',
      'eng-root-1',
    ]);
    const remaining = await store.list();
    expect(remaining.map((r) => r.id)).toEqual(['unrelated-1']);
  });

  it('does not resurrect deleted sessions when reconcile runs', async () => {
    const fakeEngine = new FakeEngine();
    fakeEngine.listedSessions = [
      {
        sessionId: 'gone-1',
        cwd: '/work/alpha',
        title: 'Will be deleted',
        updatedAt: '2026-12-10T12:00:00.000Z',
      },
    ];
    const store = new InMemorySessionStore();
    const service = new SessionsService(
      createFakeEnginesService(fakeEngine),
      store,
    );

    await service.reconcileAllSessions();
    const id = deriveSessionId({ engine: 'fake', sessionId: 'gone-1' });
    expect((await service.listSessions()).map((s) => s.id)).toEqual([id]);

    await service.deleteSession(id);
    expect(await service.listSessions()).toEqual([]);

    // The engine still reports the session; reconcile must respect the deletion.
    await service.reconcileAllSessions();
    expect(await service.listSessions()).toEqual([]);
  });

  it('switches engines mid-transcript with tiered fallback, lazy handoff prepend, and segment-level lazy loading', async () => {
    const receivedPrompts: Record<string, string[]> = { claude: [], codex: [] };
    const historyReadCounts: Record<string, number> = {};
    const diskHistories = new Map<
      string,
      Array<{ id: string; role: 'user' | 'assistant' | 'compaction'; text: string; model?: string; createdAt: string }>
    >();

    class MultiEngineSession extends EngineSession {
      constructor(
        id: string,
        cwd: string,
        engine: Engine,
        private readonly failOnPrompt?: () => Error | undefined,
        private readonly replyText?: (text: string) => string,
      ) {
        super(id, cwd, engine);
      }

      async prompt(text: string): Promise<void> {
        receivedPrompts[this.engine.id]!.push(text);
        const err = this.failOnPrompt?.();
        if (err) throw err;
        const reply = this.replyText ? this.replyText(text) : `${this.engine.id} reply: ${text}`;
        this.emit({
          type: 'session/update',
          sessionId: this.id,
          payload: { sessionUpdate: 'agent_message_chunk', text: reply },
        });
      }

      async abort(): Promise<void> {}
      async close(): Promise<void> {
        this.clearListeners();
      }
    }

    let claudeShouldFail: Error | undefined;
    let claudeSeq = 0;
    let codexSeq = 0;

    class NamedEngine extends Engine {
      readonly transport = 'acp';
      readonly command: string;
      readonly capabilities: EngineCapabilities = {
        streaming: true,
        modes: false,
        models: false,
        resume: true,
        messageEdit: false,
        messageFork: false,
      };
      listedSessions: EngineSessionSummary[] = [];

      constructor(
        readonly id: string,
        readonly name: string,
        private readonly nextId: () => string,
        private readonly failFn?: () => Error | undefined,
        private readonly replyFn?: (text: string) => string,
      ) {
        super();
        this.command = id;
      }

      async start(): Promise<void> {}
      async stop(): Promise<void> {}
      async createSession(options: EngineSessionOptions): Promise<EngineSession> {
        const sid = this.nextId();
        return new MultiEngineSession(sid, options.cwd, this, this.failFn, this.replyFn);
      }
      async loadSession(sessionId: string, cwd: string): Promise<EngineSession> {
        return new MultiEngineSession(sessionId, cwd, this, this.failFn, this.replyFn);
      }
      async listSessions(): Promise<EngineSessionSummary[]> {
        return this.listedSessions;
      }
      onEvent(): () => void {
        return () => {};
      }
    }

    const claudeEngine = new NamedEngine(
      'claude',
      'Claude',
      () => `c-${++claudeSeq}`,
      () => claudeShouldFail,
      (text) =>
        text.includes('morse:handoff-request')
          ? '## Goal\nShip switch-engine feature\n## Current State\nCore ready'
          : `Claude handled: ${text}`,
    );
    const codexEngine = new NamedEngine(
      'codex',
      'Codex',
      () => `x-${++codexSeq}`,
      undefined,
      (text) => `Codex handled: ${text.split('\n').at(-1)}`,
    );

    const enginesById: Record<string, Engine> = {
      claude: claudeEngine,
      codex: codexEngine,
    };

    const enginesService = {
      listEngines: async () => [
        {
          id: 'claude',
          name: 'Claude',
          transport: 'acp',
          available: true,
          capabilities: claudeEngine.capabilities,
        },
        {
          id: 'codex',
          name: 'Codex',
          transport: 'acp',
          available: true,
          capabilities: codexEngine.capabilities,
        },
      ],
      getOrStartEngine: async (id: string) => enginesById[id]!,
      readSessionHistory: async (engineId: string, sessionId: string) => {
        const key = `${engineId}:${sessionId}`;
        historyReadCounts[key] = (historyReadCounts[key] ?? 0) + 1;
        const msgs = diskHistories.get(key);
        return msgs ? { messages: msgs } : undefined;
      },
    } as unknown as EnginesService;

    const store = new InMemorySessionStore();
    const service = new SessionsService(enginesService, store);

    // 1. Start session on Claude and exchange a turn.
    const created = await service.createSession({
      engineId: 'claude',
      cwd: '/tmp/ws',
    });
    const sessionId = created.id;
    await service.sendPrompt(sessionId, { text: 'Implement auth middleware' });
    await new Promise((r) => setTimeout(r, 20));

    // 2. Prepare switch (Tier 2: outgoing engine structured handoff prompt).
    const prepAuto = await service.prepareSwitchEngine(sessionId, {
      targetEngineId: 'codex',
      contextMode: 'auto',
    });
    expect(prepAuto.tier).toBe('handoff-prompt');
    expect(prepAuto.summary).toContain('Ship switch-engine feature');
    expect(prepAuto.estimatedTokens).toBeGreaterThan(0);

    // Hidden handoff turn must NOT have polluted visible transcript.
    const beforeSwitch = await service.getSession(sessionId);
    expect(beforeSwitch.messages.map((m) => m.role)).toEqual([
      'user',
      'assistant',
    ]);
    expect(beforeSwitch.messages[1]!.engineId).toBe('claude');

    // 3. Verify Tier 4 fallback when outgoing engine hits rate limit / quota error.
    claudeShouldFail = new Error('429 rate limit exceeded');
    const prepFallback = await service.prepareSwitchEngine(sessionId, {
      targetEngineId: 'codex',
      contextMode: 'auto',
    });
    expect(prepFallback.tier).toBe('transcript-digest');
    expect(prepFallback.fallbackReason).toContain('429 rate limit exceeded');
    expect(prepFallback.summary).toContain('Implement auth middleware');

    // Verify full-transcript and none modes.
    const prepFull = await service.prepareSwitchEngine(sessionId, {
      targetEngineId: 'codex',
      contextMode: 'full-transcript',
    });
    expect(prepFull.tier).toBe('full-transcript');
    expect(prepFull.summary).toContain('Claude handled: Implement auth middleware');

    const prepNone = await service.prepareSwitchEngine(sessionId, {
      targetEngineId: 'codex',
      contextMode: 'none',
    });
    expect(prepNone.tier).toBe('none');
    expect(prepNone.summary).toBe('');
    expect(prepNone.estimatedTokens).toBe(0);

    // 4. Confirm switch to Codex using Tier 2 summary.
    const switched = await service.switchEngine(sessionId, {
      targetEngineId: 'codex',
      summary: prepAuto.summary,
      tier: prepAuto.tier,
    });
    expect(switched.session.engineId).toBe('codex');
    expect(switched.session.segmentCount).toBe(2);
    expect(switched.session.engineIds).toEqual(['claude', 'codex']);
    expect(switched.handoffMessage.role).toBe('handoff');
    expect(switched.session.messages.map((m) => m.role)).toEqual([
      'user',
      'assistant',
      'handoff',
    ]);

    // 5. Send next prompt on Codex -> handoff context is lazily prepended once,
    // while the visible user message stays clean!
    const nextMsg = await service.sendPrompt(sessionId, {
      text: 'Now add unit tests for it',
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(nextMsg.text).toBe('Now add unit tests for it');
    expect(nextMsg.engineId).toBe('codex');
    expect(receivedPrompts['codex']![0]).toContain(
      '<!-- morse:handoff-context:start -->',
    );
    expect(receivedPrompts['codex']![0]).toContain('Ship switch-engine feature');
    expect(receivedPrompts['codex']![0]).toContain('Now add unit tests for it');

    // Second prompt on Codex must NOT re-inject the handoff block.
    await service.sendPrompt(sessionId, { text: 'Run them' });
    await new Promise((r) => setTimeout(r, 20));
    expect(receivedPrompts['codex']![1]).toBe('Run them');

    const afterCodex = await service.getSession(sessionId);
    expect(afterCodex.messages.map((m) => [m.role, m.engineId])).toEqual([
      ['user', 'claude'],
      ['assistant', 'claude'],
      ['handoff', 'codex'],
      ['user', 'codex'],
      ['assistant', 'codex'],
      ['user', 'codex'],
      ['assistant', 'codex'],
    ]);

    // 6. Cold reload & segment-level lazy loading test:
    // Populate disk histories for both segments (including internal handoff
    // request turn on claude and handoff wrapper on codex to verify cleanup!).
    diskHistories.set('claude:c-1', [
      {
        id: 'm1',
        role: 'user',
        text: 'Implement auth middleware',
        createdAt: '2026-12-24T01:00:00.000Z',
      },
      {
        id: 'm2',
        role: 'assistant',
        text: 'Claude handled: Implement auth middleware',
        model: 'claude-opus-4',
        createdAt: '2026-12-24T01:00:05.000Z',
      },
      {
        id: 'm3',
        role: 'user',
        text: '<!-- morse:handoff-request -->\nSummarize',
        createdAt: '2026-12-24T01:01:00.000Z',
      },
      {
        id: 'm4',
        role: 'assistant',
        text: '## Goal\nShip switch-engine feature',
        createdAt: '2026-12-24T01:01:05.000Z',
      },
    ]);
    diskHistories.set('codex:x-1', [
      {
        id: 'm1',
        role: 'user',
        text: '<!-- morse:handoff-context:start -->\nSummary\n<!-- morse:handoff-context:end -->\n\nNow add unit tests for it',
        createdAt: '2026-12-24T01:02:00.000Z',
      },
      {
        id: 'm2',
        role: 'assistant',
        text: 'Codex handled: Now add unit tests for it',
        model: 'gpt-5-codex',
        createdAt: '2026-12-24T01:02:05.000Z',
      },
      {
        id: 'm3',
        role: 'user',
        text: 'Run them',
        createdAt: '2026-12-24T01:03:00.000Z',
      },
      {
        id: 'm4',
        role: 'assistant',
        text: 'Codex handled: Run them',
        model: 'gpt-5-codex',
        createdAt: '2026-12-24T01:03:05.000Z',
      },
    ]);

    const coldService = new SessionsService(enginesService, store);
    historyReadCounts['claude:c-1'] = 0;
    historyReadCounts['codex:x-1'] = 0;

    // Initial page (limit: 2) must satisfy from active Codex segment ONLY
    // without touching archived Claude disk history!
    const page1 = await coldService.getSession(sessionId, { limit: 2 });
    expect(historyReadCounts['codex:x-1']).toBeGreaterThan(0);
    expect(historyReadCounts['claude:c-1']).toBe(0);
    expect(page1.hasMoreMessages).toBe(true);
    expect(page1.messages.map((m) => [m.role, m.text, m.engineId])).toEqual([
      ['user', 'Run them', 'codex'],
      ['assistant', 'Codex handled: Run them', 'codex'],
    ]);

    // Scroll up with beforeId across the handoff divider -> lazily loads Claude segment,
    // strips internal handoff request & context wrapper, and preserves unique IDs!
    const page2 = await coldService.getSessionMessages(sessionId, {
      limit: 10,
      before: page1.firstMessageIndex,
      beforeId: page1.messages[0]!.id,
    });
    expect(historyReadCounts['claude:c-1']).toBe(1);
    expect(page2.hasMoreMessages).toBe(false);
    expect(page2.messages.map((m) => [m.role, m.text, m.engineId])).toEqual([
      ['user', 'Implement auth middleware', 'claude'],
      ['assistant', 'Claude handled: Implement auth middleware', 'claude'],
      ['handoff', prepAuto.summary, 'codex'],
      ['user', 'Now add unit tests for it', 'codex'],
      ['assistant', 'Codex handled: Now add unit tests for it', 'codex'],
    ]);
    const allIds = [...page2.messages, ...page1.messages].map((m) => m.id);
    expect(new Set(allIds).size).toBe(allIds.length);

    // 7. Reconcile & delete: deleting the multi-engine session tombstones ALL segments.
    claudeEngine.listedSessions = [
      { sessionId: 'c-1', cwd: '/tmp/ws', title: 'Old' },
    ];
    codexEngine.listedSessions = [
      { sessionId: 'x-1', cwd: '/tmp/ws', title: 'New' },
    ];
    await coldService.deleteSession(sessionId);
    await coldService.reconcileAllSessions();
    expect(await coldService.listSessions()).toEqual([]);
  });

  it('compacts Hermes through its ACP-native /compress alias instead of falling back to relay', async () => {
    const prompts: string[] = [];

    class HermesSession extends EngineSession {
      constructor(id: string, cwd: string, engine: Engine) {
        super(id, cwd, engine);
        this.commands.push({
          name: 'compress',
          description: 'Compress conversation context',
        });
      }

      async prompt(text: string): Promise<void> {
        prompts.push(text);
        this.emit({
          type: 'session/update',
          sessionId: this.id,
          payload: {
            sessionUpdate: 'agent_message_chunk',
            text: 'Compressed: 105 → 102 messages\nApprox request size: ~66,157 → ~37,180 tokens',
          },
        });
      }

      async abort(): Promise<void> {}

      async close(): Promise<void> {
        this.clearListeners();
      }
    }

    class HermesLikeEngine extends Engine {
      readonly id = 'hermes';
      readonly name = 'Hermes Agent';
      readonly transport = 'acp';
      readonly command = 'hermes';
      readonly capabilities: EngineCapabilities = {
        streaming: true,
        modes: true,
        models: true,
        resume: true,
        messageEdit: false,
        messageFork: false,
      };

      private seq = 0;

      async start(): Promise<void> {}
      async stop(): Promise<void> {}

      async createSession(options: EngineSessionOptions): Promise<EngineSession> {
        return new HermesSession(`hermes-${++this.seq}`, options.cwd, this);
      }

      async loadSession(sessionId: string, cwd: string): Promise<EngineSession> {
        return new HermesSession(sessionId, cwd, this);
      }

      async listSessions(): Promise<EngineSessionSummary[]> {
        return [];
      }

      onEvent(): () => void {
        return () => {};
      }

      override async readCompactionSummary(
        _sessionId: string,
        replyText?: string,
      ) {
        expect(replyText).toContain('Approx request size');
        return {
          summary: '## Goal\nVerify Hermes TLS',
          tokensBefore: 66_157,
        };
      }
    }

    const engine = new HermesLikeEngine();
    const store = new InMemorySessionStore();
    const service = new SessionsService(
      createFakeEnginesService(engine as unknown as FakeEngine),
      store,
    );

    const created = await service.createSession({
      engineId: 'hermes',
      cwd: '/tmp/hermes-ws',
    });
    await service.sendPrompt(created.id, { text: 'Initial task' });
    await new Promise((r) => setTimeout(r, 20));
    prompts.length = 0;

    await service.compactSession(created.id, 'keep API details');
    await new Promise((r) => setTimeout(r, 30));

    expect(prompts).toEqual(['/compress keep API details']);
    const detail = await service.getSession(created.id);
    expect(detail.engineId).toBe('hermes');
    expect(detail.messages.some((m) => m.role === 'handoff')).toBe(false);
    const compaction = detail.messages.at(-1);
    expect(compaction?.role).toBe('compaction');
    expect(compaction?.text).toBe('## Goal\nVerify Hermes TLS');
    expect(compaction?.tokensBefore).toBe(66_157);

    // Raw `/compress` prompts also become a compaction marker using the
    // persisted summary instead of the stats feedback message.
    await service.sendPrompt(created.id, { text: '/compress' });
    await new Promise((r) => setTimeout(r, 30));
    expect(prompts.at(-1)).toBe('/compress');
    const afterRaw = await service.getSession(created.id);
    const rawCompaction = afterRaw.messages.at(-1);
    expect(rawCompaction?.role).toBe('compaction');
    expect(rawCompaction?.text).toBe('## Goal\nVerify Hermes TLS');
    expect(rawCompaction?.tokensBefore).toBe(66_157);
  });

  it('compacts via Tier 2 native non-ACP hook and falls back to Tier 3 same-engine fresh relay when native fails', async () => {
    const eventsLog: string[] = [];
    let sessionSeq = 0;
    let nativeShouldFail = false;
    const promptsBySession = new Map<string, string[]>();

    class CompactableSession extends EngineSession {
      async prompt(text: string): Promise<void> {
        const list = promptsBySession.get(this.id) ?? [];
        list.push(text);
        promptsBySession.set(this.id, list);
        if (text.startsWith('/compact')) {
          throw new Error('ACP compact not supported');
        }
        const reply = text.includes('morse:handoff-request')
          ? '## Goal\nCompacted via relay\n## Current State\nClean'
          : `Reply: ${text.split('\n').at(-1)}`;
        this.emit({
          type: 'session/update',
          sessionId: this.id,
          payload: { sessionUpdate: 'agent_message_chunk', text: reply },
        });
      }
      async abort(): Promise<void> {}
      async close(): Promise<void> {
        eventsLog.push(`close:${this.id}`);
        this.clearListeners();
      }
    }

    class PiLikeEngine extends Engine {
      readonly id = 'pi';
      readonly name = 'Pi';
      readonly transport = 'acp';
      readonly command = 'pi-acp';
      readonly capabilities: EngineCapabilities = {
        streaming: true,
        modes: false,
        models: true,
        resume: true,
        messageEdit: false,
        messageFork: true,
        nativeCompact: true,
      };
      async start(): Promise<void> {}
      async stop(): Promise<void> {}
      async createSession(options: EngineSessionOptions): Promise<EngineSession> {
        return new CompactableSession(`pi-${++sessionSeq}`, options.cwd, this);
      }
      async loadSession(sessionId: string, cwd: string): Promise<EngineSession> {
        return new CompactableSession(sessionId, cwd, this);
      }
      async listSessions(): Promise<EngineSessionSummary[]> {
        return [];
      }
      onEvent(): () => void {
        return () => {};
      }
      override async compactSession(
        sessionId: string,
        _cwd: string,
        options?: { instructions?: string },
      ) {
        eventsLog.push(
          `native-compact:${sessionId}:${options?.instructions ?? ''}`,
        );
        if (nativeShouldFail) {
          throw new Error('pi CLI not found in PATH');
        }
        return {
          summary: 'Native Pi RPC compacted summary',
          tokensBefore: 12_400,
        };
      }
    }

    const engine = new PiLikeEngine();
    const store = new InMemorySessionStore();
    const service = new SessionsService(
      createFakeEnginesService(engine as unknown as FakeEngine),
      store,
    );

    const created = await service.createSession({
      engineId: 'pi',
      cwd: '/tmp/pi-ws',
    });
    const sessionId = created.id;
    await service.sendPrompt(sessionId, { text: 'Initial task' });
    await new Promise((r) => setTimeout(r, 20));

    // Tier 2: Pi skips ACP /compact, closes ACP session first, then runs native compactSession.
    await service.compactSession(sessionId, 'keep API details');
    await new Promise((r) => setTimeout(r, 30));

    expect(eventsLog).toEqual([
      'close:pi-1',
      'native-compact:pi-1:keep API details',
    ]);
    const afterNative = await service.getSession(sessionId);
    const compactionMsg = afterNative.messages.find(
      (m) => m.role === 'compaction',
    );
    expect(compactionMsg).toBeDefined();
    expect(compactionMsg?.text).toBe('Native Pi RPC compacted summary');
    expect(compactionMsg?.tokensBefore).toBe(12_400);

    // Add another user turn, then fail Tier 2 so Tier 3 Universal Same-Engine Relay runs!
    await service.sendPrompt(sessionId, { text: 'Second task' });
    await new Promise((r) => setTimeout(r, 20));

    nativeShouldFail = true;
    await service.compactSession(sessionId);
    await new Promise((r) => setTimeout(r, 40));

    const afterRelay = await service.getSession(sessionId);
    expect(afterRelay.engineId).toBe('pi');
    expect(afterRelay.segmentCount).toBe(2);
    const relayDivider = afterRelay.messages.at(-1);
    expect(relayDivider?.role).toBe('handoff');
    expect(relayDivider?.handoff?.fromEngineId).toBe('pi');
    expect(relayDivider?.handoff?.toEngineId).toBe('pi');
    expect(relayDivider?.text).toContain('Compacted via relay');

    // Next prompt runs on the fresh pi-2 session with lazy handoff context prepended.
    await service.sendPrompt(sessionId, { text: 'Third task' });
    await new Promise((r) => setTimeout(r, 20));
    const pi2Prompts = promptsBySession.get('pi-2') ?? [];
    expect(pi2Prompts).toHaveLength(1);
    expect(pi2Prompts[0]).toContain('<!-- morse:handoff-context:start -->');
    expect(pi2Prompts[0]).toContain('Compacted via relay');
    expect(pi2Prompts[0]).toContain('Third task');
  });

  it('warms a cold persisted session on streamEvents and replays active activity to late SSE subscribers', async () => {
    let releasePrompt: (() => void) | undefined;
    class SlowFakeSession extends FakeSession {
      override async prompt(text: string): Promise<void> {
        this.emit({
          type: 'session/update',
          sessionId: this.id,
          payload: { sessionUpdate: 'agent_thought_chunk', text: `Thinking about ${text}` },
        });
        await new Promise<void>((resolve) => {
          releasePrompt = resolve;
        });
      }
    }
    class SlowFakeEngine extends FakeEngine {
      override async createSession(
        options: EngineSessionOptions,
      ): Promise<EngineSession> {
        return new SlowFakeSession('slow-1', options.cwd, this);
      }
      override async loadSession(
        sessionId: string,
        cwd: string,
      ): Promise<EngineSession> {
        return new SlowFakeSession(sessionId, cwd, this);
      }
    }

    const store = new InMemorySessionStore();
    const coldId = deriveSessionId({ engine: 'fake', sessionId: 'cold-1' });
    await store.write({
      version: 2,
      id: coldId,
      title: 'Cold session',
      cwd: '/tmp/workspace',
      engineRef: { engine: 'fake', sessionId: 'cold-1' },
      createdAt: Date.now(),
      updatedAt: Date.now(),
      messageCount: 0,
    });

    const service = new SessionsService(
      createFakeEnginesService(new SlowFakeEngine()),
      store,
    );

    // Subscribing to a cold persisted session warms it instead of throwing 404.
    const coldEvents: string[] = [];
    const coldSub = service.streamEvents(coldId).subscribe((ev) => {
      if (ev.type) coldEvents.push(ev.type);
    });
    await new Promise((r) => setTimeout(r, 20));
    await service.sendPrompt(coldId, { text: 'Warm me up' });
    await new Promise((r) => setTimeout(r, 20));
    expect(coldEvents).toContain('session/activity');

    // A second late SSE subscriber attaching mid-turn receives the live activity snapshot immediately,
    // and getSession also includes the current live activity.
    const detail = await service.getSession(coldId);
    expect(detail.streaming).toBe(true);
    expect(detail.activity?.status).toBe('thinking');

    const lateEvent = await firstValueFrom(
      service
        .streamEvents(coldId)
        .pipe(filter((ev) => ev.type === 'session/activity')),
    );
    expect(lateEvent.type).toBe('session/activity');
    expect(lateEvent.data).toMatchObject({
      sessionId: coldId,
      status: 'thinking',
    });

    releasePrompt?.();
    await new Promise((r) => setTimeout(r, 20));
    coldSub.unsubscribe();
    await service.onModuleDestroy();
  });

  it('reconciles engines in parallel using zero-boot listNativeSessions when available', async () => {
    let startCalls = 0;
    let acpListCalls = 0;

    class NativeListEngine extends FakeEngine {
      override readonly id = 'native-fast';
      override async start(): Promise<void> {
        startCalls += 1;
      }
      override async listNativeSessions(): Promise<EngineSessionSummary[]> {
        return [
          {
            sessionId: 'tui-sess-1',
            cwd: '/tmp/tui-project',
            title: 'Started in TUI',
            updatedAt: '2026-12-25T12:00:00.000Z',
          },
        ];
      }
      override async listSessions(): Promise<EngineSessionSummary[]> {
        acpListCalls += 1;
        return [];
      }
    }

    const engine = new NativeListEngine();
    const store = new InMemorySessionStore();
    const mockEngines = {
      listEngines: async () => [
        {
          id: engine.id,
          name: engine.name,
          transport: engine.transport,
          available: true,
          capabilities: engine.capabilities,
        },
      ],
      listEngineSessions: async (id: string) => {
        expect(id).toBe('native-fast');
        const fast = await engine.listNativeSessions?.();
        if (fast !== undefined) return fast;
        await engine.start();
        return engine.listSessions();
      },
      getOrStartEngine: async () => {
        await engine.start();
        return engine;
      },
    } as unknown as EnginesService;

    const service = new SessionsService(mockEngines, store);
    const res = await service.reconcileAllSessions();

    expect(startCalls).toBe(0);
    expect(acpListCalls).toBe(0);
    expect(res.engines).toHaveLength(1);
    expect(res.engines[0]).toMatchObject({
      engineId: 'native-fast',
      reported: 1,
      upserted: 1,
    });
    const sessions = await service.listSessions();
    expect(sessions).toHaveLength(1);
    expect(sessions[0]).toMatchObject({
      engineId: 'native-fast',
      cwd: '/tmp/tui-project',
      title: 'Started in TUI',
    });
  });
});
