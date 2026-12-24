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
  type EngineCompactOptions,
  type EngineCompactResult,
  type EngineEvent,
  type EngineInteractionHandler,
  type EngineInteractionRequest,
  type EngineReadHistoryOptions,
  type EngineSessionHistory,
} from './engine/engine.js';
export { EngineRegistry, type EngineFactory } from './engine/registry.js';
export {
  EngineSession,
  type EngineModelOption,
  type EnginePromptImage,
  type EnginePromptMedia,
  type EnginePromptOptions,
  type EngineSessionForkOptions,
  type EngineSessionListOptions,
  type EngineSessionOptions,
  type EngineSessionSummary,
} from './engine/session.js';
export { morseDataDir, morseSessionsDir } from './session/data-dir.js';
export {
  deriveSessionId,
  extractLegacyPiUuid,
  type EngineSessionIdentityRef,
} from './session/identity.js';
export {
  UNTITLED_SESSION,
  isInternalHandoffTitle,
  parseTimestampMs,
  recordSegments,
  titleForReport,
  toSessionRecord,
  type AgentEngineRef,
  type MorseSessionRecord,
  type SessionHandoffTier,
  type SessionSegmentHandoff,
  type SessionSegmentRecord,
} from './session/record.js';
export {
  planReconcile,
  reconcileSessions,
  type ReconcilePlan,
  type ReconcilePlanOptions,
  type ReconcileResult,
} from './session/reconcile.js';
export {
  appendAssistantStepSegment,
  appendAssistantTextSegment,
  trailingThoughtStep,
  type AppendTextSegmentOptions,
} from './session/segments.js';
export {
  FileSessionStore,
  InMemorySessionStore,
  type SessionStore,
} from './session/store.js';

export interface HostRuntime {
  handleMessage(message: ClientMessage): void | Promise<void>;
  onEvent(handler: (event: HostEvent) => void): () => void;
}
