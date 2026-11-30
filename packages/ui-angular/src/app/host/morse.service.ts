import { computed, DestroyRef, inject, Injectable, signal } from '@angular/core';
import {
  createInitialView,
  type BotCreateInput,
  type BotFileInput,
  type BotGroupCreateInput,
  type BotGroupUpdateInput,
  type BotProviderCredentialInput,
  type BotUpdateInput,
  type ChatPin,
  type ComposerSeed,
  type HostCommand,
  type HostToClientMessage,
  type InteractionResponse,
  type PromptImage,
  type PromptMode,
  type SessionActivity,
  type SessionSummary,
  type SessionView,
  type SharedComposerCommand,
  type SharedComposerDraft,
  type SharedComposerState,
  type ThinkingLevel,
} from '@morse/protocol';
import {
  asSessionSummaries,
  createMorseClient,
  type EditorSelectionPayload,
  type MorseActions,
  type MorseClient,
} from '@morse/ui-runtime';
import { BotState } from './bot-state';
import { MORSE_TRANSPORT } from './transport.token';

/**
 * What this bundle calls itself in the handshake. The version a *host* reports
 * back (`view.frontend`) comes from `webview.manifest.json`, which is generated
 * from this package's manifest at build time — that is the authoritative one, and
 * the About dialog renders it. This literal only exists because the client has no
 * manifest to read at runtime, and `host/frontend-identity.spec.ts` fails when it
 * drifts from `package.json`.
 */
export const FRONTEND_IDENTITY = { name: '@morse/ui-angular', version: '0.34.0' };
const SLOW_CONNECTION_MS = 6_000;

/**
 * The only place Angular meets the wire protocol: it binds `SessionView` to
 * signals and forwards UI events as client actions.
 */
@Injectable({ providedIn: 'root' })
export class MorseService {
  private readonly transport = inject(MORSE_TRANSPORT);
  private readonly destroyRef = inject(DestroyRef);
  private readonly view = signal<SessionView>(createInitialView());
  private readonly client: MorseClient;
  private readonly actions: MorseActions;
  private slowConnectionTimer: ReturnType<typeof setTimeout> | undefined;

