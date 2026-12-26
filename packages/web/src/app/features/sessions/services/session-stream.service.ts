import { DestroyRef, Injectable, inject } from '@angular/core';
import {
  SessionApiService,
  type GlobalSessionEvent,
  type SessionStreamEvent,
} from '@core/api/session-api.service';
import { VsCodeBridgeService } from '@core/host/vscode-bridge.service';

export interface SessionStreamCallbacks {
  getActiveSessionId: () => string | null;
  isStreaming: () => boolean;
  onGlobalEvent: (event: GlobalSessionEvent) => void;
  onGlobalReconnect: () => void;
  onReloadSessions: () => void;
  onSessionEvent: (sessionId: string, event: SessionStreamEvent) => void;
  onRefreshActiveSession: (sessionId: string) => void;
}

const WATCHDOG_INTERVAL_MS = 10_000;
const GLOBAL_RECONNECT_DELAY_MS = 2_000;
const SESSION_RECONNECT_DELAY_MS = 1_500;
const GLOBAL_STALE_WATCHDOG_MS = 40_000;
const GLOBAL_STALE_VISIBLE_MS = 20_000;
const SESSION_STALE_WATCHDOG_MS = 35_000;
const SESSION_STALE_VISIBLE_MS = 20_000;
const SESSION_STREAMING_STALE_MS = 20_000;
const SESSION_REFRESH_VISIBLE_MS = 5_000;

/**
 * Manages global and per-session SSE stream lifecycles, reconnect timers,
 * staleness watchdogs, and visibility-change recovery.
 */
@Injectable({ providedIn: 'root' })
export class SessionStreamService {
  private readonly api = inject(SessionApiService);
  private readonly vscode = inject(VsCodeBridgeService);
  private readonly destroyRef = inject(DestroyRef);

  private callbacks: SessionStreamCallbacks | null = null;
  private unsubscribeGlobal?: () => void;
  private globalReconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private globalStreamClosed = false;
  private lastGlobalEventAt = 0;

  private unsubscribeSession?: () => void;
  private sessionReconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private sessionStreamClosed = false;
  private activeStreamSessionId: string | null = null;
  private lastStreamEventAt = 0;

  private watchdogTimer: ReturnType<typeof setInterval> | null = null;
  private visibilityListenerAttached = false;

  private readonly onVisibilityChange = () => {
    const cb = this.callbacks;
    if (!cb || document.visibilityState !== 'visible') return;

    if (
      !this.vscode.isVsCode &&
      (this.globalStreamClosed ||
        Date.now() - this.lastGlobalEventAt > GLOBAL_STALE_VISIBLE_MS)
    ) {
      this.connectGlobal();
      cb.onReloadSessions();
    }
    const activeId = cb.getActiveSessionId();
    if (!activeId) return;

    const streamStale =
      this.sessionStreamClosed ||
      this.activeStreamSessionId !== activeId ||
      Date.now() - this.lastStreamEventAt > SESSION_STALE_VISIBLE_MS;
    if (!this.vscode.isVsCode && streamStale) {
      void this.connectSession(activeId);
    }
    if (
      cb.isStreaming() ||
      streamStale ||
      Date.now() - this.lastStreamEventAt > SESSION_REFRESH_VISIBLE_MS
    ) {
      cb.onRefreshActiveSession(activeId);
    }
  };

  constructor() {
    this.destroyRef.onDestroy(() => this.stop());
  }

  get isSessionStreamDisconnected(): boolean {
    return this.sessionStreamClosed;
  }

  get currentStreamSessionId(): string | null {
    return this.activeStreamSessionId;
  }

  start(callbacks: SessionStreamCallbacks): void {
    this.stop();
    this.callbacks = callbacks;

    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', this.onVisibilityChange);
      this.visibilityListenerAttached = true;
    }

