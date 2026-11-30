import type { AgentEvent, ModelRef, NoticeLevel } from '@morse/agent';
import type { ChatPin, HostToClientMessage, PromptImage, TranscriptItem } from '@morse/protocol';
import { TranscriptProjector } from './transcript-projector.js';

export interface TranscriptUpdate {
  sessionKey: string;
  message: HostToClientMessage;
  /**
   * The transcript after this update, copied only when it is read. The controller
   * forwards `message` and never looks at the items, so copying every item on
   * every delta was garbage for nothing.
   */
  readonly items: TranscriptItem[];
}

/** How far back a session's transcript has been paged. */
export interface HistoryCursor {
  before?: string;
  hasOlder: boolean;
}

/**
 * Transcript per session, shared by every connection of a host.
 *
 * It sits next to the session registry because it has the same lifetime: the
 * agent process outlives a client, so its conversation must too. A controller
 * feeds agent events in and forwards the updates of whichever session it is
 * displaying — which is what makes a refresh (or a second window) keep the
 * transcript instead of starting from an empty panel.
 */
export class SessionTranscriptStore {
  private readonly projectors = new Map<string, TranscriptProjector>();
  private readonly cursors = new Map<string, HistoryCursor>();
  /**
   * The model each session is on, as the controller last heard it. Kept here
   * beside the transcript so a projector created later (a second window, a
   * session that arrived warm) still stamps its first assistant row.
   */
  private readonly models = new Map<string, ModelRef>();
  private readonly listeners = new Set<(update: TranscriptUpdate) => void>();

  /**
   * How many sessions this store is holding a transcript for. Exposed for the
   * leak guard (and tests): warm transcripts must track the registry's live
   * set — every close drops its transcript — not grow without bound.
   */
  get size(): number {
    return this.projectors.size;
  }
  /**
   * Agent events already projected, by instance (see `apply`). A weak set, so
   * a projected record never keeps itself alive after it has been fanned out.
   */
  private readonly applied = new WeakSet<AgentEvent>();