  readonly connection = computed(() => this.view().connection);
  readonly connectionDetail = computed(() => this.view().connectionDetail);
  /** Who this connection authenticated as (null on single-user hosts). */
  readonly user = computed(() => this.view().user);
  /** True when the host owns the queue and relays drafts (`composer/*` messages). */
  readonly sharedComposer = computed(() => this.view().capabilities?.sharedComposer === true);
  /** Listeners for a session's shared queue state, applied by `ComposerSync`. */
  private readonly composerStateListeners = new Set<(state: SharedComposerState) => void>();
  /** Listeners for the text another device is typing. */
  private readonly composerDraftListeners = new Set<(draft: SharedComposerDraft) => void>();
  /** Listeners for read marks another device of the same user just saved. */
  private readonly unreadStateListeners = new Set<(state: { version: number; data: unknown }) => void>();
  /** Draft tabs' persisted compositions, by draft tab (view-backed, so the handshake carries them). */
  readonly draftCards = computed(() => this.view().draftCards);
  /** The wire version the host and this bundle agreed on. */
  readonly protocolVersion = computed(() => this.view().protocolVersion);
  /**
   * Which frontend bundle this is, as the host read it from
   * `webview.manifest.json` — the only place that knows the real version.
   */
  readonly frontend = computed(() => this.view().frontend);
  /**
   * The build that is talking. The host's manifest is the authority, and a host
   * with no manifest to read (a bare dev directory) still gets an answer from the
   * constant compiled into this bundle — a version the UI can print either way.
   */
  readonly version = computed(() => this.frontend()?.version ?? FRONTEND_IDENTITY.version);
  /** True only once a connect attempt has been pending long enough to matter. */
  readonly slowConnection = signal(false);
  readonly capabilities = computed(() => this.view().capabilities);
  readonly state = computed(() => this.view().state);
  readonly items = computed(() => this.view().items);
  readonly projects = computed(() => this.view().projects);
  /**
   * Which host instance this view is talking to. A restart or a reconnect bumps
   * it, which is how the terminal knows to re-attach to the new host's PTYs.
   */
  readonly hostEpoch = computed(() => this.view().hostEpoch);
  readonly sessions = computed(() => this.view().sessions);
  /**
   * The catalog row of the session in front, when the list has it. A freshly
   * spawned subagent can be missing until the next `session/list` — the shell
   * re-asks when it opens one, so the flag below settles a beat later.
   */
  readonly activeSessionSummary = computed(() => {
    const id = this.state().sessionId;
    return id === undefined ? undefined : this.sessions().find((session) => session.id === id);
  });
  /**
   * The session in front was spawned as a subagent: it is watched read-only —
   * no composer, no draft. A fork child never sets this, so a branched
   * conversation stays a normal session.
   */
  readonly activeIsSubagent = computed(() => this.activeSessionSummary()?.subagent === true);
  /** The session the one in front was spawned from (subagent) or forked from. */
  readonly parentOfActive = computed(() => {
    const parentId = this.activeSessionSummary()?.parentId;
    return parentId === undefined
      ? undefined
      : this.sessions().find((session) => session.id === parentId);
  });
  /** Whether `session/list` has arrived at least once; see `SessionView.sessionsLoaded`. */
  readonly sessionsLoaded = computed(() => this.view().sessionsLoaded);
  /** Per-project flag that the host holds sessions past the first page. */
  readonly sessionHasMore = computed(() => this.view().sessionHasMore);
  /** Every live agent session (not only the selected one). */
  readonly activity = computed(() => this.view().activity);
  /** The same activity keyed by session id, for the navigator's running marks. */
  readonly sessionActivity = computed(() => {
    const byKey = new Map<string, SessionActivity>();
    for (const entry of this.view().activity) {
      byKey.set(entry.sessionKey, entry);
    }
    return byKey;
  });
  readonly pendingInteraction = computed(() => this.view().pendingInteraction);
  readonly lastNotice = computed(() => this.view().lastNotice);
  readonly lastError = computed(() => this.view().lastError);
  readonly agentReady = computed(() => this.view().state.agentReady);
  readonly agentStarting = computed(() => this.view().state.agentStarting);
  readonly agentError = computed(() => this.view().state.agentError);
  /** What `agentError` means and what to do about it (see `AgentFailure`). */
  readonly agentFailure = computed(() => this.view().state.agentFailure);
  readonly running = computed(() => this.view().state.streaming || this.view().state.busy);
  /**
   * The viewing project's directory and name. Equal by value, not identity: the
   * host rebuilds this object on every `session/state` emit (`toSessionViewState`),
   * which happens on every `agent/state` during a run. Returning it straight
   * through made every effect that read it re-run on each emit — the git panel
   * re-reading its repository list plus a history/status round trip per
   * repository on every token, which on a crowded project is what timed out and
   * reported that the host could not read its history.
   */
  readonly workspace = computed(() => this.view().state.workspace, {
    equal: (a, b) => a.cwd === b.cwd && a.name === b.name,
  });
  /** Installed engines, for the draft's engine picker; empty on older hosts. */
  readonly engines = computed(() => this.view().capabilities?.engines ?? []);
  /**
   * How to install each engine this host knows, in the host's own words. Used
   * only by the setup screen a host that resolved no engine shows; a host that
   * predates engine selection leaves it out.
   */
  readonly engineSetup = computed(() => this.view().capabilities?.engineSetup ?? []);
  /** True only for the intentional no-session draft. */
  readonly draft = computed(() => this.view().state.draft === true);
  /** The engine the draft chose; absent means the host's configured default. */
  readonly engine = computed(() => this.view().state.engine);
  readonly model = computed(() => this.view().state.model);
  readonly thinkingLevel = computed(() => this.view().state.thinkingLevel);
  readonly availableModels = computed(() => this.view().state.availableModels);
  readonly availableThinkingLevels = computed(() => this.view().state.availableThinkingLevels);
  readonly mode = computed(() => this.view().state.mode);
  readonly availableModes = computed(() => this.view().state.availableModes ?? []);
  /** True while a newly chosen engine's draft catalogs are being read. */
  readonly loadingEngine = computed(() => this.view().state.loadingEngine === true);
  /** True while the host re-reads the picked model's thinking levels. */
  readonly loadingThinkingLevels = computed(() => this.view().state.loadingThinkingLevels === true);
  /** Commands pi exposes (`get_commands`); the frontend merges its own built-ins. */
  readonly availableCommands = computed(() => this.view().state.availableCommands);
  readonly usage = computed(() => this.view().state.usage);
  /** True when older transcript entries can still be loaded. */
  readonly hasOlderHistory = computed(() => this.view().state.hasOlderHistory === true);
  /** True while the host is fetching the previous history page. */
  readonly loadingOlderHistory = computed(() => this.view().state.loadingOlderHistory === true);
  /**
   * Bot mode's state: the roster, the conversation in front, per-conversation
   * transcripts and the round the host is routing. Fed by the `bot/*` host
   * messages below, driven by the bot methods at the end of this class; the
   * bot components read it as signals.
   */
  readonly bot = new BotState();
  /**
   * Bot mode's two creation dialogs, opened from the roster's buttons. Frontend
   * state because the sidebar owns the click and the dialogs (Task 9) mount at
   * the shell level — a plain pair of signals is all the two need to agree on.
   */
  readonly ui = {
    wizardOpen: signal(false),
    groupOpen: signal(false),
    /** The group the dialog is editing, or `null` for a new group. */
    groupTarget: signal<string | null>(null),
    /**
     * The bot the wizard is editing, or `null` for a new one. A name rather than
     * a config: the wizard reads the record the host answers with, so opening the
     * form twice always shows what the host has now.
     */
    wizardTarget: signal<string | null>(null),
  };

