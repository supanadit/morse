export interface EngineDescriptor {
  id: string;
  name: string;
  transport: string;
  command: string;
  args?: string[];
  envVar?: string;
}

export interface DiscoveredEngine {
  descriptor: EngineDescriptor;
  available: boolean;
  executablePath?: string;
  error?: string;
}

export abstract class EngineDiscovery {
  abstract discover(): Promise<DiscoveredEngine[]>;

  async listAvailable(): Promise<DiscoveredEngine[]> {
    const results = await this.discover();
    return results.filter((entry) => entry.available);
  }
}
