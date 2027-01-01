import {
  Engine,
  EngineSession,
  InMemorySessionStore,
  type EngineCapabilities,
  type EngineEvent,
  type EnginePromptOptions,
  type EngineSessionListOptions,
  type EngineSessionOptions,
  type EngineSessionSummary,
} from '@morse/core';
import type { EnginesRuntime } from '../engines/engines-runtime.js';
import { describe, expect, it, vi } from 'vitest';
import { SessionsRuntime } from './sessions-runtime.js';

class PromptSession extends EngineSession {
  setModelImpl?: (modelId: string) => Promise<void>;

  constructor(
    id: string,
    engine: Engine,
    modelIds: readonly string[] = [],
  ) {
    super(id, '/repo', engine);
    this.models.push(...modelIds.map((modelId) => ({ id: modelId, name: modelId })));
    this.currentModelId = modelIds[0];
  }

  override async prompt(
    _text: string,
    _options?: EnginePromptOptions,
  ): Promise<void> {
    this.emit({
      type: 'session/update',
      sessionId: this.id,
      payload: { sessionUpdate: 'agent_message_chunk', text: 'ok' },
    });
  }

  override async setModel(modelId: string): Promise<void> {
    if (this.setModelImpl) {
      await this.setModelImpl(modelId);
    }
    this.currentModelId = modelId;
  }

  override async abort(): Promise<void> {}

  override async close(): Promise<void> {
    this.clearListeners();
  }
}

class PromptEngine extends Engine {
  readonly id = 'fake';
  readonly name = 'Fake';
  readonly transport = 'acp';
  readonly command = 'fake';
  readonly capabilities: EngineCapabilities = {
    streaming: true,
    modes: false,
    models: true,
    resume: true,
    messageEdit: false,
    messageFork: false,
    promptMedia: { image: false },
  };

  setModelImpl?: (modelId: string) => Promise<void>;

  private created = 0;

  async start(): Promise<void> {}
  async stop(): Promise<void> {}

  async createSession(
    _options: EngineSessionOptions,
  ): Promise<EngineSession> {
    this.created += 1;
    const session = new PromptSession(`s-${this.created}`, this, ['m1', 'm2']);
    session.setModelImpl = this.setModelImpl;
    return session;
  }

  async loadSession(sessionId: string): Promise<EngineSession> {
    const session = new PromptSession(sessionId, this, ['m1', 'm2']);
    session.setModelImpl = this.setModelImpl;
    return session;
  }

  async listSessions(
    _options?: EngineSessionListOptions,
  ): Promise<EngineSessionSummary[]> {
    return [];
  }

  onEvent(_handler: (event: EngineEvent) => void): () => void {
    return () => {};
  }
}

function makeRuntime(engine: PromptEngine): SessionsRuntime {
  const engines = {
    getOrStartEngine: vi.fn().mockResolvedValue(engine),
    getCachedCommands: vi.fn().mockReturnValue(undefined),
    readSessionHistory: vi.fn().mockResolvedValue(undefined),
    setInteractionHandler: vi.fn(),
  } as unknown as EnginesRuntime;
  return new SessionsRuntime(engines, {
    store: new InMemorySessionStore(),
    defaultCwd: () => '/repo',
  });
}

