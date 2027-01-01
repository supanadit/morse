import type { EngineSession } from '@morse/core';
import type {
  SessionMessage,
  StopSessionRequest,
  StopSessionResponse,
} from '@morse/protocol';
import {
  captureActiveSegmentBaseline,
  isSuppressedByStopBaseline,
  type ActiveSegmentBaseline,
} from './session-disk-sync.js';

export type TurnPhase = 'idle' | 'running' | 'cancelling' | 'terminating';

export interface TurnStopContext {
  readonly wasActive: boolean;
  readonly messages: readonly SessionMessage[];
  readonly activeSegmentStartIndex: number;
  readonly swallowAbortError?: boolean;
  readonly onStopStarted: () => void;
}

/**
 * Single owner of a session's turn lifecycle, cancel fence, and disk stop
 * baseline. Purely event-driven: zero timers, zero polling, zero pooling.
 */
export class TurnController {
  private currentPhase: TurnPhase = 'idle';
  private promptSeq?: number;
  private abortingSeq?: number;
  private baseline?: ActiveSegmentBaseline;
  private inflightStop?: Promise<StopSessionResponse>;
  private activeStopToken = 0;

  get phase(): TurnPhase {
    return this.currentPhase;
  }

  get isAborting(): boolean {
    return (
      this.currentPhase === 'cancelling' || this.currentPhase === 'terminating'
    );
  }

  get stopBaseline(): ActiveSegmentBaseline | undefined {
    return this.baseline;
  }

  begin(): void {
    this.abortingSeq = undefined;
    this.baseline = undefined;
    this.currentPhase = 'running';
  }

  markPromptInFlight(seq: number): void {
    this.promptSeq = seq;
  }

  settlePrompt(seq: number): void {
    if (this.promptSeq === seq) {
      this.promptSeq = undefined;
    }
    if (this.abortingSeq === seq) {
      this.abortingSeq = undefined;
    }
    if (this.currentPhase === 'running' && this.promptSeq === undefined) {
      this.currentPhase = 'idle';
    }
  }

  clearStopBaseline(): void {
    this.baseline = undefined;
  }

  /**
   * True while an explicit stop is active or the cancelled prompt promise has
   * not yet settled, preventing trailing `unsolicitedUpdates` ACP frames from
   * resurrecting `externalStreaming`.
   */
  shouldDropLiveUpdate(): boolean {
    return this.isAborting || this.abortingSeq !== undefined;
  }

  /**
   * True when a stale `RUNNING` disk snapshot has not advanced past the last
   * explicit stop. Automatically clears the baseline once new output appears.
   */
  shouldSuppressDiskStreaming(
    nextActiveMessages: readonly SessionMessage[],
    diskStreaming: boolean,
  ): boolean {
    if (!this.baseline) {
      return false;
    }
    const suppressed = isSuppressedByStopBaseline(
      this.baseline,
      nextActiveMessages,
    );
    if (!suppressed) {
      this.baseline = undefined;
      return false;
    }
    return diskStreaming;
  }

  /**
   * Stops the active turn with zero timers or polling:
   * - Concurrent non-forced calls coalesce onto the active `stopPromise`.
   * - `force: true` escalates immediately even if a cooperative cancel is
   *   already waiting, killing an isolated process group and awaiting OS exit.
   */
  stop(
    engineSession: EngineSession | undefined,
    context: TurnStopContext,
    options?: StopSessionRequest,
  ): Promise<StopSessionResponse> {
    const force = Boolean(options?.force);
    if (this.inflightStop && !force) {
      return this.inflightStop;
    }

    const startedAt = Date.now();
    if (!context.wasActive && this.promptSeq === undefined && !this.isAborting) {
      return Promise.resolve({
        status: 'idle',
        method: 'none',
        guaranteed: true,
        durationMs: 0,
      });
    }

    const alreadyStopping = this.isAborting;
    if (this.promptSeq !== undefined) {
      this.abortingSeq = this.promptSeq;
    }
    if (!alreadyStopping) {
      this.baseline = captureActiveSegmentBaseline(
        context.messages,
        context.activeSegmentStartIndex,
      );
    }
    this.currentPhase = force ? 'terminating' : 'cancelling';
    if (!alreadyStopping) {
      context.onStopStarted();
    }

    const token = ++this.activeStopToken;
    const run = (async (): Promise<StopSessionResponse> => {
      try {
        if (!engineSession) {
          return {
            status: 'unowned',
            method: 'none',
            guaranteed: false,
            durationMs: Date.now() - startedAt,
            message:
              'Session is running outside Morse with no live stop handle.',
          };
        }

        if (engineSession.stop) {
          return await engineSession.stop({ force });
        }

        await engineSession.abort();
        return {
          status: 'stopped',
          method: 'protocol',
          guaranteed: true,
          durationMs: Date.now() - startedAt,
        };
      } catch (error) {
        if (!context.swallowAbortError) {
          throw error;
        }
        return {
          status: 'unconfirmed',
          method: 'protocol',
          guaranteed: false,
          durationMs: Date.now() - startedAt,
          message:
            error instanceof Error ? error.message : 'Failed to stop session.',
        };
      } finally {
        if (
          this.activeStopToken === token &&
          (this.currentPhase === 'cancelling' ||
            this.currentPhase === 'terminating')
        ) {
          this.currentPhase = 'idle';
        }
      }
    })();

    this.inflightStop = run;
    void run.finally(() => {
      if (this.activeStopToken === token) {
        this.inflightStop = undefined;
      }
    });
    return run;
  }

  /** Test/setup helper for seeding a baseline directly. */
  setStopBaseline(baseline: ActiveSegmentBaseline): void {
    this.baseline = baseline;
  }

  /** Test/setup helper for marking a cancelled prompt sequence directly. */
  setAbortingPromptSeq(seq: number | undefined): void {
    this.abortingSeq = seq;
  }
}