  constructor() {
    this.client = createMorseClient({ transport: this.transport, frontend: FRONTEND_IDENTITY });
    this.actions = this.client.actions;
    const initial = this.client.getView();
    this.view.set(initial);
    // The transport publishes its first status before anyone subscribes, so the
    // initial view must be fed to the tracker too.
    this.trackSlowConnection(initial.connection);
    this.client.subscribe((view) => {
      this.view.set(view);
      this.trackSlowConnection(view.connection);
    });
    // Bot mode is not part of `SessionView` — the shared reducer has no case for
    // it, on purpose: bot state belongs to this frontend, so the four messages
    // are taken off the transport here and folded into `BotState`.
    const unsubscribeBot = this.transport.onMessage((message) => {
      this.onBotMessage(message);
      this.onComposerMessage(message);
      this.onUnreadMessage(message);
    });
    this.destroyRef.onDestroy(() => {
      this.clearSlowConnectionTimer();
      unsubscribeBot();
      this.client.dispose();
    });
  }

  /**
   * The `bot/*` half of the host-message switch: roster, transcript, routing, the
   * counters a turn reported, and the model probe's answer. Every other host
   * message is the client's.
   */
  private onBotMessage(message: HostToClientMessage): void {
    switch (message.type) {
      case 'bot/roster':
        this.bot.onRoster(message.payload);
        return;
      case 'bot/transcript':
        this.bot.onTranscript(message.payload);
        return;
      case 'bot/routing':
        this.bot.onRouting(message.payload);
        return;
      case 'bot/usage':
        this.bot.onUsage(message.payload);
        return;
      case 'bot/models':
        this.bot.onModels(message.payload);
        return;
      case 'bot/config':
        this.bot.onConfig(message.payload);
        return;
      default:
        return;
    }
  }

  /**
   * The `composer/*` side channel: the host's queue state and the text another
   * device is typing. Outside `SessionView` on purpose — it is shell state shared
   * between clients, not conversation state.
   */
  private onComposerMessage(message: HostToClientMessage): void {
    if (message.type === 'composer/state') {
      for (const listener of [...this.composerStateListeners]) {
        listener(message.payload);
      }
    } else if (message.type === 'composer/draft') {
      for (const listener of [...this.composerDraftListeners]) {
        listener(message.payload);
      }
    }
  }

  private onUnreadMessage(message: HostToClientMessage): void {
    if (message.type !== 'unread/state') return;
    const payload = message.payload as { version?: unknown; data?: unknown };
    if (typeof payload?.version !== 'number') return;
    for (const listener of [...this.unreadStateListeners]) {
      listener({ version: payload.version, data: payload.data });
    }
  }

