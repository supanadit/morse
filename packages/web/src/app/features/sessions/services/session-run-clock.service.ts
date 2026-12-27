import { Injectable, signal } from '@angular/core';
import type { SessionMessage } from '@morse/protocol';
import { countAssistantOutputChars } from '../utils/session-reducers';

/**
 * Tracks per-session run start timestamps and assistant output baselines so
 * working timers and throughput meters stay independent of session state.
 */
@Injectable({ providedIn: 'root' })
export class SessionRunClockService {
  private readonly startedAtBySession = signal<Record<string, number>>({});
  private readonly baselineCharsBySession = signal<Record<string, number>>({});

  startedAtFor(sessionId: string | undefined): number | undefined {
    return sessionId ? this.startedAtBySession()[sessionId] : undefined;
  }

  baselineCharsFor(sessionId: string | undefined): number {
    return sessionId ? (this.baselineCharsBySession()[sessionId] ?? 0) : 0;
  }

  start(sessionId: string, messages: readonly SessionMessage[]): void {
    this.startedAtBySession.update((prev) =>
      prev[sessionId] !== undefined
        ? prev
        : { ...prev, [sessionId]: Date.now() },
    );
    this.baselineCharsBySession.update((prev) =>
      prev[sessionId] !== undefined
        ? prev
        : { ...prev, [sessionId]: countAssistantOutputChars(messages) },
    );
  }

  stop(sessionId: string): void {
    if (
      this.startedAtBySession()[sessionId] === undefined &&
      this.baselineCharsBySession()[sessionId] === undefined
    ) {
      return;
    }
    this.startedAtBySession.update((prev) => {
      const next = { ...prev };
      delete next[sessionId];
      return next;
    });
    this.baselineCharsBySession.update((prev) => {
      const next = { ...prev };
      delete next[sessionId];
      return next;
    });
  }
}
