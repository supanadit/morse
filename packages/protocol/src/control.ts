/**
 * Daemon control contract. The Morse daemon owns the engines, the in-memory
 * sessions and the HTTP listener; the CLI only parks, resumes or terminates it.
 *
 * `mode === 'serving'` is equivalent to "the HTTP listener is bound"; a parked
 * daemon keeps running turns, PTYs and engine children alive with no listener.
 */
export type DaemonMode = 'serving' | 'parked';

/**
 * Live work a session holds. `external` is a turn owned by an engine process
 * outside Morse: it is reported, but terminating the daemon cannot end it, so it
 * never blocks a shutdown.
 */
export type DaemonSessionPhase =
  | 'running'
  | 'cancelling'
  | 'terminating'
  | 'external'
  | 'background'
  | 'queued';

export interface DaemonSessionRef {
  id: string;
  title: string;
  engine: string;
  phase: DaemonSessionPhase;
}

export interface DaemonSessionsCensus {
  hot: number;
  /** Turns this daemon owns; only these can be interrupted by a shutdown. */
  activeTurns: number;
  /** Turns running in an engine process Morse does not own (`MORSE` is a viewer). */
  externalTurns: number;
  queued: number;
}

export interface DaemonStatus {
  pid: number;
  instance: string;
  mode: DaemonMode;
  host: string;
  port: number;
  url: string;
  startedAt: string;
  sessions: DaemonSessionsCensus;
  activeSessions: DaemonSessionRef[];
}

export type ControlRequest =
  | { cmd: 'status' }
  | { cmd: 'park' }
  | { cmd: 'resume'; host?: string; port?: number }
  | { cmd: 'shutdown'; force?: boolean };

/**
 * One request line in, one response line out, then EOF. The status snapshot is
 * always the post-command state, so callers never need a follow-up query.
 */
export interface ControlResponse {
  ok: boolean;
  status: DaemonStatus;
  code?: 'busy' | 'bind-failed' | 'bad-request';
  message?: string;
}
