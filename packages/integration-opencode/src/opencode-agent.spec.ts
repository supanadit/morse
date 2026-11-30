import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentEvent, AgentSessionState } from '@morse/agent';
import { AgentUnavailableError, UnsupportedByHostError, appendPinMentions, silentLogger } from '@morse/system';
import type { OpenCodeApi, OpenCodePage } from './internal/client.js';
import type { OpenCodeConfigGuard } from './internal/config-guard.js';
import type {
  OpenCodeEvent,
  OpenCodeEventListener,
  OpenCodeEventStream,
} from './internal/event-stream.js';
import type { ApiModel } from './internal/model-mapping.js';
import type { ApiMessage } from './internal/message-mapping.js';
import { OpenCodeAgent } from './opencode-agent.js';
import { readAvailableCommands, sessionBusy } from './opencode-helpers.js';

/**
 * The session adapter against a fake server: what it sends on the wire, what it
 * seeds its state from, how it pages history past bookkeeping, and that dispose
 * detaches instead of killing a conversation the server owns. The real wire is
 * covered by the opt-in live spec; this one pins the contract cheaply.
 *
 * Command-template enrichment reads the machine's OpenCode config dir, so every
 * spec here points `XDG_CONFIG_HOME` at a fresh empty base first: no test may
 * depend on what this machine has installed.
 */

const WORKSPACE = { cwd: '/work/project', name: 'project' };

const configDirs: string[] = [];

beforeEach(() => {
  const dir = mkdtempSync(join(tmpdir(), 'oc-spec-xdg-'));
  configDirs.push(dir);
  vi.stubEnv('XDG_CONFIG_HOME', dir);
});

afterEach(() => {
  vi.unstubAllEnvs();
  for (const path of configDirs.splice(0)) {
    rmSync(path, { recursive: true, force: true });
  }
});

const MODELS: ApiModel[] = [
  {
    id: 'flint-40b-free',
    providerID: 'opencode',
    name: 'Flint 40B Free',
    variants: [{ id: 'low' }, { id: 'medium' }, { id: 'high' }],
    limit: { context: 262_144, output: 65_536 },
    capabilities: { input: ['text'] },
  },
  {
    id: 'plain-model',
    providerID: 'opencode',
    name: 'Plain Model',
  },
];

function sessionInfo(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'ses_1',
    title: 'Count files',
    agent: 'build',
    model: { id: 'flint-40b-free', providerID: 'opencode', variant: 'default' },
    cost: 0.012,
    tokens: { input: 100, output: 20, reasoning: 0, cache: { read: 10, write: 0 } },
    outcome: 'succeeded',
    time: { created: 1_000, updated: 2_000 },
    location: { directory: '/work/project' },
    ...overrides,
  };
}

type Handler = (
  method: 'GET' | 'POST' | 'DELETE',
  path: string,
  query: Record<string, string | undefined> | undefined,
  body: unknown,
) => unknown;

class FakeApi {
  readonly calls: {
    method: string;
    path: string;
    query?: Record<string, string | undefined>;
    body?: unknown;
  }[] = [];

  constructor(private readonly handler: Handler) {}

  get<T>(path: string, query?: Record<string, string | undefined>): Promise<T> {
    this.calls.push({ method: 'GET', path, ...(query === undefined ? {} : { query }) });
    return Promise.resolve(this.handler('GET', path, query, undefined) as T);
  }

  post<T>(
    path: string,
    body?: unknown,
    query?: Record<string, string | undefined>,
  ): Promise<T | undefined> {
    this.calls.push({ method: 'POST', path, ...(query === undefined ? {} : { query }), body });
    return Promise.resolve(this.handler('POST', path, query, body) as T | undefined);
  }

  page<T>(path: string, query?: Record<string, string | undefined>): Promise<OpenCodePage<T>> {
    this.calls.push({ method: 'GET', path, ...(query === undefined ? {} : { query }) });
    return Promise.resolve(this.handler('GET', path, query, undefined) as OpenCodePage<T>);
  }

  delete(path: string, query?: Record<string, string | undefined>): Promise<void> {
    this.calls.push({ method: 'DELETE', path, ...(query === undefined ? {} : { query }) });
    return Promise.resolve();
  }
}

class FakeStream {
  readonly subscriptions: { sessionID: string; listener: OpenCodeEventListener }[] = [];

  subscribe(sessionID: string, listener: OpenCodeEventListener): () => void {
    const entry = { sessionID, listener };
    this.subscriptions.push(entry);
    return () => {
      const index = this.subscriptions.indexOf(entry);
      if (index >= 0) {
        this.subscriptions.splice(index, 1);
      }
    };
  }

  emit(sessionID: string, event: OpenCodeEvent): void {
    for (const subscription of this.subscriptions.filter(
      (entry) => entry.sessionID === sessionID,
    )) {
      subscription.listener(event);
    }
  }

  async restartIfStale(): Promise<boolean> {
    return false;
  }
}

interface Harness {
  agent: OpenCodeAgent;
  api: FakeApi;
  stream: FakeStream;
  events: AgentEvent[];
}

async function harness(
  options: {
    handler?: Handler;
    sessionId?: string;
    mode?: string;
    guard?: OpenCodeConfigGuard;
  } = {},
): Promise<Harness> {
  const handler: Handler = options.handler ?? defaultHandler();
  const api = new FakeApi(handler);
  const stream = new FakeStream();
  const agent = await OpenCodeAgent.open({
    api: api as unknown as OpenCodeApi,
    stream: stream as unknown as OpenCodeEventStream,
    workspace: WORKSPACE,
    logger: silentLogger,
    ...(options.sessionId === undefined ? {} : { sessionId: options.sessionId }),
    ...(options.mode === undefined ? {} : { mode: options.mode }),
    ...(options.guard === undefined ? {} : { guard: options.guard }),
  });
  const events: AgentEvent[] = [];
  agent.subscribe((event) => events.push(event));
  return { agent, api, stream, events };
}

function defaultHandler(): Handler {
  // OpenCode keeps the chosen agent on the session record; a refresh reads it
  // back, so the fake records switches exactly as the server does.
  let currentAgent = 'build';
  return (method, path, _query, body) => {
    if (method === 'POST' && path === '/session') {
      currentAgent = (body as { agent?: string } | undefined)?.agent ?? 'build';
      return sessionInfo({ agent: currentAgent });
    }
    if (method === 'GET' && path.includes('/message/')) {
      return { id: 'msg_1', type: 'user', time: { created: 1 }, text: 'the dropped prompt' };
    }
    if (method === 'GET' && path.endsWith('/message')) {
      return { data: [] };
    }
    if (method === 'GET' && (path.endsWith('/form') || path.endsWith('/permission'))) {
      return [];
    }
    if (method === 'GET' && /^\/session\/ses_[^/]+$/.test(path)) {
      const id = path.split('/')[2] ?? 'ses_1';
      return sessionInfo({ id, agent: currentAgent });
    }
    if (method === 'GET' && path === '/model') {
      return MODELS;
    }
    if (method === 'GET' && path === '/model/default') {
      return MODELS[0];
    }
    if (method === 'GET' && path === '/agent') {
      return [
        {
          id: 'build',
          name: 'Build',
          mode: 'primary',
          hidden: false,
          model: { id: 'flint-40b-free', providerID: 'opencode' },
        },
        {
          id: 'plan',
          name: 'Plan',
          mode: 'primary',
          hidden: false,
          model: { id: 'plain-model', providerID: 'opencode' },
        },
        { id: 'general', name: 'General', mode: 'subagent', hidden: false },
        { id: 'title', name: 'Title', mode: 'primary', hidden: true },
      ];
    }
    if (method === 'GET' && path === '/config') {
      return [{ type: 'document', info: { default_agent: 'build' } }];
    }
    if (method === 'POST' && path.endsWith('/agent')) {
      currentAgent = (body as { agent: string }).agent;
      return undefined;
    }
    if (method === 'GET' && path === '/command') {
      return [
        { name: 'init', description: 'guided AGENTS.md setup' },
        { name: 'review', description: 'review changes' },
      ];
    }
    if (method === 'GET' && path === '/skill') {
      return [{ id: 'opencode', name: 'OpenCode', description: 'Use for OpenCode questions' }];
    }
    if (method === 'POST' && path.endsWith('/prompt')) {
      return { delivery: 'steer' };
    }
    if (method === 'POST' && path.endsWith('/model')) {
      return undefined;
    }
    if (method === 'POST' && path.endsWith('/fork')) {
      return sessionInfo({ id: 'ses_2' });
    }
    if (method === 'POST' && path.endsWith('/interrupt')) {
      return { interrupted: false };
    }
    if (method === 'POST' && path.endsWith('/compact')) {
      return { id: 'msg_c', type: 'compaction', status: 'completed' };
    }
    return undefined;
  };
}

