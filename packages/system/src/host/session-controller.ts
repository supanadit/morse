import type {
  AgentEvent,
  AgentGateway,
  AgentInteractionRequest,
  AgentInteractionResponse,
  AgentSessionState,
  ModelRef,
  PromptImage,
  PromptMode,
  ThinkingLevel,
  WorkspaceRef,
} from '@morse/agent';
import type {
  BotControllerPort,
  ChatService,
  ForkedSession,
  MorseLogger,
  OpenedSession,
  ReloadedAgentConfig,
  SessionRegistry,
  SessionSummary,
} from '@morse/system';
import {
  PROTOCOL_VERSION,
  isBotClientMessage,
  type AgentFailure,
  type AuthUser,
  type ChatPin,
  type ClientToHostMessage,
  type FrontendIdentity,
  type HostCapabilities,
  type HostCommand,
  type ControllerHostCommand,
  type DraftCard,
  type HostToClientMessage,
  type InteractionResponse,
  type SessionActivity,
  type SessionViewState,
  type TranscriptItem,
  type UserTranscriptItem,
} from '@morse/protocol';
import type { HostCommandHandler, NativeDialogs } from './native-dialogs.js';
import type { ComposerHub } from './composer-hub.js';
import type { DraftCardStore } from './draft-cards.js';
import { describeError, UnsupportedByHostError } from '../errors.js';
import { BotWire, type Guarded } from './bot-wire.js';

/**
 * A runtime guard for `ControllerHostCommand`, so the controller can answer its
 * own commands before any host handler runs — and be forced, by the exhaustiveness
 * checks on both sides, to answer every command the group gains.
 */
function isControllerCommand(command: HostCommand): command is ControllerHostCommand {
  return command === 'searchSessions' || command === 'reloadAgentConfig';
}
import {
  describeAgentFailure,
  entryIdForEdit,
  historyItems,
  hintOnly,
  insideRoots,
  workspaceOf,
} from './session-helpers.js';
import type { TerminalBackend } from './terminal.js';
import { TerminalHost } from './terminal-host.js';
import { SessionTranscriptStore } from './transcript-store.js';
import { InteractionHub } from './interaction-hub.js';
import {
  draftSessionViewState,
  noticeMessage,
  toInteractionRequest,
  toSessionViewState,
} from './view-state.js';

export interface HostSessionServices {
  registry: SessionRegistry;
  chat: ChatService;
  /**
   * A host-side watch over the `mcp.json` files pi reads. When one moves, this
   * client is told (`mcp/changed`) and re-reads the affected directory instead
   * of waiting out its cache. Optional: a host without an MCP CLI, or a test
   * double, simply never pushes.
   */
  mcpWatch?: McpWatch;
  /**
   * The host-owned composer queue and draft relay. Both hosts provide it: the
   * queue (follow-ups and scheduled compactions alike) lives in the host and
   * is persisted there, never in a webview, so a reload cannot lose it.
   */
  composer?: ComposerHub;
  /**
   * Draft tabs' compositions (engine, model, thinking level, mode), persisted
   * host-side. Both hosts provide it: a pick survives a reload, a reconnect
   * or another device with the same tab, exactly like the queue. Without it
   * the controller keeps picks in connection memory and they die with it.
   */
  draftCards?: DraftCardStore;
  /**
   * The pending questions shared by every client of this host. Optional: a host
   * with one frontend (VS Code) keeps them in its own controller. The browser
   * server passes one hub to all connections so an answer on any device drops
   * the form on all of them.
   */
  interactions?: InteractionHub;
}

/** A subscription to a directory's MCP config changing on disk. */
export interface McpWatch {
  subscribe(listener: (cwd: string) => void): () => void;
}

/**
 * Driven port (R2) declared by this glue: which directories the host lets the
 * agent work in. The server enforces an allow-list; a local VS Code window
 * allows anything the user can already open.
 */
export interface ProjectPolicy {
  canOpen(path: string): boolean;
}

/** Every project the host knows about, which is what the browser host shows. */
export interface GlobalHostScope {
  kind: 'global';
}

/** Only the given roots, which is what the VS Code host shows. */
export interface WorkspaceHostScope {
  kind: 'workspace';
  roots: string[];
}

/** The directories a host is allowed to show and work in. */
export type HostScopeOptions = GlobalHostScope | WorkspaceHostScope;

export interface HostSessionControllerOptions {
  services: HostSessionServices;
  capabilities: HostCapabilities;
  /**
   * Who this connection authenticated as. Null on single-user hosts. The
   * controller only relays it in `host/ready` for display; services handed
   * here are already scoped, so this carries no authority.
   */
  user?: AuthUser | null;
  emit: (message: HostToClientMessage) => void;
  logger: MorseLogger;
  /**
   * Which sessions/projects this host may show and open. `workspace` restricts
   * everything to the given roots (VS Code); `global` shows them all.
   */
  scope?: HostScopeOptions;
  /** Present when the host can render interactions natively; omitted otherwise. */
  dialogs?: NativeDialogs;
  /** Transcript storage shared by every client of this host. */
  transcripts: SessionTranscriptStore;
  frontend?: FrontendIdentity;
  onHostCommand?: HostCommandHandler;
  autoOpen?: boolean;
  /**
   * Runs interactive shells for the bottom panel's terminal. Omitted by a host
   * that leaves `capabilities.terminal` off (VS Code keeps its own terminal).
   */
  terminal?: TerminalBackend;
  /**
   * A command the host registered for a terminal id, consumed when that terminal
   * opens. Set by the provider-login host command so only the host names a command.
   */
  takeTerminalCommand?: (terminalId: string) => { file: string; args: string[] } | undefined;
  /**
   * Dispose the shared session registry together with this controller.
   * Defaults to false: registries outlive a client so a refresh reattaches.
   */
  ownsRegistry?: boolean;
  /**
   * The one session this client shows, when it is not the host's shared "session
   * in front". A VS Code editor tab is exactly that: a client pinned to one
   * conversation, opened from the sidebar and closed with its tab.
   *
   * A pinned controller always activates its own session on start (reusing the
   * warm process, or resuming it by id), and addresses every command at it —
   * Stop, a prompt, the model, compaction — so a sidebar that has since switched
   * to another session cannot receive this tab's next prompt. The registry's own
   * `activeKey` is still moved by that activation: one window has one session in
   * front, and the sidebar reattaches to whichever one was last activated.
   */
  pinnedSessionId?: string;
  /** Shown to the user when the agent backend cannot be started. */
  agentHint?: string;
  policy?: ProjectPolicy;
  /**
   * Bot mode's client requests, when this host runs one. Omitted by a host with
   * no bot service (the extension), where `bot/*` is ignored like any other type
   * it does not handle and `capabilities.bot` stays off.
   */
  bot?: BotControllerPort;
}

/** How long a session title may be, as the sidebar's inline editor enforces. */
const SESSION_TITLE_MAX = 120;

/** How many history entries one page carries when a resumed session is seeded. */
const HISTORY_PAGE_SIZE = 50;

/** The title a session without a name shows until the user says something. */
const UNTITLED_SESSION = 'New session';

/**
 * The application service both hosts share: it owns the wire conversation for
 * one client, routes client messages into the core use cases, and projects agent
 * events back onto the wire.
 *
 * Multiple sessions and projects run at once: every session gets its own
 * transcript projector, and only the active one is streamed to the client (the
 * others stay warm and are replayed in full when the client switches to them).
 */
export class HostSessionController {
  private summaries = new Map<string, SessionSummary>();
  private detachRegistry: (() => void) | undefined;
  private detachTranscripts: (() => void) | undefined;
  private detachRemovals: (() => void) | undefined;
  private detachMcpWatch: (() => void) | undefined;
  private detachInteractions: (() => void) | undefined;
  private detachCompacting: (() => void) | undefined;
  private activeKey: string | undefined;
  /** True while the panel shows the intentional no-session draft state. */
  private isDraft = false;
  /** Project a draft opens its first session in (browser "New session here"). */
  private draftWorkspace: WorkspaceRef | undefined;
  /**
   * How many catalog sessions of each project the client already has, keyed by
   * cwd. The host owns this rather than trusting the client's count, because the
   * first page folds live (unpersisted) sessions in and a client counting rows
   * would page past real ones. Reset on every full publish.
   */
  private sessionOffsets = new Map<string, number>();
  /** Catalog of a never-recording probe — fills the draft pickers. */
  private draftCatalog: AgentSessionState | undefined;
  /**
   * The engine the draft chose. Sticky across drafts in this host session;
   * undefined means the host's configured default.
   */
  private draftEngine: string | undefined;
  /** Picks made in the draft, applied to the session the first prompt opens. */
  private draftModel: ModelRef | undefined;
  private draftThinking: ThinkingLevel | undefined;
  /** The mode the first prompt opens in; consumed by that session. */
  private draftMode: string | undefined;
  /** True while a newly chosen engine's catalogs are being re-read. */
  private loadingEngine = false;
  /** Identifies the newest engine probe, so a stale answer cannot overwrite it. */
  private engineRefresh = 0;
  private agentReady = false;
  private agentStarting = false;
  private agentError: string | undefined;
  /** The machine-readable half of `agentError` (see `AgentFailure`). */
  private agentFailure: AgentFailure | undefined;
  /**
   * True while this client is switching to/starting a session
   * (`runSessionChange`). Kept apart from `compacting`: sharing one flag meant
   * a switch's release cleared a compaction still running in the tab the reader
   * just left, and the composer's Working indicator vanished with it.
   */
  private switchBusy = false;
  /** Keys of the sessions a compaction is running for (`session/compact`). */
  private readonly compacting = new Set<string>();
  /**
   * Child sessions a running tool row spawned, mapped to the session that owns
   * the row. A subagent is not a registry entry, so this is the only place that
   * knows it is working; `publishActivity` reports these beside the hot sessions.
   * `toolChildren` maps the opening tool call to its child so a tool-end (which
   * need not repeat the link) clears it. Both are seeded from warm transcripts so
   * a frontend refresh or a tab switch does not lose a run already in flight.
   */
  private readonly activeChildren = new Map<string, string>();
  private readonly toolChildren = new Map<string, string>();
  /**
   * Children the engine itself reported as running (`agent/child`) after their
   * tool row closed — OpenCode's subagents run on in the background. Only the
   * engine's idle report or the parent leaving ends them: the parent's run-end
   * does not, since a background child outlives the turn that started it.
   */
  private readonly reportedChildren = new Map<string, string>();
  /**
   * The session a switch is heading for, set the moment `session/activate`
   * arrives and cleared once `adopt` has landed. Every state emitted in between
   * is built from it, so a client that already put the new tab in front never
   * receives the state of the tab it just left — its Working lighting up under
   * the tab now in front.
   */
  private pendingKey: string | undefined;
  private disposed = false;
  private hasOpenedOnce = false;
  private hostReadyEmitted = false;
  /** Pending questions belong to the host, not to this one connection. */
  private readonly interactions: InteractionHub;
  /** The one pending request this client is showing, so a session switch swaps it. */
  private shownInteractionId: string | undefined;
  /** Cursor of the oldest history page loaded for the active session. */
  private historyBefore: string | undefined;
  private hasOlderHistory = false;
  private loadingOlderHistory = false;
  /**
   * True while the thinking levels of a just-picked model are being re-read.
   * pi scopes the levels to the *current* model, so they can only follow the
   * switch (see `setModel`); until they land the picker would be showing the
   * previous model's list, which is worse than saying it is reading.
   */
  private loadingThinkingLevels = false;
  /**
   * Identifies the newest thinking-levels refresh. A slower, superseded probe
   * compares its ticket before clearing the flag, so a second pick keeps its
   * own loading row instead of the first one's answer.
   */
  private thinkingLevelsRefresh = 0;
  /**
   * Serializes the client messages that change what a prompt is answered with,
   * so a prompt can never overtake a model or thinking pick it should follow.
   *
   * The transport fires every message without awaiting the last (`void
   * controller.handleClientMessage(...)`), and `model/set` is slow — it awaits
   * pi, which re-reads the new model's thinking levels before it is done. A fast
   * Enter used to run `chat/prompt` in parallel, reaching the agent before the
   * switch: the prompt was answered, or reasoned, by the previous model's
   * settings. Chaining the mutating messages here restores the order the reader
   * saw on screen — model, then thinking, then the prompt.
   */
  private clientChain: Promise<void> = Promise.resolve();
  /** Discriminates history item ids across pages (see `historyItems`). */
  private historyPageSeq = 0;
  private readonly terminalHost: TerminalHost;
  private readonly botWire: BotWire;

