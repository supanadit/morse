import type { Engine } from './engine.js';

export interface EngineDescriptor {
  id: string;
  name: string;
  transport: string;
  command: string;
  args?: string[];
  envs?: string[];
  /** Home-relative directories searched during CLI discovery (e.g. `.local/bin`). */
  knownDirectories?: string[];
}

export interface DiscoveredEngine {
  engine: Engine;
  available: boolean;
  executablePath?: string;
  error?: string;
}

export abstract class EngineDiscovery {
  constructor(readonly engine: Engine) {}

  abstract resolve(): Promise<DiscoveredEngine>;
}

export class EngineDiscoveryBatch {
  constructor(readonly discoveries: readonly EngineDiscovery[]) {}

  async resolve(): Promise<DiscoveredEngine[]> {
    return Promise.all(
      this.discoveries.map((discovery) => discovery.resolve()),
    );
  }

  known(): Engine[] {
    return this.discoveries.map((discovery) => discovery.engine);
  }

  async availables(): Promise<DiscoveredEngine[]> {
    const results = await this.resolve();
    return results.filter((entry) => entry.available);
  }

  async missing(): Promise<DiscoveredEngine[]> {
    const results = await this.resolve();
    return results.filter((entry) => !entry.available);
  }
}
