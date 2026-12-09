import { EngineRegistry } from '@morse/core';

export function createDefaultEngines(): EngineRegistry {
  const registry = new EngineRegistry();
  // Register engine implementations here (e.g. acp, opencode-rest, pi-rpc)
  return registry;
}