  constructor(private readonly options: HostSessionControllerOptions) {
    this.interactions = options.services.interactions ?? new InteractionHub();
    this.terminalHost = new TerminalHost({
      backend: options.terminal,
      emit: (message) => this.options.emit(message),
      logger: options.logger,
      currentCwd: () => this.currentState().workspace.cwd,
      takeCommand: (terminalId) => this.options.takeTerminalCommand?.(terminalId),
    });
    this.botWire = new BotWire(options);
  }

  async start(): Promise<void> {
    this.detachRegistry = this.options.services.registry.subscribe((tagged) => {
      void this.onTaggedEvent(tagged.sessionKey, tagged.event);
    });
    // A reconnect or refresh starts a new controller while the agents keep
    // running: rebuild what the transcripts already know before the first
    // activity report, or every in-flight subagent would read as finished.
    this.seedChildren();
    // The transcript lives with the session, not with this connection: forward
    // the updates of whichever session this client is showing.
    this.detachTranscripts = this.options.transcripts.subscribe((update) => {
      if (update.sessionKey === this.activeKey) {
        this.options.emit(update.message);
      }
    });
    // A queued compaction is dispatched by the shared hub, not by this
    // connection's `session/compact` handler: without this mirror the rewrite
    // would run with no Working indicator, no elapsed clock, and no send
    // gate — the session would read idle for minutes, then finish on refresh.
    // `runCompact` sets the same flag directly; the echo back here is a no-op.
    this.detachCompacting = this.options.services.composer?.subscribeCompacting(
      (sessionKey, active) => {
        if (active) {
          if (this.compacting.has(sessionKey)) {
            return;
          }
          this.compacting.add(sessionKey);
        } else if (!this.compacting.delete(sessionKey)) {
          return;
        }
        this.emitState();
        this.publishActivity();
      },
    );
    this.detachRemovals = this.options.services.registry.onRemoval((key) => {
      this.interactions.forget(key);
      // A parent that leaves takes its children's running marks with it.
      this.forgetChildren(key);
      this.publishActivity();
    });
    // A host watch over pi's `mcp.json` files: a config edited in a terminal (or
    // by another window) reaches this client without it having to poll the
    // expensive `pi mcp list` itself.
    this.detachMcpWatch = this.options.services.mcpWatch?.subscribe((cwd) => {
      this.options.emit({ type: 'mcp/changed', payload: { cwd } });
    });
    this.detachInteractions = this.interactions.subscribe(() => {
      this.syncInteraction();
      this.publishActivity();
    });
    if (this.options.autoOpen !== false || this.options.pinnedSessionId !== undefined) {
      // Answer the handshake immediately with a truthful state: the agent is
      // starting. Otherwise the client renders its defaults for the whole spawn.
      this.agentStarting = true;
    }
    this.emitReady();
    const pinned = this.options.pinnedSessionId;
    if (pinned !== undefined) {
      // A pinned client (a VS Code editor tab) shows one session and only that
      // one. Activate it whatever the registry's host-wide `activeKey` is now:
      // `activate` reuses a warm process, or resumes the session by id, so this
      // spawns nothing it does not have to — and the sidebar's own session in
      // front is left exactly where it was until the reader acts in this tab.
      await this.runSessionChange(() => this.options.services.registry.activate(pinned));
      // Re-read the model catalog so a model added while the panel was away
      // shows up without restarting the host.
      void this.refreshModels();
    } else if (this.options.autoOpen !== false) {
      await this.openDefaultSession();
    } else {
      // A reconnecting client (webview reload, browser refresh) must reattach
      // the session the host was already showing: the warm transcript replays
      // and the Reload button keeps the conversation instead of landing on an
      // empty panel. Activating a hot session spawns nothing; only a host with
      // no active session stays on the empty draft, which is what keeps a fresh
      // window from spawning a throwaway "New session" — the panel stays empty
      // until the user actually says something.
      const existingKey = this.options.services.registry.activeKeyOf();
      if (existingKey === undefined) {
        this.isDraft = true;
        void this.warmDraft();
      } else {
        await this.runSessionChange(() => this.options.services.registry.activate(existingKey));
        // A reload keeps the warm session: re-read its model catalog so a model
        // added while the panel was away shows up without restarting the host.
        void this.refreshModels();
      }
    }
    void this.publishLists();
  }

  /**
   * Points this controller at a new client. Hosts that reattach a still-warm
   * session to a reconnecting client use this so the same agent process keeps
   * serving without being respawned.
   */
  setEmitter(emit: (message: HostToClientMessage) => void): void {
    this.options.emit = emit;
  }

  async dispose(): Promise<void> {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.terminalHost.dispose();
    this.detachRegistry?.();
    this.detachRegistry = undefined;
    this.detachTranscripts?.();
    this.detachTranscripts = undefined;
    this.detachRemovals?.();
    this.detachRemovals = undefined;
    this.detachMcpWatch?.();
    this.detachMcpWatch = undefined;
    this.detachInteractions?.();
    this.detachInteractions = undefined;
    this.detachCompacting?.();
    this.detachCompacting = undefined;
    if (this.options.ownsRegistry === true) {
      await this.options.services.registry.dispose();
    }
  }

  async handleClientMessage(message: ClientToHostMessage): Promise<void> {
    if (this.disposed) {
      return;
    }
    // Ordering matters only where a message changes the state a later one reads:
    // a prompt must not overtake the model/thinking pick it follows (see
    // `clientChain`). Terminal keystrokes and reads stay immediate — a shell
    // must echo without waiting on a slow model switch, and a list refresh has
    // nothing to order against.
    const mutatesSettings =
      message.type === 'model/set' ||
      message.type === 'thinking/set' ||
      message.type === 'chat/prompt';
    if (!mutatesSettings) {
      await this.dispatchClientMessage(message);
      return;
    }
    const run = this.clientChain.then(() => this.dispatchClientMessage(message));
    // Keep the chain alive even when this message throws, or one failed send
    // would wedge every later pick.
    this.clientChain = run.catch(() => undefined);
    await run;
  }

  private async dispatchClientMessage(message: ClientToHostMessage): Promise<void> {
    // Bot mode is routed by prefix rather than by case: every `bot/*` request
    // belongs to the same port. Routing it here, ahead of the switch, is what
    // lets the switch below be exhaustive — a non-bot request without a case is
    // a compile error, not a silently swallowed message.
    if (isBotClientMessage(message)) {
      await this.botWire.handle(message);
      return;
    }
    switch (message.type) {
      case 'client/ready':
        if (message.payload.protocolVersion !== PROTOCOL_VERSION) {
          // A refused handshake is a banner, not a conversation entry: only the
          // transient error is sent, so no transcript is polluted.
          this.emitWireError(
            'Frontend and host speak different protocol versions.',
            `frontend=${message.payload.protocolVersion} host=${PROTOCOL_VERSION}`,
          );
          return;
        }
        if (message.payload.frontend) {
          this.options.logger.info(
            `Frontend ${message.payload.frontend.name}@${message.payload.frontend.version} connected`,
          );
        }
        // While the first session is still starting, `start()` owns the single
        // `host/ready` we send. Answering here would flash "agent unavailable".
        if (!this.hostReadyEmitted) {
          return;
        }
        this.emitReady();
        void this.publishLists();
        return;
      case 'chat/prompt':
        await this.prompt(
          message.payload.text,
          message.payload.mode,
          message.payload.images,
          message.payload.pins,
          message.payload.sessionKey,
        );
        return;
      case 'chat/edit':
        await this.editPrompt(message.payload.itemId, message.payload.text);
        return;
      case 'chat/fork':
        await this.forkPrompt(message.payload.itemId);
        return;
      case 'chat/branch':
        await this.branchFrom(message.payload.itemId);
        return;
      case 'chat/abort': {
        const child = message.payload.childSessionId;
        if (child !== undefined) {
          // A background child runs in its parent's engine; the parent's adapter
          // knows the engine id behind the id the frontend sees.
          const parent = message.payload.parentSessionId ?? this.promptTarget();
          const gateway =
            parent === undefined ? undefined : this.options.services.registry.agentFor(parent);
          if (gateway?.abortChild !== undefined) {
            await this.guard(() => gateway.abortChild!(child));
          }
          return;
        }
        const key = this.promptTarget();
        // Mark the run as stopped by the reader before the abort lands: the
        // run-end can arrive first, and only this marker may pause the queue —
        // pi's own compaction aborts a run too.
        const cancel = this.options.services.composer?.requestStop(key);
        const result = await this.guard(() => this.options.services.chat.abort(key));
        if (!result.ok) {
          cancel?.();
        }
        return;
      }
      case 'composer/draft':
        this.options.services.composer?.setDraft(message.payload);
        return;
      case 'composer/queue':
        this.options.services.composer?.handle(message.payload);
        return;
      case 'session/new':
        // "New session" is an empty draft, not a spawn: no engine session, no
        // index row, no navigator entry. The first prompt opens the actual
        // session (see `prompt`). The optional cwd targets it — the browser
        // nav's "New session here" picks a project this way.
        await this.enterDraft(message.payload.cwd ? workspaceOf(message.payload.cwd) : undefined);
        return;
      case 'session/activate':
      case 'session/load':
        await this.activateSession(message.payload.sessionId, message.payload.cwd);
        return;
      case 'session/refresh':
        await this.refreshSession();
        return;
      case 'session/close':
        await this.closeSession(message.payload.sessionId);
        return;
      case 'session/delete':
        await this.deleteSession(message.payload.sessionId);
        return;
      case 'session/rename':
        await this.renameSession(message.payload.sessionId, message.payload.title);
        return;
      case 'project/delete':
        await this.deleteProject(message.payload.path);
        return;
      case 'session/compact': {
        // The key the frontend sends pins the compaction to the conversation its
        // dialog was opened over. Without it (older frontends, the shared panel)
        // the session in front is the target, which is the only sensible default;
        // with no session at all it is the host's active one, as `chat.compact`
        // resolves it (`requireActive`).
        // A scheduled compaction is a composer-queue item, never a host timer
        // or a side map: it can be dragged, sent now or cancelled exactly like
        // any follow-up. A caller that still sends `schedule` gets the same
        // immediate compaction — there is no second, uncancellable schedule.
        await this.runCompact(message.payload.instructions, message.payload.sessionKey);
        return;
      }
      case 'history/load':
        await this.loadOlderHistory();
        return;
      case 'session/list':
        await this.publishSessions(message.payload);
        return;
      case 'commands/refresh':
        await this.refreshCommands();
        return;
      case 'models/refresh':
        await this.refreshModels();
        return;
      case 'modes/refresh':
        await this.refreshModes();
        return;
      case 'engine/set':
        await this.setEngine(message.payload.kind, message.payload.draftKey);
        return;
      case 'mode/set':
        await this.setMode(message.payload.mode, message.payload.draftKey);
        return;
      case 'project/list':
        await this.publishProjects();
        return;
      case 'project/open':
        // Target the draft at that project (browser navigation): still no
        // spawn — the first prompt opens the session there.
        await this.enterDraft(workspaceOf(message.payload.path));
        return;
      case 'model/set':
        await this.setModel(
          message.payload.provider,
          message.payload.id,
          message.payload.draftKey,
        );
        return;
      case 'thinking/set':
        await this.setThinkingLevel(message.payload.level, message.payload.draftKey);
        return;
      case 'draft/clear':
        this.clearDraftCard(message.payload.draftKey);
        return;
      case 'interaction/respond':
        await this.respondToInteraction(message.payload);
        return;
      case 'host/command':
        await this.runHostCommand(
          message.payload.command,
          message.payload.args,
          message.payload.requestId,
        );
        return;
      case 'terminal/open':
        await this.terminalHost.open(message.payload);
        return;
      case 'terminal/input':
        this.terminalHost.write(message.payload.terminalId, message.payload.data);
        return;
      case 'terminal/resize':
        this.terminalHost.resize(
          message.payload.terminalId,
          message.payload.cols,
          message.payload.rows,
        );
        return;
      case 'terminal/close':
        this.terminalHost.close(message.payload.terminalId);
        return;
      default: {
        // The bot group was routed before the switch and every other request
        // type must be a named case above, so `message` is `never` here. That
        // is the point: a new ClientToHostMessage variant without a case fails
        // the build instead of reaching the wire and being ignored forever.
        const unhandled: never = message;
        this.options.logger.warn(
          `Ignoring an unhandled request type: ${JSON.stringify(unhandled)}`,
        );
        return;
      }
    }
  }

  private async openDefaultSession(): Promise<void> {
    const existingKey = this.options.services.registry.activeKeyOf();
    if (existingKey) {
      await this.runSessionChange(() => this.options.services.registry.activate(existingKey));
      return;
    }
    await this.runSessionChange(() => this.options.services.registry.open());
  }

