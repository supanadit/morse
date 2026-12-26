import { describe, expect, it } from 'vitest';
import {
  EngineDiscovery,
  EngineDiscoveryBatch,
  type DiscoveredEngine,
} from './discovery.js';
import { Engine, type EngineCapabilities, type EngineEvent } from './engine.js';
import { EngineRegistry } from './registry.js';
import type {
  EngineSession,
  EngineSessionListOptions,
  EngineSessionOptions,
  EngineSessionSummary,
} from './session.js';

class StubEngine extends Engine {
  readonly capabilities: EngineCapabilities = {
    streaming: true,
    modes: false,
    models: false,
    resume: false,
    messageEdit: false,
    messageFork: false,
  };

  constructor(
    readonly id: string,
    readonly name = id,
    readonly transport = 'stub',
    readonly command = id,
  ) {
    super();
  }

  async start(): Promise<void> {}
  async stop(): Promise<void> {}
  async createSession(_options: EngineSessionOptions): Promise<EngineSession> {
    throw new Error('not used');
  }
  async loadSession(_sessionId: string, _cwd: string): Promise<EngineSession> {
    throw new Error('not used');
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

class StubDiscovery extends EngineDiscovery {
  constructor(
    engine: Engine,
    private readonly result: Omit<DiscoveredEngine, 'engine'>,
  ) {
    super(engine);
  }

  async resolve(): Promise<DiscoveredEngine> {
    return { engine: this.engine, ...this.result };
  }
}

describe('EngineRegistry', () => {
  it('registers, checks, lists, overwrites, and instantiates engines', () => {
    const registry = new EngineRegistry();
    expect(registry.list()).toEqual([]);
    expect(registry.has('alpha')).toBe(false);

    registry.register('alpha', () => new StubEngine('alpha', 'Alpha v1'));
    registry.register('beta', () => new StubEngine('beta', 'Beta'));

    expect(registry.has('alpha')).toBe(true);
    expect(registry.list()).toEqual(['alpha', 'beta']);
    expect(registry.create('alpha').name).toBe('Alpha v1');

    // Overwriting a registration replaces the factory.
    registry.register('alpha', () => new StubEngine('alpha', 'Alpha v2'));
    expect(registry.create('alpha').name).toBe('Alpha v2');
  });

  it('throws a descriptive error when creating an unknown engine', () => {
    const registry = new EngineRegistry();
    expect(() => registry.create('missing')).toThrow('Unknown engine: missing');
  });
});

describe('EngineDiscoveryBatch', () => {
  it('partitions available and missing engines while preserving known list', async () => {
    const ok = new StubEngine('ok');
    const missing = new StubEngine('missing');
    const batch = new EngineDiscoveryBatch([
      new StubDiscovery(ok, { available: true, executablePath: '/bin/ok' }),
      new StubDiscovery(missing, { available: false, error: 'not found' }),
    ]);

    expect(batch.known()).toEqual([ok, missing]);
    expect(await batch.resolve()).toHaveLength(2);
    expect(await batch.availables()).toEqual([
      { engine: ok, available: true, executablePath: '/bin/ok' },
    ]);
    expect(await batch.missing()).toEqual([
      { engine: missing, available: false, error: 'not found' },
    ]);
  });
});
