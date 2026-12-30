import {
  Engine,
  EngineRegistry,
  type EngineCapabilities,
  type EngineEvent,
  type EngineSession,
  type EngineSessionListOptions,
  type EngineSessionOptions,
  type EngineSessionSummary,
} from '@morse/core';
import type { CliEngineDiscoveryBatch } from '@morse/engines';
import { describe, expect, it, vi } from 'vitest';
import { EnginesRuntime } from './engines-runtime.js';

class StubEngine extends Engine {
  readonly transport = 'acp';
  readonly command = 'stub';
  readonly capabilities: EngineCapabilities = {
    streaming: true,
    modes: false,
    models: false,
    resume: true,
    messageEdit: false,
    messageFork: false,
  };

  startCalls = 0;
  listCalls = 0;

  constructor(
    readonly id: string,
    readonly name: string,
    private readonly nativeResult: EngineSessionSummary[] | undefined,
    private readonly acpResult: EngineSessionSummary[] = [],
  ) {
    super();
  }

  override async start(): Promise<void> {
    this.startCalls += 1;
  }

  override async stop(): Promise<void> {}

  override async createSession(
    _options: EngineSessionOptions,
  ): Promise<EngineSession> {
    throw new Error('not implemented');
  }

  override async loadSession(
    _sessionId: string,
    _cwd: string,
  ): Promise<EngineSession> {
    throw new Error('not implemented');
  }

  override async listNativeSessions(
    _options?: EngineSessionListOptions,
  ): Promise<EngineSessionSummary[] | undefined> {
    return this.nativeResult;
  }

  override async listSessions(
    _options?: EngineSessionListOptions,
  ): Promise<EngineSessionSummary[]> {
    this.listCalls += 1;
    return this.acpResult;
  }

  override onEvent(_handler: (event: EngineEvent) => void): () => void {
    return () => {};
  }
}

describe('EnginesRuntime.listEngineSessions', () => {
  it('uses Tier 1 listNativeSessions without starting the engine transport', async () => {
    const engine = new StubEngine(
      'codex',
      'Codex',
      [{ sessionId: 's1', cwd: '/tmp/a', title: 'Native session' }],
      [{ sessionId: 's-acp', cwd: '/tmp/a', title: 'ACP session' }],
    );
    const registry = new EngineRegistry();
    registry.register('codex', () => engine);
    const runtime = new EnginesRuntime({ registry });

    const sessions = await runtime.listEngineSessions('codex');
    expect(sessions).toEqual([
      { sessionId: 's1', cwd: '/tmp/a', title: 'Native session' },
    ]);
    expect(engine.startCalls).toBe(0);
    expect(engine.listCalls).toBe(0);
  });

  it('falls back to Tier 2 start() + listSessions() when listNativeSessions returns undefined', async () => {
    const engine = new StubEngine('agy', 'Antigravity', undefined, [
      { sessionId: 's-acp', cwd: '/tmp/b', title: 'ACP session' },
    ]);
    const registry = new EngineRegistry();
    registry.register('agy', () => engine);
    const runtime = new EnginesRuntime({ registry });

    const sessions = await runtime.listEngineSessions('agy');
    expect(sessions).toEqual([
      { sessionId: 's-acp', cwd: '/tmp/b', title: 'ACP session' },
    ]);
    expect(engine.startCalls).toBe(1);
    expect(engine.listCalls).toBe(1);
  });
});

describe('EnginesRuntime.listEngines', () => {
  it('caches availability, shares an in-flight probe, and re-probes on refresh', async () => {
    const engine = new StubEngine('codex', 'Codex', undefined);
    const registry = new EngineRegistry();
    registry.register('codex', () => engine);

    const resolve = vi.fn(async () => [
      { engine, available: true, executablePath: '/usr/bin/codex' },
    ]);
    const discovery = { resolve } as unknown as CliEngineDiscoveryBatch;
    const runtime = new EnginesRuntime({ registry, discovery });

    const [first, concurrent] = await Promise.all([
      runtime.listEngines(),
      runtime.listEngines(),
    ]);
    expect(resolve).toHaveBeenCalledTimes(1);
    expect(first).toEqual([
      expect.objectContaining({
        id: 'codex',
        available: true,
        executablePath: '/usr/bin/codex',
      }),
    ]);
    expect(concurrent).toEqual(first);

    const second = await runtime.listEngines();
    expect(resolve).toHaveBeenCalledTimes(1);
    expect(second).toEqual(first);
    expect(second).not.toBe(first);

    await runtime.listEngines(true);
    expect(resolve).toHaveBeenCalledTimes(2);
  });
});