  /**
   * The session this client addresses: the one it is showing. Every command that
   * belongs to "the conversation in front" (Stop, a prompt, the model, thinking,
   * compaction) names this key instead of reaching for the registry's host-wide
   * `activeKey` — otherwise a pinning client (a VS Code editor tab holding one
   * conversation) would act on whichever session some other panel last activated.
   * `undefined` still means "whatever the host has active", which is the shared
   * panel's own behaviour.
   */
  private promptTarget(): string | undefined {
    return this.activeKey;
  }

  /** The gateway of the session this client addresses, if it is still hot. */
  private addressedGateway(): AgentGateway | undefined {
    return this.activeKey === undefined
      ? undefined
      : this.options.services.registry.agentFor(this.activeKey);
  }

  /**
   * The empty panel is an intentional draft: no agent process, no session
   * file, no navigator entry — "New session" becomes real only once the first
   * prompt runs. A pending project and pending picks (model, thinking) wait
   * here until that first prompt opens the session they belong to.
   */
  private async enterDraft(workspace?: WorkspaceRef): Promise<void> {
    if (workspace && !this.canOpen(workspace.cwd)) {
      this.fail(
        `Morse is not allowed to run an agent in ${workspace.cwd}.`,
        'Add it to MORSE_PROJECTS first.',
      );
      return;
    }
    this.activeKey = undefined;
    this.isDraft = true;
    this.draftWorkspace = workspace;
    this.syncInteraction();
    this.resetViewState();
    this.options.emit({ type: 'transcript/replace', payload: { items: [] } });
    this.emitState();
    await this.warmDraft();
  }

  /** Clears everything the previous session had left on the view state. */
  private resetViewState(): void {
    this.historyBefore = undefined;
    this.hasOlderHistory = false;
    this.loadingOlderHistory = false;
    this.agentReady = false;
    this.agentStarting = false;
    this.clearAgentFailure();
  }

  /**
   * Forgets the agent failure, message and all. Called wherever the agent comes
   * back (a ready event, an adopted session), so a stale screen never outlives
   * the problem it described.
   */
  private clearAgentFailure(): void {
    this.agentError = undefined;
    this.agentFailure = undefined;
  }

  /**
   * Fills the draft pickers from the registry's session-less probe. A ticket is
   * passed when a newly chosen engine triggered the read, so an older probe
   * cannot land after the reader moved on; the engine/model/project comparison
   * covers the initial probe and a model pick made while it was in flight.
   *
   * The project and mode travel with the request: the effective agent (and so
   * the configured model) comes from the project's config, and pi reports the
   * levels and model of the mode it runs.
   */
  private async warmDraft(ticket?: number): Promise<void> {
    const engine = this.draftEngine;
    const model = this.draftModel;
    const mode = this.draftMode;
    const workspace = this.draftWorkspace ?? this.options.services.registry.defaultWorkspace;
    try {
      const catalog = await this.options.services.registry.draftDefaults(
        engine,
        model,
        mode,
        workspace,
      );
      if (!this.draftProbeIsCurrent(ticket, engine, model, mode, workspace)) {
        return;
      }
      this.draftCatalog = catalog;
      this.clearAgentFailure();
      this.emitState();
    } catch (error: unknown) {
      if (!this.draftProbeIsCurrent(ticket, engine, model, mode, workspace)) {
        return;
      }
      // The session-less probe is where a missing engine shows up on load.
      // Without this the draft looked healthy (empty pickers) until the first
      // prompt failed to spawn, and a reader with sessions in the sidebar but no
      // engine on PATH had no way to know the agent was gone.
      this.agentError = describeError(error);
      this.agentFailure = describeAgentFailure(error, this.options.agentHint);
      this.options.logger.warn('Could not probe the draft catalog', error);
      this.emitState();
    } finally {
      if (ticket !== undefined) {
        this.endEngineRefresh(ticket);
      }
    }
  }

  /**
   * True while the answer still belongs to the draft the reader is looking at.
   * The mode and project are part of that: two quick mode picks race, and a
   * probe for the mode the reader left must not land after the new one; a probe
   * for project A must not land after the reader moved to B, whose config names
   * a different model and modes.
   */
  private draftProbeIsCurrent(
    ticket: number | undefined,
    engine: string | undefined,
    model: ModelRef | undefined,
    mode: string | undefined,
    workspace: WorkspaceRef,
  ): boolean {
    if (this.activeKey !== undefined || this.disposed) {
      return false;
    }
    if (ticket !== undefined && ticket !== this.engineRefresh) {
      return false;
    }
    if (this.draftEngine !== engine || this.draftModel !== model) {
      return false;
    }
    if (this.draftMode !== mode) {
      return false;
    }
    return this.draftProjectCwd() === workspace.cwd;
  }

  /** The project a draft's probes read: its own pick, else the host's default. */
  private draftProjectCwd(): string {
    return (this.draftWorkspace ?? this.options.services.registry.defaultWorkspace).cwd;
  }

  /** Clears the engine-loading flag, unless a newer switch has taken it over. */
  private endEngineRefresh(ticket: number): void {
    if (ticket !== this.engineRefresh) {
      return;
    }
    this.loadingEngine = false;
    this.emitState();
  }

  /**
   * Persists the draft tab's composition under its key, so the pick survives
   * the connection that made it. Only explicit picks are written — a draft
   * with no card keeps resolving the host's default engine, model and mode,
   * exactly as before. Live sessions never reach here: their engine persists
   * the choice itself.
   */
  private saveDraftCard(draftKey: string | undefined): void {
    if (draftKey === undefined || this.activeKey !== undefined) {
      return;
    }
    const store = this.options.services.draftCards;
    if (store === undefined) {
      return;
    }
    const card: DraftCard = {
      ...(this.draftEngine === undefined ? {} : { engine: this.draftEngine }),
      ...(this.draftModel === undefined
        ? {}
        : {
            model: {
              provider: this.draftModel.provider,
              id: this.draftModel.id,
              ...(this.draftModel.name === undefined ? {} : { name: this.draftModel.name }),
            },
          }),
      ...(this.draftThinking === undefined ? {} : { thinking: this.draftThinking }),
      ...(this.draftMode === undefined ? {} : { mode: this.draftMode }),
    };
    store.set(draftKey, card);
    this.emitDraftCards();
  }

  /**
   * Forgets one draft tab's composition (its tab closed) and tells every
   * client, so a later tab reusing the id starts from the defaults.
   */
  private clearDraftCard(draftKey: string): void {
    const store = this.options.services.draftCards;
    if (store === undefined) {
      return;
    }
    store.delete(draftKey);
    this.emitDraftCards();
  }

  private emitDraftCards(): void {
    const store = this.options.services.draftCards;
    if (store === undefined) {
      return;
    }
    this.options.emit({ type: 'draft/cards', payload: { cards: store.all() } });
  }

  /**
   * Switches the empty session to another installed engine. Everything that
   * belonged to the previous engine's catalog is dropped: its models, thinking
   * levels and modes are not comparable, and the first prompt must open under
   * the new engine's defaults until the reader picks again.
   */
  private async setEngine(kind: string, draftKey?: string): Promise<void> {
    if (!this.isDraft || this.activeKey !== undefined) {
      this.options.emit(
        noticeMessage(
          'warn',
          'The agent engine can only change before a session starts.',
          Date.now(),
        ),
      );
      return;
    }
    if (!this.options.services.registry.engineKinds().includes(kind)) {
      this.options.emit(
        noticeMessage('warn', `The ${kind} agent engine is not installed here.`, Date.now()),
      );
      return;
    }
    if (this.draftEngine === kind) {
      return;
    }
    this.draftEngine = kind;
    this.draftModel = undefined;
    this.draftThinking = undefined;
    this.draftMode = undefined;
    this.draftCatalog = undefined;
    this.saveDraftCard(draftKey);
    this.clearAgentFailure();
    const ticket = ++this.engineRefresh;
    this.loadingEngine = true;
    this.emitState();
    await this.warmDraft(ticket);
  }

  private async activateSession(sessionId: string, cwd?: string): Promise<void> {
    const pinned = this.options.pinnedSessionId;
    if (pinned !== undefined && sessionId !== pinned) {
      // A pinned client is bound to its own conversation, so it must not follow
      // some other surface's `session/activate` — the registry's active pointer
      // is host-wide, and two tabs watching each other's switches is a bug, not
      // a feature. A tab is re-pointed by opening a different session there.
      return;
    }
    const known = this.summaries.get(sessionId);
    const path = cwd ?? known?.cwd;
    if (path && !this.canOpen(path)) {
      this.fail(
        `Morse is not allowed to run an agent in ${path}.`,
        'Add it to MORSE_PROJECTS first.',
      );
      return;
    }
    // Activating a session ends any draft, and its pending picks belonged to
    // a session that was never created — drop them here, not on the resumed
    // conversation.
    this.isDraft = false;
    this.draftWorkspace = undefined;
    this.draftModel = undefined;
    this.draftThinking = undefined;
    this.draftMode = undefined;
    await this.runSessionChange(
      () =>
        this.options.services.registry.activate(sessionId, path ? workspaceOf(path) : undefined),
      sessionId,
    );
  }

  private async closeSession(sessionId: string): Promise<void> {
    await this.guard(() => this.options.services.registry.close(sessionId));
    this.options.transcripts.clear(sessionId);
    await this.fallBackAfterSessionGone(sessionId);
  }

  /**
   * Deletes a session for good: the registry disposes its process and the
   * catalog drops the stored conversation. Which directories an agent may
   * touch is the host's rule (`ProjectPolicy`), so one use case is safe behind
   * a server allow-list and inside a VS Code window — the wiring differs, the
   * decision does not.
   */
  private async deleteSession(sessionId: string): Promise<void> {
    const path = this.summaries.get(sessionId)?.cwd;
    if (path !== undefined && path.length > 0 && !this.canOpen(path)) {
      this.fail(
        `Morse is not allowed to delete sessions in ${path}.`,
        'Add it to MORSE_PROJECTS first.',
      );
      return;
    }
    const result = await this.guard(() => this.options.services.registry.remove(sessionId));
    if (!result.ok) {
      return;
    }
    this.options.transcripts.clear(sessionId);
    this.options.services.composer?.forget(sessionId);
    await this.fallBackAfterSessionGone(sessionId);
    this.options.emit(noticeMessage('info', 'Session deleted.', Date.now()));
  }

  /**
   * Sets a title the reader chose. The name lives in Morse's index, so the
   * engine is never asked and its own session data keeps the name it wrote.
   */
  private async renameSession(sessionId: string, title: string): Promise<void> {
    const trimmed = title.trim();
    if (trimmed.length === 0 || trimmed.length > SESSION_TITLE_MAX) {
      this.fail(`A session title needs between 1 and ${SESSION_TITLE_MAX} characters.`);
      return;
    }
    const result = await this.guard(() =>
      this.options.services.registry.renameSession(sessionId, trimmed),
    );
    if (!result.ok) {
      return;
    }
    if (!result.value) {
      this.fail('That session is no longer in the index.');
      return;
    }
    await this.publishSessions();
  }

  /**
   * Deletes every session a project directory holds. The directory itself stays:
   * a project is a group of conversations, and the reader may still want the
   * folder. Each removal is the ordinary session delete, so each engine's own
   * storage rules decide what "deleted" means.
   */
  private async deleteProject(path: string): Promise<void> {
    // Multi-user hosts give each login a fixed shelf ("Your Workspaces"), not a
    // project the reader added — its sessions are deleted one by one, never as
    // a group. Single-user default workspaces keep their group delete.
    const home = this.options.services.registry.defaultWorkspace;
    if (path === home.cwd && home.name === 'Your Workspaces') {
      this.fail('Your Workspaces cannot be deleted.', 'Delete its sessions one by one instead.');
      return;
    }
    if (path.length === 0 || !this.canOpen(path)) {
      this.fail(
        `Morse is not allowed to delete sessions in ${path}.`,
        'Add it to MORSE_PROJECTS first.',
      );
      return;
    }
    const result = await this.guard(() => this.options.services.registry.deleteProject(path));
    if (!result.ok) {
      return;
    }
    const { deleted, failed } = result.value;
    for (const id of deleted) {
      this.options.transcripts.clear(id);
    }
    // The paging cursor goes with the project: a later session under the same
    // path must start from its own first page, not a stale offset.
    this.sessionOffsets.delete(path);
    if (this.activeKey !== undefined && deleted.includes(this.activeKey)) {
      await this.fallBackAfterSessionGone(this.activeKey);
    }
    const name =
      path
        .split(/[\\/]/)
        .filter((part) => part.length > 0)
        .at(-1) ?? path;
    this.options.emit(
      failed.length === 0
        ? noticeMessage(
            'info',
            `Deleted ${deleted.length} session${deleted.length === 1 ? '' : 's'} in ${name}.`,
            Date.now(),
          )
        : noticeMessage(
            'warn',
            `Deleted ${deleted.length} of ${deleted.length + failed.length} sessions in ${name} — the rest could not be removed.`,
            Date.now(),
          ),
    );
    await this.publishSessions();
  }

