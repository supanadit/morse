import { EngineRegistry } from '@morse/core';
import {
  DEFAULT_ENGINE_IDENTITY_NORMALIZERS,
  DEFAULT_ENGINE_MANIFEST,
  type EngineManifestEntry,
} from './manifest.js';

export { BaseEngine, type BaseEngineOptions } from './engine.js';
export {
  BaseEngineSession,
  collectPromptImages,
  type BaseEngineSessionInit,
} from './session.js';

export {
  EngineNative,
  enrichEngineModels,
  enrichEngineSessions,
  resolveHomeDir,
  resolveNativeCliCommand,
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
export { CopilotNative, resolveCopilotHome } from './native/copilot.js';
export { HermesNative, resolveHermesHome } from './native/hermes.js';
export {
  readHermesSessionHistory,
  readHermesSessionHistoryFromDb,
} from './native/hermes-history.js';
export { resolveHermesTranscriptTarget } from './native/hermes-compaction.js';
export {
  OmpNative,
  parseOmpModelsOutput,
  parseOmpUsageOutput,
} from './native/omp.js';
export {
  OpenClawNative,
  buildOpenClawSessionHistoryFromEvents,
  decodeOpenClawTranscriptEvent,
  extractOpenClawSessionIdentity,
  normalizeOpenClawSessionKey,
  openClawGatewaySessionToSummary,
  parseOpenClawGatewaySessionsOutput,
  parseOpenClawModelsOutput,
  readOpenClawSessionHistory,
  readOpenClawSessionHistoryFromDb,
  resolveOpenClawStateDir,
  sanitizeOpenClawReplayEvents,
  sanitizeOpenClawSessionTitle,
  stripOpenClawWorkingDirPrefix,
  type OpenClawGatewaySession,
  type OpenClawModelsCatalog,
  type OpenClawSessionHistoryOptions,
} from './native/openclaw.js';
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
export { PiNative, extractLegacyPiUuid } from './native/pi/index.js';

export { AcpClient, type AcpClientOptions } from './acp/client.js';
export { AcpEngine, type AcpEngineOptions } from './acp/engine.js';
export { AcpSession } from './acp/session.js';
export type * from './acp/types.js';
export { EngineAntigravity } from './acp/antigravity.js';
export { EngineClaude } from './acp/claude.js';
export { EngineCodex } from './acp/codex.js';
export { EngineCommandCode } from './acp/command-code.js';
export { EngineCopilot } from './acp/copilot.js';
export { EngineHermes } from './acp/hermes.js';
export { EngineOmp } from './acp/omp.js';
export { EngineOpenClaw } from './acp/openclaw.js';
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

export {
  DEFAULT_ENGINE_IDENTITY_NORMALIZERS,
  DEFAULT_ENGINE_MANIFEST,
  type EngineManifestEntry,
};

export interface DefaultEnginesOptions {
  env?: NodeJS.ProcessEnv | (() => NodeJS.ProcessEnv | undefined);
}

export function createDefaultEngines(
  options?: DefaultEnginesOptions,
): EngineRegistry {
  const resolveEnv = () =>
    typeof options?.env === 'function' ? options.env() : options?.env;
  const registry = new EngineRegistry();
  for (const entry of DEFAULT_ENGINE_MANIFEST) {
    registry.register(entry.id, () => entry.create({ env: resolveEnv() }));
  }
  return registry;
}
