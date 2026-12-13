import { EngineRegistry } from '@morse/core';
import { EngineAntigravity } from './engines/antigravity.js';
import { EngineOpenCode } from './engines/opencode.js';
import { EnginePi } from './engines/pi.js';

export { AcpClient, type AcpClientOptions } from './acp/acp-client.js';
export { AcpEngine, type AcpEngineOptions } from './acp/acp-engine.js';
export { AcpSession } from './acp/acp-session.js';
export type * from './acp/acp-types.js';
export {
  CliEngineDiscovery,
  CliEngineDiscoveryBatch,
  DEFAULT_CLI_ENGINES,
  type CliBatchDiscoveryOptions,
  type CliDiscoveryOptions,
} from './discovery/cli-discovery.js';
export {
  CliProbe,
  type CliProbeOptions,
} from './discovery/cli-probe.js';
export { EngineAntigravity } from './engines/antigravity.js';
export { EngineOpenCode } from './engines/opencode.js';
export { EnginePi } from './engines/pi.js';

export function createDefaultEngines(): EngineRegistry {
  const registry = new EngineRegistry();
  registry.register('opencode', () => new EngineOpenCode());
  registry.register('agy', () => new EngineAntigravity());
  registry.register('pi', () => new EnginePi());
  return registry;
}
