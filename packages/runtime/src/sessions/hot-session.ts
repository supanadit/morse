import type {
  EngineSession,
  EngineSessionHistory,
  MorseSessionRecord,
} from '@morse/core';
import type {
  PendingInteraction,
  ResolveInteractionRequest,
  SessionActivity,
  SessionBackgroundTask,
  SessionMessage,
  SessionUsage,
} from '@morse/protocol';
import { EventChannel, type RuntimeEvent } from '../errors.js';

export type ExternalStreamSource = 'acp' | 'disk';

export interface PendingInteractionEntry {
  interaction: PendingInteraction;
  resolve: (resolution: ResolveInteractionRequest) => void;
}

export interface StoppedBackgroundTaskOverride {
  status: 'killed' | 'completed';
  completedAt: string;
  note?: string;
}

export interface HotSessionInit {
  record: MorseSessionRecord;
  engineSession?: EngineSession;
}

/**
 * Live in-process state of one session: the persisted record, the loaded
 * transcript, engine binding, streaming/turn flags and the event channel.
 *
 * The transcript is private state with an id index, so every mutation goes
 * through {@link appendMessage}, {@link prependMessages},
 * {@link replaceMessageRange}, {@link replaceMessage} or {@link truncateFrom}
 * and lookups stay O(1) for the whole lifetime of a long session.
 * Session message ids are unique per session (multi-segment ids are
 * namespaced), which is what makes the index sound.
 */
export class HotSession {
  record: MorseSessionRecord;
  engineSession?: EngineSession;
  /** Index of the earliest segment currently loaded into `messages`. */
  loadedFromSegment = 0;
  /** Index inside `messages` where the active (last) segment begins. */
  activeSegmentStartIndex = 0;
  /** Message counts per segment, including unloaded archived segments. */
  segmentEstimatedCounts: number[] = [];
  readonly events$ = new EventChannel<RuntimeEvent>();
  unsubscribe: () => void = () => {};
  streaming = false;
  lastEngineEventAt?: number;
  externalStreaming?: boolean;
  externalSource?: ExternalStreamSource;
  lastExternalEventAt?: number;
  externalSettleTimer?: NodeJS.Timeout;
  allowUnsolicitedUpdates?: boolean;
  backgroundActive?: boolean;
  activeSubagents?: number;
  backgroundTasks?: SessionBackgroundTask[];
  stoppedBackgroundTasks?: Map<string, StoppedBackgroundTaskOverride>;
  currentActivity?: SessionActivity;
  diskWatchRefCount?: number;
  diskWatchTimer?: NodeJS.Timeout;
  diskSyncInFlight?: boolean;
  currentModelId?: string;
  currentModeId?: string;
  currentThinkingLevel?: string;
  usage?: Partial<SessionUsage>;
  activeAssistantMessageId?: string;
  activeUserMessageId?: string;
  turnSeq?: number;
  turnStartedAtMs?: number;
  turnStartOutputTokens?: number;
  speedTokensTotal?: number;
  speedSecondsTotal?: number;
  sawContextUsedInTurn?: boolean;
  pendingInteractions?: Map<string, PendingInteractionEntry>;
  /** Captures hidden assistant output during switch-engine handoff generation. */
  handoffCapture?: { text: string };
  /**
   * Last history snapshot reconciled into `messages`. Engines cache transcript
   * parses by file identity, so an identical instance means the file has not
   * changed and neither decorating nor diffing it can change anything.
   */
  lastDiskSnapshot?: EngineSessionHistory;

  private readonly transcript: SessionMessage[] = [];
  private readonly byId = new Map<string, SessionMessage>();
  private version = 0;

  constructor(init: HotSessionInit) {
    this.record = init.record;
    this.engineSession = init.engineSession;
  }

  /**
   * Live transcript view for reads only (diffing, projection, serialization);
   * every mutation must go through the methods below so {@link byId} stays
   * aligned.
   */
  get messages(): readonly SessionMessage[] {
    return this.transcript;
  }

  /**
   * Monotonic structural-mutation counter. Derived projections that memoize on
   * the transcript (usage counters, turn lists) key on it so an in-place range
   * replacement invalidates them even when the tail message is unchanged.
   */
  get transcriptVersion(): number {
    return this.version;
  }

  findMessage(id: string | undefined): SessionMessage | undefined {
    return id === undefined ? undefined : this.byId.get(id);
  }

  appendMessage(message: SessionMessage): void {
    this.transcript.push(message);
    this.byId.set(message.id, message);
    this.version += 1;
  }

  appendMessages(messages: readonly SessionMessage[]): void {
    for (const message of messages) {
      this.appendMessage(message);
    }
  }

  prependMessages(messages: readonly SessionMessage[]): void {
    if (messages.length === 0) {
      return;
    }
    this.transcript.unshift(...messages);
    for (const message of messages) {
      this.byId.set(message.id, message);
    }
    this.version += 1;
  }

  replaceMessageRange(
    start: number,
    deleteCount: number,
    messages: readonly SessionMessage[],
  ): void {
    const removed = this.transcript.splice(start, deleteCount, ...messages);
    for (const message of removed) {
      this.byId.delete(message.id);
    }
    for (const message of messages) {
      this.byId.set(message.id, message);
    }
    this.version += 1;
  }

  truncateFrom(index: number): void {
    const removed = this.transcript.splice(index);
    for (const message of removed) {
      this.byId.delete(message.id);
    }
    this.version += 1;
  }

  replaceMessage(index: number, message: SessionMessage): void {
    const previous = this.transcript[index];
    if (previous !== undefined && previous.id !== message.id) {
      this.byId.delete(previous.id);
    }
    this.transcript[index] = message;
    this.byId.set(message.id, message);
    this.version += 1;
  }
}
