import type { INestApplication } from '@nestjs/common';
import type { Server } from 'node:http';
import {
  daemonUrl,
  removeDaemonState,
  writeDaemonState,
  type DaemonState,
} from '@morse/core';
import type { ControlResponse, DaemonMode, DaemonStatus } from '@morse/protocol';
import type { SessionTurn, SessionsRuntime } from '@morse/runtime';
import type {
  ControlHandlers,
  ControlServerLogger,
} from '../control/control-server.js';

/** A stuck engine must never keep `morse stop --all` from returning. */
const ABORT_TIMEOUT_MS = 4_000;
/** Give the control reply a tick to flush before the host exits. */
const TERMINATE_GRACE_MS = 25;

export interface DaemonLifecycleOptions {
  app: Pick<INestApplication, 'close'>;
  server: Server;
  sessions: SessionsRuntime;
  host: string;
  port: number;
  instance: string;
  startedAt: string;
  stateFile: string;
  logFile: string;
  logger: ControlServerLogger;
  /** Host exit hook, fired once the shutdown reply had a tick to flush. */
  onTerminated?: () => void;
}

/**
 * Single owner of the daemon's serving mode. `parked` means the public listener
 * is closed while engines, hot sessions, PTYs and pending interactions keep
 * running; `serving` means the same `http.Server` instance is bound and Nest's
 * request handlers are live again on resume.
 *
 * Every transition mutates that one listener, so they are serialized: a
 * concurrent `resume` during a `park` would otherwise leave `mode` disagreeing
 * with the bound socket, and the reply would describe a state that never held.
 */
export class DaemonLifecycle {
  private currentMode: DaemonMode = 'parked';
  private currentHost: string;
  private currentPort: number;
  private terminated = false;
  private pending: Promise<unknown> = Promise.resolve();

  constructor(private readonly options: DaemonLifecycleOptions) {
    this.currentHost = options.host;
    this.currentPort = options.port;
  }

  get mode(): DaemonMode {
    return this.currentMode;
  }

  get host(): string {
    return this.currentHost;
  }

  get port(): number {
    return this.currentPort;
  }

  snapshot(): DaemonStatus {
    const turns = this.options.sessions.listActiveTurns();
    let externalTurns = 0;
    let queued = 0;
    for (const turn of turns) {
      if (turn.phase === 'external') externalTurns += 1;
      queued += turn.queued;
    }
    return {
      pid: process.pid,
      instance: this.options.instance,
      mode: this.currentMode,
      host: this.currentHost,
      port: this.currentPort,
      url: daemonUrl(this.currentHost, this.currentPort),
      startedAt: this.options.startedAt,
      sessions: {
        hot: this.options.sessions.hotSessionCount,
        activeTurns: turns.length - externalTurns,
        externalTurns,
        queued,
      },
      activeSessions: turns.map((turn) => ({
        id: turn.id,
        title: turn.title,
        engine: turn.engine,
        phase: turn.phase,
      })),
    };
  }

  stateRecord(): DaemonState {
    const snapshot = this.snapshot();
    return {
      pid: snapshot.pid,
      port: snapshot.port,
      host: snapshot.host,
      url: snapshot.url,
      startedAt: snapshot.startedAt,
      instance: snapshot.instance,
      logFile: this.options.logFile,
      mode: snapshot.mode,
    };
  }