describe('SessionsRuntime.sendPrompt turn phases', () => {
  it('applies per-prompt model overrides before dispatching the turn', async () => {
    const engine = new PromptEngine();
    const runtime = makeRuntime(engine);
    const created = await runtime.createSession({ engineId: 'fake' });

    await runtime.sendPrompt(created.id, { text: 'hello', model: 'm2' });
    await vi.waitFor(() => expect(runtime.hasHotSession(created.id)).toBe(true));

    const detail = await runtime.getSession(created.id);
    expect(detail.currentModelId).toBe('m2');
    await runtime.dispose();
  });

  it('rolls the optimistic turn back when the engine refuses the preference', async () => {
    const engine = new PromptEngine();
    engine.setModelImpl = async () => {
      throw new Error('agent refused');
    };
    const runtime = makeRuntime(engine);
    const created = await runtime.createSession({ engineId: 'fake' });

    await expect(
      runtime.sendPrompt(created.id, { text: 'hello', model: 'm2' }),
    ).rejects.toThrow('agent refused');

    const detail = await runtime.getSession(created.id);
    // The optimistic user message stays in the transcript; only the turn state
    // is rolled back and the queue pauses so nothing auto-drains.
    expect(detail.streaming).toBe(false);
    expect(detail.messages.map((message) => message.role)).toEqual(['user']);
    expect(detail.queuePaused).toBe('failed');
    await runtime.dispose();
  });

  it('rejects attachments the engine cannot read and leaves the session idle', async () => {
    const engine = new PromptEngine();
    const runtime = makeRuntime(engine);
    const created = await runtime.createSession({ engineId: 'fake' });

    await expect(
      runtime.sendPrompt(created.id, {
        text: 'look',
        attachments: [
          {
            id: 'img-1',
            name: 'shot.png',
            mimeType: 'image/png',
            size: 3,
            dataUrl: 'data:image/png;base64,AAA=',
          },
        ],
      }),
    ).rejects.toThrow('does not support image input');

    const detail = await runtime.getSession(created.id);
    expect(detail.streaming).toBe(false);
    await runtime.dispose();
  });
});

describe('SessionsRuntime.abortSession cancel fence', () => {
  it('suppresses trailing unsolicited ACP updates until the aborted prompt settles', async () => {
    let activeSession!: PromptSession;
    let resolvePrompt!: () => void;
    const engine = new PromptEngine();
    (engine.capabilities as { unsolicitedUpdates?: boolean }).unsolicitedUpdates = true;
    const origCreate = engine.createSession.bind(engine);
    engine.createSession = async (options) => {
      const session = (await origCreate(options)) as PromptSession;
      activeSession = session;
      session.prompt = async () => {
        session['emit']({
          type: 'session/update',
          sessionId: session.id,
          payload: {
            sessionUpdate: 'tool_call',
            toolCallId: 'tool-1',
            title: 'schedule',
            status: 'in_progress',
          },
        });
        await new Promise<void>((resolve) => {
          resolvePrompt = resolve;
        });
      };
      return session;
    };

    const runtime = makeRuntime(engine);
    const created = await runtime.createSession({ engineId: 'fake' });
    await runtime.sendPrompt(created.id, { text: 'Wait for CI' });
    await vi.waitFor(() => expect(resolvePrompt).toBeDefined());
    await runtime.enqueuePrompt(created.id, { text: 'queued-item' });

    await runtime.abortSession(created.id);

    // Simulate dying tool_call_update emitted after cancel notification flushed
    // but before session/prompt responded.
    activeSession['emit']({
      type: 'session/update',
      sessionId: activeSession.id,
      payload: {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'tool-1',
        title: 'schedule',
        status: 'in_progress',
      },
    });

    const stopped = await runtime.getSession(created.id);
    expect(stopped.streaming).toBe(false);
    expect(stopped.queuePaused).toBe('stopped');
    const lastStep = stopped.messages
      .at(-1)
      ?.segments?.find((seg) => seg.kind === 'steps')
      ?.steps.at(-1);
    expect(lastStep?.status).toBe('failed');

    // Once the aborted prompt settles, the fence clears so future wakes work.
    resolvePrompt();
    await new Promise((resolve) => setTimeout(resolve, 10));

    activeSession['emit']({
      type: 'session/update',
      sessionId: activeSession.id,
      payload: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'Future wake' },
      },
    });
    const woken = await runtime.getSession(created.id);
    expect(woken.streaming).toBe(true);
    expect(woken.messages.at(-1)?.text).toBe('Future wake');

    await runtime.dispose();
  });

  it('cancels pending interactions during dispatchOverride before sending queued item', async () => {
    const engine = new PromptEngine();
    const prompts: string[] = [];
    let resolveFirst!: () => void;
    const origCreate = engine.createSession.bind(engine);
    engine.createSession = async (options) => {
      const session = (await origCreate(options)) as PromptSession;
      session.prompt = async (text) => {
        prompts.push(text);
        if (prompts.length === 1) {
          await new Promise<void>((resolve) => {
            resolveFirst = resolve;
          });
        }
      };
      return session;
    };

    let interactionHandler!: (req: {
      kind: 'permission';
      sessionId: string;
      title: string;
      options: Array<{ id: string; label: string; kind: string }>;
    }) => Promise<{ action: string }>;
    const engines = {
      getOrStartEngine: vi.fn().mockResolvedValue(engine),
      getCachedCommands: vi.fn().mockReturnValue(undefined),
      readSessionHistory: vi.fn().mockResolvedValue(undefined),
      setInteractionHandler: vi.fn((fn) => {
        interactionHandler = fn;
      }),
    } as unknown as EnginesRuntime;
    const runtime = new SessionsRuntime(engines, {
      store: new InMemorySessionStore(),
      defaultCwd: () => '/repo',
    });
    const created = await runtime.createSession({ engineId: 'fake' });
    await runtime.sendPrompt(created.id, { text: 'first' });
    await vi.waitFor(() => expect(resolveFirst).toBeDefined());

    const interactionPromise = interactionHandler({
      kind: 'permission',
      sessionId: 's-1',
      title: 'Allow?',
      options: [{ id: 'allow', label: 'Allow', kind: 'allow_once' }],
    });
    const queued = await runtime.enqueuePrompt(created.id, { text: 'override' });
    const itemId = queued.queue[0]!.id;

    await runtime.sendQueuedNow(created.id, itemId);
    await expect(interactionPromise).resolves.toEqual({ action: 'cancel' });
    resolveFirst();
    await runtime.dispose();
  });

  it('detaches a force-killed session so the next prompt starts a fresh worker', async () => {
    const engine = new PromptEngine();
    let loads = 0;
    const closeSpy = vi.fn(async () => {});
    const origCreate = engine.createSession.bind(engine);
    engine.createSession = async (options) => {
      const session = (await origCreate(options)) as PromptSession;
      session.stop = async (opts) => ({
        status: opts?.force ? 'forced' : 'stopped',
        method: opts?.force ? 'kill' : 'protocol',
        guaranteed: true,
        durationMs: 1,
      });
      session.close = closeSpy;
      return session;
    };
    const origLoad = engine.loadSession.bind(engine);
    engine.loadSession = async (id) => {
      loads += 1;
      return origLoad(id);
    };

    const runtime = makeRuntime(engine);
    const created = await runtime.createSession({ engineId: 'fake' });
    await runtime.sendPrompt(created.id, { text: 'first' });

    const res = await runtime.abortSession(created.id, { force: true });
    expect(res).toMatchObject({
      status: 'forced',
      method: 'kill',
      guaranteed: true,
    });
    expect(closeSpy).toHaveBeenCalledTimes(1);

    await runtime.sendPrompt(created.id, { text: 'after-force' });
    expect(loads).toBe(1);
    await runtime.dispose();
  });
});