  /**
   * A silent hang (host accepts the socket but never answers the handshake) must
   * not look like a healthy idle UI. Reported only after a real delay, so a
   * normal fast handshake never flashes a warning.
   */
  private trackSlowConnection(connection: SessionView['connection']): void {
    if (connection !== 'connecting') {
      this.clearSlowConnectionTimer();
      this.slowConnection.set(false);
      return;
    }
    if (this.slowConnectionTimer === undefined) {
      this.slowConnectionTimer = setTimeout(() => {
        this.slowConnection.set(true);
      }, SLOW_CONNECTION_MS);
    }
  }

  private clearSlowConnectionTimer(): void {
    if (this.slowConnectionTimer !== undefined) {
      clearTimeout(this.slowConnectionTimer);
      this.slowConnectionTimer = undefined;
    }
  }

  prompt(
    text: string,
    mode: PromptMode = 'new',
    images?: PromptImage[],
    pins?: ChatPin[],
    sessionKey?: string,
  ): void {
    this.actions.prompt(text, mode, images, pins, sessionKey);
  }

  /**
   * Replaces a past user message: an in-place rewrite on an engine that has its
   * own edit, a fork before that message on one that does not.
   */
  editMessage(itemId: string, text: string): void {
    this.actions.editMessage(itemId, text);
  }

  /**
   * Branches a new session before a past user message. Nothing is sent; the
   * host hands the forked prompt back to the composer (`onComposerSeed`).
   */
  forkMessage(itemId: string): void {
    this.actions.forkMessage(itemId);
  }

  /**
   * Branches a new session after a finished answer, keeping that answer. Nothing
   * is sent: the answer stays as the branch's tail until the user prompts again.
   */
  branchMessage(itemId: string): void {
    this.actions.branchMessage(itemId);
  }

  /**
   * A prompt a fork handed back: the composer drops it into the editor so the
   * user continues the new branch, optionally editing it first.
   */
  onComposerSeed(listener: (seed: ComposerSeed) => void): () => void {
    return this.client.onComposerSeed(listener);
  }

  /** One session's host-owned queue and pause state. */
  onComposerState(listener: (state: SharedComposerState) => void): () => void {
    this.composerStateListeners.add(listener);
    return () => {
      this.composerStateListeners.delete(listener);
    };
  }

  /** The words another device is typing in a session's composer. */
  onComposerDraft(listener: (draft: SharedComposerDraft) => void): () => void {
    this.composerDraftListeners.add(listener);
    return () => {
      this.composerDraftListeners.delete(listener);
    };
  }

  /** Relays this page's composer text for a session to the other devices. */
  composerDraft(draft: SharedComposerDraft): void {
    this.actions.composerDraft(draft);
  }

  /** One queue request; the host answers with a `composer/state` broadcast. */
  composerQueue(command: SharedComposerCommand): void {
    this.actions.composerQueue(command);
  }

  /** Read marks another device of the same user just saved (`unread/state`). */
  onUnreadState(listener: (state: { version: number; data: unknown }) => void): () => void {
    this.unreadStateListeners.add(listener);
    return () => {
      this.unreadStateListeners.delete(listener);
    };
  }

  /**
   * Selections the host pinned (the title-bar attach command). The composer
   * turns them into attachment chips in the composer strip.
   */
  onContextSelection(listener: (pin: EditorSelectionPayload) => void): () => void {
    return this.client.onContextSelection(listener);
  }

  /**
   * Live selection previews, streamed while the user draws a selection. The
   * composer shows one unlocked chip that updates in real time until clicked.
   */
  onContextSelectionLive(listener: (preview: EditorSelectionPayload) => void): () => void {
    return this.client.onContextSelectionLive(listener);
  }

  /** Re-sends the handshake (used by a "retry connection" affordance). */
  ready(): void {
    this.actions.ready();
  }

  abort(): void {
    this.actions.abort();
  }

  /** Stops a spawned session from the parent's panel. */
  stopSubagent(childSessionId: string, parentSessionId: string): void {
    this.actions.abortChild(childSessionId, parentSessionId);
  }

  newSession(cwd?: string): void {
    this.actions.newSession(cwd);
  }

  openProject(path: string): void {
    this.actions.openProject(path);
  }

  requestProjects(): void {
    this.actions.requestProjects();
  }

  activateSession(sessionId: string, cwd?: string): void {
    this.actions.activateSession(sessionId, cwd);
  }

