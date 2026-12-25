export interface RestClientOptions {
  baseUrl: string;
  apiPrefix?: string;
  headers?: Record<string, string>;
  timeoutMs?: number;
}

export interface RestConnection {
  readonly baseUrl: string;
  readonly apiPrefix?: string;
  readonly headers?: Record<string, string>;
  readonly owned: boolean;
  close(): Promise<void>;
}

export interface RestSseEvent {
  type: string;
  data: Record<string, unknown>;
}

export interface RestSessionInfo {
  id: string;
  directory?: string;
  cwd?: string;
  title?: string;
  updatedAt?: string;
  time?: { updated?: number; created?: number };
  model?: { id?: string; providerID?: string };
  agent?: string;
}