describe('SessionsRuntime.listActiveTurns', () => {
  it('reports only sessions holding live work, with their queue depth', async () => {
    const engine = new PromptEngine();
    const origCreate = engine.createSession.bind(engine);
    engine.createSession = async (options) => {
      const session = (await origCreate(options)) as PromptSession;
      session.prompt = async () => new Promise<void>(() => {});
      return session;
    };

    const runtime = makeRuntime(engine);
    const idle = await runtime.createSession({ engineId: 'fake' });
    const busy = await runtime.createSession({ engineId: 'fake' });

    expect(runtime.hotSessionCount).toBe(2);
    expect(runtime.listActiveTurns()).toEqual([]);

    void runtime.sendPrompt(busy.id, { text: 'work' }).catch(() => {});
    await vi.waitFor(() => expect(runtime.listActiveTurns()).toHaveLength(1));
    expect(runtime.listActiveTurns()[0]).toMatchObject({
      id: busy.id,
      phase: 'running',
      queued: 0,
    });
    expect(runtime.listActiveTurns().some((turn) => turn.id === idle.id)).toBe(false);

    await runtime.enqueuePrompt(busy.id, { text: 'queued-next' });
    expect(runtime.listActiveTurns()[0]?.queued).toBe(1);

    await runtime.dispose();
  });
});