  closeSession(sessionId: string): void {
    this.actions.closeSession(sessionId);
  }

  /**
   * Renames a session. The title is Morse's own — the engine keeps whatever name
   * it wrote — and it survives every later report.
   */
  renameSession(sessionId: string, title: string): void {
    this.actions.renameSession(sessionId, title);
  }

  /**
   * Deletes every session a project holds, through each engine's own storage,
   * while leaving the project directory on disk.
   */
  deleteProject(path: string): void {
    this.actions.deleteProject(path);
  }

  deleteSession(sessionId: string): void {
    this.actions.deleteSession(sessionId);
  }

  /**
   * Summarizes one conversation's context. `sessionKey` pins it to the session the
   * confirmation was asked over, so switching sessions while the dialog is up cannot
   * redirect a compaction to the wrong conversation. `schedule` hands it to the host
   * as "run this when the conversation settles" instead of cutting the run short.
   */
  compactSession(instructions?: string, sessionKey?: string, schedule?: boolean): void {
    this.actions.compactSession(instructions, sessionKey, schedule);
  }

  /** Asks the host for the previous page of history (scroll reached the top). */
  loadOlderHistory(): void {
    this.actions.loadOlderHistory();
  }

  loadSession(sessionId: string): void {
    this.actions.loadSession(sessionId);
  }

  /**
   * Re-reads the conversation in front from the agent's own storage. A watched
   * subagent is written by its parent's process, so its transcript ages in
   * place — the subagent bar's refresh asks the host for the latest.
   */
  refreshSession(): void {
    this.actions.refreshSession();
  }

  requestSessions(): void {
    this.actions.requestSessions();
  }

  /** Fetches more of one project's sessions, for the sidebar's "Load more". */
  requestSessionPage(cwd: string): void {
    this.actions.requestSessionPage(cwd);
  }

  /**
   * Searches every stored session through the host, for the command palette. The
   * catalog itself is only ever a page in this frontend, so the query goes to the
   * host and it answers with the matches (scoped to what this host may show).
   */
  async searchSessions(query: string, limit?: number): Promise<SessionSummary[]> {
    const answer = await this.requestHostCommand('searchSessions', {
      query,
      ...(limit === undefined ? {} : { limit }),
    });
    return asSessionSummaries(answer) ?? [];
  }

  /** Re-reads the prompt templates and other commands the palette lists. */
  refreshCommands(): void {
    this.actions.refreshCommands();
  }

  /** Re-reads the model catalog, so a model added to `models.json` shows up. */
  refreshModels(): void {
    this.actions.refreshModels();
  }

  /** Re-reads the mode catalog, so an agent added to the engine's config shows up. */
  refreshModes(): void {
    this.actions.refreshModes();
  }

  /** Picks the engine a new session starts in (only meaningful on a draft). */
  setEngine(kind: string, draftKey?: string): void {
    this.actions.setEngine(kind, draftKey);
  }

  /** Picks the named way of working for the draft or the running session. */
  setMode(mode: string, draftKey?: string): void {
    this.actions.setMode(mode, draftKey);
  }

  setModel(provider: string, id: string, draftKey?: string): void {
    this.actions.setModel(provider, id, draftKey);
  }

  setThinkingLevel(level: ThinkingLevel, draftKey?: string): void {
    this.actions.setThinkingLevel(level, draftKey);
  }

  /** Forgets a draft tab's persisted composition when its tab closes. */
  clearDraftCard(draftKey: string): void {
    this.actions.clearDraftCard(draftKey);
  }

  respond(response: InteractionResponse): void {
    this.actions.respond(response);
  }

  hostCommand(command: HostCommand, args?: Record<string, unknown>): void {
    void this.actions.hostCommand(command, args);
  }

  /**
   * Runs a host command and waits for its value. Resolves `undefined` when the
   * host does not answer, so a caller can fall back instead of hanging. A slow
   * command (a network pull/push) passes its own `timeoutMs`.
   */
  requestHostCommand(
    command: HostCommand,
    args?: Record<string, unknown>,
    timeoutMs?: number,
  ): Promise<unknown> {
    return this.actions.hostCommand(command, args, timeoutMs);
  }

