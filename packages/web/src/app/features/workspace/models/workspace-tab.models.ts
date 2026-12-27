import type { DiffViewMode } from '@morse/protocol';

export interface FileTabState {
  /**
   * `mention:<sessionId>:<path>` when attached to a session (shown as a chip in
   * the second row), or `file:<cwd>::<path>` when opened standalone with no session.
   */
  readonly id: string;
  /** Owning session/draft id when this file is shown as a session chip. */
  readonly sessionId?: string;
  /** True when rendered in the second row of chips beneath the session tabs. */
  readonly mention?: boolean;
  readonly cwd: string;
  readonly path: string;
  readonly title: string;
  readonly language: string;
  readonly content: string;
  readonly size: number;
  readonly binary: boolean;
  readonly mimeType?: string;
  readonly truncated: boolean;
  readonly loading: boolean;
  readonly error?: string;
  readonly diff?: string;
  readonly diffLoading: boolean;
  readonly diffError?: string;
  readonly mode: DiffViewMode;
  readonly commitHash?: string;
  readonly focusLine?: number;
  readonly focusEndLine?: number;
  readonly focusNonce: number;
  readonly reloadNonce?: number;
}
