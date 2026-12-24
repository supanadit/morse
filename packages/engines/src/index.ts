import { EngineRegistry } from '@morse/core';
import { EngineAntigravity } from './engines/antigravity.js';
import { EngineClaude } from './engines/claude.js';
import { EngineCodex } from './engines/codex.js';
import { EngineCommandCode } from './engines/command-code.js';
import { EngineOmp } from './engines/omp.js';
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
export { EngineClaude } from './engines/claude.js';
export { EngineCodex } from './engines/codex.js';
export { EngineCommandCode } from './engines/command-code.js';
export { EngineOmp } from './engines/omp.js';
export { EngineOpenCode } from './engines/opencode.js';
export { EnginePi } from './engines/pi.js';

export interface DefaultEnginesOptions {
  env?: NodeJS.ProcessEnv | (() => NodeJS.ProcessEnv | undefined);
}

export function createDefaultEngines(
  options?: DefaultEnginesOptions,
): EngineRegistry {
  const resolveEnv = () =>
    typeof options?.env === 'function' ? options.env() : options?.env;
  const registry = new EngineRegistry();
  registry.register('opencode', () => new EngineOpenCode({ env: resolveEnv() }));
  registry.register('agy', () => new EngineAntigravity({ env: resolveEnv() }));
  registry.register('pi', () => new EnginePi({ env: resolveEnv() }));
  registry.register('omp', () => new EngineOmp({ env: resolveEnv() }));
  registry.register(
    'command-code',
    () => new EngineCommandCode({ env: resolveEnv() }),
  );
  registry.register('codex', () => new EngineCodex({ env: resolveEnv() }));
  registry.register('claude', () => new EngineClaude({ env: resolveEnv() }));
  return registry;
}
