export interface JsonRpcError {
  code: number;
  message: string;
  data?: unknown;
}

export interface JsonRpcRequest {
  jsonrpc: '2.0';
  id: number;
  method: string;
  params?: unknown;
}

export interface JsonRpcNotification {
  jsonrpc: '2.0';
  method: string;
  params?: unknown;
}

export interface JsonRpcResponse<T = unknown> {
  jsonrpc: '2.0';
  id: number;
  result?: T;
  error?: JsonRpcError;
}

export interface AcpPromptCapabilities {
  image?: boolean;
  audio?: boolean;
  embeddedContext?: boolean;
}

export interface AcpSessionCapabilities {
  list?: Record<string, unknown>;
  load?: Record<string, unknown>;
  resume?: Record<string, unknown>;
  fork?: Record<string, unknown>;
  close?: Record<string, unknown>;
  delete?: Record<string, unknown>;
  additionalDirectories?: Record<string, unknown>;
}

export interface AcpAgentCapabilities {
  loadSession?: boolean;
  promptCapabilities?: AcpPromptCapabilities;
  sessionCapabilities?: AcpSessionCapabilities;
  mcpCapabilities?: {
    http?: boolean;
    sse?: boolean;
  };
  _meta?: Record<string, unknown>;
}

export interface AcpInitializeParams {
  protocolVersion: number;
  clientCapabilities?: Record<string, unknown>;
}

export interface AcpInitializeResult {
  protocolVersion: number;
  agentCapabilities?: AcpAgentCapabilities;
  agentInfo?: {
    name: string;
    title?: string;
    version?: string;
  };
  authMethods?: Array<{
    id: string;
    name: string;
    description?: string;
  }>;
}

export interface AcpConfigOptionValue {
  value: string;
  name: string;
  description?: string | null;
}

export interface AcpConfigOption {
  id: string;
  name: string;
  category?: string;
  type: string;
  currentValue?: string;
  options?: AcpConfigOptionValue[];
}

export interface AcpModelsInfo {
  currentModelId?: string;
  availableModels?: Array<{
    modelId: string;
    name: string;
  }>;
}

export interface AcpModesInfo {
  currentModeId?: string;
  availableModes?: Array<{
    id: string;
    name: string;
    description?: string | null;
  }>;
}

export interface AcpSessionNewParams {
  cwd: string;
  mcpServers?: unknown[];
  additionalDirectories?: string[];
}

export interface AcpSessionNewResult {
  sessionId: string;
  configOptions?: AcpConfigOption[];
  models?: AcpModelsInfo;
  modes?: AcpModesInfo;
}

export interface AcpSessionLoadParams {
  sessionId: string;
  cwd: string;
  mcpServers?: unknown[];
  _meta?: Record<string, unknown>;
}

export interface AcpSessionLoadResult {
  sessionId?: string;
  configOptions?: AcpConfigOption[];
  models?: AcpModelsInfo;
  modes?: AcpModesInfo;
}

export interface AcpSetConfigOptionParams {
  sessionId: string;
  configId: string;
  value: string;
}

export interface AcpSessionSetModeParams {
  sessionId: string;
  modeId: string;
}

export interface AcpSessionListParams {
  cwd?: string;
  cursor?: string;
}

export interface AcpSessionInfo {
  sessionId: string;
  cwd: string;
  title?: string;
  updatedAt?: string;
}

export interface AcpSessionListResult {
  sessions: AcpSessionInfo[];
  nextCursor?: string;
}

export type AcpPromptContent =
  | { type: 'text'; text: string }
  | { type: 'image'; mimeType: string; data: string }
  | { type: 'audio'; mimeType: string; data: string }
  | {
      type: 'resource_link';
      uri: string;
      name: string;
      description?: string;
      mimeType?: string;
    };

export interface AcpSessionPromptParams {
  sessionId: string;
  prompt: AcpPromptContent[];
}

export interface AcpSessionPromptResult {
  stopReason?: string;
}

export interface AcpSessionCancelParams {
  sessionId: string;
}

export interface AcpSessionForkParams {
  sessionId: string;
  cwd: string;
  messageId?: string;
}

export interface AcpSessionForkResult {
  sessionId: string;
}

export interface AcpSessionCloseParams {
  sessionId: string;
}

export interface AcpSessionDeleteParams {
  sessionId: string;
}

export interface AcpSessionUpdateParams {
  sessionId: string;
  update: Record<string, unknown>;
}

export interface AcpAuthenticateParams {
  methodId: string;
}