  /** The panel must stay usable once the session it showed is gone. */
  private async fallBackAfterSessionGone(sessionId: string): Promise<void> {
    if (this.activeKey !== sessionId) {
      this.publishActivity();
      await this.publishSessions();
      return;
    }

    // Keep the client usable: adopt another hot session, or return to the
    // empty panel. Spawning a replacement nobody asked for would recreate the
    // throwaway-session problem — the next prompt lazily opens one instead.
    this.activeKey = undefined;
    this.historyBefore = undefined;
    this.hasOlderHistory = false;
    this.loadingOlderHistory = false;
    this.agentReady = false;
    this.clearAgentFailure();
    const next = this.options.services.registry.hotKeys().at(-1);
    if (this.options.pinnedSessionId !== undefined) {
      // A pinned client's session is gone: showing it another hot session would
      // silently turn this tab into a different conversation. It returns to the
      // empty draft instead, which is the honest thing for a tab whose session
      // was closed or deleted from the sidebar.
      await this.enterDraft();
    } else if (next) {
      await this.runSessionChange(() => this.options.services.registry.activate(next), next);
    } else {
      // Return to the draft the way session/new made it: no replacement
      // session nobody asked for; the next prompt opens one.
      await this.enterDraft();
    }
    await this.publishSessions();
  }

  /**
   * Opens/activates a session while reporting progress and failures.
   * `targetKey` is the session the reader's tab already shows: from the first
   * emit the view describes it, never the session they just left.
   */
  private async runSessionChange(
    change: () => Promise<OpenedSession>,
    targetKey?: string,
  ): Promise<void> {
    const announce = this.hasOpenedOnce;
    if (targetKey !== undefined) {
      this.pendingKey = targetKey;
    }
    if (announce) {
      // The switch's own pulse: Working while the target starts, released in
      // `finally` — never touching a compaction another session may be running.
      this.switchBusy = true;
    }
    this.agentStarting = true;
    if (announce) {
      this.emitState();
    }
    try {
      const opened = await change();
      this.adopt(opened);
    } catch (error: unknown) {
      this.agentReady = false;
      this.agentError = describeError(error);
      this.agentFailure = describeAgentFailure(error, this.options.agentHint);
      this.options.logger.warn('Could not start the Morse agent', error);
      this.fail(`Could not start the Morse agent: ${this.agentError}`, this.options.agentHint);
    } finally {
      this.agentStarting = false;
      this.hasOpenedOnce = true;
      // `adopt` has landed (or the switch failed): the view speaks for
      // `activeKey` again, and the switch's own busy flag is released without
      // touching a compaction another session may still be running.
      this.pendingKey = undefined;
      if (announce) {
        this.switchBusy = false;
        this.emitState();
      } else {
        this.emitState();
      }
    }
  }

  private adopt(opened: OpenedSession): void {
    this.activeKey = opened.key;
    // A real session is showing from now on; the draft target is consumed by
    // the open that just happened.
    this.isDraft = false;
    this.draftWorkspace = undefined;
    if (!opened.reused) {
      // A brand new process for this key: drop any stale transcript.
      this.options.transcripts.reset(opened.key);
    }
    // Paging state belongs to the session being adopted, never to the previous one.
    this.historyBefore = undefined;
    this.hasOlderHistory = false;
    this.loadingOlderHistory = false;
    this.agentReady = true;
    this.clearAgentFailure();
    // Switching to a session must keep the children it already had running, even
    // if their tool events landed before this controller watched it.
    this.seedChildren();
    this.emitTranscript(opened.key);
    this.emitState();
    // A session can have been waiting on a dialog while it was in the
    // background; adopting it puts that dialog back in this client's slot.
    this.syncInteraction();
    // A new/activated session must show up in the list immediately; otherwise
    // the user picks "New session" and it is nowhere to be seen.
    void this.publishSessions();
    void this.seedHistory(opened.key);
  }

  /**
   * A resumed session has its messages on disk but streams nothing on attach, so
   * the transcript would look empty. Fill it from the *newest* page of history:
   * a session with thousands of messages must open without rendering them all,
   * and older pages are fetched on demand (see `loadOlderHistory`).
   */
  private async seedHistory(key: string): Promise<void> {
    if (this.options.transcripts.items(key).length > 0) {
      // A reattach (refresh, second window) already has the transcript; restore
      // how far back it was paged instead of forgetting older pages exist.
      const cursor = this.options.transcripts.historyCursor(key);
      this.historyBefore = cursor.before;
      this.hasOlderHistory = cursor.hasOlder;
      this.emitState();
      return;
    }
    if (this.activeKey !== key) {
      return;
    }
    const gateway = this.addressedGateway();
    if (!gateway) {
      return;
    }
    // A resumed session is seeded from history, so until the page lands we do
    // not yet know that it reaches the beginning: show "Loading older…" rather
    // than claiming "Start of conversation".
    this.loadingOlderHistory = true;
    this.emitState();
    const result = await this.guard(() => gateway.history({ limit: HISTORY_PAGE_SIZE }));
    this.loadingOlderHistory = false;
    if (!result.ok || this.options.transcripts.items(key).length > 0 || this.activeKey !== key) {
      this.emitState();
      return;
    }
    this.historyBefore = result.value.before;
    this.hasOlderHistory = result.value.hasOlder;
    this.options.transcripts.setHistoryCursor(key, {
      before: result.value.before,
      hasOlder: result.value.hasOlder,
    });
    // A warm session's state may have arrived before this controller attached, so
    // the transcript learns the model from the registry here too — otherwise the
    // first answer after a reconnect would be stamped with nothing.
    this.options.transcripts.setModel(key, this.options.services.registry.stateOf(key)?.model);
    this.options.transcripts.seed(
      key,
      historyItems(key, result.value.entries, this.historyPageSeq++),
    );
    this.emitState();
  }

  /** Prepends the previous page of history when the reader reaches the top. */
  private async loadOlderHistory(): Promise<void> {
    if (!this.hasOlderHistory || this.loadingOlderHistory) {
      return;
    }
    const key = this.activeKey;
    const gateway = this.addressedGateway();
    if (key === undefined || !gateway) {
      return;
    }
    this.loadingOlderHistory = true;
    this.emitState();
    const result = await this.guard(() =>
      gateway.history({ limit: HISTORY_PAGE_SIZE, before: this.historyBefore }),
    );
    this.loadingOlderHistory = false;
    if (!result.ok || this.activeKey !== key) {
      this.emitState();
      return;
    }
    this.historyBefore = result.value.before;
    this.hasOlderHistory = result.value.hasOlder;
    this.options.transcripts.setHistoryCursor(key, {
      before: result.value.before,
      hasOlder: result.value.hasOlder,
    });
    this.options.transcripts.prepend(
      key,
      historyItems(key, result.value.entries, this.historyPageSeq++),
    );
    this.emitState();
  }

  /**
   * Re-reads the conversation in front from the agent's own storage. A watched
   * session is written by someone else — a subagent's parent process keeps
   * running while this panel only displays — so its transcript ages in place,
   * and `seedHistory`'s guard ("already has items") would happily leave it
   * stale forever. This replaces the newest page from the source; anything the
   * live stream already delivered converges with what the engine stored.
   */
  private async refreshSession(): Promise<void> {
    const key = this.activeKey;
    if (key === undefined) {
      return;
    }
    const gateway = this.addressedGateway();
    if (!gateway) {
      return;
    }
    // An adapter that kept its first read (pi caches `get_entries`) is told to
    // let it go before the re-read, or the refresh would serve the snapshot
    // from when this gateway attached.
    await gateway.refreshHistory?.();
    const result = await this.guard(() => gateway.history({ limit: HISTORY_PAGE_SIZE }));
    if (!result.ok || this.activeKey !== key) {
      return;
    }
    const items = historyItems(key, result.value.entries, this.historyPageSeq++);
    // An auto-refresh runs while the reader watches, so a page identical to
    // what is already on screen must stay a no-op — resetting and re-seeding
    // the same content would only jump the scroll and replay the rows. Ids are
    // not compared: they carry the page sequence, which differs on every read
    // even when the content is the same.
    const withoutId = (rows: readonly TranscriptItem[]): unknown[] =>
      rows.map((item) => {
        const { id: _id, ...rest } = item;
        return rest;
      });
    const unchanged =
      JSON.stringify(withoutId(items)) ===
        JSON.stringify(withoutId(this.options.transcripts.items(key))) &&
      this.options.transcripts.historyCursor(key).hasOlder === result.value.hasOlder;
    if (unchanged) {
      this.historyBefore = result.value.before;
      this.hasOlderHistory = result.value.hasOlder;
      this.options.transcripts.setHistoryCursor(key, {
        before: result.value.before,
        hasOlder: result.value.hasOlder,
      });
      return;
    }
    this.options.transcripts.reset(key);
    this.historyBefore = result.value.before;
    this.hasOlderHistory = result.value.hasOlder;
    this.options.transcripts.setHistoryCursor(key, {
      before: result.value.before,
      hasOlder: result.value.hasOlder,
    });
    this.options.transcripts.seed(key, items);
    this.emitTranscript(key);
    this.emitState();
  }

  private canOpen(path: string): boolean {
    const scope = this.options.scope ?? { kind: 'global' };
    if (scope.kind === 'workspace' && !insideRoots(path, scope.roots)) {
      return false;
    }
    return this.options.policy?.canOpen(path) ?? true;
  }

  private withinScope(path: string): boolean {
    const scope = this.options.scope ?? { kind: 'global' };
    return scope.kind === 'global' || insideRoots(path, scope.roots);
  }

  private async prompt(
    text: string,
    mode: PromptMode | undefined,
    images: PromptImage[] | undefined,
    pins: ChatPin[] | undefined,
    sessionKey?: string,
  ): Promise<void> {
    // An addressed prompt belongs to another session: it must not touch the draft
    // or the active session's view state, and the panel must not switch to it.
    if (sessionKey !== undefined && sessionKey !== this.activeKey) {
      await this.promptInBackground(sessionKey, text, mode, images, pins);
      return;
    }
    if (!this.agentReady) {
      if (this.isDraft) {
        // The draft becomes the session it was waiting for: a fresh, recorded
        // one in the chosen engine and mode, in the pending workspace — never a
        // re-activation of whatever session another connection happens to have
        // active.
        const engine = this.draftEngine;
        const draftMode = this.draftMode;
        await this.runSessionChange(() =>
          this.options.services.registry.open({
            workspace: this.draftWorkspace,
            ...(engine === undefined ? {} : { engine }),
            ...(draftMode === undefined ? {} : { mode: draftMode }),
          }),
        );
        this.draftWorkspace = undefined;
        // The mode belonged to the session just created; the next draft starts
        // on the engine's own default. The engine choice stays sticky.
        this.draftMode = undefined;
      } else {
        await this.openDefaultSession();
      }
      if (!this.agentReady) {
        return;
      }
    }
    this.isDraft = false;
    // Picks made in the draft become the fresh session's settings, applied
    // before the first prompt so the answer already answers to them.
    const pendingModel = this.draftModel;
    const pendingThinking = this.draftThinking;
    this.draftModel = undefined;
    this.draftThinking = undefined;
    if (pendingModel) {
      await this.guard(() =>
        this.options.services.chat.setModel(
          {
            provider: pendingModel.provider,
            id: pendingModel.id,
            name: pendingModel.name,
          },
          this.promptTarget(),
        ),
      );
    }
    if (pendingThinking) {
      await this.guard(() =>
        this.options.services.chat.setThinkingLevel(pendingThinking, this.promptTarget()),
      );
    }
    const result = await this.guard(() =>
      this.options.services.chat.prompt(text, mode ?? 'new', images, pins, this.promptTarget()),
    );
    if (!result.ok || !result.value.accepted) {
      return;
    }
    const key = this.activeKey;
    if (key) {
      // The transcript shows the message with its attachments: the pins and
      // images stay chips on the user item, whatever a later reload replays.
      this.options.transcripts.userPrompt(key, text, images, pins, result.value.disposition);
      // A nameless session takes its title from the first message (an engine may
      // name it, or the catalog derives it from the text), so refresh the
      // navigator right away instead of leaving it on "New session" until the
      // next list request.
      void this.publishSessions();
    }
  }

