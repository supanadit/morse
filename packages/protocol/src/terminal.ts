export type TerminalKind = 'shell' | 'tui';
export type TerminalStatus = 'running' | 'exited';

export interface TerminalShellProfile {
  id: string;
  label: string;
  command: string;
  args?: string[];
  isDefault?: boolean;
}

export interface TerminalCapabilities {
  available: boolean;
  defaultShell: string;
  shells: TerminalShellProfile[];
}

export interface CreateShellTerminalRequest {
  kind?: 'shell';
  cwd?: string;
  shell?: string;
  args?: string[];
  title?: string;
  cols?: number;
  rows?: number;
}

export interface CreateTuiTerminalRequest {
  kind?: 'tui';
  engineId: string;
  actionId: string;
  cwd?: string;
  cols?: number;
  rows?: number;
}

export type CreateTerminalRequest =
  | CreateShellTerminalRequest
  | CreateTuiTerminalRequest;

export interface TerminalSessionInfo {
  id: string;
  kind: TerminalKind;
  title: string;
  commandLabel: string;
  cwd: string;
  shell?: string;
  status: TerminalStatus;
  exitCode: number | null;
  createdAt: string;
  cols: number;
  rows: number;
  engineId?: string;
  actionId?: string;
}

export interface RenameTerminalRequest {
  title: string;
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