  persistState(): void {
    try {
      writeDaemonState(this.options.stateFile, this.stateRecord());
    } catch (error) {
      this.options.logger.error(
        `Could not write daemon state: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  controlHandlers(): ControlHandlers {
    return {
      status: () => this.status(),
      park: () => this.park(),
      resume: (request) => this.resume(request),
      shutdown: (shutdownOptions) => this.shutdown(shutdownOptions),
    };
  }

  status(): ControlResponse {
    return { ok: true, status: this.snapshot() };
  }

  park(): Promise<ControlResponse> {
    return this.exclusive(() => this.parkNow());
  }

  resume(request: { host?: string; port?: number }): Promise<ControlResponse> {
    return this.exclusive(() => this.resumeNow(request));
  }

  shutdown(options?: { force?: boolean }): Promise<ControlResponse> {
    return this.exclusive(() => this.shutdownNow(options));
  }

  /** Turns this daemon owns; `external` work survives a shutdown untouched. */
  private ownedTurns(): SessionTurn[] {
    return this.options.sessions
      .listActiveTurns()
      .filter((turn) => turn.phase !== 'external');
  }

  private exclusive<T>(step: () => Promise<T>): Promise<T> {
    const next = this.pending.then(step, step);
    this.pending = next.catch(() => undefined);
    return next;
  }

  /** Closes the listener only; runtime, engines and PTYs are untouched. */
  private async parkNow(): Promise<ControlResponse> {
    if (this.currentMode === 'parked') {
      return this.status();
    }
    await this.closeListener();
    this.currentMode = 'parked';
    this.persistState();
    const { sessions } = this.snapshot();
    this.options.logger.log(
      `Stopped serving on ${this.currentHost}:${this.currentPort}; ` +
        `${sessions.activeTurns} session(s) keep running in the background.`,
    );
    return this.status();
  }

  private async resumeNow(request: {
    host?: string;
    port?: number;
  }): Promise<ControlResponse> {
    if (this.currentMode === 'serving') {
      return this.status();
    }
    const host = request.host?.trim() || this.currentHost;
    const port = request.port ?? this.currentPort;
    try {
      const boundPort = await this.listen(host, port);
      this.currentHost = host;
      this.currentPort = boundPort;
    } catch (error) {
      return {
        ok: false,
        code: 'bind-failed',
        message: `Cannot bind ${host}:${port}: ${
          error instanceof Error ? error.message : String(error)
        }`,
        status: this.snapshot(),
      };
    }
    this.currentMode = 'serving';
    this.persistState();
    this.options.logger.log(`Serving on ${daemonUrl(this.currentHost, this.currentPort)}`);
    return this.status();
  }

  /**
   * Guarded termination. Refuses while turns this daemon owns are live unless
   * `force`, in which case every owned turn is cooperatively cancelled (bounded)
   * before the injector disposes the engines. Sessions running in an engine
   * Morse does not own are reported but never block: terminating cannot end them.
   */
  private async shutdownNow(options?: { force?: boolean }): Promise<ControlResponse> {
    if (this.terminated) {
      return this.status();
    }
    const owned = this.ownedTurns();
    if (owned.length > 0 && options?.force !== true) {
      return {
        ok: false,
        code: 'busy',
        message: `${owned.length} session(s) still running.`,
        status: this.snapshot(),
      };
    }

    if (owned.length > 0) {
      await Promise.allSettled(owned.map((turn) => this.abortWithTimeout(turn.id)));
    }

    this.currentMode = 'parked';
    await this.closeListener();
    try {
      await this.options.app.close();
    } catch (error) {
      this.options.logger.error(
        `Dispose failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    this.terminated = true;
    removeDaemonState(this.options.stateFile);
    if (this.options.onTerminated) {
      setTimeout(() => this.options.onTerminated?.(), TERMINATE_GRACE_MS).unref?.();
    }
    return { ok: true, status: this.snapshot() };
  }

  private async abortWithTimeout(sessionId: string): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, ABORT_TIMEOUT_MS);
      timer.unref?.();
    });
    try {
      await Promise.race([
        this.options.sessions.abortSession(sessionId, { force: true }),
        timeout,
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  // `Promise.withResolvers` is unavailable on the Node 20 floor this CLI ships for.
  private listen(host: string, port: number): Promise<number> {
    if (this.options.server.listening) {
      return Promise.resolve(this.currentPort);
    }
    const server = this.options.server;
    return new Promise<number>((resolve, reject) => {
      const onError = (error: Error) => {
        server.off('listening', onListening);
        reject(error);
      };
      const onListening = () => {
        server.off('error', onError);
        const address = server.address();
        resolve(typeof address === 'object' && address ? address.port : port);
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(port, host);
    });
  }

  private closeListener(): Promise<void> {
    const server = this.options.server;
    if (!server.listening) {
      return Promise.resolve();
    }
    // Drop SSE/keep-alive clients first so `close` resolves without waiting on
    // parked browser tabs.
    server.closeAllConnections?.();
    return new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
  }
}
