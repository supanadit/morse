import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import type {
  EnqueuePromptRequest,
  QueuePauseReason,
  QueuedPromptItem,
  SessionQueueState,
} from '@morse/protocol';
import { BadRequestError } from '../errors.js';

export interface SessionQueueEntry {
  queue: QueuedPromptItem[];
  paused?: QueuePauseReason;
}

export interface SessionQueueCallbacks {
  /** Whether the session is currently hot and idle enough to drain. */
  canDrain: (sessionId: string) => boolean;
  /** Emits the updated `SessionQueueState` to session + global channels. */
  onQueueChanged: (state: SessionQueueState) => void;
  /** Dispatches a single queued item (prompt or compaction). */
  dispatchItem: (sessionId: string, item: QueuedPromptItem) => Promise<void>;
  /** Aborts any active turn and sends a queued item immediately. */
  dispatchOverride: (
    sessionId: string,
    item: QueuedPromptItem,
  ) => Promise<void>;
  /** Sends the standard continuation prompt for an interrupted answer. */
  dispatchContinueAnswer: (sessionId: string) => Promise<void>;
}

/**
 * Owns per-session composer queues, pause/resume flags, drain serialization,
 * and atomic-chain disk persistence. Breaking this out eliminates the
 * `sendPrompt <-> drainQueue` circular call dependency inside `SessionsRuntime`.
 */
export class SessionQueueManager {
  private readonly states = new Map<string, SessionQueueEntry>();
  private readonly stopRequested = new Set<string>();
  private readonly dispatching = new Set<string>();
  private readonly compacting = new Set<string>();
  private persistChain: Promise<void> = Promise.resolve();
  private persistScheduled = false;
  private dirty = false;

  constructor(
    private readonly queuesFilePath: string | undefined,
    private readonly callbacks: SessionQueueCallbacks,
  ) {
    if (this.queuesFilePath) {
      this.loadSync();
    }
  }

  getState(sessionId: string): SessionQueueState {
    const state = this.states.get(sessionId);
    return {
      sessionId,
      queue: state ? state.queue.map((item) => ({ ...item })) : [],
      ...(state?.paused ? { paused: state.paused } : {}),
    };
  }

  peekRaw(sessionId: string): SessionQueueEntry | undefined {
    return this.states.get(sessionId);
  }

  isCompacting(sessionId: string): boolean {
    return this.compacting.has(sessionId);
  }

  markCompacting(sessionId: string): void {
    this.compacting.add(sessionId);
  }

  clearCompacting(sessionId: string): void {
    this.compacting.delete(sessionId);
  }

  requestStop(sessionId: string): void {
    this.stopRequested.add(sessionId);
  }

  clearStopRequest(sessionId: string): void {
    this.stopRequested.delete(sessionId);
  }

  consumeStopAndPause(sessionId: string): QueuePauseReason {
    const reason: QueuePauseReason = this.stopRequested.delete(sessionId)
      ? 'stopped'
      : 'failed';
    this.pause(sessionId, reason);
    return reason;
  }

  pause(sessionId: string, reason: QueuePauseReason): void {
    const state = this.getOrCreate(sessionId);
    if (state.paused === reason) {
      return;
    }
    state.paused = reason;
    this.emit(sessionId);
    this.persist();
  }

  enqueue(
    sessionId: string,
    dto: EnqueuePromptRequest,
  ): SessionQueueState {
    const rawText = dto.text?.trim() ?? '';
    const attachments = dto.attachments ?? [];
    if (!rawText && attachments.length === 0 && !dto.compaction) {
      throw new BadRequestError('text, attachments, or compaction is required');
    }

    const state = this.getOrCreate(sessionId);
    const item: QueuedPromptItem = {
      id: randomUUID(),
      text: dto.compaction ? 'Compact context' : (dto.text ?? ''),
      ...(attachments.length > 0 ? { attachments } : {}),
      ...(dto.compaction ? { compaction: dto.compaction } : {}),
      ...(dto.model ? { model: dto.model } : {}),
      ...(dto.mode ? { mode: dto.mode } : {}),
      ...(dto.thinkingLevel ? { thinkingLevel: dto.thinkingLevel } : {}),
      createdAt: new Date().toISOString(),
    };
    state.queue.push(item);
    this.emit(sessionId);
    this.persist();

    if (
      !state.paused &&
      !this.compacting.has(sessionId) &&
      this.callbacks.canDrain(sessionId)
    ) {
      void this.drain(sessionId);
    }
    return this.getState(sessionId);
  }