describe('OpenCodeAgent', () => {
  const created: string[] = [];

  afterEach(() => {
    for (const path of created.splice(0)) {
      rmSync(path, { recursive: true, force: true });
    }
  });

  it('creates its engine session eagerly and seeds state from the server record', async () => {
    const { agent, api } = await harness();

    expect(api.calls[0]).toMatchObject({
      method: 'POST',
      path: '/session',
      body: { location: { directory: WORKSPACE.cwd } },
    });
    const state = await agent.state();
    expect(state).toMatchObject({
      sessionId: 'ses_1',
      sessionTitle: 'Count files',
      workspace: { cwd: '/work/project' },
      model: { provider: 'opencode', id: 'flint-40b-free', name: 'Flint 40B Free' },
      thinkingLevel: 'medium',
      availableThinkingLevels: ['low', 'medium', 'high'],
      streaming: false,
      usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120 },
      costUsd: 0.012,
      mode: 'build',
    });
    expect(state.availableModes?.map((mode) => mode.id)).toEqual(['build', 'plan']);
    expect(state.availableCommands.map((command) => command.name)).toEqual([
      'init',
      'review',
      'OpenCode',
    ]);
    expect(state.availableCommands.map((command) => command.source)).toEqual([
      'prompt',
      'prompt',
      'skill',
    ]);
    // The server resolves the project from `location[directory]`; a bare
    // `directory` param is ignored and would answer for the server's own cwd.
    for (const path of ['/command', '/skill', '/model']) {
      const call = api.calls.find((entry) => entry.method === 'GET' && entry.path === path);
      expect(call?.query).toEqual({ 'location[directory]': WORKSPACE.cwd });
    }
    await agent.dispose();
  });

  it('starts a fresh session on its agent model, then reports the one the step started serving', async () => {
    // A session record without a model (a fresh Morse-opened session): the build
    // agent is configured with `flint-40b-free`, so that is the model the first
    // prompt will use, and the panel names it before the run starts.
    const { agent, stream, events } = await harness({
      handler: (method, path, query) => {
        if (method === 'POST' && path === '/session') {
          return sessionInfo({ model: undefined });
        }
        if (method === 'GET' && /^\/session\/ses_[^/]+$/.test(path)) {
          return sessionInfo({ model: undefined });
        }
        return defaultHandler()(method, path, query, undefined);
      },
    });
    const before = await agent.state();
    expect(before.model).toMatchObject({ provider: 'opencode', id: 'flint-40b-free' });

    const step = (id: string): OpenCodeEvent => ({
      type: 'session.step.started',
      data: {
        sessionID: 'ses_1',
        assistantMessageID: 'msg_1',
        agent: 'build',
        model: { id, providerID: 'opencode' },
      },
      created: 1_000,
    });
    // The step served the model already named: nothing to correct, nothing said.
    stream.emit('ses_1', step('flint-40b-free'));
    const served = await agent.state();
    expect(served.model).toMatchObject({
      provider: 'opencode',
      id: 'flint-40b-free',
      name: 'Flint 40B Free',
    });
    expect(served.availableThinkingLevels).toEqual(['low', 'medium', 'high']);
    expect(events.filter((event) => event.type === 'agent/notice')).toEqual([]);

    // A silent fallback (the server could not resolve the configured model and
    // moved to another) is said out loud, not swapped into the label unnoticed.
    stream.emit('ses_1', step('plain-model'));
    expect((await agent.state()).model).toMatchObject({
      provider: 'opencode',
      id: 'plain-model',
    });
    const notices = events.filter((event) => event.type === 'agent/notice');
    expect(notices).toHaveLength(1);
    expect((notices[0] as { text: string }).text).toContain('opencode/plain-model');
    await agent.dispose();
  });

  it('keeps the chosen thinking level while a step serves the same model', async () => {
    const { agent, stream } = await harness();
    await agent.setThinkingLevel('high');

    // Every assistant step announces its model; the variant it runs with is
    // the session's own pick and is not part of the step payload.
    stream.emit('ses_1', {
      type: 'session.step.started',
      data: {
        sessionID: 'ses_1',
        assistantMessageID: 'msg_1',
        agent: 'build',
        model: { id: 'flint-40b-free', providerID: 'opencode' },
      },
      created: 1_000,
    });

    expect((await agent.state()).thinkingLevel).toBe('high');
    await agent.dispose();
  });

  it("seeds a fresh session with its agent's configured model", async () => {
    const { agent } = await harness({
      handler: (method, path, query) => {
        if (method === 'POST' && path === '/session') return sessionInfo({ model: undefined });
        if (method === 'GET' && /^\/session\/ses_[^/]+$/.test(path)) {
          return sessionInfo({ model: undefined });
        }
        return defaultHandler()(method, path, query, undefined);
      },
    });
    expect((await agent.state()).model).toMatchObject({
      provider: 'opencode',
      id: 'flint-40b-free',
    });
    await agent.dispose();
  });

  it('replaces the model when a never-prompted session switches to another agent', async () => {
    const agents = [
      {
        id: 'build',
        name: 'Build',
        mode: 'primary',
        hidden: false,
        model: { id: 'flint-40b-free', providerID: 'opencode' },
      },
      {
        id: 'plan',
        name: 'Plan',
        mode: 'primary',
        hidden: false,
        model: { id: 'plain-model', providerID: 'opencode' },
      },
    ];
    let current = 'build';
    const { agent } = await harness({
      handler: (method, path, query, body) => {
        if (method === 'POST' && path.endsWith('/agent')) {
          current = (body as { agent: string }).agent;
          return undefined;
        }
        if (method === 'GET' && /^\/session\/ses_[^/]+$/.test(path)) {
          return sessionInfo({ agent: current, model: undefined });
        }
        if (method === 'GET' && path === '/agent') return agents;
        return defaultHandler()(method, path, query, undefined);
      },
    });
    await agent.setMode('plan');
    expect((await agent.state()).model).toMatchObject({ id: 'plain-model' });
    await agent.dispose();
  });

  it('refreshes catalogs without losing a still-valid current model', async () => {
    const { agent, api } = await harness();
    await agent.refreshConfig();
    expect(api.calls.some((call) => call.method === 'GET' && call.path === '/model')).toBe(true);
    expect((await agent.state()).model).toMatchObject({ id: 'flint-40b-free' });
    await agent.dispose();
  });

  it('keeps every catalog when a reload reads nothing', async () => {
    let readable = true;
    const base = defaultHandler();
    const { agent } = await harness({
      handler: (method, path, query, body) => {
        if (
          !readable &&
          method === 'GET' &&
          ['/model', '/agent', '/command', '/skill'].includes(path)
        ) {
          return [];
        }
        return base(method, path, query, body);
      },
    });
    const initial = await agent.state();
    expect(initial.availableModels?.length).toBeGreaterThan(0);

    // A starting project answers with nothing; an empty answer is a failed read,
    // not "this configuration has no models or commands".
    readable = false;
    await agent.refreshConfig();

    const state = await agent.state();
    expect(state.availableModels).toEqual(initial.availableModels);
    expect(state.availableCommands).toEqual(initial.availableCommands);
    expect(state.availableModes).toEqual(initial.availableModes);
    // The kept model map still resolves the model on screen.
    expect(state.model).toMatchObject({ id: 'flint-40b-free' });
    await agent.dispose();
  });

  it('keeps the command palette when one of its catalogs fails', async () => {
    let broken = false;
    const base = defaultHandler();
    const { agent } = await harness({
      handler: (method, path, query, body) => {
        if (broken && method === 'GET' && path === '/skill') {
          return Promise.reject(new Error('skills are down'));
        }
        return base(method, path, query, body);
      },
    });
    const initial = await agent.state();

    // `/command` answered, but the palette is only as good as both halves; a
    // half-answer must not replace the working list.
    broken = true;
    await agent.refreshConfig();
    expect((await agent.state()).availableCommands).toEqual(initial.availableCommands);
    await agent.dispose();
  });

  it('refreshes the model and command catalogs when the mode picker refreshes', async () => {
    let extras = false;
    const base = defaultHandler();
    const { agent } = await harness({
      handler: (method, path, query, body) => {
        if (extras && method === 'GET' && path === '/model') {
          return [MODELS[1]];
        }
        if (extras && method === 'GET' && path === '/command') {
          return [{ name: 'pr', description: 'open a pull request' }];
        }
        if (extras && method === 'GET' && path === '/skill') {
          return [];
        }
        return base(method, path, query, body);
      },
    });
    expect((await agent.state()).availableModels?.map((model) => model.id)).toContain(
      'flint-40b-free',
    );

    extras = true;
    await agent.refreshModes();

    // The mode picker reads the whole config, so a model or command added by the
    // same reload is picked up too.
    const state = await agent.state();
    expect(state.availableModels?.map((model) => model.id)).toContain('plain-model');
    expect(state.availableCommands.map((command) => command.name)).toEqual(['pr']);
    await agent.dispose();
  });

  it('never leaves a model outside the picker when a reload drops it', async () => {
    let models = MODELS;
    const base = defaultHandler();
    const { agent } = await harness({
      handler: (method, path, query, body) => {
        if (method === 'GET' && path === '/model') return models;
        return base(method, path, query, body);
      },
    });
    expect((await agent.state()).model).toMatchObject({ id: 'flint-40b-free' });

    // The reload drops flint. The agent still names it and the server default is
    // flint too, so it is the model that will serve: it is appended to the
    // picker, the same rule `open` applies, never shown outside it.
    models = [MODELS[1]];
    await agent.refreshConfig();

    const state = await agent.state();
    expect(state.model).toMatchObject({ id: 'flint-40b-free' });
    expect(state.availableModels?.map((model) => model.id)).toContain('flint-40b-free');
    await agent.dispose();
  });

  it('stops naming a model the fresh catalog dropped when nothing can replace it', async () => {
    let dropped = false;
    const base = defaultHandler();
    const { agent } = await harness({
      handler: (method, path, query, body) => {
        if (dropped && method === 'GET' && path === '/model') return [MODELS[1]];
        if (dropped && method === 'GET' && path === '/model/default') return null;
        return base(method, path, query, body);
      },
    });
    expect((await agent.state()).model).toMatchObject({ id: 'flint-40b-free' });

    dropped = true;
    await agent.refreshConfig();

    // `/model` no longer lists flint, its agent entry resolves to nothing in the
    // catalog and there is no server default: the panel names no model rather
    // than one the picker cannot offer.
    const state = await agent.state();
    expect(state.model).toBeUndefined();
    expect(state.availableThinkingLevels).toEqual([]);
    await agent.dispose();
  });

  it('re-applies a still-valid model from the fresh catalog', async () => {
    const renamed: ApiModel = {
      id: 'flint-40b-free',
      providerID: 'opencode',
      name: 'Flint 40B Renamed',
      variants: [{ id: 'high' }],
      limit: { context: 1_000, output: 500 },
    };
    let refreshed = false;
    const base = defaultHandler();
    const { agent } = await harness({
      handler: (method, path, query, body) => {
        if (!refreshed) {
          return base(method, path, query, body);
        }
        // The catalog is fresh, but the session record read fails: the model on
        // screen still has to pick up the new name, limits and variants.
        if (method === 'GET' && /^\/session\/ses_[^/]+$/.test(path)) {
          return Promise.reject(new Error('record unavailable'));
        }
        if (method === 'GET' && path === '/model') return [renamed];
        return base(method, path, query, body);
      },
    });

    refreshed = true;
    await agent.refreshConfig();

    const state = await agent.state();
    expect(state.model).toMatchObject({
      id: 'flint-40b-free',
      name: 'Flint 40B Renamed',
      contextWindow: 1_000,
    });
    // The old `medium` level left with the variants it belonged to.
    expect(state.availableThinkingLevels).toEqual(['high']);
    expect(state.thinkingLevel).toBe('high');
    await agent.dispose();
  });

  it('keeps the session mode when a reload no longer lists it', async () => {
    const { agent } = await harness({
      handler: (method, path, query) => {
        if (method === 'GET' && /^\/session\/ses_[^/]+$/.test(path)) {
          return sessionInfo({ agent: 'plan', model: undefined });
        }
        if (method === 'GET' && path === '/agent') {
          return [{ id: 'build', name: 'Build', mode: 'primary', hidden: false }];
        }
        return defaultHandler()(method, path, query, undefined);
      },
    });
    await agent.refreshConfig();
    const state = await agent.state();
    expect(state.availableModes?.map((mode) => mode.id)).toEqual(['build']);
    expect(state.mode).toBe('plan');
    await agent.dispose();
  });

  it('reports a running turn to the config guard and releases the session on dispose', async () => {
    const guard = {
      setStreaming: vi.fn(),
      forget: vi.fn(),
    } as unknown as OpenCodeConfigGuard;
    const { agent, stream } = await harness({ guard });

    stream.emit('ses_1', {
      type: 'session.execution.started',
      data: { sessionID: 'ses_1' },
      created: 60,
    });
    expect(guard.setStreaming).toHaveBeenCalledWith('ses_1', true);

    stream.emit('ses_1', {
      type: 'session.execution.succeeded',
      data: { sessionID: 'ses_1' },
      created: 61,
    });
    expect(guard.setStreaming).toHaveBeenCalledWith('ses_1', false);

    await agent.dispose();
    expect(guard.forget).toHaveBeenCalledWith('ses_1');
  });

  it('moves its guard booking with a forked session', async () => {
    const guard = {
      setStreaming: vi.fn(),
      forget: vi.fn(),
    } as unknown as OpenCodeConfigGuard;
    const { agent } = await harness({ guard });

    await agent.fork('msg_1');
    // The old id is released, and the new one carries the live streaming truth.
    expect(guard.forget).toHaveBeenCalledWith('ses_1');
    expect(guard.setStreaming).toHaveBeenCalledWith('ses_2', false);
    await agent.dispose();
  });

  it('stops a child through the parent without touching the parent run', async () => {
    const { agent, stream, api } = await harness();

    stream.emit('ses_1', {
      type: 'session.tool.called',
      data: {
        sessionID: 'ses_1',
        id: 'call_1',
        name: 'task',
        input: { prompt: 'Explore' },
        metadata: { sessionID: 'ses_kid' },
      },
      created: 60,
    });
    await new Promise((resolve) => setTimeout(resolve, 0));

    await agent.abortChild('ses_kid');
    expect(api.calls.filter((call) => call.path.endsWith('/interrupt'))).toEqual([
      expect.objectContaining({ method: 'POST', path: '/session/ses_kid/interrupt' }),
    ]);

    // An id this session never named cannot be stopped through it.
    await agent.abortChild('ses_unknown');
    expect(api.calls.filter((call) => call.path.endsWith('/interrupt'))).toHaveLength(1);
    await agent.abort();
    expect(api.calls.at(-1)).toMatchObject({ path: '/session/ses_1/interrupt' });
    await agent.dispose();
  });

  it('reports a background subagent from its own session after the task row closed', async () => {
    const { agent, stream, events } = await harness();

    // The `task` call names its child and returns at once: OpenCode subagents
    // run on in the background, so the row says nothing about how long they run.
    stream.emit('ses_1', {
      type: 'session.tool.called',
      data: {
        sessionID: 'ses_1',
        id: 'call_1',
        name: 'task',
        input: { prompt: 'Explore the repo' },
        metadata: { sessionID: 'ses_kid', agent: 'explore' },
      },
      created: 60,
    });
    stream.emit('ses_1', {
      type: 'session.tool.success',
      data: { sessionID: 'ses_1', id: 'call_1' },
      created: 61,
    });
    expect(events.filter((event) => event.type === 'agent/tool-end')).toHaveLength(1);
    expect(stream.subscriptions.map((entry) => entry.sessionID)).toContain('ses_kid');

    stream.emit('ses_kid', {
      type: 'session.execution.started',
      data: { sessionID: 'ses_kid' },
      created: 62,
    });
    stream.emit('ses_kid', { type: 'session.idle', data: { sessionID: 'ses_kid' }, created: 63 });

    expect(events.filter((event) => event.type === 'agent/child')).toEqual([
      {
        type: 'agent/child',
        at: 62,
        childSession: { sessionId: 'ses_kid', agent: 'explore' },
        running: true,
      },
      {
        type: 'agent/child',
        at: 63,
        childSession: { sessionId: 'ses_kid', agent: 'explore' },
        running: false,
      },
    ]);

    await agent.dispose();
    expect(stream.subscriptions.map((entry) => entry.sessionID)).not.toContain('ses_kid');
  });

  it('takes a child the record still shows as busy as running, and lets its idle report win', async () => {
    const fallback = defaultHandler();
    const { agent, stream, events } = await harness({
      handler: (method, path, query, body) =>
        method === 'GET' && path === '/session/ses_kid'
          ? sessionInfo({ id: 'ses_kid', time: { created: 1_000, busy: 2_500 } })
          : fallback(method, path, query, body),
    });
    const reports = () => events.filter((event) => event.type === 'agent/child');

    // The child usually starts before the tool names it, so its start event is
    // missed; the record is what says it is still working.
    stream.emit('ses_1', {
      type: 'session.tool.success',
      data: { sessionID: 'ses_1', id: 'call_1', name: 'task', metadata: { sessionID: 'ses_kid' } },
      created: 60,
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(reports()).toEqual([
      {
        type: 'agent/child',
        at: expect.any(Number),
        childSession: { sessionId: 'ses_kid' },
        running: true,
      },
    ]);

    stream.emit('ses_kid', { type: 'session.idle', data: { sessionID: 'ses_kid' }, created: 61 });
    expect(reports().at(-1)).toMatchObject({ running: false, at: 61 });
    await agent.dispose();
  });

  it('settles a child whose idle frame was lost when the stream reconnects', async () => {
    let active: Record<string, unknown> = { ses_kid: {} };
    const fallback = defaultHandler();
    const { agent, stream, events } = await harness({
      handler: (method, path, query, body) =>
        method === 'GET' && path === '/session/active'
          ? active
          : fallback(method, path, query, body),
    });
    const reports = () => events.filter((event) => event.type === 'agent/child');
    const flush = (): Promise<unknown> => new Promise((resolve) => setTimeout(resolve, 0));

    stream.emit('ses_1', {
      type: 'session.tool.called',
      data: {
        sessionID: 'ses_1',
        id: 'call_1',
        name: 'task',
        input: { prompt: 'Explore' },
        metadata: { sessionID: 'ses_kid' },
      },
      created: 60,
    });
    await flush();
    stream.emit('ses_kid', {
      type: 'session.execution.started',
      data: { sessionID: 'ses_kid' },
      created: 60,
    });
    expect(reports().at(-1)).toMatchObject({ running: true, childSession: { sessionId: 'ses_kid' } });

    stream.emit('ses_1', { type: 'stream.connected', data: {}, created: 61 });
    await flush();
    // The engine still lists the child: an idle must not be invented.
    expect(reports()).toHaveLength(1);

    active = {};
    stream.emit('ses_1', { type: 'stream.connected', data: {}, created: 62 });
    await flush();
    expect(reports().at(-1)).toMatchObject({ running: false, childSession: { sessionId: 'ses_kid' } });

    // A later check does not repeat a settlement the host already knows.
    stream.emit('ses_1', { type: 'stream.connected', data: {}, created: 63 });
    await flush();
    expect(reports()).toHaveLength(2);
    await agent.dispose();
  });

  it('opens a session the engine is still running as streaming, and ends the run at its end', async () => {
    const guard = {
      setStreaming: vi.fn(),
      forget: vi.fn(),
    } as unknown as OpenCodeConfigGuard;
    const fallback = defaultHandler();
    const { agent, stream, events } = await harness({
      guard,
      sessionId: 'ses_1',
      handler: (method, path, query, body) =>
        method === 'GET' && path === '/session/ses_1'
          ? sessionInfo({ time: { created: 1_000, updated: 2_000, busy: 2_500 } })
          : fallback(method, path, query, body),
    });

    expect(await agent.state()).toMatchObject({ streaming: true });
    expect(guard.setStreaming).toHaveBeenCalledWith('ses_1', true);

    // Opened mid-run, the start was never seen; the end must still close the run.
    stream.emit('ses_1', {
      type: 'session.execution.succeeded',
      data: { sessionID: 'ses_1' },
      created: 70,
    });
    expect(events).toContainEqual({ type: 'agent/run-end', at: 70, reason: 'settled' });
    expect(await agent.state()).toMatchObject({ streaming: false });

    // A busy time followed by an idle one is a finished session; a record with
    // no busy time is unknown, and is never taken as running.
    expect(sessionBusy({ time: { busy: 1_000, idle: 2_000 } })).toBe(false);
    expect(sessionBusy({ time: { busy: 1_000, idle: 1_000 } })).toBe(true);
    expect(sessionBusy({ time: { idle: 2_000 } })).toBeUndefined();
    expect(sessionBusy({ time: { created: 1_000 } })).toBeUndefined();
    expect(sessionBusy(undefined)).toBeUndefined();
    await agent.dispose();
  });

  it('seeds the usage panel counts and speed from the stored messages', async () => {
    const { agent, stream } = await harness({
      handler: (method, path) => {
        if (method === 'GET' && path.endsWith('/message')) {
          return {
            data: [
              {
                id: 'msg_a',
                type: 'assistant',
                time: { created: 1_000, completed: 3_000 },
                tokens: { input: 120, output: 100, reasoning: 0, cache: { read: 0, write: 0 } },
                content: [
                  { type: 'text', text: 'done' },
                  { type: 'tool', id: 'tool_1', name: 'read', state: { status: 'completed' } },
                ],
              },
              { id: 'msg_u', type: 'user', time: { created: 500 }, text: 'count them' },
              { id: 'msg_i', type: 'idle', time: { created: 400 } },
            ],
          };
        }
        return defaultHandler()(method, path, undefined, undefined);
      },
    });

    // The message walk runs on the state refresh a connect triggers.
    stream.emit('ses_1', {
      type: 'stream.connected',
      data: { sessionID: 'ses_1' },
      created: Date.now(),
    });
    await new Promise((resolve) => setTimeout(resolve, 0));

    const state = await agent.state();
    // The idle row stays out of the counts.
    expect(state.counts).toEqual({
      userMessages: 1,
      assistantMessages: 1,
      toolCalls: 1,
      toolResults: 1,
      totalMessages: 2,
    });
    // 100 output tokens across the message's 2s span.
    expect(state.speed).toEqual({
      avgTokensPerSecond: 50,
      peakTokensPerSecond: 50,
      slowestTokensPerSecond: 50,
    });
    expect(state.lastUsage).toMatchObject({ inputTokens: 120, outputTokens: 100 });
    await agent.dispose();
  });

  it('resumes by id instead of creating a second session', async () => {
    const { agent, api } = await harness({ sessionId: 'ses_9' });
    expect(api.calls.some((call) => call.method === 'POST' && call.path === '/session')).toBe(
      false,
    );
    expect(api.calls[0]).toMatchObject({ method: 'GET', path: '/session/ses_9' });
    expect((await agent.state()).sessionId).toBe('ses_9');
    await agent.dispose();
  });

  it('creates in the chosen mode and omits the field when none was chosen', async () => {
    const plain = await harness();
    expect(plain.api.calls[0]).toMatchObject({
      method: 'POST',
      path: '/session',
      body: { location: { directory: WORKSPACE.cwd } },
    });
    expect((plain.api.calls[0]?.body as Record<string, unknown>)['agent']).toBeUndefined();
    await plain.agent.dispose();

    const planned = await harness({ mode: 'plan' });
    expect(planned.api.calls[0]).toMatchObject({
      method: 'POST',
      path: '/session',
      body: { location: { directory: WORKSPACE.cwd }, agent: 'plan' },
    });
    await planned.agent.dispose();
  });

  it('switches the live agent and refuses one the configuration does not offer', async () => {
    const { agent, api } = await harness();
    await agent.setMode('plan');

    expect(
      api.calls.find((call) => call.method === 'POST' && call.path === '/session/ses_1/agent'),
    ).toMatchObject({
      body: { agent: 'plan' },
    });
    expect((await agent.state()).mode).toBe('plan');
    await expect(agent.setMode('missing')).rejects.toBeInstanceOf(UnsupportedByHostError);
    await agent.dispose();
  });

  it('re-reads the agent list and keeps a current mode that still exists', async () => {
    let includePlan = true;
    let currentAgent = 'build';
    const base = defaultHandler();
    const handler: Handler = (method, path, query, body) => {
      if (method === 'POST' && path.endsWith('/agent')) {
        currentAgent = (body as { agent: string }).agent;
        return undefined;
      }
      if (method === 'GET' && /^\/session\/ses_[^/]+$/.test(path)) {
        return sessionInfo({ agent: currentAgent });
      }
      if (method === 'GET' && path === '/agent') {
        return [
          { id: 'build', name: 'Build', mode: 'primary' },
          ...(includePlan ? [{ id: 'plan', name: 'Plan', mode: 'primary' }] : []),
        ];
      }
      return base(method, path, query, body);
    };
    const { agent } = await harness({ handler });
    await agent.setMode('plan');
    includePlan = false;
    await agent.refreshModes();

    expect((await agent.state()).availableModes?.map((mode) => mode.id)).toEqual(['build']);
    // OpenCode may still hold the mode on the session; Morse does not force a
    // different one behind the reader's back.
    expect((await agent.state()).mode).toBe('plan');
    await agent.dispose();
  });

  it('re-reads a changed configured default without changing the current mode', async () => {
    let defaultAgent = 'build';
    const handler: Handler = (method, path, query, body) => {
      if (method === 'GET' && path === '/config') {
        return [{ type: 'document', info: { default_agent: defaultAgent } }];
      }
      return defaultHandler()(method, path, query, body);
    };
    const { agent } = await harness({ handler });
    expect((await agent.state()).availableModes?.find((mode) => mode.default)?.id).toBe('build');

    defaultAgent = 'plan';
    await agent.refreshModes();

    expect((await agent.state()).availableModes?.find((mode) => mode.default)?.id).toBe('plan');
    expect((await agent.state()).mode).toBe('build');
    await agent.dispose();
  });

  it('keeps the mode list when a refresh cannot read it', async () => {
    let available = true;
    const handler: Handler = (method, path, query, body) => {
      if (method === 'GET' && path === '/agent') {
        return available
          ? [
              { id: 'build', name: 'Build', mode: 'primary' },
              { id: 'plan', name: 'Plan', mode: 'primary' },
            ]
          : [];
      }
      return defaultHandler()(method, path, query, body);
    };
    const { agent } = await harness({ handler });

    available = false;
    await agent.refreshModes();

    // An empty answer is a failed read, not "this configuration has no modes".
    expect((await agent.state()).availableModes?.map((mode) => mode.id)).toEqual(['build', 'plan']);
    await agent.dispose();
  });

  it('restores the mode list on reconnect after an unreadable open', async () => {
    let readable = false;
    const handler: Handler = (method, path, query, body) => {
      if (method === 'GET' && path === '/agent') {
        return readable ? [{ id: 'build', name: 'Build', mode: 'primary' }] : [];
      }
      return defaultHandler()(method, path, query, body);
    };
    const { agent, stream } = await harness({ handler });
    expect((await agent.state()).availableModes ?? []).toEqual([]);

    readable = true;
    stream.emit('ses_1', {
      type: 'stream.connected',
      data: { sessionID: 'ses_1' },
      created: Date.now(),
    });
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect((await agent.state()).availableModes?.map((mode) => mode.id)).toEqual(['build']);
    expect((await agent.state()).mode).toBe('build');
    await agent.dispose();
  });

  it('observes an agent another OpenCode client changed', async () => {
    let agentId = 'build';
    const handler: Handler = (method, path, query, body) => {
      if (method === 'GET' && /^\/session\/ses_[^/]+$/.test(path)) {
        return sessionInfo({ id: 'ses_1', agent: agentId });
      }
      return defaultHandler()(method, path, query, body);
    };
    const { agent, stream } = await harness({ handler });
    expect((await agent.state()).mode).toBe('build');

    agentId = 'plan';
    stream.emit('ses_1', {
      type: 'stream.connected',
      data: { sessionID: 'ses_1' },
      created: Date.now(),
    });
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect((await agent.state()).mode).toBe('plan');
    await agent.dispose();
  });

  it('queues a follow-up, steers a new prompt, and reports each disposition', async () => {
    const { agent, api } = await harness();

    expect(await agent.prompt('hello', 'new')).toBe('started');
    expect(await agent.prompt('later', 'followUp')).toBe('started');
    const prompts = api.calls.filter((call) => call.path.endsWith('/prompt'));
    expect(prompts[0]?.body).toEqual({ text: 'hello' });
    expect(prompts[1]?.body).toEqual({ text: 'later', delivery: 'queue' });
    await agent.dispose();
  });

  it('turns pins into mention lines instead of losing them', async () => {
    const text = appendPinMentions('look here', [
      { path: 'src/app.ts', startLine: 4, endLine: 9, note: 'the bug' },
      {
        path: 'src/app.ts',
        startLine: 18,
        endLine: 18,
        startColumn: 45,
        endColumn: 79,
        characters: 35,
        text: 'the highlighted words of one line',
      },
      { path: 'README.md' },
    ]);
    expect(text).toBe(
      [
        'look here',
        '',
        '@src/app.ts:4-9',
        '  > the bug',
        '@src/app.ts:18:45-18:79',
        '  | the highlighted words of one line',
        '@README.md',
      ].join('\n'),
    );
    expect(appendPinMentions('', [{ path: 'a.ts' }])).toBe('@a.ts');
    // A cross-line range carries no excerpt — the agent reads the range.
    expect(
      appendPinMentions('', [
        {
          path: 'src/app.ts',
          startLine: 18,
          startColumn: 45,
          endLine: 20,
          endColumn: 12,
          text: 'not generated across lines',
        },
      ]),
    ).toBe('@src/app.ts:18:45-20:12');
  });

  it('writes image attachments as files the server can read, and cleans them up', async () => {
    const { agent, api } = await harness();
    const image = { data: Buffer.from('png-bytes').toString('base64'), mimeType: 'image/png' };

    await agent.prompt('look', 'new', [image]);
    const prompt = api.calls.find((call) => call.path.endsWith('/prompt'));
    const files = (prompt?.body as { files?: { uri: string }[] } | undefined)?.files;
    expect(files).toHaveLength(1);
    const uri = files?.[0]?.uri ?? '';
    expect(uri.startsWith('file:')).toBe(true);
    const path = decodeURIComponent(new URL(uri).pathname);
    expect(existsSync(path)).toBe(true);
    created.push(path);

    await agent.dispose();
    expect(existsSync(path)).toBe(false);
  });

  it('moves the model and its declared level to the wire, and refuses an undeclared one', async () => {
    const { agent, api } = await harness();

    await agent.setThinkingLevel('high');
    expect(api.calls.at(-1)).toMatchObject({
      method: 'POST',
      path: '/session/ses_1/model',
      body: { model: { id: 'flint-40b-free', providerID: 'opencode', variant: 'high' } },
    });
    expect((await agent.state()).thinkingLevel).toBe('high');

    await agent.setModel({ provider: 'opencode', id: 'plain-model', name: 'Plain Model' });
    expect(api.calls.at(-1)).toMatchObject({
      method: 'POST',
      path: '/session/ses_1/model',
      body: { model: { id: 'plain-model', providerID: 'opencode' } },
    });
    const state = await agent.state();
    expect(state.availableThinkingLevels).toEqual([]);
    // The old level does not pretend to apply to a model with no variants.
    expect(state.thinkingLevel).toBe('off');

    await expect(agent.setThinkingLevel('high')).rejects.toBeInstanceOf(UnsupportedByHostError);
    await agent.dispose();
  });

  it('pages history past a bookkeeping-only page and returns each page oldest-first', async () => {
    const user: ApiMessage = {
      id: 'msg_u',
      type: 'user',
      time: { created: 1 },
      text: 'count them',
    };
    const assistant: ApiMessage = {
      id: 'msg_a',
      type: 'assistant',
      time: { created: 2 },
      content: [{ type: 'text', text: '5' }],
    };
    const { agent } = await harness({
      handler: (method, path, query) => {
        if (method === 'GET' && path.endsWith('/message')) {
          if (query?.['cursor'] === undefined) {
            // The newest page is only bookkeeping, with a cursor to keep going.
            return {
              data: [
                { id: 'msg_idle', type: 'idle', time: { created: 3 } },
                { id: 'msg_switch', type: 'model-switched', time: { created: 3 } },
              ],
              cursor: { next: 'older' },
            };
          }
          if (query?.['cursor'] === 'older') {
            return { data: [assistant, user], cursor: { next: 'oldest' } };
          }
          return { data: [] };
        }
        return defaultHandler()(method, path, query, undefined);
      },
    });

    const page = await agent.history({ limit: 10 });
    expect(page.entries.map((entry) => entry.role)).toEqual(['user', 'assistant']);
    expect(page.entries.at(-1)).toMatchObject({ role: 'assistant', text: '5' });
    expect(page.hasOlder).toBe(true);
    expect(page.before).toBe('oldest');
    await agent.dispose();
  });

  it('lists every user message, including one with no text', async () => {
    const messages: ApiMessage[] = [
      { id: 'msg_4', type: 'user', time: { created: 4 }, text: '' },
      { id: 'msg_3', type: 'user', time: { created: 3 }, text: 'third' },
      { id: 'msg_2', type: 'assistant', time: { created: 2 }, content: [] },
      { id: 'msg_1', type: 'user', time: { created: 1 }, text: 'first' },
    ];
    const { agent } = await harness({
      handler: (method, path, query) =>
        method === 'GET' && path.endsWith('/message')
          ? { data: messages, cursor: {} }
          : defaultHandler()(method, path, query, undefined),
    });
    expect(await agent.userMessages()).toEqual([
      { entryId: 'msg_1', text: 'first' },
      { entryId: 'msg_3', text: 'third' },
      { entryId: 'msg_4', text: '' },
    ]);
    await agent.dispose();
  });

  it('forks onto the new engine session and moves its stream subscription there', async () => {
    const { agent, api, stream } = await harness();
    expect(stream.subscriptions.map((entry) => entry.sessionID)).toEqual(['ses_1']);

    const forked = await agent.fork('msg_1');
    expect(forked).toEqual({ text: 'the dropped prompt', cancelled: false });
    expect(api.calls.find((call) => call.path.endsWith('/fork'))?.body).toEqual({
      before: 'msg_1',
    });
    expect((await agent.state()).sessionId).toBe('ses_2');
    expect(stream.subscriptions.map((entry) => entry.sessionID)).toEqual(['ses_2']);
    await agent.dispose();
  });

  it('rewrites in place: stages and commits a revert without forking', async () => {
    const { agent, api, stream } = await harness();
    const before = api.calls.length;
    const rewritten = await agent.rewrite('msg_1');
    expect(rewritten).toEqual({ text: 'the dropped prompt', cancelled: false });
    const posts = api.calls
      .slice(before)
      .filter((call) => call.method === 'POST')
      .map((call) => call.path);
    expect(posts).toEqual([
      '/session/ses_1/revert/stage',
      '/session/ses_1/revert/commit',
    ]);
    expect(api.calls.find((call) => call.path.endsWith('/revert/stage'))?.body).toEqual({
      messageID: 'msg_1',
    });
    // The session did not move, so the stream subscription did not either.
    expect((await agent.state()).sessionId).toBe('ses_1');
    expect(stream.subscriptions.map((entry) => entry.sessionID)).toEqual(['ses_1']);
    await agent.dispose();
  });

  it('clears a staged revert when the commit fails, leaving nothing half-applied', async () => {
    const { agent, api } = await harness({
      handler: (method, path, query, body) => {
        if (method === 'POST' && path.endsWith('/revert/commit')) {
          throw new Error('revert busy');
        }
        return defaultHandler()(method, path, query, body);
      },
    });
    await expect(agent.rewrite('msg_1')).rejects.toThrow('revert busy');
    expect(api.calls.find((call) => call.path.endsWith('/revert'))).toMatchObject({
      method: 'DELETE',
    });
    await agent.dispose();
  });

  it('clones the full conversation onto a new session when there is no boundary', async () => {
    const { agent, api, stream } = await harness();
    const cloned = await agent.clone();
    expect(cloned).toEqual({ cancelled: false });
    expect(api.calls.find((call) => call.path.endsWith('/fork'))?.body).toBeUndefined();
    expect((await agent.state()).sessionId).toBe('ses_2');
    expect(stream.subscriptions.map((entry) => entry.sessionID)).toEqual(['ses_2']);
    await agent.dispose();
  });

  it('compacts without custom instructions but says they were not sent', async () => {
    const { agent, api, stream, events } = await harness();
    const running = agent.compact('focus on the parser');
    // The response only admits the request; the compaction itself ends on the
    // stream, so the promise must still be open here.
    await Promise.resolve();
    stream.emit('ses_1', { type: 'session.compaction.ended', data: { text: 'summary' }, created: 1 });
    await running;
    expect(api.calls.find((call) => call.path.endsWith('/compact'))).toBeDefined();
    expect(events.find((event) => event.type === 'agent/notice')).toMatchObject({
      level: 'warn',
      text: expect.stringContaining('does not accept custom compaction instructions'),
    });
    await agent.dispose();
  });

  it('does not call a compaction done until the engine says it ended', async () => {
    const { agent, stream } = await harness();
    let done = false;
    const running = agent.compact().then(() => {
      done = true;
    });

    // The POST has been answered long before the rewrite exists.
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(done).toBe(false);

    stream.emit('ses_1', { type: 'session.compaction.ended', data: { text: 'summary' }, created: 1 });
    await running;
    expect(done).toBe(true);
    await agent.dispose();
  });

  it('reports a compaction the engine could not finish instead of claiming one', async () => {
    const { agent, stream } = await harness();
    const running = agent.compact();
    stream.emit('ses_1', {
      type: 'session.compaction.failed',
      data: { error: { type: 'compaction.unavailable', message: 'Nothing to compact yet' } },
      created: 1,
    });

    await expect(running).rejects.toThrow('Nothing to compact yet');
    await agent.dispose();
  });

  it('interrupts a running turn through the server endpoint', async () => {
    const { agent, api } = await harness();
    await agent.abort();
    expect(api.calls.at(-1)).toMatchObject({ method: 'POST', path: '/session/ses_1/interrupt' });
    await agent.dispose();
  });

  it('detaches on dispose without interrupting or deleting the server session', async () => {
    const { agent, api, stream } = await harness();
    const before = api.calls.length;
    await agent.dispose();
    expect(stream.subscriptions).toEqual([]);
    expect(api.calls.slice(before).filter((call) => call.method !== 'GET')).toEqual([]);
  });

  it('folds streamed events into transcript events and state', async () => {
    const { agent, stream, events } = await harness();

    stream.emit('ses_1', {
      type: 'session.execution.started',
      data: { sessionID: 'ses_1' },
      created: 10,
    });
    stream.emit('ses_1', {
      type: 'session.text.delta',
      data: { sessionID: 'ses_1', delta: 'hello' },
      created: 11,
    });
    stream.emit('ses_1', {
      type: 'session.step.streamed',
      data: { sessionID: 'ses_1' },
      created: 12,
    });
    stream.emit('ses_1', {
      type: 'session.execution.succeeded',
      data: { sessionID: 'ses_1' },
      created: 13,
    });

    // The state that clears `streaming` must land before the run-end: host-side
    // consumers (the shared queue) read the state at that moment to decide
    // whether the next queued prompt can go out.
    expect(events.map((event) => event.type)).toEqual([
      'agent/state',
      'agent/run-start',
      'agent/delta',
      'agent/message',
      'agent/state',
      'agent/run-end',
    ]);
    const ended = events.find((event) => event.type === 'agent/state' && !event.state.streaming);
    expect(ended).toBeDefined();
    expect(events.indexOf(ended!) < events.findIndex((event) => event.type === 'agent/run-end')).toBe(true);
    const state = await agent.state();
    expect(state.streaming).toBe(false);
    await agent.dispose();
  });

  it('moves the context ring as a step reports its tokens', async () => {
    const { agent, stream } = await harness();

    stream.emit('ses_1', {
      type: 'session.execution.started',
      data: { sessionID: 'ses_1' },
      created: 10,
    });
    stream.emit('ses_1', {
      type: 'session.step.ended',
      data: {
        sessionID: 'ses_1',
        tokens: { input: 1_000, output: 200, reasoning: 0, cache: { read: 100, write: 50 } },
      },
      created: 11,
    });

    // OpenCode's sidebar counts the answer's whole footprint — prompt, output,
    // reasoning and the cache it read and wrote — against the model's window.
    expect((await agent.state()).contextUsage).toEqual({
      tokens: 1_350,
      contextWindow: 262_144,
      percent: 0.5,
    });
    await agent.dispose();
  });

  it('restores the context ring from the newest answer when a session is opened', async () => {
    const { agent, stream } = await harness({
      handler: (method, path, query, body) => {
        if (method === 'GET' && path === '/session/ses_1/message') {
          return {
            data: [
              { id: 'msg_idle', type: 'idle', time: { created: 3 } },
              {
                id: 'msg_a',
                type: 'assistant',
                time: { created: 2 },
                tokens: {
                  input: 2_000,
                  output: 120,
                  reasoning: 0,
                  cache: { read: 400, write: 0 },
                },
              },
            ],
          };
        }
        return defaultHandler()(method, path, query, body);
      },
    });

    stream.emit('ses_1', {
      type: 'stream.connected',
      data: { sessionID: 'ses_1' },
      created: Date.now(),
    });
    await new Promise((resolve) => setTimeout(resolve, 0));

    const state = await agent.state();
    expect(state.lastUsage).toMatchObject({ inputTokens: 2_000, outputTokens: 120 });
    expect(state.contextUsage).toEqual({
      tokens: 2_520,
      contextWindow: 262_144,
      percent: 1,
    });
    await agent.dispose();
  });

  it('reports a stream death as fatal and clears streaming', async () => {
    const { agent, stream, events } = await harness();
    stream.emit('ses_1', {
      type: 'stream.fatal',
      data: { sessionID: 'ses_1', message: 'The OpenCode event stream is unavailable.' },
      created: 20,
    });
    expect(events.find((event) => event.type === 'agent/fatal')).toMatchObject({
      message: 'The OpenCode event stream is unavailable.',
    });
    expect((await agent.state()).streaming).toBe(false);
    await agent.dispose();
  });

  it('ignores a reply to a request it never showed', async () => {
    const { agent, api } = await harness();
    const before = api.calls.length;
    await agent.respondToInteraction({ requestId: 'unknown', cancelled: true });
    expect(api.calls.slice(before)).toEqual([]);
    await agent.dispose();
  });

  it('shows an OpenCode form as a multi-field interaction and replies with its keyed values', async () => {
    const { agent, stream, events, api } = await harness();
    stream.emit('ses_1', {
      type: 'form.created',
      data: {
        form: {
          id: 'frm_1',
          sessionID: 'ses_1',
          title: 'Set up the task',
          metadata: { message: 'Answer what applies' },
          fields: [
            { key: 'name', title: 'Name', type: 'string', required: true },
            {
              key: 'retries',
              title: 'Retries',
              type: 'integer',
              minimum: 1,
              maximum: 9,
              default: 3,
            },
            {
              key: 'mode',
              title: 'Mode',
              type: 'string',
              options: [{ value: 'fast', label: 'Fast' }],
            },
            {
              key: 'notes',
              title: 'Notes',
              type: 'string',
              when: [{ key: 'mode', op: 'eq', value: 'fast' }],
            },
          ],
        },
      },
      created: 30,
    });

    const interaction = events.find((event) => event.type === 'agent/interaction');
    expect(interaction?.type === 'agent/interaction' ? interaction.request.kind : undefined).toBe(
      'form',
    );
    const request = interaction?.type === 'agent/interaction' ? interaction.request : undefined;
    expect(request?.kind === 'form' ? request.fields.map((field) => field.type) : []).toEqual([
      'text',
      'integer',
      'select',
      'text',
    ]);
    expect(request?.kind === 'form' ? request.fields[2]?.options?.[0]?.value : undefined).toBe(
      'fast',
    );
    expect(request?.kind === 'form' ? request.fields[3]?.when : undefined).toEqual({
      field: 'mode',
      equals: 'fast',
    });

    await agent.respondToInteraction({
      requestId: 'frm_1',
      values: { name: 'Ada', retries: 3, mode: 'fast' },
    });
    expect(api.calls.at(-1)).toMatchObject({
      method: 'POST',
      path: '/session/ses_1/form/frm_1/reply',
      body: { answer: { name: 'Ada', retries: 3, mode: 'fast' } },
    });
    await agent.dispose();
  });

  it('settles a form the engine no longer lists, so no device keeps a stale card', async () => {
    const { agent, stream, events } = await harness();
    stream.emit('ses_1', {
      type: 'form.created',
      data: {
        form: {
          id: 'frm_stale',
          sessionID: 'ses_1',
          title: 'Name?',
          fields: [{ key: 'a', title: 'A', type: 'string' }],
        },
      },
      created: 31,
    });
    expect(
      events.some(
        (event) =>
          event.type === 'agent/interaction' && event.request.requestId === 'frm_stale',
      ),
    ).toBe(true);

    // Another host or the engine's own TUI answered it, and this stream never
    // saw the reply. The pending list is the authority: the next reconcile says
    // it is gone, and the host can dismiss every card.
    stream.emit('ses_1', { type: 'stream.connected', data: {} });
    for (
      let tick = 0;
      tick < 50 &&
      !events.some(
        (event) =>
          event.type === 'agent/interaction-settled' &&
          event.requestId === 'frm_stale',
      );
      tick += 1
    ) {
      await Promise.resolve();
    }
    expect(events).toContainEqual(
      expect.objectContaining({ type: 'agent/interaction-settled', requestId: 'frm_stale' }),
    );
    await agent.dispose();
  });

  it('keeps a live form when the pending list cannot be read', async () => {
    const fallback = defaultHandler();
    const { agent, stream, events } = await harness({
      handler: (method, path, query, body) => {
        if (method === 'GET' && path.endsWith('/form')) {
          return Promise.reject(new Error('stream down'));
        }
        return fallback(method, path, query, body);
      },
    });
    stream.emit('ses_1', {
      type: 'form.created',
      data: {
        form: {
          id: 'frm_live',
          sessionID: 'ses_1',
          title: 'Name?',
          fields: [{ key: 'a', title: 'A', type: 'string' }],
        },
      },
      created: 32,
    });

    stream.emit('ses_1', { type: 'stream.connected', data: {} });
    for (let tick = 0; tick < 20; tick += 1) {
      await Promise.resolve();
    }
    // A transient failure must not dismiss a question the reader can still see.
    expect(events.some((event) => event.type === 'agent/interaction-settled')).toBe(false);
    await agent.dispose();
  });

  it('cancels a form by deleting it, which the server distinguishes from an empty answer', async () => {
    const { agent, stream, api } = await harness();
    stream.emit('ses_1', {
      type: 'form.created',
      data: {
        form: {
          id: 'frm_2',
          sessionID: 'ses_1',
          title: 'Name?',
          fields: [{ key: 'a', title: 'A', type: 'string' }],
        },
      },
      created: 31,
    });

    await agent.respondToInteraction({ requestId: 'frm_2', cancelled: true });
    expect(api.calls.at(-1)).toMatchObject({
      method: 'DELETE',
      path: '/session/ses_1/form/frm_2',
      query: { message: 'Cancelled in Morse.' },
    });
    await agent.dispose();
  });

  it('asks a permission as once/always/reject and sends exactly the decision made', async () => {
    const { agent, stream, events, api } = await harness();
    stream.emit('ses_1', {
      type: 'permission.asked',
      data: {
        id: 'per_1',
        sessionID: 'ses_1',
        action: 'shell',
        resources: ['ls -la /tmp'],
      },
      created: 40,
    });

    const interaction = events.find((event) => event.type === 'agent/interaction');
    const request = interaction?.type === 'agent/interaction' ? interaction.request : undefined;
    expect(request).toMatchObject({
      requestId: 'per_1',
      kind: 'select',
      title: 'Allow shell?',
      message: 'ls -la /tmp',
      options: [
        { value: 'once', label: 'Allow once' },
        { value: 'always', label: 'Always allow' },
        { value: 'reject', label: 'Reject' },
      ],
    });

    await agent.respondToInteraction({ requestId: 'per_1', value: 'always' });
    expect(api.calls.at(-1)).toMatchObject({
      method: 'POST',
      path: '/session/ses_1/permission/per_1/reply',
      body: { decision: 'always' },
    });
    await agent.dispose();
  });

  it('polls the pending lists at execution boundaries and never shows one request twice', async () => {
    let formLists = 0;
    const { agent, stream, events } = await harness({
      handler: (method, path, query, body) => {
        if (method === 'GET' && path.endsWith('/form')) {
          formLists += 1;
          return formLists === 1
            ? [
                {
                  id: 'frm_late',
                  sessionID: 'ses_1',
                  title: 'Late form',
                  fields: [{ key: 'a', title: 'A', type: 'string' }],
                },
              ]
            : [];
        }
        return defaultHandler()(method, path, query, body);
      },
    });

    stream.emit('ses_1', {
      type: 'session.execution.started',
      data: { sessionID: 'ses_1' },
      created: 50,
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    stream.emit('ses_1', {
      type: 'session.execution.succeeded',
      data: { sessionID: 'ses_1' },
      created: 51,
    });
    await new Promise((resolve) => setTimeout(resolve, 20));

    const forms = events.filter(
      (event) => event.type === 'agent/interaction' && event.request.kind === 'form',
    );
    expect(forms).toHaveLength(1);
    expect(formLists).toBeGreaterThanOrEqual(2);
    await agent.dispose();
  });

  it('fails a session the server does not return', async () => {
    await expect(
      harness({
        handler: () => undefined,
      }),
    ).rejects.toBeInstanceOf(AgentUnavailableError);
  });
});

/**
 * The command catalog's template enrichment: the server's `/command` rows carry
 * names and descriptions only, so Morse reads the same markdown files and
 * `opencode.json` entries OpenCode loads and attaches the body — but only for
 * templates that declare pi-style arguments, because those are what Morse
 * expands; everything else keeps the bare `/name` and the server's own
 * expansion. Every spec here reads an empty config dir, so none depends on
 * what this machine has installed.
 */
describe('readAvailableCommands template enrichment', () => {
  function commandApi(commands: { name: string; description?: string }[]): OpenCodeApi {
    return {
      get: (path: string) => {
        if (path === '/command') {
          return Promise.resolve(commands);
        }
        return Promise.resolve([]);
      },
    } as unknown as OpenCodeApi;
  }

  function writeGlobalCommand(name: string, raw: string): void {
    const dir = join(configDirs[configDirs.length - 1]!, 'opencode', 'commands');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${name}.md`), raw, 'utf8');
  }

  function writeConfigCommand(name: string, template: string): void {
    const dir = join(configDirs[configDirs.length - 1]!, 'opencode');
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, 'opencode.json'),
      JSON.stringify({ command: { [name]: { template } } }),
      'utf8',
    );
  }

  it('attaches the file body when the template declares arguments', async () => {
    writeGlobalCommand(
      'review',
      [
        '---',
        'description: review changes',
        'argument-hint: <scope>',
        '---',
        'Review $1 carefully.',
      ].join('\n'),
    );

    const commands = await readAvailableCommands(
      commandApi([{ name: 'review', description: 'review changes' }]),
      WORKSPACE.cwd,
      silentLogger,
    );

    expect(commands).toEqual([
      {
        name: 'review',
        description: 'review changes',
        source: 'prompt',
        template:
          '---\ndescription: review changes\nargument-hint: <scope>\n---\nReview $1 carefully.',
      },
    ]);
  });

  it('leaves a template without placeholders bare, so OpenCode keeps expanding it', async () => {
    // Also covers OpenCode-only template features (`!`sh`` injection, `@file`):
    // Morse does not expand what it cannot substitute, so it does not take over.
    writeGlobalCommand('greet', 'Say hello.');

    const commands = await readAvailableCommands(
      commandApi([{ name: 'greet' }]),
      WORKSPACE.cwd,
      silentLogger,
    );

    expect(commands).toEqual([{ name: 'greet', source: 'prompt' }]);
  });

  it('takes a config entry’s template when it declares arguments', async () => {
    writeConfigCommand('component', 'Create a component named $ARGUMENTS.');

    const commands = await readAvailableCommands(
      commandApi([{ name: 'component' }]),
      WORKSPACE.cwd,
      silentLogger,
    );

    expect(commands).toEqual([
      { name: 'component', source: 'prompt', template: 'Create a component named $ARGUMENTS.' },
    ]);
  });

  it('lets the project definition shadow a same-named global one', async () => {
    writeGlobalCommand('fix', 'Global body for $1.');
    // A temp project, because the spec must be able to write its `.opencode`.
    const project = mkdtempSync(join(tmpdir(), 'oc-spec-project-'));
    configDirs.push(project);
    const projectDir = join(project, '.opencode', 'commands');
    mkdirSync(projectDir, { recursive: true });
    writeFileSync(
      join(projectDir, 'fix.md'),
      '---\nargument-hint: <bug>\n---\nProject body for $1.',
      'utf8',
    );

    const commands = await readAvailableCommands(
      commandApi([{ name: 'fix' }]),
      project,
      silentLogger,
    );

    expect(commands).toEqual([
      {
        name: 'fix',
        source: 'prompt',
        template: '---\nargument-hint: <bug>\n---\nProject body for $1.',
      },
    ]);
  });

  it('stays name-only for a command Morse cannot find on disk', async () => {
    const commands = await readAvailableCommands(
      commandApi([{ name: 'plugin-provided', description: 'from a plugin' }]),
      WORKSPACE.cwd,
      silentLogger,
    );

    expect(commands).toEqual([
      { name: 'plugin-provided', description: 'from a plugin', source: 'prompt' },
    ]);
  });

  it("reads a bot's commands from its own config dir, never the host's XDG one", async () => {
    // The decoy is what the host's XDG points at: a bot's agent must resolve its
    // global templates inside the bot, exactly as its server does, so the user's
    // own commands are neither read nor leaked into a bot's composer.
    writeGlobalCommand('review', 'Host body for $1.');
    const botConfigDir = join(configDirs[configDirs.length - 1]!, 'bot', 'config', 'opencode');
    mkdirSync(join(botConfigDir, 'commands'), { recursive: true });
    writeFileSync(
      join(botConfigDir, 'commands', 'review.md'),
      '---\nargument-hint: <scope>\n---\nBot body for $1.',
      'utf8',
    );

    const commands = await readAvailableCommands(
      commandApi([{ name: 'review' }]),
      WORKSPACE.cwd,
      silentLogger,
      botConfigDir,
    );

    expect(commands).toEqual([
      {
        name: 'review',
        source: 'prompt',
        template: '---\nargument-hint: <scope>\n---\nBot body for $1.',
      },
    ]);
  });
});

describe('OpenCodeAgent 1.x wire', () => {
  function v1Handler(): Handler {
    const base = defaultHandler();
    return (method, path, query, body) => {
      if (method === 'POST' && path === '/session') {
        return sessionInfo({ version: '1.19.6' });
      }
      if (method === 'GET' && path.endsWith('/question')) {
        return [
          {
            id: 'q1',
            sessionID: 'ses_1',
            questions: [{ question: 'Pick', options: [{ label: 'a' }, { label: 'b' }] }],
          },
          {
            id: 'q2',
            sessionID: 'ses_1',
            questions: [{ question: 'Other', options: [{ label: 'x' }] }],
          },
        ];
      }
      return base(method, path, query, body);
    };
  }

  it('wraps prompts for a 1.x server', async () => {
    const { agent, api } = await harness({ handler: v1Handler() });
    expect(await agent.prompt('hello', 'new')).toBe('started');
    expect(await agent.prompt('later', 'followUp')).toBe('started');
    const prompts = api.calls.filter((call) => call.path.endsWith('/prompt'));
    expect(prompts[0]?.body).toEqual({ prompt: { text: 'hello' } });
    expect(prompts[1]?.body).toEqual({ prompt: { text: 'later' }, delivery: 'queue' });
    await agent.dispose();
  });

  it('answers a 1.x question with labels in order, or rejects it', async () => {
    const { agent, api, stream } = await harness({ handler: v1Handler() });
    stream.emit('ses_1', {
      type: 'question.asked',
      data: {
        sessionID: 'ses_1',
        id: 'q1',
        questions: [{ question: 'Pick', options: [{ label: 'a' }, { label: 'b' }] }],
      },
      created: 1,
    });
    await agent.respondToInteraction({ requestId: 'q1', values: { q0: 'b' } });
    expect(api.calls).toContainEqual({
      method: 'POST',
      path: '/session/ses_1/question/q1/reply',
      body: { answers: [['b']] },
    });

    stream.emit('ses_1', {
      type: 'question.asked',
      data: {
        sessionID: 'ses_1',
        id: 'q2',
        questions: [{ question: 'Other', options: [{ label: 'x' }] }],
      },
      created: 2,
    });
    await agent.respondToInteraction({ requestId: 'q2', values: { q0: 'x' } });
    expect(api.calls).toContainEqual({
      method: 'POST',
      path: '/session/ses_1/question/q2/reply',
      body: { answers: [['x']] },
    });
    await agent.dispose();
  });

  it('rejects a cancelled 1.x question instead of replying', async () => {
    const { agent, api, stream } = await harness({ handler: v1Handler() });
    stream.emit('ses_1', {
      type: 'question.asked',
      data: {
        sessionID: 'ses_1',
        id: 'q3',
        questions: [{ question: 'Pick', options: [{ label: 'a' }] }],
      },
      created: 3,
    });
    await agent.respondToInteraction({ requestId: 'q3', cancelled: true });
    expect(api.calls).toContainEqual({
      method: 'POST',
      path: '/session/ses_1/question/q3/reject',
      body: {},
    });
    await agent.dispose();
  });
});