  /**
   * Delivers a prompt to a live session that is not the one in front: a queued
   * follow-up draining while the reader looks at another tab. The target keeps
   * its own transcript and activity; the open panel never switches to it.
   */
  private async promptInBackground(
    sessionKey: string,
    text: string,
    mode: PromptMode | undefined,
    images: PromptImage[] | undefined,
    pins: ChatPin[] | undefined,
  ): Promise<void> {
    const result = await this.guard(() =>
      this.options.services.chat.prompt(text, mode ?? 'new', images, pins, sessionKey),
    );
    if (!result.ok || !result.value.accepted) {
      return;
    }
    // The transcript of that session gets the user item; its own events keep it
    // warm through `onTaggedEvent`, and switching to it later replays them.
    this.options.transcripts.userPrompt(sessionKey, text, images, pins, result.value.disposition);
    // The first message names the session, so the navigator may need the title.
    void this.publishSessions();
  }

  /**
   * Edits a past user message through the engine's own edit: an engine that can
   * rewrite in place keeps its session (OpenCode), while one that only branches
   * moves to a new one (pi). Both discard that turn and everything after it;
   * the host truncates the transcript to match, then sends the edited text as a
   * fresh prompt. Attachments on the original message ride along, so an image or
   * pin is not silently dropped by the edit.
   */
  private async editPrompt(itemId: string, text: string): Promise<void> {
    const target = await this.cutBefore(itemId, 'edit', (item) =>
      text.trim().length === 0 && (item.images?.length ?? 0) === 0 && (item.pins?.length ?? 0) === 0
        ? // The cut commits the engine's revert (OpenCode) before the prompt is
          // sent, so an empty edit would destroy the tail and send nothing.
          'Nothing to send — the prompt is empty.'
        : undefined,
    );
    if (!target) {
      return;
    }
    await this.prompt(text, 'new', target.images, target.pins);
  }

  /**
   * Branches the conversation before a past user message without sending
   * anything. A fork moves the conversation to a new engine session (a new
   * harness id, hence a new Morse id) while the old branch stays resumable; the
   * transcript re-homes onto the new, shorter branch and the forked prompt goes
   * back to the composer, so the user continues from the fork point instead of
   * retyping it.
   */
  private async forkPrompt(itemId: string): Promise<void> {
    const target = await this.cutBefore(itemId, 'fork');
    if (!target) {
      return;
    }
    // Only a committed fork seeds the composer; a cancelled one leaves it alone.
    this.options.emit({
      type: 'composer/seed',
      payload: {
        text: target.text,
        ...(target.images ? { images: target.images } : {}),
        ...(target.pins ? { pins: target.pins } : {}),
      },
    });
    // The fork is a new session (the engine moved to a new id, so the router
    // derived a new one): surface it in the navigator now instead of waiting
    // for a prompt to refresh the list.
    void this.publishSessions();
  }

  /**
   * Branches after a finished answer without sending anything. The new branch
   * keeps that answer and everything before it: the host forks before the next
   * user prompt (both engines can), or clones the whole conversation when the
   * answer is the last one. The transcript re-homes with the same rows, so the
   * reader sees the branch point, not the old tail.
   */
  private async branchFrom(itemId: string): Promise<void> {
    const source = await this.cutSource('branch');
    if (!source) {
      return;
    }
    const { key, gateway, items } = source;
    const index = items.findIndex((item) => item.id === itemId);
    const target = items[index];
    if (!target) {
      this.options.emit(
        noticeMessage('warn', 'That message is no longer available to branch.', Date.now()),
      );
      return;
    }
    if (target.kind !== 'assistant') {
      this.options.emit(noticeMessage('warn', 'Only an answer can start a branch.', Date.now()));
      return;
    }
    // A turn's answer is its last one: a tool call or another answer after it
    // means the row is mid-turn, and branching there would cut a turn in half.
    const rest = items.slice(index + 1);
    const nextPrompt = rest.findIndex((item) => item.kind === 'user');
    const turnTail = nextPrompt === -1 ? rest : rest.slice(0, nextPrompt);
    if (turnTail.some((item) => item.kind === 'assistant' || item.kind === 'tool')) {
      this.options.emit(
        noticeMessage('warn', 'Only the last answer of a turn can start a branch.', Date.now()),
      );
      return;
    }
    if (this.options.services.registry.stateOf(key)?.streaming === true) {
      this.options.emit(
        noticeMessage(
          'warn',
          'Wait for the agent to finish before branching a message.',
          Date.now(),
        ),
      );
      return;
    }

    // The branch ends right after the chosen answer: fork before the next
    // prompt when there is one, otherwise copy the conversation at its tip.
    const nextUser = items.slice(index + 1).find((item) => item.kind === 'user');
    const support = this.options.services.registry.stateOf(key)?.branchSupport;
    if (nextUser?.canBranchBefore === false || (support && !(nextUser ? support.beforeEntry : support.atTip))) {
      await this.guard(async () => { throw new UnsupportedByHostError('This answer cannot be branched.'); });
      return;
    }
    let branch: ForkedSession;
    if (nextUser) {
      const messages = await this.guard(() => gateway.userMessages());
      if (!messages.ok) {
        return;
      }
      const entryId = entryIdForEdit(items, nextUser.id, messages.value);
      if (entryId === undefined) {
        this.options.emit(
          noticeMessage(
            'warn',
            'This answer cannot be branched — the prompt after it has no point in the agent history.',
            Date.now(),
          ),
        );
        return;
      }
      const forked = await this.guard(() =>
        this.options.services.registry.forkActive(entryId, key),
      );
      if (!forked.ok) {
        return;
      }
      branch = forked.value;
    } else {
      const cloned = await this.guard(() => this.options.services.registry.cloneActive(key));
      if (!cloned.ok) {
        return;
      }
      branch = cloned.value;
    }
    if (branch.cancelled) {
      this.options.emit(noticeMessage('warn', 'The branch was cancelled.', Date.now()));
      return;
    }

    // Everything before the next prompt survives — the answer included.
    const cut = nextUser ? items.findIndex((item) => item.id === nextUser.id) : items.length;
    const kept = items.slice(0, cut);
    const moved = branch.key !== branch.previousKey;
    this.activeKey = branch.key;
    this.options.transcripts.move(key, branch.key, kept);
    if (moved) {
      // The branch starts after the answer, so no older page precedes it.
      this.historyBefore = undefined;
      this.hasOlderHistory = false;
    }
    this.loadingOlderHistory = false;
    this.emitState();
    void this.publishSessions();
  }

  /**
   * Cuts the active session before a past user message and re-homes the
   * transcript at that cut: a fork moves it to a new branch, a rewrite usually
   * keeps the same key. Shared by edit (which then sends) and fork (which seeds
   * the composer). Returns the message at the cut, or `undefined` when the
   * operation was refused — a notice has already been emitted in that case.
   */
  private async cutBefore(
    itemId: string,
    action: 'edit' | 'fork',
    /**
     * Refuses the cut after the row is found but before the engine is asked to
     * move, returning the warning to show. An edit that would send nothing must
     * not truncate first.
     */
    refuse?: (target: UserTranscriptItem) => string | undefined,
  ): Promise<UserTranscriptItem | undefined> {
    const source = await this.cutSource(action);
    if (!source) {
      return undefined;
    }
    const { key, gateway, items } = source;
    const gerund = action === 'edit' ? 'editing' : 'forking';
    const past = action === 'edit' ? 'edited' : 'forked';
    const target = items.find((item) => item.id === itemId);
    if (!target || target.kind !== 'user') {
      this.options.emit(
        noticeMessage('warn', `That message is no longer available to ${action}.`, Date.now()),
      );
      return undefined;
    }
    if (this.options.services.registry.stateOf(key)?.streaming === true) {
      this.options.emit(
        noticeMessage(
          'warn',
          `Wait for the agent to finish before ${gerund} a message.`,
          Date.now(),
        ),
      );
      return undefined;
    }

    if (target.canBranchBefore === false) {
      await this.guard(async () => {
        throw new UnsupportedByHostError('This prompt shares a turn and cannot be branched separately.');
      });
      return undefined;
    }
    const refusal = refuse?.(target);
    if (refusal !== undefined) {
      this.options.emit(noticeMessage('warn', refusal, Date.now()));
      return undefined;
    }
    const messages = await this.guard(() => gateway.userMessages());
    if (!messages.ok) {
      return undefined;
    }
    const entryId = entryIdForEdit(items, itemId, messages.value);
    if (entryId === undefined) {
      this.options.emit(
        noticeMessage(
          'warn',
          `This message cannot be ${past} — the agent has no point in its history for it.`,
          Date.now(),
        ),
      );
      return undefined;
    }

    const branch = await this.guard(() =>
      action === 'edit'
        ? this.options.services.registry.rewriteActive(entryId, key)
        : this.options.services.registry.forkActive(entryId, key),
    );
    if (!branch.ok) {
      return undefined;
    }
    if (branch.value.cancelled) {
      this.options.emit(noticeMessage('warn', `The ${action} was cancelled.`, Date.now()));
      return undefined;
    }

    // The branch ends right before the chosen message: drop that row and
    // everything after it, then re-home the transcript. An in-place rewrite
    // re-homes it under the same key, so the move is a plain replace.
    const index = items.findIndex((item) => item.id === itemId);
    const kept = items.slice(0, index);
    const moved = branch.value.key !== branch.value.previousKey;
    this.activeKey = branch.value.key;
    this.options.transcripts.move(key, branch.value.key, kept);
    if (moved) {
      // A fork starts a new branch at the cut, so nothing the reader held
      // belongs before it: the older-page cursor is dropped with the old
      // key. A rewrite keeps every message before the cut, including pages
      // this reader never loaded, so its cursor still points at rows the
      // engine has — clearing it here would hide them behind a fresh
      // "newest page" read.
      this.historyBefore = undefined;
      this.hasOlderHistory = false;
    }
    this.loadingOlderHistory = false;
    this.emitState();

    return target;
  }

  /**
   * What every branch-shaped action needs before it can cut: a draft has
   * nothing to cut, a missing agent gets one more chance to open, and the cut
   * needs a session key to re-home under. Returns the target session's key,
   * gateway and rows, or `undefined` when a notice was already emitted.
   */
  private async cutSource(
    action: 'edit' | 'fork' | 'branch',
  ): Promise<{ key: string; gateway: AgentGateway; items: TranscriptItem[] } | undefined> {
    if (this.isDraft) {
      // No session exists in a draft, so there is nothing to cut: do not spawn
      // one just to fail the lookup (or re-activate another session).
      this.options.emit(
        noticeMessage(
          'warn',
          `Nothing to ${action} yet — this session has no messages.`,
          Date.now(),
        ),
      );
      return undefined;
    }
    if (!this.agentReady) {
      await this.openDefaultSession();
      if (!this.agentReady) {
        return undefined;
      }
    }
    const key = this.activeKey;
    const gateway = this.addressedGateway();
    if (key === undefined || !gateway) {
      this.options.emit(noticeMessage('warn', `No session to ${action}.`, Date.now()));
      return undefined;
    }
    if (action !== 'branch' && this.options.services.registry.stateOf(key)?.branchSupport?.beforeEntry === false) {
      await this.guard(async () => { throw new UnsupportedByHostError('This session cannot branch before a prompt.'); });
      return undefined;
    }
    return { key, gateway, items: this.options.transcripts.items(key) };
  }

  private async setModel(provider: string, id: string, draftKey?: string): Promise<void> {
    if (this.activeKey === undefined) {
      // Draft pick: shown as the pending model, applied to the session the
      // first prompt opens. Without a probe-cached catalog the name falls back
      // to the id the client sent.
      const match = this.draftCatalog?.availableModels.find(
        (model) => model.provider === provider && model.id === id,
      );
      const picked = match ?? { provider, id, name: id };
      this.draftModel = picked;
      this.saveDraftCard(draftKey);
      // pi reports thinking levels per *current* model, so the picker has to be
      // re-probed for the model the reader just chose before a session exists —
      // unless that model was probed before, in which case its levels are
      // already known and land in the same frame as the pick. The cached answer
      // is keyed by the drafted mode and project too: the same model can name
      // different levels under another mode.
      const cached = this.options.services.registry.cachedDraftDefaults(
        this.draftEngine,
        picked,
        this.draftMode,
        this.draftWorkspace ?? this.options.services.registry.defaultWorkspace,
      );
      if (cached) {
        this.draftCatalog = cached;
        this.emitState();
        return;
      }
      const ticket = this.beginThinkingLevelsRefresh();
      await this.refreshDraftCatalog(picked, ticket);
      return;
    }
    const picked = { provider, id, name: id };
    if (this.deferPick(this.promptTarget())) {
      this.options.services.composer?.handle({
        sessionId: this.promptTarget() ?? '',
        action: 'pick',
        pick: { model: picked },
      });
      return;
    }
    const ticket = this.beginThinkingLevelsRefresh();
    await this.guard(() =>
      this.options.services.chat.setModel(picked, this.promptTarget()),
    );
    this.endThinkingLevelsRefresh(ticket);
  }

