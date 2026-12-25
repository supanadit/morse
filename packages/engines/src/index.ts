import { EngineRegistry } from '@morse/core';
import { EngineAntigravity } from './acp/antigravity.js';
import { EngineClaude } from './acp/claude.js';
import { EngineCodex } from './acp/codex.js';
import { EngineCommandCode } from './acp/command-code.js';
import { EngineOmp } from './acp/omp.js';
import { EngineOpenCode } from './acp/opencode.js';
import { EnginePi } from './acp/pi.js';

export { BaseEngine, type BaseEngineOptions } from './engine.js';

export {
  EngineNative,
  enrichEngineModels,
  enrichEngineSessions,
  resolveHomeDir,
  resolveXdgConfigHome,
  resolveXdgDataHome,
  type EngineConfigLocations,
  type EngineModelMetadata,
  type EngineNativeContext,
  type EngineSessionLineage,
} from './native/adapter.js';
export {
  AntigravityNative,
  parseAntigravityQuotaOutput,
  readAntigravitySessionHistory,
  resolveAntigravityConfigDir,
  resolveAntigravityTranscriptPath,
} from './native/antigravity.js';
export {
  ClaudeNative,
  fetchClaudeQuota,
  listClaudeSessions,
  parseClaudeUsagePayload,
  readClaudeSessionHistory,
  type ClaudeQuotaFetch,
  type FetchClaudeQuotaOptions,
} from './native/claude/index.js';
export {
  CodexNative,
  listCodexSessions,
  parseCodexConfigToml,
  parseCodexRateLimitsResponse,
  readCodexSessionHistory,
  resolveCodexSessionJsonlPath,
  resolveCodexSessionsRoot,
  type CodexConfigSummary,
} from './native/codex.js';
export {
  CommandCodeNative,
  fetchCommandCodeQuota,
  parseCommandCodeQuotaPayload,
  type CommandCodeQuotaFetch,
  type CommandCodeQuotaPayload,
  type FetchCommandCodeQuotaOptions,
} from './native/command-code.js';
export {
  OmpNative,
  parseOmpModelsOutput,
  parseOmpUsageOutput,
} from './native/omp.js';
export {
  OpenCodeNative,
  fetchOpenCodeQuota,
  listOpenCodeSessions,
  listOpenCodeSessionsFromDb,
  parseOpenCodeUsagePayload,
  type FetchOpenCodeQuotaOptions,
  type OpenCodeQuotaExec,
  type OpenCodeQuotaFetch,
} from './native/opencode/index.js';
export { PiNative } from './native/pi/index.js';

export { AcpClient, type AcpClientOptions } from './acp/client.js';
export { AcpEngine, type AcpEngineOptions } from './acp/engine.js';
export { AcpSession } from './acp/session.js';
export type * from './acp/types.js';
export { EngineAntigravity } from './acp/antigravity.js';
export { EngineClaude } from './acp/claude.js';
export { EngineCodex } from './acp/codex.js';
export { EngineCommandCode } from './acp/command-code.js';
export { EngineOmp } from './acp/omp.js';
export { EngineOpenCode } from './acp/opencode.js';
export { EnginePi } from './acp/pi.js';

export { RpcClient, type RpcClientOptions } from './rpc/client.js';
export { RpcEngine, type RpcEngineOptions } from './rpc/engine.js';
export { RpcSession, type RpcSessionConfig } from './rpc/session.js';
export type * from './rpc/types.js';
export { EnginePiRpc } from './rpc/pi.js';
export { EngineOmpRpc } from './rpc/omp.js';
export {
  CodexAppServerClient,
  CodexAppServerSession,
  EngineCodexAppServer,
  type CodexAppServerOptions,
} from './rpc/codex.js';

export { RestClient, RestRequestError } from './rest/client.js';
export { RestEngine, type RestEngineOptions } from './rest/engine.js';
export {
  RestSession,
  type RestSessionCallbacks,
  type RestSessionConfig,
} from './rest/session.js';
export type * from './rest/types.js';
export { EngineOpenCodeRest } from './rest/opencode.js';

export {
  StreamJsonClient,
  type StreamJsonClientOptions,
} from './stream-json/client.js';
export {
  StreamJsonEngine,
  type StreamJsonEngineOptions,
} from './stream-json/engine.js';
export {
  StreamJsonSession,
  type StreamJsonSessionCallbacks,
  type StreamJsonSessionConfig,
} from './stream-json/session.js';
export type * from './stream-json/types.js';
export { EngineClaudeStreamJson } from './stream-json/claude.js';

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
