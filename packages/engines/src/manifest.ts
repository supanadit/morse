import type { Engine, SessionIdentityNormalizer } from '@morse/core';
import { EngineAntigravity } from './acp/antigravity.js';
import { EngineClaude } from './acp/claude.js';
import { EngineCodex } from './acp/codex.js';
import { EngineCommandCode } from './acp/command-code.js';
import { EngineCopilot } from './acp/copilot.js';
import { EngineHermes } from './acp/hermes.js';
import { EngineOmp } from './acp/omp.js';
import { EngineOpenClaw } from './acp/openclaw.js';
import { EngineOpenCode } from './acp/opencode.js';
import { EnginePi } from './acp/pi.js';
import type { BaseEngineOptions } from './engine.js';
import { extractOpenClawSessionIdentity } from './native/openclaw/index.js';
import { extractLegacyPiUuid } from './native/pi/index.js';

export interface EngineManifestEntry {
  readonly id: string;
  readonly create: (options?: BaseEngineOptions) => Engine;
}

/**
 * Single source of truth for default engines used by both
 * `createDefaultEngines` and `CliEngineDiscoveryBatch`.
 */
export const DEFAULT_ENGINE_MANIFEST: readonly EngineManifestEntry[] = [
  { id: 'opencode', create: (options) => new EngineOpenCode(options) },
  { id: 'agy', create: (options) => new EngineAntigravity(options) },
  { id: 'pi', create: (options) => new EnginePi(options) },
  { id: 'omp', create: (options) => new EngineOmp(options) },
  { id: 'command-code', create: (options) => new EngineCommandCode(options) },
  { id: 'codex', create: (options) => new EngineCodex(options) },
  { id: 'claude', create: (options) => new EngineClaude(options) },
  { id: 'copilot', create: (options) => new EngineCopilot(options) },
  { id: 'hermes', create: (options) => new EngineHermes(options) },
  { id: 'openclaw', create: (options) => new EngineOpenClaw(options) },
];

/**
 * Default per-engine legacy session identity normalizers for session reconcile
 * (e.g. matching legacy Pi `.jsonl` file-path records to UUID ids).
 */
export const DEFAULT_ENGINE_IDENTITY_NORMALIZERS: Readonly<
  Record<string, SessionIdentityNormalizer>
> = {
  pi: extractLegacyPiUuid,
  openclaw: extractOpenClawSessionIdentity,
};
