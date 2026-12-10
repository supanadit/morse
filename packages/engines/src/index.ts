import { EngineRegistry } from '@morse/core';

export {
  CliEngineDiscovery,
  DEFAULT_CLI_ENGINES,
  type CliDiscoveryOptions,
} from './discovery/cli-discovery.js';
export {
  CliProbe,
  type CliProbeOptions,
} from './discovery/cli-probe.js';

export function createDefaultEngines(): EngineRegistry {
  const registry = new EngineRegistry();
  // Register engine implementations here (e.g. acp, opencode-rest, pi-rpc)
  return registry;
}
