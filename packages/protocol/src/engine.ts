export interface PromptMediaCapabilities {
  image?: boolean;
  audio?: boolean;
  video?: boolean;
}

export interface EngineCapabilitiesDto {
  streaming: boolean;
  modes: boolean;
  models: boolean;
  resume: boolean;
  messageEdit: boolean;
  messageFork: boolean;
  quota?: boolean;
  tui?: boolean;
  nativeCompact?: boolean;
  /** True when the engine may push unsolicited live session updates outside a Morse prompt turn. */
  unsolicitedUpdates?: boolean;
  promptMedia?: PromptMediaCapabilities;
}

export interface EngineInfo {
  id: string;
  name: string;
  transport: string;
  available: boolean;
  executablePath?: string;
  error?: string;
  capabilities: EngineCapabilitiesDto;
}

export interface ModelOption {
  id: string;
  name: string;
  provider?: string;
  description?: string;
  contextWindow?: number;
  outputLimit?: number;
  capabilities?: string[];
}

export interface SlashCommandOption {
  name: string;
  description?: string;
  inputHint?: string;
}

/**
 * Engine-specific names for the ACP in-place context compaction command
 * (Hermes calls it `/compress`; most agents call it `/compact`).
 */
const ACP_COMPACT_COMMAND_ALIASES: Readonly<Record<string, string>> = {
  hermes: 'compress',
};

/**
 * Resolves the slash command that performs in-place compaction for an engine
 * given the slash commands it advertised over ACP. Returns `undefined` when
 * the engine has no usable ACP compaction command.
 */
export function resolveAcpCompactCommand(
  engineId: string,
  commands: readonly Pick<SlashCommandOption, 'name'>[],
): string | undefined {
  if (engineId === 'pi') {
    return undefined;
  }
  if (engineId === 'opencode') {
    return 'compact';
  }
  const alias = ACP_COMPACT_COMMAND_ALIASES[engineId];
  if (alias && commands.some((command) => command.name === alias)) {
    return alias;
  }
  return commands.some((command) => command.name === 'compact')
    ? 'compact'
    : undefined;
}

export interface EngineModelsResponse {
  models: ModelOption[];
  currentModelId?: string;
  modes?: ModelOption[];
  currentModeId?: string;
  thinkingLevels?: ModelOption[];
  currentThinkingLevel?: string;
  commands?: SlashCommandOption[];
}

export interface EngineQuotaBucket {
  id: string;
  name: string;
  description?: string;
  window?: string;
  /** Fraction of quota remaining, clamped to [0, 1]. */
  remainingFraction: number;
  /** ISO-8601 timestamp when this bucket resets, if active. */
  resetTime?: string;
}

export interface EngineQuotaGroup {
  name: string;
  description?: string;
  buckets: EngineQuotaBucket[];
}

export interface EngineQuota {
  engineId: string;
  description?: string;
  groups: EngineQuotaGroup[];
  fetchedAt: string;
}

export interface EngineTuiAction {
  id: string;
  label: string;
  description?: string;
  /** Optional slash command name (without leading `/`) to surface in the composer. */
  slashCommand?: string;
  /** Executable invoked inside the PTY (or integrated terminal). */
  command: string;
  args?: string[];
  /** Optional keystrokes sent once the TUI finishes booting (e.g. `"/usage\\r"`). */
  initialInput?: string;
  /** Settle delay after first output before sending `initialInput`. */
  initialInputDelayMs?: number;
}