  remove(sessionId: string, itemId: string): SessionQueueState {
    const state = this.states.get(sessionId);
    if (!state) {
      return this.getState(sessionId);
    }
    const next = state.queue.filter((item) => item.id !== itemId);
    if (next.length === state.queue.length) {
      return this.getState(sessionId);
    }
    state.queue = next;
    if (next.length === 0) {
      state.paused = undefined;
      this.states.delete(sessionId);
    }
    this.emit(sessionId);
    this.persist();
    return this.getState(sessionId);
  }

  reorder(
    sessionId: string,
    itemId: string,
    targetId: string,
  ): SessionQueueState {
    const state = this.states.get(sessionId);
    if (!state || itemId === targetId) {
      return this.getState(sessionId);
    }
    const from = state.queue.findIndex((item) => item.id === itemId);
    const to = state.queue.findIndex((item) => item.id === targetId);
    if (from === -1 || to === -1) {
      return this.getState(sessionId);
    }
    const [moved] = state.queue.splice(from, 1);
    if (!moved) {
      return this.getState(sessionId);
    }
    const target = state.queue.findIndex((item) => item.id === targetId);
    state.queue.splice(from < to ? target + 1 : target, 0, moved);
    this.emit(sessionId);
    this.persist();
    return this.getState(sessionId);
  }

  async sendNow(
    sessionId: string,
    itemId: string,
  ): Promise<SessionQueueState> {
    if (this.compacting.has(sessionId)) {
      return this.getState(sessionId);
    }
    const state = this.states.get(sessionId);
    if (!state) {
      return this.getState(sessionId);
    }
    const index = state.queue.findIndex((item) => item.id === itemId);
    if (index === -1) {
      return this.getState(sessionId);
    }
    const [item] = state.queue.splice(index, 1);
    if (!item) {
      return this.getState(sessionId);
    }
    state.paused = undefined;
    if (state.queue.length === 0) {
      this.states.delete(sessionId);
    }
    this.emit(sessionId);
    this.persist();

    this.stopRequested.delete(sessionId);
    try {
      await this.callbacks.dispatchOverride(sessionId, item);
    } catch {
      const current = this.getOrCreate(sessionId);
      current.queue.splice(Math.min(index, current.queue.length), 0, item);
      current.paused = 'failed';
      this.emit(sessionId);
      this.persist();
    }
    return this.getState(sessionId);
  }

  async continue(sessionId: string): Promise<SessionQueueState> {
    this.clearPauseFlag(sessionId);
    await this.drain(sessionId);
    return this.getState(sessionId);
  }

  async continueInterruptedAnswer(
    sessionId: string,
  ): Promise<SessionQueueState> {
    this.clearPauseFlag(sessionId);
    await this.callbacks.dispatchContinueAnswer(sessionId);
    return this.getState(sessionId);
  }

  resume(sessionId: string): SessionQueueState {
    this.clearPauseFlag(sessionId);
    return this.getState(sessionId);
  }

  forget(sessionId: string): void {
    const existed = this.states.delete(sessionId);
    this.stopRequested.delete(sessionId);
    this.dispatching.delete(sessionId);
    this.compacting.delete(sessionId);
    if (existed) {
      this.emit(sessionId);
      this.persist();
    }
  }

