import type { ClientMessage, HostEvent } from '@morse/protocol';

export { EngineCLI } from './engine/cli-engine.js';
export {
  EngineDiscovery,
  EngineDiscoveryBatch,
  type DiscoveredEngine,
  type EngineDescriptor,
} from './engine/discovery.js';
export {
  Engine,
  type EngineCapabilities,
  type EngineEvent,
  type EngineSessionOptions,
} from './engine/engine.js';
export { EngineRegistry, type EngineFactory } from './engine/registry.js';

export interface HostRuntime {
  handleMessage(message: ClientMessage): void | Promise<void>;
  onEvent(handler: (event: HostEvent) => void): () => void;
}
