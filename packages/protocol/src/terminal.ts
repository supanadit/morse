export interface CreateTerminalRequest {
  engineId: string;
  actionId: string;
  cwd?: string;
  cols?: number;
  rows?: number;
}

export interface TerminalSessionInfo {
  id: string;
  engineId: string;
  actionId: string;
  title: string;
  commandLabel: string;
  cwd: string;
}

export interface TerminalInputRequest {
  data: string;
}

export interface TerminalResizeRequest {
  cols: number;
  rows: number;
}

export type TerminalStreamEvent =
  | { type: 'data'; data: string }
  | { type: 'exit'; exitCode: number | null; signal?: string };