  async drain(sessionId: string): Promise<void> {
    if (this.dispatching.has(sessionId) || this.compacting.has(sessionId)) {
      return;
    }
    const state = this.states.get(sessionId);
    if (!state || state.paused !== undefined || state.queue.length === 0) {
      return;
    }
    if (!this.callbacks.canDrain(sessionId)) {
      return;
    }
    const head = state.queue.shift();
    if (!head) {
      return;
    }
    if (state.queue.length === 0 && !state.paused) {
      this.states.delete(sessionId);
    }
    this.dispatching.add(sessionId);
    this.emit(sessionId);
    this.persist();

    try {
      await this.callbacks.dispatchItem(sessionId, head);
    } catch {
      const current = this.getOrCreate(sessionId);
      current.queue.unshift(head);
      current.paused = 'failed';
      this.emit(sessionId);
      this.persist();
    } finally {
      this.dispatching.delete(sessionId);
    }

    const nextState = this.states.get(sessionId);
    if (
      nextState &&
      nextState.queue.length > 0 &&
      !nextState.paused &&
      this.callbacks.canDrain(sessionId)
    ) {
      void this.drain(sessionId);
    }
  }

  async flush(): Promise<void> {
    if (this.dirty) {
      this.dirty = false;
      this.writeSnapshot();
    }
    await this.persistChain;
  }

  private clearPauseFlag(sessionId: string): void {
    const state = this.states.get(sessionId);
    if (state && state.paused !== undefined) {
      state.paused = undefined;
      if (state.queue.length === 0) {
        this.states.delete(sessionId);
      }
      this.emit(sessionId);
      this.persist();
    }
  }

  private getOrCreate(sessionId: string): SessionQueueEntry {
    let state = this.states.get(sessionId);
    if (!state) {
      state = { queue: [] };
      this.states.set(sessionId, state);
    }
    return state;
  }

  private emit(sessionId: string): void {
    this.callbacks.onQueueChanged(this.getState(sessionId));
  }

  private loadSync(): void {
    if (!this.queuesFilePath || !existsSync(this.queuesFilePath)) {
      return;
    }
    try {
      const raw = readFileSync(this.queuesFilePath, 'utf8');
      const parsed = JSON.parse(raw) as {
        version?: number;
        sessions?: Record<
          string,
          { queue?: QueuedPromptItem[]; paused?: QueuePauseReason }
        >;
      };
      if (!parsed?.sessions || typeof parsed.sessions !== 'object') {
        return;
      }
      for (const [sessionId, entry] of Object.entries(parsed.sessions)) {
        const queue = Array.isArray(entry?.queue) ? entry.queue : [];
        const paused =
          entry?.paused === 'stopped' || entry?.paused === 'failed'
            ? entry.paused
            : undefined;
        if (queue.length > 0 || paused !== undefined) {
          this.states.set(sessionId, {
            queue,
            ...(paused ? { paused } : {}),
          });
        }
      }
    } catch {
      // Ignore corrupt persisted queue file
    }
  }

  /**
   * Coalesces every queue mutation in the same turn into one snapshot write;
   * rapid enqueue/reorder bursts previously rewrote the whole file per change.
   */
  private persist(): void {
    if (!this.queuesFilePath) {
      return;
    }
    this.dirty = true;
    if (this.persistScheduled) {
      return;
    }
    this.persistScheduled = true;
    queueMicrotask(() => {
      this.persistScheduled = false;
      if (!this.dirty) {
        return;
      }
      this.dirty = false;
      this.writeSnapshot();
    });
  }

  private writeSnapshot(): void {
    if (!this.queuesFilePath) {
      return;
    }
    const targetPath = this.queuesFilePath;
    const targetDir = dirname(targetPath);
    const snapshot: Record<
      string,
      { queue: QueuedPromptItem[]; paused?: QueuePauseReason }
    > = {};
    for (const [sessionId, state] of this.states.entries()) {
      if (state.queue.length > 0 || state.paused !== undefined) {
        snapshot[sessionId] = {
          queue: state.queue,
          ...(state.paused ? { paused: state.paused } : {}),
        };
      }
    }
    const payload = JSON.stringify({ version: 1, sessions: snapshot });
    this.persistChain = this.persistChain
      .then(async () => {
        await mkdir(targetDir, { recursive: true });
        await writeFile(targetPath, payload, 'utf8');
      })
      .catch(() => {
        // Best-effort persistence
      });
  }
}