  subscribe(listener: (update: TranscriptUpdate) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  items(sessionKey: string): TranscriptItem[] {
    return this.projectors.get(sessionKey)?.snapshot() ?? [];
  }

  /**
   * Paging state lives with the transcript, not the connection: a refresh
   * reattaches to the same warm session and must keep offering older pages.
   */
  historyCursor(sessionKey: string): HistoryCursor {
    return this.cursors.get(sessionKey) ?? { hasOlder: false };
  }

  setHistoryCursor(sessionKey: string, cursor: HistoryCursor): void {
    this.cursors.set(sessionKey, cursor);
  }

  /**
   * Feeds one agent event in. Idempotent per event *instance*: the registry
   * fans a single tagged event out to every subscribed controller, and each of
   * them writes it here, so a host with more than one connected client would
   * otherwise project the same stream once per connection. The symptoms are
   * unmistakable — a delta doubled into "therethere", a second `message_end`
   * creating a duplicate prose row, and a second `tool-start` re-binding the
   * call id so the first tool item never receives its `tool-end` and stays
   * `running` forever ("Working for …" never settling).
   *
   * Identity is the right key because `SessionRegistry.emit` passes the same
   * event object to every listener: the first writer projects it, the rest are
   * no-ops, whatever the connection count.
   */
  apply(sessionKey: string, event: AgentEvent): void {
    if (this.applied.has(event)) {
      return;
    }
    this.applied.add(event);
    this.projectorFor(sessionKey).apply(event);
  }

  /**
   * Records the model a session is on. The controller reports it on every
   * `agent/state`, so a row opened after a model pick is stamped with the new
   * one while rows already written keep the model that produced them.
   */
  setModel(sessionKey: string, model: ModelRef | undefined): void {
    if (model === undefined) {
      this.models.delete(sessionKey);
    } else {
      this.models.set(sessionKey, model);
    }
    this.projectors.get(sessionKey)?.setModel(model);
  }

  /** Replays a resumed session's history into an empty transcript. */
  seed(sessionKey: string, items: TranscriptItem[]): void {
    const projector = this.projectorFor(sessionKey);
    for (const item of items) {
      projector.append(item);
    }
  }

  /** Inserts an older history page in front of a session's transcript. */
  prepend(sessionKey: string, items: TranscriptItem[]): void {
    this.projectorFor(sessionKey).prepend(items);
  }

  /**
   * Moves a transcript to a new session key after the agent forked the session
   * before a past message. The caller passes the rows that survive the fork;
   * the branch after the edited message is dropped with a single replace, so no
   * stale rows linger under the new session.
   */
  move(fromKey: string, toKey: string, items: TranscriptItem[]): void {
    if (fromKey === toKey) {
      this.projectorFor(toKey).replace(items);
      return;
    }
    this.projectors.delete(fromKey);
    this.cursors.delete(fromKey);
    const model = this.models.get(fromKey);
    this.models.delete(fromKey);
    if (model !== undefined) {
      this.models.set(toKey, model);
    }
    this.cursors.set(toKey, { hasOlder: false });
    this.projectorFor(toKey).replace(items);
  }

  userPrompt(sessionKey: string, text: string, images?: PromptImage[], pins?: ChatPin[]): void {
    this.projectorFor(sessionKey).userPrompt(text, images, pins);
  }

  notice(sessionKey: string, level: NoticeLevel, text: string): void {
    this.projectorFor(sessionKey).notice(level, text);
  }

  error(sessionKey: string, message: string, detail?: string): void {
    this.projectorFor(sessionKey).error(message, detail);
  }

  /** Drops a transcript (used when a session is closed or restarted). */
  reset(sessionKey: string): void {
    // A replayed transcript may be fed the same records again on a cold resume;
    // those are fresh instances, so the identity guard needs no clearing here.
    this.cursors.delete(sessionKey);
    const projector = this.projectors.get(sessionKey);
    if (!projector) {
      return;
    }
    projector.reset();
  }

  clear(sessionKey: string): void {
    this.cursors.delete(sessionKey);
    this.models.delete(sessionKey);
    this.projectors.delete(sessionKey);
  }

  dispose(): void {
    this.projectors.clear();
    this.cursors.clear();
    this.models.clear();
    this.listeners.clear();
  }

  private projectorFor(sessionKey: string): TranscriptProjector {
    let projector = this.projectors.get(sessionKey);
    if (!projector) {
      projector = new TranscriptProjector({
        emit: (message) => {
          this.emit({
            sessionKey,
            message,
            get items(): TranscriptItem[] {
              return projector?.snapshot() ?? [];
            },
          });
        },
      });
      projector.setModel(this.models.get(sessionKey));
      this.projectors.set(sessionKey, projector);
    }
    return projector;
  }

  private emit(update: TranscriptUpdate): void {
    for (const listener of [...this.listeners]) {
      listener(update);
    }
  }
}

/**
 * The registry surface this binding needs — declared structurally so
 * `host` does not have to import the registry's whole port (or its
 * module) just to be told when a session goes cold.
 */
export interface TranscriptEvictionSource {
  onRemoval(listener: (key: string) => void): () => void;
  subscribe(listener: (tagged: { sessionKey: string; event: AgentEvent }) => void): () => void;
}

/**
 * Ties a store's lifetime to the registry's live set: when a session closes —
 * an explicit close or a delete — its transcript and paging cursor are dropped
 * with it. It also projects every live event into the store, so the transcript
 * survives with zero clients attached: before this, only a controller showing
 * the session fed its events in, and the device that started the session
 * disconnecting meant the server-side copy went stale.
 *
 * This is the fix for the warm-transcript leak. The controller only cleared a
 * transcript when a *client* asked to close or delete a session; a session
 * retired behind the client's back left its `TranscriptProjector` — the whole
 * conversation plus its tool index — in the store forever, because the store
 * is a singleton that outlives every client. Subscribing here closes that gap
 * at the one place every departure flows through.
 *
 * Returns the detach, for a host composition root to register with its own
 * disposal (VS Code's `context.subscriptions`, a Nest `onModuleDestroy`).
 */
export function bindTranscriptsToRegistry(
  registry: TranscriptEvictionSource,
  transcripts: SessionTranscriptStore,
): () => void {
  const detachRemoval = registry.onRemoval((key) => transcripts.clear(key));
  // The server owns the transcript, not whichever client happens to be
  // watching: live events are projected here, straight off the registry, so
  // the conversation keeps growing while nobody displays it — the device that
  // started the session may disconnect entirely. Controllers viewing the same
  // session write through the same store, and `apply`'s per-event identity
  // guard makes the second write of each fanned-out event a no-op. Dialogs
  // (`agent/interaction`) and liveness (`agent/ready`) are not transcript
  // content, and the model rides beside the transcript, as in the controller.
  const detachLive = registry.subscribe(({ sessionKey, event }) => {
    if (
      event.type === 'agent/ready' ||
      event.type === 'agent/interaction' ||
      event.type === 'agent/interaction-settled'
    ) {
      return;
    }
    if (event.type === 'agent/state') {
      transcripts.setModel(sessionKey, event.state.model);
      return;
    }
    transcripts.apply(sessionKey, event);
  });
  return () => {
    detachRemoval();
    detachLive();
    transcripts.dispose();
  };
}
