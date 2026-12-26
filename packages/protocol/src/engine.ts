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