  /**
   * The bottom panel's terminal: a shell the host runs on its own machine,
   * streamed back. Only offered where `capabilities.terminal` is set — the
   * browser host; VS Code keeps its own integrated terminal.
   */
  openTerminal(terminalId: string, options?: { cwd?: string; cols?: number; rows?: number }): void {
    this.actions.openTerminal(terminalId, options);
  }

  sendTerminal(terminalId: string, data: string): void {
    this.actions.sendTerminal(terminalId, data);
  }

  resizeTerminal(terminalId: string, cols: number, rows: number): void {
    this.actions.resizeTerminal(terminalId, cols, rows);
  }

  closeTerminal(terminalId: string): void {
    this.actions.closeTerminal(terminalId);
  }

  /** Streams a terminal's output; the caller keeps it in its own buffer. */
  onTerminalOutput(listener: (event: { terminalId: string; data: string }) => void): () => void {
    return this.client.onTerminalOutput(listener);
  }

  /** A terminal's shell ended (or never started). */
  onTerminalExit(
    listener: (event: { terminalId: string; code?: number; error?: string }) => void,
  ): () => void {
    return this.client.onTerminalExit(listener);
  }

  /**
   * A watched `mcp.json` changed on disk (`cwd` is `''` for the user-level
   * file). The MCP store re-reads instead of waiting out its cache.
   */
  onMcpChanged(listener: (event: { cwd: string }) => void): () => void {
    return this.client.onMcpChanged(listener);
  }

  /**
   * An engine's provider files changed in another window or this one. Every
   * consumer re-reads the provider list and model catalog without a reload.
   */
  onProvidersChanged(listener: (event: { engine: string }) => void): () => void {
    return this.client.onProvidersChanged(listener);
  }

  /*
   * Bot mode's frames. The shared client's actions encode the code-mode ones;
   * bot mode's state lives in this frontend (`BotState`), so its frames are
   * composed here and handed to the same transport the client's actions use.
   */

  /** Re-reads the roster: every bot and every conversation this host knows. */
  listBots(): void {
    this.transport.send({ type: 'bot/list', payload: {} });
  }

  /**
   * Creates one isolated bot from the wizard's answers. The host answers with a
   * fresh `bot/roster` and no per-request echo, so the wizard watches the roster
   * diff; the `requestId` still travels for the host's own correlation.
   */
  createBot(input: BotCreateInput & { requestId: string }): void {
    this.transport.send({ type: 'bot/create', payload: input });
  }

  /**
   * Lists the models an engine offers with the wizard's credentials, before any
   * bot exists. The answer arrives as `bot/models` under the same `requestId`.
   * The credentials travel with the probe: the host writes them into its
   * throwaway root before asking the engine, because the engine can only list
   * the models those keys unlock.
   */
  probeModels(
    kind: string,
    envVars: string[],
    credentials: { provider: string; apiKey: string }[],
    requestId: string,
    env?: Record<string, string>,
    useGlobalConfig?: boolean,
  ): void {
    this.transport.send({
      type: 'bot/probeModels',
      payload: {
        kind,
        envVars,
        ...(env === undefined ? {} : { env }),
        credentials,
        requestId,
        ...(useGlobalConfig === true ? { useGlobalConfig: true } : {}),
      },
    });
  }

  /**
   * Asks an OpenAI-compatible endpoint what models it serves, for the wizard's
   * custom-provider path. The answer arrives as `bot/models` (kind
   * `'discover'`) under the same `requestId`.
   */
  discoverModels(
    baseUrl: string,
    credential: BotProviderCredentialInput,
    requestId: string,
  ): void {
    this.transport.send({
      type: 'bot/discoverModels',
      payload: { baseUrl, credential, requestId },
    });
  }

  /**
   * Reads one bot's own record, for Edit bot to show back. The answer arrives as
   * `bot/config`; credentials stay in the engine's store and are never sent.
   */
  inspectBot(name: string): void {
    this.transport.send({ type: 'bot/inspect', payload: { name } });
  }

  /**
   * Saves an edit to one bot. The host answers with a fresh `bot/roster`, like a
   * create, and refuses while that bot is answering.
   */
  updateBot(input: BotUpdateInput): void {
    this.transport.send({ type: 'bot/update', payload: input });
  }

