export interface RpcImage {
  type: 'image';
  data: string;
  mimeType: string;
}

export type RpcCommand =
  | { type: 'prompt'; message: string; images?: RpcImage[] }
  | { type: 'abort' }
  | { type: 'get_state' }
  | { type: 'get_available_models' }
  | { type: 'get_available_thinking_levels' }
  | { type: 'get_commands' }
  | { type: 'set_model'; provider: string; modelId: string }
  | { type: 'set_thinking_level'; level: string }
  | { type: 'fork'; entryId: string }
  | { type: 'clone' }
  | { type: 'compact'; customInstructions?: string };

export interface RpcResponseRecord {
  type: 'response';
  id?: string;
  command?: string;
  success: boolean;
  data?: unknown;
  error?: string;
}

export interface RpcEventRecord {
  type: string;
  [key: string]: unknown;
}

export interface RpcModelInfo {
  id: string;
  name?: string;
  provider?: string;
  contextWindow?: number;
  maxTokens?: number;
  input?: string[];
}

export interface RpcCommandInfo {
  name: string;
  description?: string;
  inputHint?: string;
}

export interface RpcSessionStateData {
  sessionId?: string;
  sessionFile?: string;
  model?: { id?: string; provider?: string } | string;
  thinkingLevel?: string;
}
