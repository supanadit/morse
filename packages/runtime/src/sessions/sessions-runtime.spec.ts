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