  /** Deletes a bot, its DM and its group memberships; a group dies only with its last member. */
  deleteBot(name: string): void {
    this.transport.send({ type: 'bot/delete', payload: { name } });
  }

  /** Creates a group conversation from the New group dialog's answers. */
  createGroup(input: BotGroupCreateInput): void {
    this.transport.send({ type: 'bot/groupCreate', payload: input });
  }

  /** Saves an edit to a group; membership changes invalidate removed members' sessions. */
  updateGroup(input: BotGroupUpdateInput): void {
    this.transport.send({ type: 'bot/groupUpdate', payload: input });
  }

  /** Deletes a group, its transcript and its members' sessions for it. */
  deleteGroup(id: string): void {
    this.transport.send({ type: 'bot/groupDelete', payload: { id } });
  }

  /**
   * Deletes a private thread, its transcript, its asks and its members' sessions
   * for it. The next ask between the two bots opens a fresh one.
   */
  deleteThread(id: string): void {
    this.transport.send({ type: 'bot/threadDelete', payload: { id } });
  }

  /**
   * Switches the bot workspace to one conversation and asks for its transcript.
   * The host answers with `bot/transcript` (`replace: true`), so the lines held
   * for that conversation are reconciled rather than trusted.
   */
  openBotConversation(id: string): void {
    this.bot.open(id);
    this.transport.send({ type: 'bot/open', payload: { conversationId: id } });
  }

  /**
   * One page further back in a conversation, for the chat's scroll-to-top.
   * `before` is the oldest entry the client holds; the answer arrives as a
   * `bot/transcript` with `prepend`.
   */
  loadOlderBotHistory(conversationId: string, before?: string): void {
    this.transport.send({
      type: 'bot/history',
      payload: { conversationId, ...(before === undefined ? {} : { before }) },
    });
  }

  /**
   * Sends the reader's line and starts a routing round. The host transcript is
   * the single source: the host records the line when it accepts the send, so
   * there is no local echo to reconcile and nothing to retire — and a refused
   * send leaves no phantom line behind. Nothing is sent with no conversation
   * open.
   */
  sendBotMessage(
    text: string,
    images?: readonly PromptImage[],
    files?: readonly BotFileInput[],
    roomId?: string,
  ): void {
    // A tabbed chat names its own room; a bare caller keeps the active one.
    const conversationId = roomId ?? this.bot.activeId();
    if (conversationId === null) {
      return;
    }
    this.transport.send({
      type: 'bot/send',
      payload: {
        conversationId,
        text,
        ...(images === undefined || images.length === 0 ? {} : { images: [...images] }),
        ...(files === undefined || files.length === 0 ? {} : { files: [...files] }),
      },
    });
  }

  /**
   * Stops the round in flight in one conversation and drops its queued relays.
   * Defaults to the conversation in front; a row's menu names its own. With a
   * username only that bot's work in the conversation stops, so the room's other
   * bots and its work in other rooms keep running.
   */
  stopBotRound(conversationId: string | null = this.bot.activeId(), username?: string): void {
    if (conversationId !== null) {
      this.transport.send({
        type: 'bot/stop',
        payload: { conversationId, ...(username === undefined ? {} : { username }) },
      });
    }
  }

  /**
   * Starts a fresh engine session for every member, keeping the conversation's
   * history. Defaults to the conversation in front; a row's menu names its own.
   */
  newBotDiscussion(conversationId: string | null = this.bot.activeId()): void {
    if (conversationId !== null) {
      this.transport.send({ type: 'bot/newDiscussion', payload: { conversationId } });
    }
  }

  /**
   * Empties one conversation for good: the host deletes its transcript file and
   * every member's engine session, then answers with an empty `bot/transcript`
   * (`replace: true`) and a cleared `bot/usage`.
   */
  clearBotMessages(conversationId: string | null = this.bot.activeId()): void {
    if (conversationId !== null) {
      this.transport.send({ type: 'bot/clear', payload: { conversationId } });
    }
  }

  /**
   * Asks every member's engine to summarise what it holds, so the next turn
   * carries less context. The transcript is untouched; the host narrates the
   * outcome in it.
   */
  compactBotConversation(conversationId: string | null = this.bot.activeId()): void {
    if (conversationId !== null) {
      this.transport.send({ type: 'bot/compact', payload: { conversationId } });
    }
  }
}
