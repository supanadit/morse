import type { Engine } from './engine.js';

export type EngineFactory = () => Engine;

export class EngineRegistry {
  private readonly factories = new Map<string, EngineFactory>();

  register(id: string, factory: EngineFactory): void {
    this.factories.set(id, factory);
  }

  has(id: string): boolean {
    return this.factories.has(id);
  }

  list(): string[] {
    return [...this.factories.keys()];
  }

  create(id: string): Engine {
    const factory = this.factories.get(id);
    if (!factory) {
      throw new Error(`Unknown engine: ${id}`);
    }
    return factory();
  }
}