  /**
   * True while a turn of this session is in flight, or its queue is paused or
   * waiting, so a model or thinking pick must wait for the next turn instead of
   * reaching the engine now. Both engines switch the live session at once —
   * OpenCode reads the model at request time, pi has no streaming guard — so
   * an immediate switch would run the rest of the current turn on the new
   * model. A pick then goes to the shared hub as pending: the host applies it
   * to the next turn, and every device sees the same "next".
   */
  private deferPick(sessionKey: string | undefined): boolean {
    const composer = this.options.services.composer;
    if (sessionKey === undefined || composer === undefined) {
      return false;
    }
    if (this.options.services.registry.stateOf(sessionKey)?.streaming === true) {
      return true;
    }
    const state = composer.snapshot().states.find((entry) => entry.sessionId === sessionKey);
    return state !== undefined && (state.paused !== undefined || state.queue.length > 0);
  }

  /**
   * Announces on the wire that the levels of the picked model are being read,
   * and returns the ticket that identifies this refresh (see
   * `endThinkingLevelsRefresh`). The state is emitted either way, so the picker
   * names the model it is about to describe instead of sitting on the previous
   * one while it waits.
   */
  private beginThinkingLevelsRefresh(): number {
    const ticket = ++this.thinkingLevelsRefresh;
    this.loadingThinkingLevels = true;
    this.emitState();
    return ticket;
  }

  /** Clears the loading row, unless a newer pick has taken the flag over. */
  private endThinkingLevelsRefresh(ticket: number): void {
    if (ticket !== this.thinkingLevelsRefresh) {
      return;
    }
    this.loadingThinkingLevels = false;
    // Emitted here, after the new catalog is in `draftCatalog`, so the levels and
    // the end of the loading row reach the picker as one state: a message with
    // the old list and no spinner would read as "this model has no reasoning".
    this.emitState();
  }

  /**
   * Re-reads the draft catalog for a model picked before any session exists, so
   * the thinking picker mirrors that model's levels instead of the default
   * model's. The request is dropped when the reader picks again, switches mode or
   * project, or a session opens while the probe is in flight.
   */
  private async refreshDraftCatalog(model: ModelRef, ticket: number): Promise<void> {
    const engine = this.draftEngine;
    const mode = this.draftMode;
    const workspace = this.draftWorkspace ?? this.options.services.registry.defaultWorkspace;
    try {
      const catalog = await this.options.services.registry.draftDefaults(
        engine,
        model,
        mode,
        workspace,
      );
      if (
        catalog &&
        this.activeKey === undefined &&
        !this.disposed &&
        this.draftEngine === engine &&
        this.draftModel === model &&
        this.draftMode === mode &&
        this.draftProjectCwd() === workspace.cwd
      ) {
        this.draftCatalog = catalog;
      }
    } catch (error: unknown) {
      this.options.logger.warn('Could not probe the draft catalog for the picked model', error);
    }
    this.endThinkingLevelsRefresh(ticket);
  }

  private async setThinkingLevel(
    level: SessionViewState['thinkingLevel'],
    draftKey?: string,
  ): Promise<void> {
    if (this.activeKey === undefined) {
      this.draftThinking = level;
      this.saveDraftCard(draftKey);
      this.emitState();
      return;
    }
    if (this.deferPick(this.promptTarget())) {
      this.options.services.composer?.handle({
        sessionId: this.promptTarget() ?? '',
        action: 'pick',
        pick: { thinking: level },
      });
      return;
    }
    const result = await this.guard(() =>
      this.options.services.chat.setThinkingLevel(level, this.promptTarget()),
    );
    if (result.ok) {
      this.emitState();
    }
  }

  /**
   * Picks a named way of working. A draft holds it for the session the first
   * prompt opens; a running session switches through its own gateway. An id the
   * harness does not offer is refused instead of being sent blindly.
   */
  private async setMode(mode: string, draftKey?: string): Promise<void> {
    if (this.isDraft) {
      const offered = this.draftCatalog?.availableModes ?? [];
      if (!offered.some((option) => option.id === mode)) {
        this.options.emit(
          noticeMessage(
            'warn',
            `The selected agent engine does not offer the "${mode}" mode.`,
            Date.now(),
          ),
        );
        return;
      }
      this.draftMode = mode;
      this.saveDraftCard(draftKey);
      this.emitState();
      // The mode names the agent that will answer, and so the model the pickers
      // should name: the draft's catalog was read for the mode it left. Dropping
      // the cached probes makes this read the reloaded/other agent's own.
      this.options.services.registry.refreshDraftDefaults();
      await this.warmDraft();
      return;
    }
    const key = this.viewKey();
    const state = key === undefined ? undefined : this.options.services.registry.stateOf(key);
    if (
      state?.availableModes !== undefined &&
      !state.availableModes.some((option) => option.id === mode)
    ) {
      this.options.emit(
        noticeMessage(
          'warn',
          `The selected agent engine does not offer the "${mode}" mode.`,
          Date.now(),
        ),
      );
      return;
    }
    const result = await this.guard(() =>
      this.options.services.chat.setMode(mode, this.promptTarget()),
    );
    if (result.ok) {
      this.emitState();
    }
  }

  private async respondToInteraction(response: InteractionResponse, owner?: string): Promise<void> {
    const sessionKey =
      owner ?? this.interactions.ownerOf(response.requestId) ?? this.activeKey;
    this.interactions.settle(response.requestId);
    this.syncInteraction();
    // A session that is no longer hot has no process left to answer; the dialog
    // it was waiting on is already gone with it.
    const gateway =
      sessionKey === undefined ? undefined : this.options.services.registry.agentFor(sessionKey);
    if (!gateway) {
      this.publishActivity();
      return;
    }
    await this.guard(() => gateway.respondToInteraction(response));
    this.publishActivity();
  }

  /**
   * The palette asked for a fresh command list. The agent re-reads the template
   * files and reports back through `agent/state`, so the composer sees a template
   * added, changed or deleted since the session started — without a pi reload.
   */
  private async refreshCommands(): Promise<void> {
    const gateway = this.addressedGateway();
    if (gateway?.refreshCommands === undefined) {
      return;
    }
    await this.guard(() => gateway.refreshCommands!());
  }

  /**
   * Re-reads the model catalog on request. A warm session re-asks pi over RPC
   * (cheap); a draft re-runs the session-less probe, since that is where its
   * picker's catalog came from and it would otherwise be frozen for the host's
   * lifetime.
   */
  private async refreshModels(): Promise<void> {
    if (this.activeKey === undefined) {
      this.options.services.registry.refreshDraftDefaults();
      await this.warmDraft();
      return;
    }
    const gateway = this.addressedGateway();
    if (gateway?.refreshModels === undefined) {
      return;
    }
    await this.guard(() => gateway.refreshModels!());
  }

  /**
   * Re-reads the modes the selected engine offers. A draft re-probes its whole
   * catalog (the mode list came from there); a warm session asks its own gateway
   * and drops a pick that the new list no longer offers.
   */
  private async refreshModes(): Promise<void> {
    if (this.isDraft) {
      this.options.services.registry.refreshDraftDefaults();
      await this.warmDraft();
      if (
        this.draftMode !== undefined &&
        !(this.draftCatalog?.availableModes ?? []).some((mode) => mode.id === this.draftMode)
      ) {
        this.draftMode = undefined;
        // The probe that just landed named the mode this reload dropped, so it
        // fell back to `/api/model/default` while the mode pill already shows
        // the new default agent. Probe once more with no explicit mode: the
        // model pill must describe the agent the next prompt will use.
        await this.warmDraft();
      }
      return;
    }
    const gateway = this.addressedGateway();
    if (gateway?.refreshModes === undefined) {
      return;
    }
    await this.guard(() => gateway.refreshModes!());
    this.emitState();
  }

  private async runHostCommand(
    command: HostCommand,
    args: Record<string, unknown> | undefined,
    requestId?: string,
  ): Promise<void> {
    // The controller-owned commands are answered here, not by the host's own
    // handler: the registry — and so the scope filter, the engine config and
    // every warm gateway — lives in this controller, and routing them through
    // every host would duplicate that in each one. A command added to
    // `ControllerHostCommand` must be answered in this switch, or the forward
    // below stops compiling: a handler is never handed a command it cannot
    // name.
    if (isControllerCommand(command)) {
      switch (command) {
        case 'searchSessions': {
          const query = typeof args?.query === 'string' ? args.query : '';
          const limit = typeof args?.limit === 'number' ? args.limit : undefined;
          const sessions = await this.options.services.registry
            .searchSessions(query, limit)
            .catch((error: unknown) => {
              this.options.logger.warn(`Session search failed: ${describeError(error)}`, error);
              return [];
            });
          const scoped = sessions.filter((session) => this.withinScope(session.cwd));
          this.answerHostCommand(requestId, true, { sessions: scoped });
          return;
        }
        // The draft pickers' config reload belongs here too: the registry owns
        // the engine's config and every warm gateway that must re-read it, and
        // the draft in front of this client is the project whose config was
        // edited.
        case 'reloadAgentConfig': {
          const key = this.activeKey;
          const state = key === undefined ? undefined : this.options.services.registry.stateOf(key);
          const engine =
            key === undefined ? this.draftEngine : this.options.services.registry.engineOf(key);
          const cwd = state?.workspace.cwd ?? this.draftProjectCwd();
          let result: ReloadedAgentConfig;
          try {
            result = await this.options.services.registry.reloadAgentConfig({
              ...(engine === undefined ? {} : { engine }),
              cwd,
              ...(args?.force === true ? { force: true } : {}),
            });
          } catch (error: unknown) {
            this.options.logger.error(`Agent config reload failed: ${describeError(error)}`, error);
            // The wire answer drives the composer's error row; the notice reaches
            // the same channel a successful reload announces on, so a failure is
            // never silent.
            this.options.emit(
              noticeMessage('error', 'The agent configuration could not be reloaded.', Date.now()),
            );
            this.answerHostCommand(
              requestId,
              false,
              undefined,
              'The agent configuration could not be reloaded.',
            );
            return;
          }
          this.answerHostCommand(requestId, true, result);
          // An engine with no config to reload answers `reloaded: false`; saying
          // otherwise would announce a re-read that never happened.
          if (!result.reloaded) {
            return;
          }
          this.options.emit(noticeMessage('info', 'Agent configuration reloaded.', Date.now()));
          if (this.isDraft) {
            // The empty panel's pickers came from the config the engine just
            // replaced, and a mode list is exactly what a reload changes: re-probe
            // and drop a picked mode the reloaded config no longer offers. A warm
            // session re-read its own catalogs through the registry.
            await this.refreshModes();
          } else {
            this.emitState();
          }
          return;
        }
        default: {
          // Every controller-owned command must be answered above; this branch
          // existing is what makes a new `ControllerHostCommand` member a
          // compile error here instead of a silent fall-through to a host.
          const unhandled: never = command;
          throw new Error(`No controller answers the "${String(unhandled)}" command.`);
        }
      }
    }
    const handler = this.options.onHostCommand;
    if (!handler) {
      this.options.emit(
        noticeMessage('warn', `This host does not support "${command}".`, Date.now()),
      );
      this.answerHostCommand(
        requestId,
        false,
        undefined,
        `This host does not support "${command}".`,
      );
      return;
    }
    // A host command answers a surface that asked for a value — the folder a user
    // is typing, a file being previewed, a working tree on a timer. Its failure
    // belongs to that caller (it receives `ok: false`) and to the log; it is not
    // conversation content. Appending it here is what filled the transcript with a
    // red "scandir" row for every unfinished or wrong path the folder browser was
    // asked about, and for every poll of a directory that had gone away. `guard`
    // stays for the session/agent commands, whose failure *is* the panel's news.
    let value: unknown;
    try {
      value = await handler(command, args, {
        cwd: this.currentState().workspace.cwd,
      });
    } catch (error: unknown) {
      this.options.logger.error(`Morse command failed: ${describeError(error)}`, error);
      this.answerHostCommand(requestId, false, undefined, `"${command}" failed`);
      return;
    }
    this.answerHostCommand(requestId, true, value);
  }

  /** Replies to a host command the frontend asked a value for. */
  private answerHostCommand(
    requestId: string | undefined,
    ok: boolean,
    data?: unknown,
    error?: string,
  ): void {
    if (!requestId) {
      return;
    }
    this.options.emit({
      type: 'host/command/result',
      payload: { requestId, ok, data, error },
    });
  }