    this.watchdogTimer = setInterval(() => this.runWatchdog(), WATCHDOG_INTERVAL_MS);
    this.connectGlobal();
  }

  stop(): void {
    if (this.visibilityListenerAttached && typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', this.onVisibilityChange);
      this.visibilityListenerAttached = false;
    }
    if (this.watchdogTimer !== null) {
      clearInterval(this.watchdogTimer);
      this.watchdogTimer = null;
    }
    this.disconnectGlobal();
    this.disconnectSession();
    this.callbacks = null;
  }

  connectGlobal(): void {
    const cb = this.callbacks;
    if (!cb) return;

    if (this.globalReconnectTimer !== null) {
      clearTimeout(this.globalReconnectTimer);
      this.globalReconnectTimer = null;
    }
    this.unsubscribeGlobal?.();
    this.lastGlobalEventAt = Date.now();
    this.globalStreamClosed = false;

    this.unsubscribeGlobal = this.api.subscribeGlobalSessionEvents(
      (event) => {
        this.lastGlobalEventAt = Date.now();
        this.globalStreamClosed = false;
        cb.onGlobalEvent(event);
      },
      () => {
        this.lastGlobalEventAt = Date.now();
        this.globalStreamClosed = false;
        cb.onGlobalReconnect();
      },
      () => {
        this.lastGlobalEventAt = Date.now();
        this.globalStreamClosed = false;
      },
      (closed) => {
        if (!closed) return;
        this.globalStreamClosed = true;
        if (this.globalReconnectTimer !== null) return;
        this.globalReconnectTimer = setTimeout(() => {
          this.globalReconnectTimer = null;
          this.connectGlobal();
          cb.onReloadSessions();
        }, GLOBAL_RECONNECT_DELAY_MS);
      },
    );
  }

  disconnectGlobal(): void {
    if (this.globalReconnectTimer !== null) {
      clearTimeout(this.globalReconnectTimer);
      this.globalReconnectTimer = null;
    }
    this.unsubscribeGlobal?.();
    this.unsubscribeGlobal = undefined;
    this.globalStreamClosed = false;
  }

  connectSession(id: string): Promise<void> {
    this.disconnectSession();
    this.activeStreamSessionId = id;
    this.sessionStreamClosed = false;
    const cb = this.callbacks;
    if (!cb) {
      return Promise.resolve();
    }

    return new Promise<void>((resolve) => {
      let settled = false;
      const done = () => {
        if (!settled) {
          settled = true;
          resolve();
        }
      };

      this.lastStreamEventAt = Date.now();
      this.unsubscribeSession = this.api.subscribeSessionEvents(
        id,
        (event) => {
          if (this.activeStreamSessionId !== id) return;
          this.lastStreamEventAt = Date.now();
          this.sessionStreamClosed = false;
          cb.onSessionEvent(id, event);
        },
        done,
        () => {
          if (this.activeStreamSessionId !== id) return;
          this.lastStreamEventAt = Date.now();
          this.sessionStreamClosed = false;
          cb.onRefreshActiveSession(id);
        },
        () => {
          if (this.activeStreamSessionId !== id) return;
          this.lastStreamEventAt = Date.now();
          this.sessionStreamClosed = false;
        },
        (closed) => {
          if (!closed || this.activeStreamSessionId !== id) return;
          this.sessionStreamClosed = true;
          if (this.sessionReconnectTimer !== null) return;
          this.sessionReconnectTimer = setTimeout(() => {
            this.sessionReconnectTimer = null;
            if (cb.getActiveSessionId() !== id) return;
            void this.connectSession(id);
            cb.onRefreshActiveSession(id);
          }, SESSION_RECONNECT_DELAY_MS);
        },
      );

      setTimeout(done, 150);
    });
  }

  disconnectSession(): void {
    if (this.sessionReconnectTimer !== null) {
      clearTimeout(this.sessionReconnectTimer);
      this.sessionReconnectTimer = null;
    }
    this.unsubscribeSession?.();
    this.unsubscribeSession = undefined;
    this.activeStreamSessionId = null;
    this.sessionStreamClosed = false;
  }

  private runWatchdog(): void {
    const cb = this.callbacks;
    if (!cb) return;

    if (
      !this.vscode.isVsCode &&
      (this.globalStreamClosed ||
        Date.now() - this.lastGlobalEventAt > GLOBAL_STALE_WATCHDOG_MS)
    ) {
      this.connectGlobal();
      cb.onReloadSessions();
    }

    const activeId = cb.getActiveSessionId();
    if (!activeId) return;

    const streamDead =
      !this.vscode.isVsCode &&
      (this.sessionStreamClosed ||
        this.activeStreamSessionId !== activeId ||
        Date.now() - this.lastStreamEventAt > SESSION_STALE_WATCHDOG_MS);
    if (streamDead) {
      void this.connectSession(activeId);
      cb.onRefreshActiveSession(activeId);
    } else if (
      cb.isStreaming() &&
      Date.now() - this.lastStreamEventAt > SESSION_STREAMING_STALE_MS
    ) {
      cb.onRefreshActiveSession(activeId);
    }
  }
}