  private async onTaggedEvent(sessionKey: string, event: AgentEvent): Promise<void> {
    // A dialog can arrive in any live session, not only the one in front. It is
    // tracked per session either way; only the active session's owns this
    // client's single dialog slot (see `syncInteraction`).
    if (event.type === 'agent/interaction') {
      await this.handleInteraction(sessionKey, event.request);
      return;
    }
    // Which model writes the next answer is transcript content, not view chrome:
    // the reader switches mid-conversation, so every state report is fed in
    // before the branch below decides whether this session is in front.
    if (event.type === 'agent/state') {
      this.options.transcripts.setModel(sessionKey, event.state.model);
    }
    if (sessionKey !== this.activeKey) {
      // Keep inactive sessions' transcripts warm without streaming them, and
      // still report their activity: that is what makes several sessions show
      // as working at once in the navigator.
      if (event.type !== 'agent/ready' && event.type !== 'agent/state') {
        this.options.transcripts.apply(sessionKey, event);
        if (event.type === 'agent/run-end') {
          void this.publishSessions();
        }
        this.trackChild(sessionKey, event);
      } else {
        this.publishActivity();
      }
      return;
    }

    switch (event.type) {
      case 'agent/ready':
        this.agentReady = true;
        this.clearAgentFailure();
        this.emitState();
        return;
      case 'agent/state':
        this.emitState();
        return;
      case 'agent/run-end':
        this.options.transcripts.apply(sessionKey, event);
        this.trackChild(sessionKey, event);
        // An engine persists and names a session at its first user message (pi
        // writes the session file then, and the catalog derives the title from
        // that text), so a finished run is the moment to replace the placeholder
        // "New session" in the navigator.
        void this.publishSessions();
        return;
      case 'agent/fatal':
        this.agentReady = false;
        this.agentError = event.message;
        // A process that died carries no code the frontend could act on, but the
        // host still knows where to look: keep the hint, drop any stale code.
        this.agentFailure = hintOnly(this.options.agentHint);
        // Through the projector (not `transcripts.error`) so the error row is
        // guarded by the store's per-event identity: every connection reacts to
        // the same fatal event, and only the first must write it.
        this.options.transcripts.apply(sessionKey, event);
        this.emitState();
        return;
      default:
        this.options.transcripts.apply(sessionKey, event);
        this.trackChild(sessionKey, event);
    }
  }

  /**
   * One compaction, wherever the ask came from: the dialog's yes, or a schedule
   * firing at the settle.
   *
   * Compaction is part of the process, not a side note: like a run, it lights the
   * composer's Working indicator (spinner, elapsed chip, Stop button) for the
   * conversation it runs in. Tracked per session — the flag this used to share
   * with a session switch is why switching tabs mid-compaction cleared the
   * indicator and left the run invisible. Reset in `finally` — a failed
   * compaction must hand the composer back, not wedge it on "Working".
   *
   * `requestedKey` is the conversation the ask was pinned to; without it the
   * session in front is the target.
   */
  private async runCompact(instructions?: string, requestedKey?: string): Promise<void> {
    const targetKey =
      requestedKey ?? this.promptTarget() ?? this.options.services.registry.activeKeyOf();
    const composer = this.options.services.composer;
    if (targetKey !== undefined) {
      this.compacting.add(targetKey);
      // The shared queue also refuses to dispatch this session's items until
      // the rewrite ends — another device may click Send before our state
      // update reaches it.
      composer?.setCompacting(targetKey, true);
    }
    this.emitState();
    try {
      await this.guard(() =>
        this.options.services.chat.compact(instructions, requestedKey ?? this.promptTarget()),
      );
    } finally {
      if (targetKey !== undefined) {
        this.compacting.delete(targetKey);
        composer?.setCompacting(targetKey, false);
      }
      this.emitState();
    }
  }

  private async handleInteraction(
    sessionKey: string,
    request: AgentInteractionRequest,
  ): Promise<void> {
    const dialogs = this.options.dialogs;
    // A form is multi-field: a QuickPick/InputBox cannot render it, so it always
    // goes to the frontend, even in a host that answers every other kind
    // natively. Those other kinds keep their native path below.
    if (!dialogs || request.kind === 'form') {
      this.interactions.add(sessionKey, request);
      this.syncInteraction();
      this.publishActivity();
      return;
    }
    // A host with native dialogs (VS Code QuickPick/InputBox) answers directly,
    // and the answer goes back to the session that asked.
    const response = await this.askNatively(dialogs, request);
    await this.respondToInteraction(response, sessionKey);
  }

  /** The pending dialog the active session owns, if any. */
  private pendingFor(sessionKey: string | undefined): AgentInteractionRequest | undefined {
    return this.interactions.pendingFor(sessionKey);
  }

  /**
   * Points this client's single dialog slot at the active session. Switching
   * tabs swaps the dialog with the tab: the one that was shown is dismissed and
   * the new session's pending request (if it has one) is emitted, so a background
   * conversation never answers a dialog that belongs to another session.
   */
  private syncInteraction(): void {
    const next = this.pendingFor(this.activeKey);
    const nextId = next?.requestId;
    if (this.shownInteractionId !== undefined && this.shownInteractionId !== nextId) {
      this.options.emit({
        type: 'interaction/dismiss',
        payload: { requestId: this.shownInteractionId },
      });
      this.shownInteractionId = undefined;
    }
    if (next && this.shownInteractionId !== nextId) {
      this.options.emit({
        type: 'interaction/request',
        payload: toInteractionRequest(next),
      });
      this.shownInteractionId = nextId;
    }
  }

  private async askNatively(
    dialogs: NativeDialogs,
    request: AgentInteractionRequest,
  ): Promise<AgentInteractionResponse> {
    switch (request.kind) {
      case 'select': {
        const value = await dialogs.select(request);
        return value === undefined
          ? { requestId: request.requestId, cancelled: true }
          : { requestId: request.requestId, value };
      }
      case 'confirm':
        return {
          requestId: request.requestId,
          confirmed: await dialogs.confirm(request),
        };
      case 'input': {
        const value = await dialogs.input(request);
        return value === undefined
          ? { requestId: request.requestId, cancelled: true }
          : { requestId: request.requestId, value };
      }
      case 'editor': {
        const value = await dialogs.editor(request);
        return value === undefined
          ? { requestId: request.requestId, cancelled: true }
          : { requestId: request.requestId, value };
      }
      case 'form':
        // Unreachable: a form is queued for the frontend above. A native-dialog
        // host that somehow gets here cancels rather than guessing an answer.
        return { requestId: request.requestId, cancelled: true };
    }
  }

  private async publishLists(): Promise<void> {
    // `publishSessions` also refreshes the project list: both are derived from
    // the same catalog, and the navigator needs both to place a session in a
    // group.
    await this.publishSessions();
  }

  /**
   * Projects are derived from sessions, so the caller can hand in the list it
   * just built instead of making the registry read the catalog again. That also
   * lets a brand-new project show up before pi has persisted its first session.
   */
  private async publishProjects(sessions?: readonly SessionSummary[]): Promise<void> {
    const result = await this.guard(() => this.options.services.registry.listProjects(sessions));
    if (result.ok) {
      // A workspace-scoped host only ever shows the folders it has open.
      const projects = result.value.filter((project) => this.withinScope(project.path));
      this.options.emit({ type: 'project/list', payload: { projects } });
    }
  }

  /**
   * The sidebar row for a session this host has opened but whose page the
   * reader may not have revealed. The index row is the authority: a row made
   * from the live gateway alone loses `parentId`/`subagent` (a watched subagent
   * turns into a promptable root) and gets today's timestamp (it jumps to the
   * top of its project). Only a session the index does not hold yet — one
   * whose first prompt has not been written — gets a live placeholder.
   */
  private async hotSummary(key: string): Promise<SessionSummary | undefined> {
    const stored = await this.guard(() => this.options.services.registry.summary(key));
    if (stored.ok && stored.value !== undefined) {
      return this.withinScope(stored.value.cwd) ? stored.value : undefined;
    }
    const state = this.options.services.registry.stateOf(key);
    const cwd = state?.workspace.cwd ?? this.options.services.registry.defaultWorkspace.cwd;
    if (!this.withinScope(cwd)) {
      return undefined;
    }
    return {
      id: key,
      title: state?.sessionTitle ?? this.derivedTitle(key) ?? UNTITLED_SESSION,
      cwd,
      updatedAt: Date.now(),
      messageCount: 0,
    };
  }

  /**
   * Publishes sessions. Without `request.cwd` it is the first page of every
   * project plus the project list; with `request.cwd` it is that one project's
   * next page, merged by the frontend into what it already shows.
   */
  private async publishSessions(request: { cwd?: string } = {}): Promise<void> {
    if (request.cwd !== undefined) {
      await this.publishSessionPage(request.cwd);
      return;
    }
    const result = await this.guard(() => this.options.services.registry.listSessions());
    if (result.ok) {
      const sessions = result.value.filter((session) => this.withinScope(session.cwd));
      // A full republish must not collapse the pages a reader has already loaded:
      // for each project with more than its first page revealed, send that whole
      // revealed range back. The list is authoritative (deletions prune), so the
      // reducer still replaces — it just replaces with everything that was shown.
      const expanded = await this.revealedPages(sessions);
      for (const extra of expanded) {
        sessions.push(...extra);
      }
      // The client now holds page 1 plus whatever pages it had revealed, so that
      // is the offset "Load more" must resume from. A project the reader has not
      // paged starts (and stays) at its first-page count.
      const pageCounts = new Map<string, number>();
      for (const session of result.value.filter((session) => this.withinScope(session.cwd))) {
        pageCounts.set(session.cwd, (pageCounts.get(session.cwd) ?? 0) + 1);
      }
      for (const [cwd, count] of pageCounts) {
        if ((this.sessionOffsets.get(cwd) ?? 0) < count) {
          this.sessionOffsets.set(cwd, count);
        }
      }
      const known = new Set(sessions.map((session) => session.id));
      // A session the engine has not persisted yet is invisible in the index, so
      // the list would be missing the very session the user just created. Fold
      // the live ones in (id = registry key, which is the Morse-derived id) so
      // the list always matches reality.
      for (const key of this.options.services.registry.hotKeys()) {
        if (known.has(key)) {
          continue;
        }
        const summary = await this.hotSummary(key);
        if (summary !== undefined) {
          sessions.push(summary);
        }
      }
      this.summaries = new Map(sessions.map((session) => [session.id, session]));
      const hasMoreByProject = await this.projectHasMore(sessions);
      this.options.emit({
        type: 'session/list',
        payload: { sessions, hasMoreByProject },
      });
      // A session change is a project change (cwd, count, last-used), and the
      // navigator builds its groups from `project/list`. Without this the group
      // for a new project — and every session inside a project missing from the
      // last list — stayed invisible until a manual refresh.
      await this.publishProjects(sessions);
    }
  }

  /**
   * The sessions of projects a reader has paged past their first page, so a full
   * republish can send them again instead of snapping the list back to page one.
   * The newest page-1 sessions are already in the list; only the older ones that
   * were revealed are fetched.
   */
  private async revealedPages(firstPage: readonly SessionSummary[]): Promise<SessionSummary[][]> {
    const shown = new Map<string, number>();
    for (const session of firstPage) {
      shown.set(session.cwd, (shown.get(session.cwd) ?? 0) + 1);
    }
    const extra: SessionSummary[][] = [];
    for (const [cwd, revealed] of this.sessionOffsets) {
      const have = shown.get(cwd) ?? 0;
      if (revealed <= have || !this.withinScope(cwd)) {
        continue;
      }
      const result = await this.guard(() =>
        this.options.services.registry.listSessionPage({
          cwd,
          offset: have,
          limit: revealed - have,
        }),
      );
      if (result.ok) {
        extra.push(result.value.sessions.filter((session) => this.withinScope(session.cwd)));
      }
    }
    return extra;
  }

  /**
   * One project's next page, answering the sidebar's "Load more". The live
   * sessions of that project are folded in too, since an unpersisted session is
   * missing from the catalog and belongs at the top of its own project.
   */
  private async publishSessionPage(cwd: string): Promise<void> {
    if (!this.withinScope(cwd)) {
      this.options.emit({
        type: 'session/list',
        payload: { sessions: [], hasMore: false, cwd },
      });
      return;
    }
    const offset = this.sessionOffsets.get(cwd) ?? 0;
    const result = await this.guard(() =>
      this.options.services.registry.listSessionPage({ cwd, offset }),
    );
    if (!result.ok) {
      return;
    }
    const sessions = result.value.sessions.filter((session) => this.withinScope(session.cwd));
    this.sessionOffsets.set(cwd, offset + sessions.length);
    const known = new Set(sessions.map((session) => session.id));
    // A hot session is only added on the first page; a later page must not repeat
    // it (the frontend merges by id, but the count it pages by would drift).
    if (offset === 0) {
      for (const key of this.options.services.registry.hotKeys()) {
        if (known.has(key)) {
          continue;
        }
        const summary = await this.hotSummary(key);
        if (summary !== undefined && summary.cwd === cwd) {
          sessions.push(summary);
        }
      }
    }
    for (const session of sessions) {
      this.summaries.set(session.id, session);
    }
    this.options.emit({
      type: 'session/list',
      payload: { sessions, hasMore: result.value.hasMore, cwd },
    });
  }

  /**
   * Which projects hold more sessions than the first page delivered. The true
   * counts come from the catalog's directory listing; a project whose count is
   * above what was published (or which the catalog cannot count) is offered a
   * "Load more" row by the sidebar.
   */
  private async projectHasMore(
    sessions: readonly SessionSummary[],
  ): Promise<Record<string, boolean>> {
    const counts = await this.options.services.registry.sessionCounts();
    const shown = new Map<string, number>();
    for (const session of sessions) {
      shown.set(session.cwd, (shown.get(session.cwd) ?? 0) + 1);
    }
    const hasMore: Record<string, boolean> = {};
    for (const [cwd, total] of counts) {
      if (this.withinScope(cwd)) {
        hasMore[cwd] = total > (shown.get(cwd) ?? 0);
      }
    }
    return hasMore;
  }

  /**
   * Title for a session the engine has not persisted yet. An engine may name a
   * session only once something asks it to, and until its storage exists no
   * report can derive a title either — so derive it from the first user message
   * here, the same way a catalog does. A session must not stay "New session"
   * once the user has said something.
   */
  private derivedTitle(key: string): string | undefined {
    for (const item of this.options.transcripts.items(key)) {
      if (item.kind !== 'user' || item.text.trim().length === 0) {
        continue;
      }
      const single = item.text.replace(/\s+/g, ' ').trim();
      return single.length > 72 ? `${single.slice(0, 72)}…` : single;
    }
    return undefined;
  }

  private emitReady(): void {
    this.hostReadyEmitted = true;
    this.options.emit({
      type: 'transcript/replace',
      payload: {
        items: this.activeKey ? this.options.transcripts.items(this.activeKey) : [],
      },
    });
    this.options.emit({
      type: 'host/ready',
      payload: {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: this.options.capabilities,
        state: this.currentState(),
        frontend: this.options.frontend,
        user: this.options.user ?? null,
      },
    });
    this.publishActivity();
    // A device that connects mid-sentence, or after a queue was left behind,
    // gets the shared composer state now; live changes follow.
    const composer = this.options.services.composer;
    if (composer !== undefined) {
      const snapshot = composer.snapshot();
      for (const state of snapshot.states) {
        this.options.emit({ type: 'composer/state', payload: state });
      }
      for (const draft of snapshot.drafts) {
        this.options.emit({ type: 'composer/draft', payload: draft });
      }
    }
    // And the draft tabs' compositions, so a reconnecting device restores the
    // picks instead of the defaults.
    this.emitDraftCards();
    // A device that joins while a question is already pending shows it in its
    // own single slot; the answer still goes to the session that asked.
    this.syncInteraction();
  }

  private emitTranscript(key: string): void {
    this.options.emit({
      type: 'transcript/replace',
      payload: { items: this.options.transcripts.items(key) },
    });
  }

  private emitState(): void {
    this.options.emit({ type: 'session/state', payload: this.currentState() });
    this.publishActivity();
  }

  /**
   * Reports every live session (hot process), not only the selected one. The
   * navigator marks the ones the agent is actively working in, so two parallel
   * conversations both read as running instead of one silently taking over.
   */
  private publishActivity(): void {
    // A subagent runs inside its parent's process, so the registry cannot report
    // it: its liveness is the parent's tool row (see `trackChild`) or, for a
    // background child, the engine's own report (`agent/child`). Both the
    // navigator and the tab strip read it like any other live session.
    const children = new Map([...this.activeChildren, ...this.reportedChildren]);
    const sessions: SessionActivity[] = this.options.services.registry.hotKeys().map((key) => {
      const state = this.options.services.registry.stateOf(key);
      const isActive = key === this.viewKey();
      const needsInput = this.pendingFor(key) !== undefined;
      return {
        sessionKey: key,
        streaming: state?.streaming === true || children.has(key),
        busy: (isActive && this.switchBusy) || this.compacting.has(key),
        agentReady: isActive ? this.agentReady : state !== undefined,
        agentStarting: isActive ? this.agentStarting : false,
        needsInput,
        ...(isActive && this.agentError !== undefined ? { agentError: this.agentError } : {}),
      };
    });
    const known = new Set(sessions.map((session) => session.sessionKey));
    for (const key of children.keys()) {
      if (known.has(key)) {
        continue;
      }
      sessions.push({
        sessionKey: key,
        streaming: true,
        busy: false,
        agentReady: true,
        agentStarting: false,
      });
    }
    this.options.emit({ type: 'session/activity', payload: { sessions } });
  }

  /** Tracks which children a hot session's events leave running: by their tool row, or by the engine's own report. */
  private trackChild(sessionKey: string, event: AgentEvent): void {
    if (event.type === 'agent/child') {
      const child = event.childSession.sessionId;
      if (event.running) {
        this.reportedChildren.set(child, sessionKey);
      } else {
        this.reportedChildren.delete(child);
      }
      this.publishActivity();
      return;
    }
    const toolKey = (id: string): string => `${sessionKey}\0${id}`;
    if (event.type === 'agent/tool-start' && (event.name === 'task' || event.name === 'subagent')) {
      // The child's session row exists in the catalog from the moment the engine
      // spawns it, but `session/list` has not been re-read since: refreshing here
      // is what lets the navigator and the subagent panel show it *while* it runs,
      // instead of only after the run ends and the list is published again.
      void this.publishSessions();
    }
    if (event.type === 'agent/run-end') {
      // An aborted run need not end its tools: nothing it spawned is running now.
      this.clearChildren(sessionKey);
      this.publishActivity();
      return;
    }
    if (
      event.type !== 'agent/tool-start' &&
      event.type !== 'agent/tool-update' &&
      event.type !== 'agent/tool-end'
    ) {
      return;
    }
    const key = toolKey(event.toolCallId);
    if (event.type === 'agent/tool-end') {
      const child = this.toolChildren.get(key) ?? event.childSession?.sessionId;
      this.toolChildren.delete(key);
      if (child !== undefined) {
        this.activeChildren.delete(child);
      }
      this.publishActivity();
      return;
    }
    const child = event.childSession?.sessionId;
    if (child === undefined) {
      return;
    }
    this.toolChildren.set(key, child);
    if (
      event.type === 'agent/tool-start' ||
      event.status === undefined ||
      event.status === 'running'
    ) {
      this.activeChildren.set(child, sessionKey);
    } else {
      this.activeChildren.delete(child);
    }
    this.publishActivity();
  }

  /**
   * Drops the children a session's open tool rows still track, when its run
   * ends: an aborted run need not end its tools, and nothing they spawned is
   * running now. A child the engine reports running itself is kept.
   */
  private clearChildren(sessionKey: string): void {
    for (const [key, child] of this.toolChildren) {
      if (key.startsWith(`${sessionKey}\0`)) {
        this.toolChildren.delete(key);
        this.activeChildren.delete(child);
      }
    }
    for (const [child, owner] of this.activeChildren) {
      if (owner === sessionKey) {
        this.activeChildren.delete(child);
      }
    }
  }

  /** A parent that closed while children were still reported under it. */
  private forgetChildren(sessionKey: string): void {
    this.clearChildren(sessionKey);
    for (const [child, owner] of this.reportedChildren) {
      if (owner === sessionKey) {
        this.reportedChildren.delete(child);
      }
    }
  }

  /**
   * Rebuilds the running-children set from the transcript the host already
   * holds. Its tool rows survive a reconnect, so a refreshed frontend (or a new
   * controller) still reports a child that started before it was watching.
   */
  private seedChildren(): void {
    for (const sessionKey of this.options.services.registry.hotKeys()) {
      for (const item of this.options.transcripts.items(sessionKey)) {
        if (item.kind === 'tool' && item.status === 'running' && item.child !== undefined) {
          this.activeChildren.set(item.child.sessionId, sessionKey);
        }
      }
    }
  }

  /**
   * The session the view describes: the target of a switch while one is in
   * flight, the adopted one otherwise.
   */
  private viewKey(): string | undefined {
    return this.pendingKey ?? this.activeKey;
  }

  /** Working in the view: a switch under way, or this view's session compacting. */
  private isBusy(): boolean {
    const key = this.viewKey();
    return this.switchBusy || (key !== undefined && this.compacting.has(key));
  }

  private currentState(): SessionViewState {
    const meta = {
      agentReady: this.agentReady,
      agentStarting: this.agentStarting,
      agentError: this.agentError,
      agentFailure: this.agentFailure,
      busy: this.isBusy(),
      hasOlderHistory: this.hasOlderHistory,
      loadingOlderHistory: this.loadingOlderHistory,
      loadingThinkingLevels: this.loadingThinkingLevels,
      loadingEngine: this.loadingEngine,
    };
    const key = this.viewKey();
    const state = key === undefined ? undefined : this.options.services.registry.stateOf(key);
    if (state) {
      // The engine comes from the live gateway, never from the draft's choice:
      // a session keeps the engine it was created in.
      const view = toSessionViewState(
        state,
        meta,
        key === undefined ? undefined : this.options.services.registry.engineOf(key),
      );
      // pi names a session only when it emits `session_name`, so a *resumed*
      // session arrives without one — and the panel then falls back to the
      // workspace name for a title it already knows. The catalog is the
      // authority (it is what the sidebar lists); a session still on the
      // placeholder takes its title from its first prompt instead.
      if (view.sessionTitle === undefined && key !== undefined) {
        const catalog = this.summaries.get(key)?.title;
        view.sessionTitle =
          catalog !== undefined && catalog !== UNTITLED_SESSION ? catalog : this.derivedTitle(key);
      }
      return view;
    }
    // The autoOpen:false draft: a truthful workspace line, and — once the
    // session-less probe lands — pickers that work before any session exists.
    // This fallback is also used while a session switch is heading for a key
    // whose state has not arrived: `isDraft` keeps the engine choice hidden in
    // that gap instead of flashing a draft under a running conversation.
    const view = draftSessionViewState(
      this.draftWorkspace ?? this.options.services.registry.defaultWorkspace,
      meta,
      {
        ...(this.draftCatalog === undefined ? {} : { catalog: this.draftCatalog }),
        ...(this.draftEngine === undefined ? {} : { engine: this.draftEngine }),
        ...(this.draftMode === undefined ? {} : { mode: this.draftMode }),
        ...(this.draftModel === undefined ? {} : { model: this.draftModel }),
        ...(this.draftThinking === undefined ? {} : { thinking: this.draftThinking }),
      },
    );
    // Before any session key exists this is the initial handshake, which is a
    // draft; a pending key with no state yet is a switch and must not look like
    // one.
    view.draft = this.isDraft || this.viewKey() === undefined;
    return view;
  }

  private fail(message: string, detail?: string): void {
    const key = this.activeKey;
    if (key !== undefined) {
      this.options.transcripts.error(key, message, detail);
      return;
    }
    // No transcript to attach to (draft): say it as a notice. The wire `error`
    // stays reserved for a refusing handshake — reusing it here raised the
    // frontend's "Offline — the host wouldn't take this frontend" banner, whose
    // Reload button then wiped the panel for an error that never touched the
    // connection. A spawn failure additionally sets `agentError`, which shows
    // the banner that actually fits.
    this.options.emit(
      noticeMessage('error', detail ? `${message}\n${detail}` : message, Date.now()),
    );
  }

  /** Transient error for the client (banner), never a transcript item. */
  private emitWireError(message: string, detail?: string): void {
    this.options.emit({
      type: 'error',
      payload: { message, detail, at: Date.now() },
    });
    this.options.emit(
      noticeMessage('error', detail ? `${message}\n${detail}` : message, Date.now()),
    );
  }

  private async guard<T>(action: () => Promise<T>): Promise<Guarded<T>> {
    try {
      return { ok: true, value: await action() };
    } catch (error: unknown) {
      const message = describeError(error);
      this.options.logger.error(`Morse command failed: ${message}`, error);
      this.fail(message);
      return { ok: false };
    }
  }
}
