import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  type AgentEventListener,
  type AgentDiagnostic,
  type AgentEvent,
  type AgentGateway,
  type AgentGatewayFactory,
  type AgentHistoryEntry,
  type AgentHistoryPage,
  type AgentInteractionRequest,
  type AgentMode,
  type AgentSessionState,
  type AgentUserMessage,
  type ModelRef,
  type PromptDisposition,
  type SessionEngine,
} from '@morse/agent';
import {
  AgentUnavailableError,
  ChatService,
  SessionRegistry,
  silentLogger,
  type BotControllerPort,
} from '@morse/system';
import {
  PROTOCOL_VERSION,
  type HostToClientMessage,
  type SessionSummary,
  type SessionViewState,
  type TranscriptItem,
} from '@morse/protocol';
import { HostSessionController, type HostSessionServices } from './session-controller.js';
import { DraftCardStore } from './draft-cards.js';
import { ComposerHub } from './composer-hub.js';
import { InteractionHub } from './interaction-hub.js';
import { bindTranscriptsToRegistry, SessionTranscriptStore } from './transcript-store.js';
import type { SessionCatalog } from '../session/ports.js';
import type { TerminalBackend, TerminalSink } from './terminal.js';
import type { HostScopeOptions } from './session-controller.js';

/**
 * The bug these tests lock down: a reload (webview reload, browser refresh)
 * built a fresh `HostSessionController` that never reattached the session the
 * host was already showing, so the panel came back blank until the reader
 * picked the session by hand. And because a failed command leaked onto the
 * wire `error` channel, the frontend blamed the handshake — its "Offline"
 * banner offered Reload, whose reload is exactly what blanked the panel.
 */

const WORKSPACE = { cwd: '/tmp/morse-fake', name: 'morse-fake' };

const CAPABILITIES = {
  hostKind: 'server',
  scope: 'global',
  editorContext: false,
  nativeDialogs: false,
  insertIntoEditor: false,
  revealFile: false,
} as const;

/** A compaction the test holds in its hands: resolve/reject at will. */
interface CompactHold {
  finish(): void;
  fail(error: Error): void;
}

/** A hand-driven gateway: no pi process, no prompt ever reaches a model. */
function fakeGateway(
  options: {
    compactError?: Error;
    sessionId?: string;
    /** When set, `compact()` parks on a promise this hold can settle later. */
    hold?: CompactHold;
    /** What `history()` reports for a cold resume, oldest first. */
    historyEntries?: AgentHistoryEntry[];
    /** A `history()` the test controls, so a refresh can see new entries. */
    historyFn?: () => AgentHistoryEntry[];
    /** A paging `history()` the test drives, so the cursor each read sends is visible. */
    historyPage?: (before?: string) => AgentHistoryPage;
    /** Counts transcript re-reads; omitted means the adapter has no cache to drop. */
    refreshHistory?: () => Promise<void>;
    /** What `userMessages()` offers for the edit point lookup. */
    userMessages?: AgentUserMessage[];
    /** A committed rewrite: the text of the message it dropped, id unchanged. */
    rewrite?: { text: string };
    /** A committed fork: the prompt it re-opened and the new session id. */
    fork?: { text: string; sessionId: string };
    /** A committed clone: the new session id. */
    clone?: { sessionId: string };
    /** Whether the agent reports a run in flight. */
    streaming?: boolean;
    /** Counts palette-driven command re-reads; omitted means the adapter can't. */
    refreshCommands?: () => Promise<void>;
    /** Counts model-catalog re-reads; omitted means the adapter can't. */
    refreshModels?: () => Promise<void>;
    /** Counts mode-catalog re-reads; omitted means the adapter can't. */
    refreshModes?: () => Promise<void>;
    /** Counts config re-reads after a reload; omitted means the adapter can't. */
    refreshConfig?: () => Promise<void>;
    /** The mode a live session reports. */
    mode?: string;
    /** The modes a live session offers. */
    availableModes?: AgentMode[];
    /** Records a live mode switch; omitted means the adapter can't switch. */
    onSetMode?: (mode: string) => void;
    /** Warnings the agent carries on its state (pi's refused prompt templates). */
    diagnostics?: AgentDiagnostic[];
    /** Records each compaction call's instructions and target session key. */
    onCompact?: (instructions: string | undefined, sessionKey: string | undefined) => void;
    /** The engine kind this gateway reports; pi unless a test says otherwise. */
    kind?: string;
  } = {},
): AgentGateway {
  let sessionId = options.sessionId;
  const state = {
    workspace: WORKSPACE,
    thinkingLevel: 'off' as const,
    availableModels: [],
    availableThinkingLevels: [],
    availableCommands: [],
    ...(options.mode === undefined ? {} : { mode: options.mode }),
    ...(options.availableModes === undefined ? {} : { availableModes: options.availableModes }),
    ...(options.diagnostics ? { diagnostics: options.diagnostics } : {}),
    streaming: options.streaming ?? false,
  };
  const listeners = new Set<AgentEventListener>();
  const snapshot = (): AgentSessionState => ({
    ...state,
    ...(sessionId === undefined ? {} : { sessionId }),
  });
  const announce = (): void => {
    const event: AgentEvent = { type: 'agent/state', at: Date.now(), state: snapshot() };
    for (const listener of [...listeners]) {
      listener(event);
    }
  };
  return {
    kind: options.kind ?? 'pi',
    subscribe(listener: AgentEventListener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    state: () => Promise.resolve(snapshot()),
    history: (request) =>
      Promise.resolve(
        options.historyPage
          ? options.historyPage(request?.before)
          : {
              entries: options.historyFn ? options.historyFn() : (options.historyEntries ?? []),
              hasOlder: false,
            },
      ),
    prompt: () => Promise.resolve<PromptDisposition>('started'),
    userMessages: () => Promise.resolve(options.userMessages ?? []),
    rewrite: () =>
      Promise.resolve(
        options.rewrite
          ? { text: options.rewrite.text, cancelled: false }
          : { text: '', cancelled: true },
      ),
    clone: () => {
      if (options.clone) {
        sessionId = options.clone.sessionId;
        return Promise.resolve({ cancelled: false });
      }
      return Promise.resolve({ cancelled: true });
    },
    fork: () => {
      if (options.fork) {
        sessionId = options.fork.sessionId;
        return Promise.resolve({ text: options.fork.text, cancelled: false });
      }
      return Promise.resolve({ text: '', cancelled: true });
    },
    abort: () => Promise.resolve(),
    setModel: () => Promise.reject(new Error('no agent under test here')),
    setThinkingLevel: () => Promise.resolve(),
    compact: (instructions, sessionKey) => {
      options.onCompact?.(instructions, sessionKey);
      return options.hold
        ? new Promise<void>((resolve, reject) => {
            let hold = options.hold!;
            hold.finish = resolve;
            hold.fail = reject;
          })
        : Promise.reject(options.compactError ?? new Error('compact failed'));
    },
    respondToInteraction: () => Promise.resolve(),
    ...(options.onSetMode
      ? {
          setMode: (mode: string) => {
            options.onSetMode!(mode);
            state.mode = mode;
            announce();
            return Promise.resolve();
          },
        }
      : {}),
    ...(options.refreshCommands ? { refreshCommands: options.refreshCommands } : {}),
    ...(options.refreshModels ? { refreshModels: options.refreshModels } : {}),
    ...(options.refreshModes ? { refreshModes: options.refreshModes } : {}),
    ...(options.refreshConfig ? { refreshConfig: options.refreshConfig } : {}),
    ...(options.refreshHistory ? { refreshHistory: options.refreshHistory } : {}),
    dispose: () => Promise.resolve(),
  };
}

interface FreshClient {
  controller: HostSessionController;
  messages: HostToClientMessage[];
}

interface Harness extends FreshClient {
  registry: SessionRegistry;
  chat: ChatService;
  transcripts: SessionTranscriptStore;
  /** Session ids a test deleted, in order. */
  removed: string[];
  /** Spawns over the whole harness: a warm reattach never adds one. */
  spawns(): number;
  /** The inputs the factory was asked to create sessions with. */
  created(): { workspace: typeof WORKSPACE; sessionId?: string; engine?: string; mode?: string }[];
  /** Session-less draft probes: how often the draft asked pi for its catalog. */
  probes(): number;
  /** The inputs the last session-less probe was asked with. */
  createdProbe(): {
    workspace: typeof WORKSPACE;
    engine?: string;
    model?: ModelRef;
    mode?: string;
  };
  /** Config reloads the factory performed, in order. */
  reloadInputs(): { engine?: string; cwd?: string }[];
  /** How often the factory reloaded its config. */
  reloads(): number;
  replaces(): TranscriptItem[][];
  lastState(): SessionViewState | undefined;
  /** A reconnecting client: same registry and transcripts, a fresh sink. */
  reload(): FreshClient;
}

function connect(
  registry: SessionRegistry,
  chat: ChatService,
  transcripts: SessionTranscriptStore,
  sink: HostToClientMessage[],
  scope?: HostScopeOptions,
  agentHint?: string,
  pinnedSessionId?: string,
  composer?: HostSessionServices['composer'],
  interactions?: InteractionHub,
  draftCards?: HostSessionServices['draftCards'],
): HostSessionController {
  return new HostSessionController({
    services: {
      registry,
      chat,
      ...(composer ? { composer } : {}),
      ...(interactions ? { interactions } : {}),
      ...(draftCards ? { draftCards } : {}),
    },
    capabilities: CAPABILITIES,
    emit: (message) => sink.push(message),
    logger: silentLogger,
    transcripts,
    // Both shipping hosts pass this: a load must not create a session.
    autoOpen: false,
    ...(scope ? { scope } : {}),
    // Both shipping hosts pass this too: the one line a user can act on.
    ...(agentHint ? { agentHint } : {}),
    // A VS Code editor tab shows exactly one session and addresses it.
    ...(pinnedSessionId ? { pinnedSessionId } : {}),
  });
}

function harness(
  options: {
    compactError?: Error;
    hold?: CompactHold;
    userMessages?: AgentUserMessage[];
    /** A committed rewrite: the text of the message it dropped, id unchanged. */
    rewrite?: { text: string };
    fork?: { text: string; sessionId: string };
    /** A committed clone: the new session id. */
    clone?: { sessionId: string };
    /** Whether the agent reports a run in flight. */
    streaming?: boolean;
    /** The factory refuses instead of returning a gateway: "pi is not installed". */
    spawnError?: Error;
    /** The draft probe refuses too: the same missing pi, seen before any prompt. */
    probeError?: Error;
    /** A successful session-less probe whose catalog depends on the requested model/engine/mode. */
    probeState?: (
      model?: ModelRef,
      engine?: string,
      mode?: string,
    ) => AgentSessionState | undefined;
    /** Engines the registry reports, so `engine/set` can validate a kind. */
    engines?: readonly SessionEngine[];
    /** The kind of engine the gateway reports; pi unless a test says otherwise. */
    kind?: string;
    /**
     * Parks the open until a test says so, to look at the switch gap: a tab in
     * front whose session state has not arrived yet.
     */
    openGate?: () => Promise<void>;
    /** The mode a live gateway reports. */
    mode?: string;
    /** The modes a live gateway offers. */
    availableModes?: AgentMode[];
    /** Records a live mode switch. */
    onSetMode?: (mode: string) => void;
    /**
     * Parks a draft probe until a test says so, to look at the panel mid-probe.
     * `call` is 1-based, so a test can let the load-time probe through and park
     * the model pick's one.
     */
    probeGate?: (call: number) => Promise<void>;
    agentHint?: string;
    refreshCommands?: () => Promise<void>;
    /** Counts model-catalog re-reads; omitted means the adapter can't. */
    refreshModels?: () => Promise<void>;
    /** Persisted sessions the catalog reports, so a test can seed a real title. */
    catalogSessions?: SessionSummary[];
    /** Index rows the catalog can name directly, beyond the published pages. */
    catalogRead?: (id: string) => Promise<SessionSummary | undefined>;
    /** Session ids the factory refuses, as the engine router does for a stale id. */
    unknownSessionIds?: string[];
    /** Warnings the agent carries on its state (pi's refused prompt templates). */
    diagnostics?: AgentDiagnostic[];
    /** Records each compaction call's instructions and target session key. */
    onCompact?: (instructions: string | undefined, sessionKey: string | undefined) => void;
    /** Counts transcript re-reads; omitted means the adapter has no cache to drop. */
    refreshHistory?: () => Promise<void>;
    /** A `history()` the test controls, so a refresh can see new entries. */
    historyFn?: () => AgentHistoryEntry[];
    /** A paging `history()` the test drives, so the cursor each read sends is visible. */
    historyPage?: (before?: string) => AgentHistoryPage;
    /** The engine can re-read its own config, as OpenCode's can. */
    reloadConfig?: boolean;
    /** Makes that reload reject, as a failed engine reload does. */
    reloadConfigError?: Error;
    /** Counts config re-reads on warm sessions after a reload. */
    refreshConfig?: () => Promise<void>;
    /** Shared queue the compaction gate must talk to, when the host has one. */
    composer?: HostSessionServices['composer'];
    /** Draft composition store the host persists picks into, when it has one. */
    draftCards?: HostSessionServices['draftCards'];
    /** The host's view scope; the workspace under test unless a test says otherwise. */
    scope?: HostScopeOptions;
  } = {},
): Harness {
  const messages: HostToClientMessage[] = [];
  const gateway = fakeGateway({
    compactError: options.compactError,
    sessionId: 'sess-1',
    ...(options.diagnostics ? { diagnostics: options.diagnostics } : {}),
    ...(options.onCompact ? { onCompact: options.onCompact } : {}),
    ...(options.hold ? { hold: options.hold } : {}),
    ...(options.historyEntries ? { historyEntries: options.historyEntries } : {}),
    ...(options.historyFn ? { historyFn: options.historyFn } : {}),
    ...(options.historyPage ? { historyPage: options.historyPage } : {}),
    ...(options.refreshHistory ? { refreshHistory: options.refreshHistory } : {}),
    ...(options.userMessages ? { userMessages: options.userMessages } : {}),
    ...(options.rewrite ? { rewrite: options.rewrite } : {}),
    ...(options.streaming === undefined ? {} : { streaming: options.streaming }),
    ...(options.fork ? { fork: options.fork } : {}),
    ...(options.clone ? { clone: options.clone } : {}),
    ...(options.refreshCommands ? { refreshCommands: options.refreshCommands } : {}),
    ...(options.refreshModels ? { refreshModels: options.refreshModels } : {}),
    ...(options.refreshConfig ? { refreshConfig: options.refreshConfig } : {}),
    ...(options.mode === undefined ? {} : { mode: options.mode }),
    ...(options.availableModes === undefined ? {} : { availableModes: options.availableModes }),
    ...(options.onSetMode === undefined ? {} : { onSetMode: options.onSetMode }),
    ...(options.kind === undefined ? {} : { kind: options.kind }),
  });
  const spawns = { count: 0 };
  const probes = { count: 0 };
  const probeInputs: {
    workspace: typeof WORKSPACE;
    engine?: string;
    model?: ModelRef;
    mode?: string;
  }[] = [];
  const reloads: { engine?: string; cwd?: string }[] = [];
  const created: {
    workspace: typeof WORKSPACE;
    sessionId?: string;
    engine?: string;
    mode?: string;
  }[] = [];
  const factory: AgentGatewayFactory = {
    // The engine a draft with no pick resolves its config from, as the router does.
    defaultEngineKind: options.kind ?? 'pi',
    create: (input) => {
      spawns.count += 1;
      created.push(input);
      if (input.sessionId !== undefined && options.unknownSessionIds?.includes(input.sessionId)) {
        // What the router reports for an id no index row and no engine holds.
        return Promise.reject(
          new AgentUnavailableError(`No session for ${input.sessionId} is in the index.`),
        );
      }
      const resolved = options.spawnError
        ? Promise.reject(options.spawnError)
        : Promise.resolve(gateway);
      return options.openGate === undefined ? resolved : options.openGate().then(() => resolved);
    },
    ...(options.probeState
      ? {
          probeDefaults: (input: {
            workspace: typeof WORKSPACE;
            engine?: string;
            model?: ModelRef;
            mode?: string;
          }) => {
            probes.count += 1;
            probeInputs.push(input);
            const state = options.probeState!(input.model, input.engine, input.mode);
            if (!state) {
              return Promise.reject(new Error('no probe state'));
            }
            const gateway = fakeGateway({ sessionId: 'probe-1' });
            const gate = options.probeGate?.(probes.count) ?? Promise.resolve();
            return gate.then(() => ({ ...gateway, state: () => Promise.resolve(state) }));
          },
        }
      : options.probeError
        ? {
            probeDefaults: () => {
              probes.count += 1;
              return Promise.reject(options.probeError);
            },
          }
        : {}),
    ...(options.reloadConfig
      ? {
          reloadConfig: (input: { engine?: string; cwd?: string }) => {
            reloads.push(input);
            if (options.reloadConfigError !== undefined) {
              return Promise.reject(options.reloadConfigError);
            }
            return Promise.resolve(true);
          },
        }
      : {}),
  };
  const removed: string[] = [];
  const registry = new SessionRegistry({
    factory,
    catalog: {
      list: () => Promise.resolve(options.catalogSessions ?? []),
      ...(options.catalogRead === undefined ? {} : { read: options.catalogRead }),
      remove: (id) => {
        removed.push(id);
        return Promise.resolve();
      },
    },
    defaultWorkspace: WORKSPACE,
    logger: silentLogger,
    ...(options.engines === undefined ? {} : { engines: options.engines }),
  });
  const chat = new ChatService({ agent: registry, logger: silentLogger });
  const transcripts = new SessionTranscriptStore();
  const scope: HostScopeOptions = options.scope ?? { kind: 'workspace', roots: [WORKSPACE.cwd] };
  const controller = connect(
    registry,
    chat,
    transcripts,
    messages,
    scope,
    options.agentHint,
    undefined,
    options.composer,
    undefined,
    options.draftCards,
  );
  return {
    messages,
    registry,
    chat,
    transcripts,
    controller,
    removed,
    spawns: () => spawns.count,
    created: () => created,
    probes: () => probes.count,
    createdProbe: () => probeInputs.at(-1) ?? { workspace: WORKSPACE },
    reloadInputs: () => reloads,
    reloads: () => reloads.length,
    replaces: () =>
      messages
        .filter(
          (message): message is Extract<HostToClientMessage, { type: 'transcript/replace' }> =>
            message.type === 'transcript/replace',
        )
        .map((message) => message.payload.items),
    lastState: () => lastStateOf(messages),
    reload() {
      const reloaded: HostToClientMessage[] = [];
      return {
        controller: connect(registry, chat, transcripts, reloaded, scope, options.agentHint),
        messages: reloaded,
      };
    },
  };
}

function lastStateOf(messages: HostToClientMessage[]): SessionViewState | undefined {
  // `host/ready` wraps its state; a `session/state` payload IS the state.
  const state = messages
    .filter((message) => message.type === 'host/ready' || message.type === 'session/state')
    .map((message) =>
      message.type === 'host/ready'
        ? (message.payload as { state?: SessionViewState }).state
        : message.payload,
    )
    .at(-1);
  return state;
}

/**
 * The data a `host/command` answer carried, so a test can assert what the
 * frontend received instead of digging through the message log itself.
 */
function resultOf(messages: HostToClientMessage[], requestId: string): unknown {
  const answer = messages.find(
    (message): message is Extract<HostToClientMessage, { type: 'host/command/result' }> =>
      message.type === 'host/command/result' && message.payload.requestId === requestId,
  );
  return answer?.payload.data;
}

function lastReplaceOf(messages: HostToClientMessage[]): TranscriptItem[] {
  const replace = messages
    .filter(
      (message): message is Extract<HostToClientMessage, { type: 'transcript/replace' }> =>
        message.type === 'transcript/replace',
    )
    .at(-1);
  return replace?.payload.items ?? [];
}

/** The conversation the "previous" connection showed: one user prompt. */
async function withOpenSession(h: Harness): Promise<void> {
  await h.controller.start();
  await h.controller.handleClientMessage({ type: 'chat/prompt', payload: { text: 'hello' } });
}

describe('HostSessionController shared drafts', () => {
  it('forgets the shared draft when the prompt it held is accepted', async () => {
    const clearDraft = vi.fn();
    const h = harness({
      composer: {
        clearDraft,
        subscribeCompacting: () => () => undefined,
        subscribe: () => () => undefined,
        snapshot: () => ({ states: [], drafts: [] }),
      } as unknown as HostSessionServices['composer'],
    });
    await withOpenSession(h);

    // A device that connects after this prompt must not open on the words it
    // sent: the host owns the relay, so the host drops them when it accepts.
    expect(clearDraft).toHaveBeenCalledWith('sess-1');
  });
});

/**
 * Two sessions a test can switch between (`sess-a` in front), with a
 * compaction the test can hold open. The shared `harness()` gateway always
 * reports `sess-1`, so a switch would resolve back to the same key — a
 * factory honoring the requested id is what makes a tab switch real here.
 */
async function twoSessionsOnHold(hold: CompactHold): Promise<{
  host: HostSessionController;
  messages: HostToClientMessage[];
}> {
  const messages: HostToClientMessage[] = [];
  const factory: AgentGatewayFactory = {
    create: (input) =>
      Promise.resolve(fakeGateway({ sessionId: input.sessionId ?? 'sess-a', hold })),
  };
  const registry = new SessionRegistry({
    factory,
    catalog: { list: () => Promise.resolve([]) },
    defaultWorkspace: WORKSPACE,
    logger: silentLogger,
  });
  const chat = new ChatService({ agent: registry, logger: silentLogger });
  const transcripts = new SessionTranscriptStore();
  const host = connect(registry, chat, transcripts, messages);
  await host.start();
  await host.handleClientMessage({
    type: 'session/activate',
    payload: { sessionId: 'sess-a', cwd: WORKSPACE.cwd },
  });
  return { host, messages };
}

describe('HostSessionController.start (reload reattach)', () => {
  it('reattaches the active session without spawning: a reload replays the conversation', async () => {
    const h = harness();
    await withOpenSession(h);
    expect(h.transcripts.items('sess-1')).toHaveLength(1);

    const reattach = h.reload();
    await reattach.controller.start();

    const replayed = lastReplaceOf(reattach.messages);
    expect(replayed).toHaveLength(1);
    expect(replayed[0]).toMatchObject({ kind: 'user', text: 'hello' });
    expect(reattach.messages.some((message) => message.type === 'session/state')).toBe(true);
    expect(h.lastState()).toMatchObject({ agentReady: true, sessionId: 'sess-1' });
    // The warm session was reused: the reconnect spawned nothing.
    expect(h.spawns()).toBe(1);
  });

  it('names a session from its first prompt when pi reports no session name', async () => {
    const h = harness();
    await withOpenSession(h);

    // The prompt itself does not re-emit the state (a real agent's next event
    // would); activating the session is that nudge. The title must come from the
    // prompt, not fall back to the workspace name.
    await h.controller.handleClientMessage({
      type: 'session/activate',
      payload: { sessionId: 'sess-1', cwd: WORKSPACE.cwd },
    });
    expect(h.lastState()?.sessionTitle).toBe('hello');
  });

  it('prefers the catalog title over the first prompt', async () => {
    // The sidebar reads the catalog title, so the panel must show the same one —
    // not the first prompt, which can be a one-word follow-up like "commit".
    const h = harness({
      catalogSessions: [
        {
          id: 'sess-1',
          title: 'Tambahkan fitur copy',
          cwd: WORKSPACE.cwd,
          updatedAt: 1,
          messageCount: 4,
        },
      ],
    });
    await withOpenSession(h);
    await h.controller.handleClientMessage({
      type: 'session/activate',
      payload: { sessionId: 'sess-1', cwd: WORKSPACE.cwd },
    });

    expect(h.lastState()?.sessionTitle).toBe('Tambahkan fitur copy');
  });

  it('stays on the empty draft when the host has no active session — nothing spawns', async () => {
    const h = harness();
    await h.controller.start();

    expect(h.replaces().at(-1)).toEqual([]);
    expect(h.lastState()).toMatchObject({ agentReady: false });
    expect(h.spawns()).toBe(0);
  });

  it('does not resurrect a session the user closed — closing forgets the active key', async () => {
    const h = harness();
    await withOpenSession(h);
    const sessionId = String(h.lastState()?.sessionId);
    await h.controller.handleClientMessage({ type: 'session/close', payload: { sessionId } });

    const reattach = h.reload();
    await reattach.controller.start();

    expect(lastStateOf(reattach.messages)).toMatchObject({ agentReady: false });
    expect(lastReplaceOf(reattach.messages)).toEqual([]);
    expect(h.spawns()).toBe(1);
  });
});

describe('HostSessionController compaction', () => {
  it('a running compaction is busy: it drives the Working indicator and the navigator pulse, then releases', async () => {
    const hold: CompactHold = { finish: () => {}, fail: () => {} };
    const h = harness({ hold });
    await withOpenSession(h);
    h.messages.length = 0;

    // Send compact without settling it yet; the state the host is streaming
    // while it runs is what the composer and navigator render.
    const pending = h.controller.handleClientMessage({ type: 'session/compact', payload: {} });
    expect(lastStateOf(h.messages)).toMatchObject({ busy: true });

    hold.finish();
    await pending;
    // Released: the composer hands back even though nothing else is running.
    expect(lastStateOf(h.messages)).toMatchObject({ busy: false, streaming: false });
  });

  it('gates only the compacting session in the shared queue', async () => {
    const hold: CompactHold = { finish: () => {}, fail: () => {} };
    const setCompacting = vi.fn();
    const h = harness({
      hold,
      composer: {
        setCompacting,
        clearDraft: vi.fn(),
        subscribeCompacting: () => () => undefined,
        snapshot: () => ({ states: [], drafts: [] }),
        subscribe: () => () => undefined,
      } as unknown as HostSessionServices['composer'],
    });
    await withOpenSession(h);
    setCompacting.mockClear();

    const pending = h.controller.handleClientMessage({
      type: 'session/compact',
      payload: { sessionKey: 'sess-1' },
    });
    expect(setCompacting).toHaveBeenCalledWith('sess-1', true);
    hold.finish();
    await pending;
    expect(setCompacting).toHaveBeenLastCalledWith('sess-1', false);
  });

  it('a queued compaction the hub dispatches is busy here too', async () => {
    // The reader scheduled the compaction, so the shared hub — not this
    // connection's `session/compact` — runs it. Without the mirror the tab
    // would read idle for the whole rewrite, then finish on the next refresh.
    let notify: ((sessionKey: string, active: boolean) => void) | undefined;
    const h = harness({
      hold: { finish: () => {}, fail: () => {} },
      composer: {
        clearDraft: vi.fn(),
        subscribeCompacting: (listener: (sessionKey: string, active: boolean) => void) => {
          notify = listener;
          return () => undefined;
        },
        snapshot: () => ({ states: [], drafts: [] }),
        subscribe: () => () => undefined,
      } as unknown as HostSessionServices['composer'],
    });
    await withOpenSession(h);
    h.messages.length = 0;

    notify?.('sess-1', true);
    expect(lastStateOf(h.messages)).toMatchObject({ busy: true });

    notify?.('sess-1', false);
    expect(lastStateOf(h.messages)).toMatchObject({ busy: false });
  });

  it('a failed compaction also releases the busy state', async () => {
    const hold: CompactHold = { finish: () => {}, fail: () => {} };
    const h = harness({ hold });
    await withOpenSession(h);
    h.messages.length = 0;

    const pending = h.controller.handleClientMessage({ type: 'session/compact', payload: {} });
    hold.fail(new Error('pi rejected "compact": Already compacted'));
    await pending;

    expect(lastStateOf(h.messages)).toMatchObject({ busy: false });
    // The failure is a transcript row, as before.
    expect(h.messages.some((message) => message.type === 'error')).toBe(false);
    const appends = h.messages
      .filter(
        (message): message is Extract<HostToClientMessage, { type: 'transcript/append' }> =>
          message.type === 'transcript/append',
      )
      .map((message) => message.payload);
    expect(String(appends.at(-1)?.text)).toContain('Already compacted');
  });

  it('a tab switch does not end a running compaction: coming back still shows Working', async () => {
    const hold: CompactHold = { finish: () => {}, fail: () => {} };
    const { host, messages } = await twoSessionsOnHold(hold);

    const pending = host.handleClientMessage({ type: 'session/compact', payload: {} });
    expect(lastStateOf(messages)).toMatchObject({ busy: true, sessionId: 'sess-a' });

    // The reader switches to another session's tab while it compacts.
    await host.handleClientMessage({
      type: 'session/activate',
      payload: { sessionId: 'sess-b', cwd: WORKSPACE.cwd },
    });
    // The other tab is not the session compacting, so it must not claim busy…
    expect(lastStateOf(messages)).toMatchObject({ busy: false, sessionId: 'sess-b' });

    // …and the compaction kept its own flag: coming back still shows Working.
    await host.handleClientMessage({
      type: 'session/activate',
      payload: { sessionId: 'sess-a', cwd: WORKSPACE.cwd },
    });
    expect(lastStateOf(messages)).toMatchObject({ busy: true, sessionId: 'sess-a' });

    hold.finish();
    await pending;
    expect(lastStateOf(messages)).toMatchObject({ busy: false, sessionId: 'sess-a' });
  });

  it('a switch never emits the left session as busy under the tab now in front', async () => {
    const hold: CompactHold = { finish: () => {}, fail: () => {} };
    const { host, messages } = await twoSessionsOnHold(hold);
    const pending = host.handleClientMessage({ type: 'session/compact', payload: {} });
    messages.length = 0;

    // The client puts the new tab in front immediately; every state the host
    // emits from here on describes the target, never the session just left —
    // a state still naming `sess-a` would light its Working under tab B.
    await host.handleClientMessage({
      type: 'session/activate',
      payload: { sessionId: 'sess-b', cwd: WORKSPACE.cwd },
    });
    const states = messages
      .filter(
        (message): message is Extract<HostToClientMessage, { type: 'session/state' }> =>
          message.type === 'session/state',
      )
      .map((message) => message.payload);
    expect(states.length).toBeGreaterThan(0);
    expect(states.some((state) => state.sessionId === 'sess-a')).toBe(false);
    // The switch still pulses Working for the session being switched to —
    // the busy flag that used to be shared with compaction.
    expect(states[0]).toMatchObject({ busy: true });

    hold.finish();
    await pending;
  });

  it('a pinned session key names the conversation, so a stale dialog cannot compact the wrong one', async () => {
    const calls: Array<[string | undefined, string | undefined]> = [];
    const h = harness({
      compactError: new Error('compact failed'),
      onCompact: (instructions, sessionKey) => calls.push([instructions, sessionKey]),
    });
    await withOpenSession(h);

    // The frontend pins the conversation its question was asked over. The host uses
    // that key to *select* the agent (the gateway's own id is the conversation), so
    // the call lands on the pinned session rather than reaching for whichever one is
    // in front when the message arrives. The gateway's second argument is therefore
    // the routing key resolved by `chatAgent`, not the wire field — what matters is
    // that the exact conversation was addressed.
    await h.controller.handleClientMessage({
      type: 'session/compact',
      payload: { instructions: 'keep the schema', sessionKey: 'sess-1' },
    });
    expect(calls).toEqual([['keep the schema', undefined]]);
    // And the routing key that selected this agent is the pinned one, not the
    // controller's own (undefined) target.
    expect(h.registry.activeKeyOf()).toBe('sess-1');
  });

  it('a pinned key for a session that is no longer open fails loudly, not onto the wrong one', async () => {
    const calls: Array<[string | undefined, string | undefined]> = [];
    const h = harness({
      compactError: new Error('compact failed'),
      onCompact: (instructions, sessionKey) => calls.push([instructions, sessionKey]),
    });
    await withOpenSession(h);
    h.messages.length = 0;

    // The readery switched away and the pinned conversation closed before the yes.
    // The safe failure is a refusal — never silently compacting the session that
    // happens to be in front instead.
    await h.controller.handleClientMessage({
      type: 'session/compact',
      payload: { sessionKey: 'sess-closed' },
    });
    expect(calls).toEqual([]);
    const appends = h.messages
      .filter(
        (message): message is Extract<HostToClientMessage, { type: 'transcript/append' }> =>
          message.type === 'transcript/append',
      )
      .map((message) => message.payload);
    expect(String(appends.at(-1)?.text)).toContain('no longer open');
  });

  it('an unpinned compaction falls back to the session in front', async () => {
    const calls: Array<[string | undefined, string | undefined]> = [];
    const h = harness({
      compactError: new Error('compact failed'),
      onCompact: (instructions, sessionKey) => calls.push([instructions, sessionKey]),
    });
    await withOpenSession(h);

    // No key (an older frontend, or the shared panel): the session in front is the
    // only sensible target, which is what `promptTarget()` resolves to — here
    // `undefined`, and the registry's active session answers it.
    await h.controller.handleClientMessage({ type: 'session/compact', payload: {} });
    expect(calls).toEqual([[undefined, undefined]]);
  });
});

/**
 * pi compacts by aborting the run in flight, so a reader with a run — and the
 * follow-ups queued behind it — wants the compaction at the settle instead. These
 * tests drive a gateway that reports streaming on demand and can settle its run,
 * which are the two moments a schedule turns on and fires.
 */
describe('HostSessionController scheduled compaction', () => {
  interface ScheduledHost {
    host: HostSessionController;
    messages: HostToClientMessage[];
    /** The instructions each compaction was called with, in order. */
    compacted: (string | undefined)[];
    /** What pi reports: the agent is (or is not) producing a response. */
    streaming(value: boolean): void;
    /** The run settling: the event pi sends once the queues have drained. */
    settle(): void;
  }

  async function scheduledHost(): Promise<ScheduledHost> {
    const messages: HostToClientMessage[] = [];
    const compacted: (string | undefined)[] = [];
    const listeners: AgentEventListener[] = [];
    const agentState: AgentSessionState = {
      workspace: WORKSPACE,
      thinkingLevel: 'off',
      availableModels: [],
      availableThinkingLevels: [],
      availableCommands: [],
      streaming: true,
      sessionId: 'sess-1',
    };
    const emit = (event: AgentEvent): void => {
      for (const listener of [...listeners]) {
        listener(event);
      }
    };
    const gateway: AgentGateway = {
      subscribe(listener) {
        listeners.push(listener);
        return () => {
          const index = listeners.indexOf(listener);
          if (index >= 0) {
            listeners.splice(index, 1);
          }
        };
      },
      state: () => Promise.resolve({ ...agentState }),
      history: () => Promise.resolve({ entries: [], hasOlder: false }),
      prompt: () => Promise.resolve<PromptDisposition>('started'),
      userMessages: () => Promise.resolve([]),
      rewrite: () => Promise.resolve({ text: '', cancelled: true }),
      clone: () => Promise.resolve({ cancelled: true }),
      fork: () => Promise.resolve({ text: '', cancelled: true }),
      abort: () => Promise.resolve(),
      setModel: () => Promise.resolve(),
      setThinkingLevel: () => Promise.resolve(),
      compact: (instructions) => {
        compacted.push(instructions);
        return Promise.resolve();
      },
      respondToInteraction: () => Promise.resolve(),
      dispose: () => Promise.resolve(),
    };
    const registry = new SessionRegistry({
      factory: { create: () => Promise.resolve(gateway) },
      catalog: { list: () => Promise.resolve([]) },
      defaultWorkspace: WORKSPACE,
      logger: silentLogger,
    });
    const chat = new ChatService({ agent: registry, logger: silentLogger });
    const host = connect(registry, chat, new SessionTranscriptStore(), messages);
    await host.start();
    await host.handleClientMessage({
      type: 'session/activate',
      payload: { sessionId: 'sess-1', cwd: WORKSPACE.cwd },
    });
    return {
      host,
      messages,
      compacted,
      streaming: (value) => {
        agentState.streaming = value;
        // A real gateway reports its state before it reports the settle; the
        // registry's cached state is what the schedule reads.
        emit({ type: 'agent/state', at: Date.now(), state: { ...agentState } });
      },
      settle: () => emit({ type: 'agent/run-end', at: Date.now(), reason: 'settled' }),
    };
  }

  /** The schedule is a composer-queue item, so the controller has no timer of its own. */
  const flushed = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

  it('treats a scheduled compact command as an immediate compact — the queue owns scheduling', async () => {
    const h = await scheduledHost();
    h.messages.length = 0;

    await h.host.handleClientMessage({
      type: 'session/compact',
      payload: { schedule: true, sessionKey: 'sess-1', instructions: 'keep the schema' },
    });
    await flushed();

    expect(h.compacted).toEqual(['keep the schema']);
    h.settle();
    await flushed();
    // No second, uncancellable schedule fires later.
    expect(h.compacted).toEqual(['keep the schema']);
  });

});

describe('HostSessionController model picks mid-run', () => {
  interface Working {
    host: HostSessionController;
    messages: HostToClientMessage[];
    /** The models / levels the engine itself was asked to switch to. */
    engineModels: string[];
    engineLevels: string[];
    /** The last queue state the shared hub broadcast, as every device receives it. */
    pending(): unknown;
    streaming(value: boolean): void;
  }

  async function working(): Promise<Working> {
    const messages: HostToClientMessage[] = [];
    const engineModels: string[] = [];
    const engineLevels: string[] = [];
    const listeners: AgentEventListener[] = [];
    const agentState: AgentSessionState = {
      workspace: WORKSPACE,
      thinkingLevel: 'off',
      availableModels: [],
      availableThinkingLevels: [],
      availableCommands: [],
      streaming: true,
      sessionId: 'sess-1',
    };
    const gateway: AgentGateway = {
      subscribe(listener) {
        listeners.push(listener);
        return () => {
          const index = listeners.indexOf(listener);
          if (index >= 0) {
            listeners.splice(index, 1);
          }
        };
      },
      state: () => Promise.resolve({ ...agentState }),
      history: () => Promise.resolve({ entries: [], hasOlder: false }),
      prompt: () => Promise.resolve<PromptDisposition>('started'),
      userMessages: () => Promise.resolve([]),
      rewrite: () => Promise.resolve({ text: '', cancelled: true }),
      clone: () => Promise.resolve({ cancelled: true }),
      fork: () => Promise.resolve({ text: '', cancelled: true }),
      abort: () => Promise.resolve(),
      setModel: (model) => {
        engineModels.push(model.id);
        return Promise.resolve();
      },
      setThinkingLevel: (level) => {
        engineLevels.push(level);
        return Promise.resolve();
      },
      compact: () => Promise.resolve(),
      respondToInteraction: () => Promise.resolve(),
      dispose: () => Promise.resolve(),
    };
    const registry = new SessionRegistry({
      factory: { create: () => Promise.resolve(gateway) },
      catalog: { list: () => Promise.resolve([]) },
      defaultWorkspace: WORKSPACE,
      logger: silentLogger,
    });
    const transcripts = new SessionTranscriptStore();
    const chat = new ChatService({ agent: registry, logger: silentLogger });
    const composer = new ComposerHub({
      chat,
      transcripts,
      registry,
      dataDir: mkdtempSync(join(tmpdir(), 'morse-pick-')),
      logger: silentLogger,
    });
    // The hub talks to clients through its own broadcast; listen as a socket would.
    let lastPending: unknown;
    composer.subscribe((message) => {
      if (message.type === 'composer/state') {
        lastPending = message.payload.pending;
      }
    });
    const host = connect(registry, chat, transcripts, messages, undefined, undefined, undefined, composer);
    await host.start();
    await host.handleClientMessage({
      type: 'session/activate',
      payload: { sessionId: 'sess-1', cwd: WORKSPACE.cwd },
    });
    return {
      host,
      messages,
      engineModels,
      engineLevels,
      pending: () => lastPending,
      streaming: (value) => {
        agentState.streaming = value;
        for (const listener of [...listeners]) {
          listener({ type: 'agent/state', at: Date.now(), state: { ...agentState } });
        }
      },
    };
  }

  it('a model picked while a turn runs never reaches the engine: it waits as the next turn’s', async () => {
    const h = await working();
    h.messages.length = 0;

    await h.host.handleClientMessage({
      type: 'model/set',
      payload: { provider: 'zai', id: 'glm-5.4' },
    });
    await h.host.handleClientMessage({
      type: 'thinking/set',
      payload: { level: 'high' },
    });

    // The live turn is untouched on both counts.
    expect(h.engineModels).toEqual([]);
    expect(h.engineLevels).toEqual([]);
    // The host holds both halves as one pick for the next turn.
    expect(h.pending()).toEqual({
      model: { provider: 'zai', id: 'glm-5.4', name: 'glm-5.4' },
      thinking: 'high',
    });
  });

  it('the same pick on an idle session applies at once, as before', async () => {
    const h = await working();
    h.streaming(false);

    await h.host.handleClientMessage({
      type: 'model/set',
      payload: { provider: 'zai', id: 'glm-5.4' },
    });

    expect(h.engineModels).toEqual(['glm-5.4']);
  });
});

describe('HostSessionController seeding', () => {
  it('a cold resume seeds the full history — the compaction boundary is a marker row, not a shrink', async () => {
    const h = harness({
      historyEntries: [
        { role: 'user', text: 'build me a tree', at: 1_000 },
        { role: 'assistant', text: 'sure', thinking: '', at: 2_000 },
        {
          role: 'compaction',
          summary: '## Summary\n\nBuilt a tree.',
          tokensBefore: 150_000,
          at: 3_000,
        },
        { role: 'user', text: 'now paint it', at: 5_000 },
      ],
    });
    await h.controller.start(); // draft: no session, nothing seeded yet
    h.messages.length = 0;

    // Activating the recorded session spawns (cold), then seeds from history.
    await h.controller.handleClientMessage({
      type: 'session/activate',
      payload: { sessionId: 'sess-1', cwd: WORKSPACE.cwd },
    });
    // Seeding runs detached from the activation; wait for the page to land.
    await vi.waitFor(() => expect(h.transcripts.items('sess-1')).toHaveLength(4));

    const items = h.transcripts.items('sess-1');
    expect(items.map((item) => item.kind)).toEqual(['user', 'assistant', 'compaction', 'user']);
    const marker = items.find((item) => item.kind === 'compaction');
    expect(marker).toMatchObject({ summary: expect.stringContaining('Built a tree.') });
    // The whole pre-compaction conversation is still on screen: nothing was
    // dropped just because the agent's context was summarized.
    expect(items.some((item) => item.kind === 'user' && item.at === 1_000)).toBe(true);
  });

  it('a live tail arriving mid-seed wins over the history snapshot', async () => {
    const h = harness({
      historyEntries: [{ role: 'user', text: 'from disk', at: 1_000 }],
    });
    await h.controller.start();
    await h.controller.handleClientMessage({
      type: 'session/activate',
      payload: { sessionId: 'sess-1', cwd: WORKSPACE.cwd },
    });
    await vi.waitFor(() => expect(h.transcripts.items('sess-1')).toHaveLength(1));

    // The registry keeps feeding the warm transcript after the seed; a second
    // attach (another device) replays it instead of re-reading history.
    const heat: AgentEvent = { type: 'agent/delta', at: 2_000, channel: 'text', delta: 'live' };
    h.transcripts.apply('sess-1', heat);
    h.messages.length = 0;
    await h.controller.handleClientMessage({
      type: 'session/activate',
      payload: { sessionId: 'sess-1', cwd: WORKSPACE.cwd },
    });
    const replace = h.messages.find((message) => message.type === 'transcript/replace');
    expect(replace).toBeDefined();
    expect(h.transcripts.items('sess-1').map((item) => item.kind)).toEqual(['user', 'assistant']);
  });
});

/**
 * A watched session is written by someone else — a subagent's parent process
 * keeps running while this panel only displays — and the seed guard ("already
 * has items") would leave it stale forever. `session/refresh` re-reads from the
 * source, tells a caching adapter to drop its snapshot first, and replaces the
 * newest page instead of prepending a second copy of the conversation.
 */
describe('HostSessionController session/refresh', () => {
  it('replaces the transcript with what the source holds now', async () => {
    let entries: AgentHistoryEntry[] = [{ role: 'user', text: 'explore this', at: 1_000 }];
    let refreshed = 0;
    const h = harness({
      historyFn: () => entries,
      refreshHistory: () => {
        refreshed += 1;
        return Promise.resolve();
      },
    });
    await h.controller.start();
    await h.controller.handleClientMessage({
      type: 'session/activate',
      payload: { sessionId: 'sess-1', cwd: WORKSPACE.cwd },
    });
    await vi.waitFor(() => expect(h.transcripts.items('sess-1')).toHaveLength(1));
    h.messages.length = 0;

    // The parent's process wrote more while the panel was watching.
    entries = [
      { role: 'user', text: 'explore this', at: 1_000 },
      { role: 'assistant', text: 'found three entry points', thinking: '', at: 2_000 },
    ];
    await h.controller.handleClientMessage({ type: 'session/refresh', payload: {} });

    expect(refreshed).toBe(1);
    const items = h.transcripts.items('sess-1');
    expect(items.map((item) => item.kind)).toEqual(['user', 'assistant']);
    // The stale page is replaced, not prepended: no duplicate of the prompt.
    expect(items.filter((item) => item.kind === 'user')).toHaveLength(1);
    const replace = h.messages.find((message) => message.type === 'transcript/replace');
    expect(replace).toBeDefined();
  });

  it('is a quiet no-op with no session in front', async () => {
    let refreshed = 0;
    const h = harness({
      refreshHistory: () => {
        refreshed += 1;
        return Promise.resolve();
      },
    });
    await h.controller.start();
    await h.controller.handleClientMessage({ type: 'session/refresh', payload: {} });
    expect(refreshed).toBe(0);
  });
});

describe('HostSessionController failures', () => {
  it('classifies a missing agent so the frontend can offer the install command', async () => {
    const error = new AgentUnavailableError('The pi coding agent was not found.', {
      remedy: { install: 'npm install -g @earendil-works/pi-coding-agent' },
    });
    const h = harness({
      spawnError: error,
      agentHint: 'Set "morse.pi.path" or install the pi CLI.',
    });
    await h.controller.start();

    // The draft's first prompt is what makes the host spawn pi — and fail.
    await h.controller.handleClientMessage({ type: 'chat/prompt', payload: { text: 'hello' } });

    const state = h.lastState();
    expect(state?.agentReady).toBe(false);
    expect(state?.agentError).toBe('The pi coding agent was not found.');
    // The frontend renders `agentFailure` as a screen (install command, host hint);
    // the message alone would leave it guessing which help to show.
    expect(state?.agentFailure).toEqual({
      code: 'agent-unavailable',
      install: 'npm install -g @earendil-works/pi-coding-agent',
      hint: 'Set "morse.pi.path" or install the pi CLI.',
    });
  });

  it('keeps the host hint but invents no code for a failure it cannot classify', async () => {
    const h = harness({ spawnError: new Error('EACCES'), agentHint: 'Check the pi path.' });
    await h.controller.start();
    await h.controller.handleClientMessage({ type: 'chat/prompt', payload: { text: 'hello' } });

    // An unknown failure must not be dressed up as "not installed": the frontend
    // would offer the wrong remedy.
    expect(h.lastState()?.agentFailure).toEqual({ hint: 'Check the pi path.' });
  });

  it('reports an unknown session id instead of attaching to something else', async () => {
    // A persisted tab (VS Code restores its open editors across reloads) can name a
    // session the index no longer holds: deleted elsewhere, or from before the
    // Morse-id migration. Opening it must fail visibly — never fall back to an
    // arbitrary conversation.
    const h = harness({ unknownSessionIds: ['stale-tab-id'] });
    await h.controller.start();
    h.messages.length = 0;

    await h.controller.handleClientMessage({
      type: 'session/load',
      payload: { sessionId: 'stale-tab-id', cwd: WORKSPACE.cwd },
    });

    // The host tried exactly one open — the stale id — and adopted nothing.
    expect(h.spawns()).toBe(1);
    expect(h.lastState()?.agentReady).toBe(false);
    expect(h.lastState()?.agentError).toContain('stale-tab-id');
    expect(h.lastState()?.sessionId).toBeUndefined();
    // With no conversation to attach the failure to, it is said as a notice; the
    // wire `error` channel stays reserved for the handshake.
    expect(
      h.messages.some((message) => message.type === 'notice' && message.payload.level === 'error'),
    ).toBe(true);
    expect(h.messages.some((message) => message.type === 'error')).toBe(false);
  });

  it('reports a missing pi on load, before any prompt is sent', async () => {
    const error = new AgentUnavailableError('The pi coding agent was not found.', {
      remedy: { install: 'npm install -g @earendil-works/pi-coding-agent' },
    });
    const h = harness({ probeError: error, agentHint: 'Install the pi CLI.' });
    await h.controller.start();

    // The probe is fired without blocking the handshake, so the state lands a
    // beat after the handshake — exactly like the model pickers do.
    const state = await vi.waitFor(() => {
      const current = h.lastState();
      expect(current?.agentFailure).toBeDefined();
      return current as SessionViewState;
    });
    expect(state.agentReady).toBe(false);
    expect(state.agentFailure).toEqual({
      code: 'agent-unavailable',
      install: 'npm install -g @earendil-works/pi-coding-agent',
      hint: 'Install the pi CLI.',
    });
    // The empty draft carried the truth to the reader; nothing was recorded and
    // no prompt was needed to discover the agent is gone.
    expect(h.spawns()).toBe(0);
  });

  it('keeps a transient draft-probe failure out of the panel', async () => {
    const h = harness({
      probeError: new Error('probe timed out'),
      agentHint: 'Install the pi CLI.',
    });
    await h.controller.start();
    await vi.waitFor(() => expect(h.probes()).toBe(1));

    // Only "the agent is not there" is the reader's problem. A timeout or a
    // protocol slip leaves the pickers empty and waits for a real spawn to say so.
    expect(h.lastState()?.agentFailure).toBeUndefined();
    expect(h.lastState()?.agentError).toBeUndefined();
  });

  it('re-probes the draft on the next attempt, so Retry can reach a freshly installed pi', async () => {
    const h = harness({
      probeError: new AgentUnavailableError('The pi coding agent was not found.'),
      agentHint: 'Install the pi CLI.',
    });
    await h.controller.start();
    await vi.waitFor(() => expect(h.lastState()?.agentFailure).toBeDefined());
    expect(h.probes()).toBe(1);

    // "New session" (the setup screen's Retry) rebuilds the draft; the failed
    // probe must not be cached, or Retry could never succeed after installing pi.
    await h.controller.handleClientMessage({ type: 'session/new', payload: {} });
    expect(h.probes()).toBe(2);
  });

  it('re-probes the draft for the picked model, so the thinking picker follows that model', async () => {
    const base: AgentSessionState = {
      workspace: WORKSPACE,
      thinkingLevel: 'low',
      availableModels: [
        { provider: 'mock', id: 'reasoner', name: 'Reasoner' },
        { provider: 'mock', id: 'plain', name: 'Plain' },
      ],
      availableThinkingLevels: ['off', 'low', 'high', 'max'],
      availableCommands: [],
      streaming: false,
    };
    const h = harness({
      probeState: (model) =>
        model?.id === 'plain'
          ? { ...base, model, thinkingLevel: 'off', availableThinkingLevels: ['off'] }
          : base,
    });
    await h.controller.start();
    await vi.waitFor(() =>
      expect(h.lastState()?.availableThinkingLevels).toEqual(['off', 'low', 'high', 'max']),
    );
    expect(h.probes()).toBe(1);

    // pi reports thinking levels per current model, so the draft's picker must
    // be re-read for the model the reader picked, not the default one's.
    await h.controller.handleClientMessage({
      type: 'model/set',
      payload: { provider: 'mock', id: 'plain' },
    });

    await vi.waitFor(() => expect(h.lastState()?.availableThinkingLevels).toEqual(['off']));
    expect(h.probes()).toBe(2);
    expect(h.lastState()?.model?.id).toBe('plain');
  });

  it("says it is reading the picked model's levels while the draft re-probe runs", async () => {
    const base: AgentSessionState = {
      workspace: WORKSPACE,
      thinkingLevel: 'low',
      availableModels: [
        { provider: 'mock', id: 'reasoner', name: 'Reasoner' },
        { provider: 'mock', id: 'plain', name: 'Plain' },
      ],
      availableThinkingLevels: ['off', 'low', 'high', 'max'],
      availableCommands: [],
      streaming: false,
    };
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const h = harness({
      probeState: (model) =>
        model?.id === 'plain'
          ? { ...base, model, thinkingLevel: 'off', availableThinkingLevels: ['off'] }
          : base,
      // The first probe is the load-time one. Only the model pick's probe parks.
      probeGate: (call) => (call > 1 ? gate : Promise.resolve()),
    });
    await h.controller.start();
    await vi.waitFor(() => expect(h.probes()).toBe(1));
    await vi.waitFor(() =>
      expect(h.lastState()?.availableThinkingLevels).toEqual(['off', 'low', 'high', 'max']),
    );

    let settled = false;
    const picked = (async () => {
      await h.controller.handleClientMessage({
        type: 'model/set',
        payload: { provider: 'mock', id: 'plain' },
      });
      settled = true;
    })();
    await vi.waitFor(() => expect(h.probes()).toBe(2));

    // pi scopes the levels to the current model, so the new model's list cannot
    // be known yet: the panel names the model already and admits it is reading
    // instead of showing the previous model's levels as if they still applied.
    // The stale list is dropped and the level reads `off` — the previous model's
    // `low` must not stand in for a model that may not have it.
    expect(settled).toBe(false);
    expect(h.lastState()?.model?.id).toBe('plain');
    expect(h.lastState()?.loadingThinkingLevels).toBe(true);
    expect(h.lastState()?.availableThinkingLevels).toEqual([]);
    expect(h.lastState()?.thinkingLevel).toBe('off');

    release?.();
    await picked;
    expect(h.lastState()?.loadingThinkingLevels).toBe(false);
    expect(h.lastState()?.availableThinkingLevels).toEqual(['off']);
  });

  it('applies a draft model the host already probed without a loading row', async () => {
    const base: AgentSessionState = {
      workspace: WORKSPACE,
      thinkingLevel: 'low',
      availableModels: [
        { provider: 'mock', id: 'reasoner', name: 'Reasoner' },
        { provider: 'mock', id: 'plain', name: 'Plain' },
      ],
      availableThinkingLevels: ['off', 'low', 'high'],
      availableCommands: [],
      streaming: false,
    };
    const h = harness({
      probeState: (model) =>
        model?.id === 'plain'
          ? { ...base, model, thinkingLevel: 'off', availableThinkingLevels: ['off'] }
          : base,
    });
    await h.controller.start();
    await vi.waitFor(() => expect(h.probes()).toBe(1));

    await h.controller.handleClientMessage({
      type: 'model/set',
      payload: { provider: 'mock', id: 'plain' },
    });
    expect(h.probes()).toBe(2);
    // Switching to the same model again is not a probe: the cached catalog
    // applies in the same frame, so the picker never flickers through a loading
    // row for an answer the host already has.
    await h.controller.handleClientMessage({
      type: 'model/set',
      payload: { provider: 'mock', id: 'plain' },
    });
    expect(h.probes()).toBe(2);
    expect(h.lastState()?.loadingThinkingLevels).toBe(false);
    expect(h.lastState()?.availableThinkingLevels).toEqual(['off']);
  });

  it('re-probes the draft catalog on models/refresh, so a new model shows up', async () => {
    let calls = 0;
    const state = (availableModels: AgentSessionState['availableModels']): AgentSessionState => ({
      workspace: WORKSPACE,
      thinkingLevel: 'off',
      availableModels,
      availableThinkingLevels: ['off'],
      availableCommands: [],
      streaming: false,
    });
    const first = [{ provider: 'mock', id: 'one', name: 'One' }];
    const second = [...first, { provider: 'thinking-lab', id: 'lab-full', name: 'Lab Full' }];
    const h = harness({
      probeState: () => {
        calls += 1;
        return state(calls === 1 ? first : second);
      },
    });
    await h.controller.start();
    await vi.waitFor(() => expect(h.lastState()?.availableModels).toHaveLength(1));

    // The picker opening sends this; without it the probe would stay cached for
    // the host's lifetime and a model added to models.json would be invisible.
    await h.controller.handleClientMessage({ type: 'models/refresh', payload: {} });

    await vi.waitFor(() => expect(h.lastState()?.availableModels).toHaveLength(2));
    expect(h.probes()).toBe(2);
  });

  it('re-asks a warm session for its model catalog on models/refresh', async () => {
    const refreshModels = vi.fn(() => Promise.resolve());
    const h = harness({ refreshModels });
    await withOpenSession(h);

    await h.controller.handleClientMessage({ type: 'models/refresh', payload: {} });

    expect(refreshModels).toHaveBeenCalledTimes(1);
    // A warm session is re-asked over RPC: no new probe, no respawn.
    expect(h.probes()).toBe(0);
  });

  it('a rejected compact lands in the transcript — never on the wire error channel', async () => {
    const h = harness({ compactError: new Error('pi rejected "compact": Already compacted') });
    await withOpenSession(h);
    h.messages.length = 0;

    await h.controller.handleClientMessage({ type: 'session/compact', payload: {} });

    // The frontend renders the wire `error` as its "Offline — the host
    // wouldn't take this frontend" banner. A command failure on a healthy
    // socket must not look like a dead connection.
    expect(h.messages.some((message) => message.type === 'error')).toBe(false);
    const appends = h.messages
      .filter(
        (message): message is Extract<HostToClientMessage, { type: 'transcript/append' }> =>
          message.type === 'transcript/append',
      )
      .map((message) => message.payload);
    const lastErrorRow = appends.at(-1) as
      { kind: string; level: NoticeLevel; text: string } | undefined;
    expect(lastErrorRow).toMatchObject({ kind: 'notice', level: 'error' });
    expect(lastErrorRow?.text).toContain('Already compacted');
  });

  it('a draft refusal reports as a notice — the wire error stays handshake-only', async () => {
    const h = harness();
    await h.controller.start();
    h.messages.length = 0;

    // Activating a session outside the workspace roots is refused while the
    // host is still on the draft: nothing has a transcript to attach to.
    await h.controller.handleClientMessage({
      type: 'session/activate',
      payload: { sessionId: 'other', cwd: '/nowhere/outside' },
    });

    expect(h.messages.some((message) => message.type === 'error')).toBe(false);
    expect(h.messages.some((message) => message.type === 'notice')).toBe(true);
    // Nothing spawned for the refused target.
    expect(h.spawns()).toBe(0);
  });

  it('carries a prompt template pi refused in the state, never in the transcript', async () => {
    const diagnostic = {
      key: 'prompt:/home/u/.pi/agent/prompts/explain-path.md',
      level: 'warn' as const,
      text: 'Prompt template /home/u/.pi/agent/prompts/explain-path.md is not loaded by pi: Nested mappings are not allowed in compact mappings at line 1, column 14',
    };
    const h = harness({ diagnostics: [diagnostic] });
    await withOpenSession(h);

    // The warning is a row above the conversation, so the conversation itself
    // stays exactly as the reader left it.
    expect(h.transcripts.items('sess-1').some((item) => item.kind === 'notice')).toBe(false);
    expect(h.lastState()?.diagnostics).toEqual([{ level: 'warn', text: diagnostic.text }]);
  });

  it('a refused handshake still raises the wire error — the offline banner keeps its job', async () => {
    const h = harness();
    await h.controller.start();
    h.messages.length = 0;

    await h.controller.handleClientMessage({
      type: 'client/ready',
      payload: { protocolVersion: PROTOCOL_VERSION + 999 },
    });

    expect(h.messages.some((message) => message.type === 'error')).toBe(true);
  });
});

/**
 * Deleting is not closing: the stored conversation has to go as well, and only
 * the host knows which filesystem it may touch (a server allow-list, a VS Code
 * window). The controller therefore asks the registry — process, then catalog —
 * and reports the outcome instead of letting a row vanish silently.
 */
describe('HostSessionController session/delete', () => {
  it('disposes the process, removes the stored session and refreshes the list', async () => {
    const h = harness();
    await h.controller.start();
    await h.controller.handleClientMessage({ type: 'chat/prompt', payload: { text: 'hello' } });
    const sessionId = h.lastState()?.sessionId ?? '';
    expect(sessionId).not.toBe('');
    h.messages.length = 0;

    await h.controller.handleClientMessage({ type: 'session/delete', payload: { sessionId } });

    // The file goes through the catalog port, the process through the registry.
    expect(h.removed).toEqual([sessionId]);
    expect(h.registry.hotKeys()).toEqual([]);
    // The reader is told what happened instead of watching the row vanish.
    expect(
      h.messages.some(
        (message) => message.type === 'notice' && message.payload.text.includes('deleted'),
      ),
    ).toBe(true);
    expect(h.messages.some((message) => message.type === 'error')).toBe(false);
  });
});

/**
 * An edit sends the corrected prompt, so the host asks the engine to rewrite the
 * conversation before that message first. On an engine with an edit primitive
 * (OpenCode) the session is rewritten in place and its id stands; on one that
 * only branches (pi) the rewrite is a fork, and the id moves. Both feed the same
 * transcript cut.
 */
describe('HostSessionController chat/edit', () => {
  /**
   * A live session with the rows a reader has on screen, without sending
   * anything: the seeded rows stand in for prompts sent earlier or replayed
   * from history.
   */
  async function openWithRows(h: Harness, texts: string[]): Promise<void> {
    await h.controller.start();
    await h.controller.handleClientMessage({
      type: 'session/activate',
      payload: { sessionId: 'sess-1', cwd: WORKSPACE.cwd },
    });
    for (const text of texts) {
      h.transcripts.userPrompt('sess-1', text);
    }
  }

  it('edits in place on an engine that rewrites: no new key, no new row', async () => {
    const h = harness({
      userMessages: [{ entryId: 'entry-1', text: 'hello' }],
      // OpenCode rewrites its own session and keeps the id.
      rewrite: { text: 'hello' },
    });
    await withOpenSession(h);
    const rewriteActive = vi.spyOn(h.registry, 'rewriteActive');
    const prompt = vi.spyOn(h.chat, 'prompt');
    h.messages.length = 0;

    await h.controller.handleClientMessage({
      type: 'chat/edit',
      payload: { itemId: 'morse-user-1', text: 'hello!' },
    });

    // The branch names the session the transcript belongs to: the registry's
    // own "in front" pointer may be another tab's conversation.
    expect(rewriteActive).toHaveBeenCalledWith('entry-1', 'sess-1');
    // The edit still sends: one prompt, carrying the corrected text.
    expect(prompt).toHaveBeenCalledTimes(1);
    expect(prompt.mock.calls[0]?.[0]).toBe('hello!');
    // The same key keeps the surviving rows, with the new prompt at the tail.
    expect(h.registry.hotKeys()).toEqual(['sess-1']);
    expect(
      h.transcripts
        .items('sess-1')
        .map((item) => (item.kind === 'user' ? item.text : item.kind)),
    ).toEqual(['hello!']);

    // Nor did the navigator gain a branch: the rewrite moved no session.
    await h.controller.handleClientMessage({ type: 'session/list', payload: {} });
    const listed = h.messages
      .filter(
        (message): message is Extract<HostToClientMessage, { type: 'session/list' }> =>
          message.type === 'session/list',
      )
      .at(-1)
      ?.payload.sessions.map((session) => session.id);
    expect(listed).toEqual(['sess-1']);
  });

  it('keeps a hot subagent nested when its row is outside the published pages', async () => {
    // The index holds an old watched child that the first page does not. Before
    // folding hot sessions in, the host rebuilt its row from the live gateway:
    // the UI then showed a composer and detached it from its parent.
    const child: SessionSummary = {
      id: 'sess-1',
      title: 'Watched child',
      cwd: WORKSPACE.cwd,
      updatedAt: 1_000,
      messageCount: 7,
      parentId: 'parent-1',
      subagent: true,
    };
    const h = harness({
      catalogRead: (id) => Promise.resolve(id === child.id ? child : undefined),
    });
    await withOpenSession(h);
    h.messages.length = 0;
    await h.controller.handleClientMessage({ type: 'session/list', payload: {} });

    const listed = h.messages
      .filter(
        (message): message is Extract<HostToClientMessage, { type: 'session/list' }> =>
          message.type === 'session/list',
      )
      .at(-1)
      ?.payload.sessions;
    expect(listed).toEqual([child]);
  });

  it('edits through the key the engine was given when the prompt has no text', async () => {
    const h = harness({
      userMessages: [
        { entryId: 'entry-1', text: '' },
        { entryId: 'entry-2', text: 'second' },
      ],
      rewrite: { text: '' },
    });
    await h.controller.start();
    // An image-only prompt is a user row with no text, and the engine lists it
    // too: the edit has to map that row to its own entry, not skip past it.
    await h.controller.handleClientMessage({
      type: 'chat/prompt',
      payload: { text: '', images: [{ data: 'AAAA', mimeType: 'image/png' }] },
    });
    await h.controller.handleClientMessage({ type: 'chat/prompt', payload: { text: 'second' } });
    const rewriteActive = vi.spyOn(h.registry, 'rewriteActive');
    h.messages.length = 0;

    await h.controller.handleClientMessage({
      type: 'chat/edit',
      payload: { itemId: 'morse-user-1', text: 'first' },
    });

    expect(rewriteActive).toHaveBeenCalledWith('entry-1', 'sess-1');
  });

  it('maps the oldest loaded row when older history is still unloaded', async () => {
    const h = harness({
      userMessages: [
        { entryId: 'entry-1', text: 'first' },
        { entryId: 'entry-2', text: 'second' },
        { entryId: 'entry-3', text: 'third' },
        { entryId: 'entry-4', text: 'fourth' },
      ],
      rewrite: { text: 'third' },
    });
    // Only the two newest prompts are loaded; the older page is still on the
    // engine. Counting from the end is what keeps the two lists aligned.
    await openWithRows(h, ['third', 'fourth']);
    const rewriteActive = vi.spyOn(h.registry, 'rewriteActive');
    h.messages.length = 0;

    await h.controller.handleClientMessage({
      type: 'chat/edit',
      payload: { itemId: 'morse-user-1', text: 'third!' },
    });

    expect(rewriteActive).toHaveBeenCalledWith('entry-3', 'sess-1');
  });

  it('keeps the older-page cursor when the engine rewrites the session in place', async () => {
    const reads: (string | undefined)[] = [];
    const h = harness({
      userMessages: [
        { entryId: 'entry-1', text: 'first' },
        { entryId: 'entry-2', text: 'second' },
        { entryId: 'entry-3', text: 'third' },
        { entryId: 'entry-4', text: 'fourth' },
      ],
      rewrite: { text: 'third' },
      historyPage: (before) => {
        reads.push(before);
        return { entries: [], hasOlder: false };
      },
    });
    await h.controller.start();
    await h.controller.handleClientMessage({
      type: 'session/activate',
      payload: { sessionId: 'sess-1', cwd: WORKSPACE.cwd },
    });
    // Two rows on screen, and a page older still on the engine along with the
    // cursor that asks for it.
    h.transcripts.userPrompt('sess-1', 'third');
    h.transcripts.userPrompt('sess-1', 'fourth');
    h.transcripts.setHistoryCursor('sess-1', { before: 'page-before-third', hasOlder: true });
    // A reattach restores how far back the reader had paged.
    await h.controller.handleClientMessage({
      type: 'session/activate',
      payload: { sessionId: 'sess-1', cwd: WORKSPACE.cwd },
    });
    expect(h.lastState()?.hasOlderHistory).toBe(true);
    // The cold open's own newest-page seed is not what this test watches.
    reads.length = 0;

    // A rewrite keeps every message before the cut, so editing the oldest
    // loaded row must not persuade the host that the branch starts there.
    await h.controller.handleClientMessage({
      type: 'chat/edit',
      payload: { itemId: 'morse-user-1', text: 'third!' },
    });

    expect(h.lastState()?.hasOlderHistory).toBe(true);
    expect(h.lastState()?.loadingOlderHistory).toBe(false);
    expect(h.transcripts.historyCursor('sess-1')).toEqual({
      before: 'page-before-third',
      hasOlder: true,
    });

    // And the affordance works: the next older page is asked for from where
    // the reader stood, not from the newest page again.
    await h.controller.handleClientMessage({ type: 'history/load', payload: {} });
    expect(reads).toEqual(['page-before-third']);
  });

  it('refuses an empty edit before the engine cuts the conversation', async () => {
    const h = harness({
      userMessages: [{ entryId: 'entry-1', text: 'hello' }],
      rewrite: { text: 'hello' },
    });
    await openWithRows(h, ['hello']);
    const rewriteActive = vi.spyOn(h.registry, 'rewriteActive');
    h.messages.length = 0;

    await h.controller.handleClientMessage({
      type: 'chat/edit',
      payload: { itemId: 'morse-user-1', text: '   ' },
    });

    // Cutting first and sending second would destroy the tail and then send
    // nothing; the empty prompt is refused before the engine is touched.
    const warns = h.messages.filter(
      (message): message is Extract<HostToClientMessage, { type: 'notice' }> =>
        message.type === 'notice' && message.payload.level === 'warn',
    );
    expect(warns).toHaveLength(1);
    expect(warns[0]?.payload.text).toContain('Nothing to send');
    expect(rewriteActive).not.toHaveBeenCalled();
    expect(h.transcripts.items('sess-1')).toHaveLength(1);
  });

  it('refuses an edit while the agent is streaming, before the engine is touched', async () => {
    const h = harness({
      userMessages: [{ entryId: 'entry-1', text: 'hello' }],
      rewrite: { text: 'hello' },
      streaming: true,
    });
    await openWithRows(h, ['hello']);
    const rewriteActive = vi.spyOn(h.registry, 'rewriteActive');
    const prompt = vi.spyOn(h.chat, 'prompt');
    h.messages.length = 0;

    await h.controller.handleClientMessage({
      type: 'chat/edit',
      payload: { itemId: 'morse-user-1', text: 'hello!' },
    });

    const warns = h.messages.filter(
      (message): message is Extract<HostToClientMessage, { type: 'notice' }> =>
        message.type === 'notice' && message.payload.level === 'warn',
    );
    expect(warns).toHaveLength(1);
    expect(rewriteActive).not.toHaveBeenCalled();
    expect(prompt).not.toHaveBeenCalled();
  });
});

/**
 * A fork is the branch half of edit: pi re-parents the conversation before a
 * past prompt and the old branch stays resumable. Nothing is sent, so the host
 * hands the forked prompt back to the composer instead.
 */
describe('HostSessionController chat/fork', () => {
  it('branches before the message and seeds the composer instead of sending', async () => {
    const h = harness({
      userMessages: [{ entryId: 'entry-1', text: 'hello' }],
      fork: { text: 'hello', sessionId: 'sess-2' },
    });
    await withOpenSession(h);
    // The prompt landed under the first session, so there is something to fork.
    expect(h.transcripts.items('sess-1').some((item) => item.kind === 'user')).toBe(true);
    h.messages.length = 0;

    await h.controller.handleClientMessage({
      type: 'chat/fork',
      payload: { itemId: 'morse-user-1' },
    });

    const seed = h.messages.find(
      (message): message is Extract<HostToClientMessage, { type: 'composer/seed' }> =>
        message.type === 'composer/seed',
    );
    expect(seed?.payload).toEqual({ text: 'hello' });

    // No prompt was sent, and the transcript re-homed onto the empty new branch.
    expect(h.transcripts.items('sess-1')).toEqual([]);
    expect(h.transcripts.items('sess-2')).toEqual([]);
  });

  it('counts a text-less user row, so the fork targets the message it names', async () => {
    const h = harness({
      userMessages: [
        { entryId: 'entry-1', text: 'first' },
        { entryId: 'entry-2', text: '' },
        { entryId: 'entry-3', text: 'third' },
      ],
      fork: { text: 'first', sessionId: 'sess-2' },
    });
    await h.controller.start();
    await h.controller.handleClientMessage({ type: 'chat/prompt', payload: { text: 'first' } });
    // An image-only prompt keeps its user row with no text, and the engine lists
    // that row too: counting only the rows with text shifts every fork before it
    // onto the neighbouring message.
    await h.controller.handleClientMessage({
      type: 'chat/prompt',
      payload: { text: '', images: [{ data: 'AAAA', mimeType: 'image/png' }] },
    });
    await h.controller.handleClientMessage({ type: 'chat/prompt', payload: { text: 'third' } });
    const forkActive = vi.spyOn(h.registry, 'forkActive');
    h.messages.length = 0;

    await h.controller.handleClientMessage({
      type: 'chat/fork',
      payload: { itemId: 'morse-user-1' },
    });

    expect(forkActive).toHaveBeenCalledWith('entry-1', 'sess-1');
  });

  it('seeds the composer with the column range and its excerpt', async () => {
    const pin = {
      path: 'src/app.ts',
      startLine: 18,
      endLine: 18,
      startColumn: 45,
      endColumn: 79,
      characters: 35,
      text: 'the highlighted words of one line',
    };
    const h = harness({
      userMessages: [{ entryId: 'entry-1', text: 'hello' }],
      fork: { text: 'hello', sessionId: 'sess-2' },
    });
    await h.controller.start();
    await h.controller.handleClientMessage({
      type: 'chat/prompt',
      payload: { text: 'hello', pins: [pin] },
    });
    h.messages.length = 0;

    await h.controller.handleClientMessage({
      type: 'chat/fork',
      payload: { itemId: 'morse-user-1' },
    });

    const seed = h.messages.find(
      (message): message is Extract<HostToClientMessage, { type: 'composer/seed' }> =>
        message.type === 'composer/seed',
    );
    // The fork hands back the same span, so the composer re-renders the exact
    // chip the reader sent instead of a line-only approximation.
    expect(seed?.payload).toEqual({ text: 'hello', pins: [pin] });
  });
});

/**
 * A branch is the other half of fork: it cuts *after* a finished answer instead
 * of before a prompt, so the new branch keeps that answer and the reader types
 * what comes next. Both engines can fork before a later prompt; when the answer
 * is the last thing said there is no later prompt to cut at, so the whole
 * conversation is cloned at its tip instead.
 */
describe('HostSessionController chat/branch', () => {
  /** Two turns a reader has on screen: prompt, answer, prompt, answer. */
  function transcript(): TranscriptItem[] {
    return [
      { kind: 'user', id: 'morse-user-1', at: 1, text: 'first' },
      {
        kind: 'assistant',
        id: 'morse-assistant-1',
        at: 2,
        text: 'first answer',
        thinking: '',
        streaming: false,
      },
      { kind: 'user', id: 'morse-user-2', at: 3, text: 'second' },
      {
        kind: 'assistant',
        id: 'morse-assistant-2',
        at: 4,
        text: 'second answer',
        thinking: '',
        streaming: false,
      },
    ];
  }

  /** A live session showing exactly these rows, without sending anything. */
  async function openWith(h: Harness, items: TranscriptItem[]): Promise<void> {
    await h.controller.start();
    await h.controller.handleClientMessage({
      type: 'session/activate',
      payload: { sessionId: 'sess-1', cwd: WORKSPACE.cwd },
    });
    h.transcripts.seed('sess-1', items);
  }

  function warns(h: Harness): Extract<HostToClientMessage, { type: 'notice' }>[] {
    return h.messages.filter(
      (message): message is Extract<HostToClientMessage, { type: 'notice' }> =>
        message.type === 'notice' && message.payload.level === 'warn',
    );
  }

  it('branches before the next prompt, keeping the answer', async () => {
    const h = harness({
      userMessages: [
        { entryId: 'entry-1', text: 'first' },
        { entryId: 'entry-2', text: 'second' },
      ],
      fork: { text: 'second', sessionId: 'sess-2' },
    });
    await openWith(h, transcript());
    const forkActive = vi.spyOn(h.registry, 'forkActive');
    const prompt = vi.spyOn(h.chat, 'prompt');
    h.messages.length = 0;

    await h.controller.handleClientMessage({
      type: 'chat/branch',
      payload: { itemId: 'morse-assistant-1' },
    });

    // The cut is before the *next* prompt: the answer it branches after survives.
    expect(forkActive).toHaveBeenCalledWith('entry-2', 'sess-1');
    // Nothing is sent and nothing is seeded: the reader types what comes next.
    expect(prompt).not.toHaveBeenCalled();
    expect(h.messages.some((message) => message.type === 'composer/seed')).toBe(false);
    expect(h.transcripts.items('sess-1')).toEqual([]);
    expect(h.transcripts.items('sess-2').map((item) => item.id)).toEqual([
      'morse-user-1',
      'morse-assistant-1',
    ]);
  });

  it('gives the prompt after a branch a fresh id, so editing it cuts at its own entry', async () => {
    const userMessages: AgentUserMessage[] = [
      { entryId: 'entry-1', text: 'hello' },
      { entryId: 'entry-2', text: 'second' },
    ];
    const h = harness({ userMessages, fork: { text: 'second', sessionId: 'sess-2' } });
    await h.controller.start();
    await h.controller.handleClientMessage({ type: 'chat/prompt', payload: { text: 'hello' } });
    h.transcripts.seed('sess-1', [
      {
        kind: 'assistant',
        id: 'sess-1#history-0-0',
        at: 2,
        text: 'first answer',
        thinking: '',
        streaming: false,
      },
    ]);
    await h.controller.handleClientMessage({ type: 'chat/prompt', payload: { text: 'second' } });
    h.messages.length = 0;

    await h.controller.handleClientMessage({
      type: 'chat/branch',
      payload: { itemId: 'sess-1#history-0-0' },
    });

    // The branch's projector is new; its counter must resume past the rows it
    // was seeded with, or the next prompt re-issues an id already on screen.
    userMessages.push({ entryId: 'entry-3', text: 'third' });
    await h.controller.handleClientMessage({ type: 'chat/prompt', payload: { text: 'third' } });

    const items = h.transcripts.items('sess-2');
    const ids = items.map((item) => item.id);
    expect(new Set(ids).size).toBe(ids.length);
    const newestPrompt = items.filter((item) => item.kind === 'user').at(-1);
    expect(newestPrompt?.id).not.toBe('morse-user-1');

    // A duplicate id used to resolve to the *kept* prompt's entry: the edit
    // would revert to an older turn instead of the one the reader clicked.
    const rewriteActive = vi.spyOn(h.registry, 'rewriteActive');
    h.messages.length = 0;
    await h.controller.handleClientMessage({
      type: 'chat/edit',
      payload: { itemId: newestPrompt?.id ?? '', text: 'third!' },
    });
    expect(rewriteActive.mock.calls[0]?.[0]).toBe('entry-3');
  });

  it('refuses a mid-turn answer: a later answer or tool call means it is not final', async () => {
    const h = harness({ clone: { sessionId: 'sess-2' } });
    await openWith(h, [
      { kind: 'user', id: 'morse-user-1', at: 1, text: 'first' },
      {
        kind: 'assistant',
        id: 'morse-assistant-1',
        at: 2,
        text: 'thinking out loud',
        thinking: '',
        streaming: false,
      },
      { kind: 'tool', id: 'morse-tool-1', at: 3, name: 'bash', title: 'ls', status: 'ok' },
      {
        kind: 'assistant',
        id: 'morse-assistant-2',
        at: 4,
        text: 'the real answer',
        thinking: '',
        streaming: false,
      },
    ]);
    const forkActive = vi.spyOn(h.registry, 'forkActive');
    const cloneActive = vi.spyOn(h.registry, 'cloneActive');
    h.messages.length = 0;

    await h.controller.handleClientMessage({
      type: 'chat/branch',
      payload: { itemId: 'morse-assistant-1' },
    });

    expect(warns(h)).toHaveLength(1);
    expect(forkActive).not.toHaveBeenCalled();
    expect(cloneActive).not.toHaveBeenCalled();
    expect(h.transcripts.items('sess-1')).toHaveLength(4);
  });

  it('clones when the answer is the last one', async () => {
    const h = harness({ clone: { sessionId: 'sess-2' } });
    await openWith(h, transcript().slice(0, 2));
    const cloneActive = vi.spyOn(h.registry, 'cloneActive');
    const forkActive = vi.spyOn(h.registry, 'forkActive');
    h.messages.length = 0;

    await h.controller.handleClientMessage({
      type: 'chat/branch',
      payload: { itemId: 'morse-assistant-1' },
    });

    // Nothing follows the answer, so there is no prompt to cut before: the
    // conversation is copied at its tip and keeps every row.
    expect(cloneActive).toHaveBeenCalledWith('sess-1');
    expect(forkActive).not.toHaveBeenCalled();
    expect(h.transcripts.items('sess-1')).toEqual([]);
    expect(h.transcripts.items('sess-2').map((item) => item.id)).toEqual([
      'morse-user-1',
      'morse-assistant-1',
    ]);
    expect(h.messages.some((message) => message.type === 'composer/seed')).toBe(false);
  });

  it('refuses a branch while the agent is streaming', async () => {
    const h = harness({ fork: { text: 'second', sessionId: 'sess-2' }, streaming: true });
    await openWith(h, transcript());
    const forkActive = vi.spyOn(h.registry, 'forkActive');
    const cloneActive = vi.spyOn(h.registry, 'cloneActive');
    h.messages.length = 0;

    await h.controller.handleClientMessage({
      type: 'chat/branch',
      payload: { itemId: 'morse-assistant-1' },
    });

    expect(warns(h)).toHaveLength(1);
    expect(forkActive).not.toHaveBeenCalled();
    expect(cloneActive).not.toHaveBeenCalled();
  });

  it('leaves everything alone when the engine cancels the clone', async () => {
    const h = harness();
    await openWith(h, transcript().slice(0, 2));
    const cloneActive = vi.spyOn(h.registry, 'cloneActive');
    h.messages.length = 0;

    await h.controller.handleClientMessage({
      type: 'chat/branch',
      payload: { itemId: 'morse-assistant-1' },
    });

    // It really asked the engine, and the engine's refusal is what stopped it.
    expect(cloneActive).toHaveBeenCalledTimes(1);
    expect(warns(h)).toHaveLength(1);
    // No re-key, no dropped branch, no new session row.
    expect(h.registry.hotKeys()).toEqual(['sess-1']);
    expect(h.transcripts.items('sess-1').map((item) => item.id)).toEqual([
      'morse-user-1',
      'morse-assistant-1',
    ]);
    expect(h.transcripts.items('sess-2')).toEqual([]);
  });

  it('refuses a prompt row: a branch starts after an answer', async () => {
    const h = harness({ fork: { text: 'second', sessionId: 'sess-2' } });
    await openWith(h, transcript());
    const forkActive = vi.spyOn(h.registry, 'forkActive');
    h.messages.length = 0;

    await h.controller.handleClientMessage({
      type: 'chat/branch',
      payload: { itemId: 'morse-user-1' },
    });

    expect(warns(h)).toHaveLength(1);
    expect(forkActive).not.toHaveBeenCalled();
    expect(h.transcripts.items('sess-1')).toHaveLength(4);
  });

  it('refuses a row that is gone', async () => {
    const h = harness({ fork: { text: 'second', sessionId: 'sess-2' } });
    await openWith(h, transcript());
    const forkActive = vi.spyOn(h.registry, 'forkActive');
    h.messages.length = 0;

    await h.controller.handleClientMessage({
      type: 'chat/branch',
      payload: { itemId: 'morse-assistant-gone' },
    });

    expect(warns(h)).toHaveLength(1);
    expect(forkActive).not.toHaveBeenCalled();
  });

  it('refuses an answer whose next prompt the agent has no entry for', async () => {
    // The engine lists no user message at all while the transcript has rows:
    // there is no point in its history to branch before.
    const h = harness({ fork: { text: 'second', sessionId: 'sess-2' } });
    await openWith(h, transcript());
    const forkActive = vi.spyOn(h.registry, 'forkActive');
    h.messages.length = 0;

    await h.controller.handleClientMessage({
      type: 'chat/branch',
      payload: { itemId: 'morse-assistant-1' },
    });

    expect(warns(h)).toHaveLength(1);
    expect(forkActive).not.toHaveBeenCalled();
  });
});

/**
 * The bug these tests lock down: the hot-session LRU retired the coldest entry
 * even while it was answering, so a host running more sessions than the limit —
 * several projects in parallel, which is the browser host's whole point — killed
 * the agent that was mid-answer instead of an idle one.
 */
/**
 * The bug these tests lock down: the navigator builds its project groups from
 * `project/list` and drops every session whose cwd is not in it. The list was
 * only ever sent on a handshake or an explicit request, so a brand-new project —
 * and every session inside a project missing from the last list — stayed
 * invisible until the user hit refresh.
 */
describe('HostSessionController project list', () => {
  it('refreshes project/list with every session list, so a new project appears without a refresh', async () => {
    const messages: HostToClientMessage[] = [];
    const catalogSessions = [
      {
        id: 'sess-other',
        title: 'Other work',
        cwd: '/work/other',
        updatedAt: 5,
        messageCount: 1,
      },
    ];
    const registry = new SessionRegistry({
      factory: { create: () => Promise.resolve(fakeGateway({ sessionId: 'sess-other' })) },
      catalog: { list: () => Promise.resolve(catalogSessions) },
      defaultWorkspace: WORKSPACE,
      logger: silentLogger,
    });
    const chat = new ChatService({ agent: registry, logger: silentLogger });
    const controller = new HostSessionController({
      services: { registry, chat },
      capabilities: CAPABILITIES,
      emit: (message) => messages.push(message),
      logger: silentLogger,
      transcripts: new SessionTranscriptStore(),
      autoOpen: false,
      scope: { kind: 'global' },
    });
    await controller.start();
    messages.length = 0;

    // The navigator asks for sessions after a change; the project list has to
    // ride along or the group has nothing to place the session in.
    await controller.handleClientMessage({ type: 'session/list', payload: {} });

    const paths = messages
      .filter(
        (message): message is Extract<HostToClientMessage, { type: 'project/list' }> =>
          message.type === 'project/list',
      )
      .at(-1)
      ?.payload.projects.map((project) => project.path);
    expect(paths).toContain('/work/other');
  });

  it("answers a scoped session/list with that project's next page and a hasMore flag", async () => {
    const messages: HostToClientMessage[] = [];
    let pageCalls: { cwd: string; offset?: number; limit?: number }[] = [];
    const registry = new SessionRegistry({
      factory: { create: () => Promise.resolve(fakeGateway({ sessionId: 'sess-busy' })) },
      catalog: {
        list: () =>
          Promise.resolve([
            { id: 's1', title: 'one', cwd: '/work/busy', updatedAt: 1, messageCount: 1 },
          ]),
        countByProject: () => Promise.resolve(new Map([['/work/busy', 3]])),
        listPage: (options) => {
          pageCalls.push(options);
          return Promise.resolve({
            sessions: [
              { id: 's2', title: 'two', cwd: '/work/busy', updatedAt: 2, messageCount: 1 },
              { id: 's3', title: 'three', cwd: '/work/busy', updatedAt: 3, messageCount: 1 },
            ],
            hasMore: false,
          });
        },
      },
      defaultWorkspace: WORKSPACE,
      logger: silentLogger,
    });
    const chat = new ChatService({ agent: registry, logger: silentLogger });
    const controller = new HostSessionController({
      services: { registry, chat },
      capabilities: CAPABILITIES,
      emit: (message) => messages.push(message),
      logger: silentLogger,
      transcripts: new SessionTranscriptStore(),
      autoOpen: false,
      scope: { kind: 'global' },
    });
    await controller.start();

    // The first full list reports the project holds more than its page.
    await controller.handleClientMessage({ type: 'session/list', payload: {} });
    const first = messages
      .filter(
        (message): message is Extract<HostToClientMessage, { type: 'session/list' }> =>
          message.type === 'session/list',
      )
      .at(-1);
    expect(first?.payload.hasMoreByProject?.['/work/busy']).toBe(true);

    messages.length = 0;
    await controller.handleClientMessage({
      type: 'session/list',
      payload: { cwd: '/work/busy' },
    });
    const page = messages
      .filter(
        (message): message is Extract<HostToClientMessage, { type: 'session/list' }> =>
          message.type === 'session/list',
      )
      .at(-1);
    expect(page?.payload.cwd).toBe('/work/busy');
    expect(page?.payload.sessions.map((session) => session.id)).toEqual(['s2', 's3']);
    expect(page?.payload.hasMore).toBe(false);
    // The host owns the offset: the first page delivered one session, so the next
    // call resumes at 1 rather than at zero.
    expect(pageCalls).toEqual([{ cwd: '/work/busy', offset: 1 }]);
  });

  it('answers searchSessions from the whole catalog, scoped to the host', async () => {
    const messages: HostToClientMessage[] = [];
    const registry = new SessionRegistry({
      factory: { create: () => Promise.resolve(fakeGateway({ sessionId: 'sess-busy' })) },
      catalog: {
        list: () => Promise.resolve([]),
        search: (query: string) =>
          Promise.resolve(
            [
              {
                id: 'a',
                title: 'Deploy the parser',
                cwd: '/work/allowed',
                updatedAt: 1,
                messageCount: 1,
              },
              {
                id: 'b',
                title: 'Deploy the server',
                cwd: '/work/outside',
                updatedAt: 2,
                messageCount: 1,
              },
            ].filter((session) => session.title.toLowerCase().includes(query.toLowerCase())),
          ),
      },
      defaultWorkspace: WORKSPACE,
      logger: silentLogger,
    });
    const chat = new ChatService({ agent: registry, logger: silentLogger });
    const controller = new HostSessionController({
      services: { registry, chat },
      capabilities: CAPABILITIES,
      emit: (message) => messages.push(message),
      logger: silentLogger,
      transcripts: new SessionTranscriptStore(),
      autoOpen: false,
      scope: { kind: 'workspace', roots: ['/work/allowed'] },
    });
    await controller.start();
    messages.length = 0;

    await controller.handleClientMessage({
      type: 'host/command',
      payload: { command: 'searchSessions', args: { query: 'deploy' }, requestId: 'r1' },
    });

    const result = messages
      .filter(
        (message): message is Extract<HostToClientMessage, { type: 'host/command/result' }> =>
          message.type === 'host/command/result',
      )
      .at(-1);
    expect(result?.payload.ok).toBe(true);
    // The out-of-scope match is filtered out, and the allowed one is returned.
    expect(
      (result?.payload.data as { sessions: { id: string }[] }).sessions.map((s) => s.id),
    ).toEqual(['a']);
  });

  it('re-reads commands when the palette asks, and skips a host that cannot', async () => {
    const refreshed: number[] = [];
    const h = harness({
      refreshCommands: () => {
        refreshed.push(1);
        return Promise.resolve();
      },
    });
    await h.controller.start();
    // A draft has no gateway yet; the first prompt spawns the active one.
    await h.controller.handleClientMessage({ type: 'chat/prompt', payload: { text: 'hi' } });

    await h.controller.handleClientMessage({ type: 'commands/refresh', payload: {} });

    expect(refreshed).toHaveLength(1);

    // A gateway without the optional method: the message is a no-op, not an error.
    const plain = harness();
    await plain.controller.start();
    await plain.controller.handleClientMessage({ type: 'chat/prompt', payload: { text: 'hi' } });
    await expect(
      plain.controller.handleClientMessage({ type: 'commands/refresh', payload: {} }),
    ).resolves.toBeUndefined();
  });

  it("tells host commands which workspace the client is viewing, not the registry's active session", async () => {
    const seen: { command: string; cwd: string }[] = [];
    const messages: HostToClientMessage[] = [];
    const registry = new SessionRegistry({
      factory: { create: () => Promise.resolve(fakeGateway()) },
      catalog: { list: () => Promise.resolve([]) },
      defaultWorkspace: WORKSPACE,
      logger: silentLogger,
    });
    const chat = new ChatService({ agent: registry, logger: silentLogger });
    const controller = new HostSessionController({
      services: { registry, chat },
      capabilities: CAPABILITIES,
      emit: (message) => messages.push(message),
      logger: silentLogger,
      transcripts: new SessionTranscriptStore(),
      autoOpen: false,
      scope: { kind: 'global' },
      onHostCommand: (command, _args, context) => {
        seen.push({ command, cwd: context?.cwd ?? '' });
        return Promise.resolve({ files: [] });
      },
    });
    await controller.start();

    // A draft for another project: no session is opened, so the registry still
    // has no active key to read a cwd from. The browser host used to fall back to
    // the default workspace and cache the wrong `@` list.
    await controller.handleClientMessage({ type: 'session/new', payload: { cwd: '/work/other' } });
    await controller.handleClientMessage({
      type: 'host/command',
      payload: { command: 'listFiles', requestId: 'r1' },
    });

    expect(seen.at(-1)).toEqual({ command: 'listFiles', cwd: '/work/other' });
  });

  it('answers a failed host command without appending it to the transcript', async () => {
    const messages: HostToClientMessage[] = [];
    const registry = new SessionRegistry({
      factory: { create: () => Promise.resolve(fakeGateway({ sessionId: 'sess-1' })) },
      catalog: { list: () => Promise.resolve([]) },
      defaultWorkspace: WORKSPACE,
      logger: silentLogger,
    });
    const chat = new ChatService({ agent: registry, logger: silentLogger });
    const transcripts = new SessionTranscriptStore();
    const controller = new HostSessionController({
      services: { registry, chat },
      capabilities: CAPABILITIES,
      emit: (message) => messages.push(message),
      logger: silentLogger,
      transcripts,
      autoOpen: false,
      scope: { kind: 'global' },
      onHostCommand: () =>
        Promise.reject(new Error("ENOENT: no such file or directory, scandir '/gone'")),
    });
    await controller.start();
    // A live session whose transcript a failure used to be appended to.
    await controller.handleClientMessage({ type: 'chat/prompt', payload: { text: 'hi' } });
    await controller.handleClientMessage({
      type: 'host/command',
      payload: { command: 'listDirectories', requestId: 'r1' },
    });

    // The caller is told the value is missing: typing an unfinished or wrong
    // folder must land as the picker's inline message, not as conversation.
    const result = messages.find((message) => message.type === 'host/command/result');
    expect(result?.type === 'host/command/result' ? result.payload.ok : undefined).toBe(false);
    const key = registry.activeKeyOf();
    const items = key === undefined ? [] : transcripts.items(key);
    expect(items.some((item) => item.kind === 'notice' && item.level === 'error')).toBe(false);
  });
});

/**
 * The reload control's wire command and the draft probe's identity. A reload
 * re-reads an engine's own config, so it must refuse to land under a running
 * turn until the reader confirms, and the empty panel must probe the project and
 * mode the reader actually drafted — otherwise its model describes the wrong one.
 */
describe('HostSessionController agent config reload and draft probe', () => {
  const modes: AgentMode[] = [
    { id: 'build', name: 'Build', default: true },
    { id: 'plan', name: 'Plan' },
  ];
  const base = (): AgentSessionState => ({
    workspace: WORKSPACE,
    thinkingLevel: 'off',
    availableModels: [],
    availableThinkingLevels: [],
    availableCommands: [],
    streaming: false,
  });

  it('warns before reloading agent config while a session runs', async () => {
    const h = harness({ streaming: true, reloadConfig: true });
    await withOpenSession(h);

    await h.controller.handleClientMessage({
      type: 'host/command',
      payload: { command: 'reloadAgentConfig', requestId: 'r1' },
    });

    expect(resultOf(h.messages, 'r1')).toEqual({
      reloaded: false,
      requiresConfirmation: true,
      running: 1,
    });
    expect(h.reloads()).toBe(0);
    // Nothing was re-read, so nothing claims it was.
    expect(
      h.messages.some((message) => message.type === 'notice' && message.payload.level === 'info'),
    ).toBe(false);
  });

  it('forces the reload and re-probes the draft', async () => {
    const refreshed: number[] = [];
    const h = harness({
      streaming: true,
      reloadConfig: true,
      probeState: () => base(),
      refreshConfig: () => {
        refreshed.push(1);
        return Promise.resolve();
      },
    });
    await withOpenSession(h);
    // Back to an empty panel: the draft in front is what has a catalog to re-probe.
    await h.controller.handleClientMessage({ type: 'session/new', payload: {} });
    const before = h.probes();

    await h.controller.handleClientMessage({
      type: 'host/command',
      payload: { command: 'reloadAgentConfig', args: { force: true }, requestId: 'r1' },
    });

    expect(h.reloads()).toBe(1);
    // The reload names the project whose config it re-read.
    expect(h.reloadInputs().at(-1)).toMatchObject({ cwd: WORKSPACE.cwd });
    expect(resultOf(h.messages, 'r1')).toMatchObject({ reloaded: true });
    // The warm session behind the draft re-read its own config, and the draft
    // pickers were probed again against the reloaded one.
    expect(refreshed).toHaveLength(1);
    expect(h.probes()).toBeGreaterThan(before);
    expect(
      h.messages.some(
        (message) =>
          message.type === 'notice' &&
          message.payload.level === 'info' &&
          message.payload.text.includes('configuration reloaded'),
      ),
    ).toBe(true);
  });

  it('probes a draft with the drafted project and mode', async () => {
    const h = harness({
      probeState: () => ({ ...base(), mode: 'plan', availableModes: modes }),
      scope: { kind: 'global' },
    });
    await h.controller.handleClientMessage({
      type: 'session/new',
      payload: { cwd: '/work/other' },
    });
    await h.controller.handleClientMessage({ type: 'mode/set', payload: { mode: 'plan' } });

    expect(h.createdProbe().workspace.cwd).toBe('/work/other');
    expect(h.createdProbe().mode).toBe('plan');
  });

  it('drops a slow probe for a mode the reader already left', async () => {
    let releaseBuild: (() => void) | undefined;
    // Each mode names its own effective model, so a stale catalog is visible.
    const catalogOf = (mode: string | undefined): AgentSessionState => {
      const id = mode === 'build' ? 'build-model' : 'plan-model';
      return {
        ...base(),
        ...(mode === undefined ? {} : { mode }),
        availableModes: modes,
        availableModels: [{ provider: 'fake', id, name: id }],
      };
    };
    const h = harness({
      probeState: (_model, _engine, mode) => catalogOf(mode),
      probeGate: (call) =>
        call === 2
          ? new Promise<void>((resolve) => {
              releaseBuild = resolve;
            })
          : Promise.resolve(),
    });
    // `enterDraft` awaits its probe, so the mode pick has a catalog to validate.
    await h.controller.handleClientMessage({ type: 'session/new', payload: {} });

    // The build pick's probe parks; the reader moves on to plan before it lands.
    const pickingBuild = h.controller.handleClientMessage({
      type: 'mode/set',
      payload: { mode: 'build' },
    });
    await Promise.resolve();
    await h.controller.handleClientMessage({ type: 'mode/set', payload: { mode: 'plan' } });
    releaseBuild?.();
    await pickingBuild;

    // The build catalog must not replace plan's: the pickers would name the
    // wrong agent's model, and the next prompt would open under build.
    expect(h.lastState()?.availableModels?.map((model) => model.id)).toEqual(['plan-model']);
  });

  it('drops a drafted mode the reloaded config no longer offers', async () => {
    let reloaded = false;
    const h = harness({
      reloadConfig: true,
      // Each mode names its own effective model, so a probe left on the dropped
      // mode is visible in the pill instead of hiding behind a shared default.
      probeState: (_model, _engine, mode) => {
        const id = mode === 'plan' ? 'plan-model' : 'build-model';
        return {
          ...base(),
          ...(mode === undefined ? {} : { mode }),
          availableModes: reloaded ? [modes[0]] : modes,
          availableModels: [{ provider: 'fake', id, name: id }],
          model: { provider: 'fake', id, name: id },
        };
      },
    });
    await h.controller.start();
    // `enterDraft` awaits its probe, so the mode pick has a catalog to validate.
    await h.controller.handleClientMessage({ type: 'session/new', payload: {} });
    await h.controller.handleClientMessage({ type: 'mode/set', payload: { mode: 'plan' } });
    expect(h.lastState()?.mode).toBe('plan');
    expect(h.lastState()?.model?.id).toBe('plan-model');

    // The edited config removed the agent plan named; the reload must drop it
    // rather than open the next prompt under a mode the engine no longer has.
    reloaded = true;
    await h.controller.handleClientMessage({
      type: 'host/command',
      payload: { command: 'reloadAgentConfig', requestId: 'r1' },
    });

    expect(resultOf(h.messages, 'r1')).toMatchObject({ reloaded: true });
    expect(h.lastState()?.mode).toBeUndefined();
    expect(h.lastState()?.availableModes?.map((mode) => mode.id)).toEqual(['build']);
    // The mode pill now names the new default agent, so the model pill must
    // describe that agent's model — not the dropped plan's, and not the
    // server's own fallback.
    expect(h.lastState()?.model?.id).toBe('build-model');
  });

  it('answers a failed reload with ok:false and no success notice', async () => {
    const h = harness({
      reloadConfig: true,
      reloadConfigError: new Error('the server answered 500'),
    });
    await h.controller.start();
    await h.controller.handleClientMessage({
      type: 'host/command',
      payload: { command: 'reloadAgentConfig', requestId: 'r1' },
    });

    const answer = h.messages.find(
      (message) => message.type === 'host/command/result' && message.payload.requestId === 'r1',
    );
    expect(answer).toMatchObject({
      payload: { ok: false, error: 'The agent configuration could not be reloaded.' },
    });
    // A failed reload says so on the notice channel too, and never announces
    // the success it did not have.
    expect(
      h.messages.some(
        (message) =>
          message.type === 'notice' &&
          message.payload.level === 'error' &&
          message.payload.text === 'The agent configuration could not be reloaded.',
      ),
    ).toBe(true);
    expect(
      h.messages.some(
        (message) =>
          message.type === 'notice' &&
          message.payload.level === 'info' &&
          message.payload.text.includes('configuration reloaded'),
      ),
    ).toBe(false);
  });
});

describe('SessionRegistry keeps every session live', () => {
  /** Session ids in spawn order, with a live state a test can flip. */
  function registryWith() {
    const records = new Map<string, AgentSessionState>();
    const disposed: string[] = [];
    let spawned = 0;
    const factory: AgentGatewayFactory = {
      create: () => {
        spawned += 1;
        const sessionId = `sess-${spawned}`;
        const record: AgentSessionState = {
          workspace: WORKSPACE,
          thinkingLevel: 'off',
          availableModels: [],
          availableThinkingLevels: [],
          availableCommands: [],
          streaming: false,
          sessionId,
        };
        records.set(sessionId, record);
        return Promise.resolve({
          ...fakeGateway({ sessionId }),
          // The registry caches the state it opened with: hand it the same live
          // object so flipping `streaming` here is what the registry reads.
          state: () => Promise.resolve(record),
          dispose: () => {
            disposed.push(sessionId);
            return Promise.resolve();
          },
        });
      },
    };
    const registry = new SessionRegistry({
      factory,
      catalog: { list: () => Promise.resolve([]) },
      defaultWorkspace: WORKSPACE,
      logger: silentLogger,
    });
    return { registry, records, disposed };
  }

  it('keeps every session live however many open: no limit, no eviction', async () => {
    const { registry, disposed } = registryWith();
    const first = await registry.open({ workspace: WORKSPACE });
    const second = await registry.open({ workspace: WORKSPACE });
    const third = await registry.open({ workspace: WORKSPACE });

    expect(disposed).toEqual([]);
    expect(registry.hotKeys()).toEqual([first.key, second.key, third.key]);
  });

  it('a streaming session and an idle one both stay live', async () => {
    const { registry, records, disposed } = registryWith();
    const running = await registry.open({ workspace: WORKSPACE });
    const idle = await registry.open({ workspace: WORKSPACE });
    records.get(running.key)!.streaming = true;

    await registry.open({ workspace: WORKSPACE });

    expect(disposed).toEqual([]);
    expect(registry.hotKeys()).toContain(running.key);
    expect(registry.hotKeys()).toContain(idle.key);
  });

  it('an explicit close still disposes the process and drops the key', async () => {
    const { registry, disposed } = registryWith();
    const first = await registry.open({ workspace: WORKSPACE });
    const second = await registry.open({ workspace: WORKSPACE });

    await registry.close(first.key);

    expect(disposed).toEqual([first.key]);
    expect(registry.hotKeys()).toEqual([second.key]);
  });
});

/**
 * The warm-transcript lifetime: the store is a singleton that outlives every
 * client, and without a hot limit nothing retires sessions on its own — so an
 * explicit close or delete is what drops a transcript. `bindTranscriptsToRegistry`
 * closes that gap at the one place every departure flows through.
 */
describe('warm transcripts follow the registry live set', () => {
  function registryAndStore() {
    const records = new Map<string, AgentSessionState>();
    let spawned = 0;
    const factory: AgentGatewayFactory = {
      create: () => {
        spawned += 1;
        const sessionId = `sess-${spawned}`;
        const record: AgentSessionState = {
          workspace: WORKSPACE,
          thinkingLevel: 'off',
          availableModels: [],
          availableThinkingLevels: [],
          availableCommands: [],
          streaming: false,
          sessionId,
        };
        records.set(sessionId, record);
        return Promise.resolve({
          ...fakeGateway({ sessionId }),
          state: () => Promise.resolve(record),
        });
      },
    };
    const registry = new SessionRegistry({
      factory,
      catalog: {
        list: () => Promise.resolve([]),
        remove: () => Promise.resolve(),
      },
      defaultWorkspace: WORKSPACE,
      logger: silentLogger,
    });
    const transcripts = new SessionTranscriptStore();
    const detach = bindTranscriptsToRegistry(registry, transcripts);
    return { registry, transcripts, detach };
  }

  it('keeps transcripts for every live session: nothing is retired behind the client', async () => {
    const { registry, transcripts } = registryAndStore();
    const first = await registry.open({ workspace: WORKSPACE });
    transcripts.userPrompt(first.key, 'the first conversation');
    const second = await registry.open({ workspace: WORKSPACE });
    transcripts.userPrompt(second.key, 'the second conversation');

    // No limit, no eviction: both projectors stay, both readable.
    expect(registry.hotKeys()).toEqual([first.key, second.key]);
    expect(transcripts.size).toBe(2);
    expect(transcripts.items(first.key)).not.toEqual([]);
    expect(transcripts.items(second.key)).not.toEqual([]);
  });

  it('clears the transcript and paging cursor on an explicit close', async () => {
    const { registry, transcripts } = registryAndStore();
    const closed = await registry.open({ workspace: WORKSPACE });
    const kept = await registry.open({ workspace: WORKSPACE });
    transcripts.userPrompt(closed.key, 'x');
    transcripts.userPrompt(kept.key, 'y');
    transcripts.setHistoryCursor(closed.key, { before: 'cursor-1', hasOlder: true });

    await registry.close(closed.key);

    expect(transcripts.size).toBe(1);
    expect(transcripts.items(closed.key)).toEqual([]);
    expect(transcripts.historyCursor(closed.key)).toEqual({ hasOlder: false });
    expect(registry.hotKeys()).toEqual([kept.key]);
  });

  it('clears the transcript on an explicit delete', async () => {
    const { registry, transcripts } = registryAndStore();
    const removed = await registry.open({ workspace: WORKSPACE });
    transcripts.userPrompt(removed.key, 'y');

    await registry.remove(removed.key);
    expect(transcripts.size).toBe(0);
  });

  it('detaching the binding stops cleanup and disposes the store', async () => {
    const { registry, transcripts, detach } = registryAndStore();
    const first = await registry.open({ workspace: WORKSPACE });
    transcripts.userPrompt(first.key, 'kept');

    // The returned detach both unsubscribes and disposes the store: once a host
    // tears down the binding, there is no longer anything warm to keep.
    detach();
    expect(transcripts.size).toBe(0);

    // A later close finds no listener, so it cannot clear a store that is
    // already gone — and the registry itself stays usable.
    const second = await registry.open({ workspace: WORKSPACE });
    transcripts.userPrompt(second.key, 'still here');
    expect(transcripts.size).toBe(1);
  });

  it('does not fire a removal for a fork, which re-homes the transcript instead', async () => {
    // A fork re-keys the running session (pi reuses the subprocess), and the
    // controller re-homes the transcript with `transcripts.move`. A removal here
    // would wrongly wipe the conversation that just moved, so the registry must
    // announce only real departures — close/delete/eviction.
    const { registry, transcripts } = registryAndStore();
    const removals: string[] = [];
    registry.onRemoval((key) => removals.push(key));
    const first = await registry.open({ workspace: WORKSPACE });
    transcripts.userPrompt(first.key, 'before the fork');

    // The fake gateway cancels unless a fork is configured, and a cancelled
    // fork leaves the session untouched — the point is that neither path
    // announces a removal.
    await registry.forkActive('entry-1');

    expect(removals).toEqual([]);
    expect(transcripts.size).toBe(1);
  });
});

/** A hand-driven shell: the test writes keystrokes and pushes output at will. */
function fakeTerminal(options: { replay?: string } = {}) {
  const writes: string[] = [];
  const opened: { cwd: string; cols: number; rows: number }[] = [];
  const sinks: TerminalSink[] = [];
  let buffer = options.replay ?? '';
  let killed = false;
  let detaches = 0;
  const backend: TerminalBackend = {
    attach(_terminalId, nextOptions, nextSink) {
      opened.push(nextOptions);
      sinks.push(nextSink);
      return {
        replay: buffer,
        write: (data) => writes.push(data),
        resize: () => undefined,
        detach: () => {
          detaches += 1;
        },
      };
    },
    close: () => {
      killed = true;
      // The real backend drops the scrollback here, so a restart does not replay it.
      buffer = '';
    },
  };
  return {
    backend,
    writes,
    opened,
    sinks,
    isKilled: () => killed,
    detaches: () => detaches,
    output: (data: string) => sinks.at(-1)?.output(data),
    end: (code?: number, error?: string) => sinks.at(-1)?.exit(code, error),
  };
}

describe('HostSessionController terminal', () => {
  function controller(messages: HostToClientMessage[], terminal?: TerminalBackend) {
    const registry = new SessionRegistry({
      factory: { create: () => Promise.resolve(fakeGateway()) },
      catalog: { list: () => Promise.resolve([]) },
      defaultWorkspace: WORKSPACE,
      logger: silentLogger,
    });
    const chat = new ChatService({ agent: registry, logger: silentLogger });
    return new HostSessionController({
      services: { registry, chat },
      capabilities: CAPABILITIES,
      emit: (message) => messages.push(message),
      logger: silentLogger,
      transcripts: new SessionTranscriptStore(),
      autoOpen: false,
      scope: { kind: 'global' },
      ...(terminal ? { terminal } : {}),
    });
  }

  it('opens a shell in the viewing workspace and streams it', async () => {
    const messages: HostToClientMessage[] = [];
    const shell = fakeTerminal();
    const host = controller(messages, shell.backend);
    await host.start();

    await host.handleClientMessage({ type: 'terminal/open', payload: { terminalId: 't1' } });
    shell.output('hello\n');
    await host.handleClientMessage({
      type: 'terminal/input',
      payload: { terminalId: 't1', data: 'ls\n' },
    });

    expect(shell.opened[0]?.cwd).toBe(WORKSPACE.cwd);
    expect(shell.writes).toEqual(['ls\n']);
    expect(messages).toContainEqual({
      type: 'terminal/output',
      payload: { terminalId: 't1', data: 'hello\n' },
    });
  });

  it('kills the shell on close, but only detaches it when the client leaves', async () => {
    const messages: HostToClientMessage[] = [];
    const shell = fakeTerminal();
    const host = controller(messages, shell.backend);
    await host.start();

    await host.handleClientMessage({ type: 'terminal/open', payload: { terminalId: 't1' } });
    await host.handleClientMessage({ type: 'terminal/close', payload: { terminalId: 't1' } });
    expect(shell.isKilled()).toBe(true);

    // A shell still open when the connection goes away is left running: the host
    // owns it, and a reloaded page attaches to the same process.
    const second = fakeTerminal();
    const other = controller(messages, second.backend);
    await other.start();
    await other.handleClientMessage({ type: 'terminal/open', payload: { terminalId: 't2' } });
    await other.dispose();
    expect(second.isKilled()).toBe(false);
    expect(second.detaches()).toBe(1);
  });

  it('replays the scrollback a reattached shell produced while nobody watched', async () => {
    const messages: HostToClientMessage[] = [];
    const shell = fakeTerminal({ replay: 'earlier output\n' });
    const host = controller(messages, shell.backend);
    await host.start();

    await host.handleClientMessage({ type: 'terminal/open', payload: { terminalId: 't1' } });

    expect(messages).toContainEqual({
      type: 'terminal/output',
      payload: { terminalId: 't1', data: 'earlier output\n' },
    });
  });

  it('clears the scrollback when a shell is restarted on the same connection', async () => {
    const messages: HostToClientMessage[] = [];
    const shell = fakeTerminal({ replay: 'before the restart\n' });
    const host = controller(messages, shell.backend);
    await host.start();

    await host.handleClientMessage({ type: 'terminal/open', payload: { terminalId: 't1' } });
    shell.end(0);
    // Restart: the emulator still shows the old output, so replaying it would
    // duplicate the whole scrollback.
    messages.length = 0;
    await host.handleClientMessage({ type: 'terminal/open', payload: { terminalId: 't1' } });

    expect(shell.isKilled()).toBe(true);
    expect(messages.filter((message) => message.type === 'terminal/output')).toHaveLength(0);
  });

  it('reports a shell that could not start as an exit with the reason', async () => {
    const messages: HostToClientMessage[] = [];
    const host = controller(messages, {
      attach: () => Promise.reject(new Error('not allowed here')),
      close: () => undefined,
    });
    await host.start();

    await host.handleClientMessage({ type: 'terminal/open', payload: { terminalId: 't1' } });

    expect(messages).toContainEqual({
      type: 'terminal/exit',
      payload: { terminalId: 't1', code: undefined, error: 'not allowed here' },
    });
  });

  it('ignores the exit of a shell replaced under the same id', async () => {
    const messages: HostToClientMessage[] = [];
    const shells = fakeTerminal();
    const host = controller(messages, shells.backend);
    await host.start();

    // Open t1 twice: the second supersedes the first viewer and reattaches to
    // the same shell (it is not a new one and the shell keeps running).
    await host.handleClientMessage({ type: 'terminal/open', payload: { terminalId: 't1' } });
    await host.handleClientMessage({ type: 'terminal/open', payload: { terminalId: 't1' } });
    // The superseded viewer's shell reference ends late; that is not the news.
    shells.sinks[0]?.exit(1);

    expect(messages.filter((message) => message.type === 'terminal/exit')).toHaveLength(0);

    // The shell now holding the id still streams and reports.
    shells.sinks[1]?.output('still here\n');
    shells.sinks[1]?.exit(0);
    expect(messages).toContainEqual({
      type: 'terminal/output',
      payload: { terminalId: 't1', data: 'still here\n' },
    });
    expect(messages).toContainEqual({
      type: 'terminal/exit',
      payload: { terminalId: 't1', code: 0, error: undefined },
    });
  });

  it('reattaches a repeat open to the live shell instead of killing it', async () => {
    const messages: HostToClientMessage[] = [];
    const shell = fakeTerminal({ replay: 'earlier output\n' });
    const host = controller(messages, shell.backend);
    await host.start();

    await host.handleClientMessage({ type: 'terminal/open', payload: { terminalId: 't1' } });
    messages.length = 0;
    // A pane that remounted (a rebuilt view, a rebuilt panel) opens the same id
    // again. The shell must survive — only the superseded viewer is dropped.
    await host.handleClientMessage({ type: 'terminal/open', payload: { terminalId: 't1' } });

    expect(shell.isKilled()).toBe(false);
    expect(shell.detaches()).toBe(1);
    // A reattach replays the scrollback so the fresh emulator catches up.
    expect(messages).toContainEqual({
      type: 'terminal/output',
      payload: { terminalId: 't1', data: 'earlier output\n' },
    });
  });

  it('refuses a terminal when the host has no backend', async () => {
    const messages: HostToClientMessage[] = [];
    const host = controller(messages);
    await host.start();

    await host.handleClientMessage({ type: 'terminal/open', payload: { terminalId: 't1' } });

    expect(messages).toContainEqual({
      type: 'terminal/exit',
      payload: { terminalId: 't1', code: undefined, error: 'This host has no terminal.' },
    });
  });
});
describe('HostSessionController background prompts', () => {
  it('runs a session-addressed prompt in that session without switching the view', async () => {
    const messages: HostToClientMessage[] = [];
    const sent: { sessionId: string; text: string }[] = [];
    const factory: AgentGatewayFactory = {
      create: (options) => {
        const sessionId = options.sessionId ?? 'generated';
        const gateway = fakeGateway({ sessionId });
        return Promise.resolve({
          ...gateway,
          prompt: (text: string) => {
            sent.push({ sessionId, text });
            return Promise.resolve<PromptDisposition>('started');
          },
        });
      },
    };
    const registry = new SessionRegistry({
      factory,
      catalog: { list: () => Promise.resolve([]) },
      defaultWorkspace: WORKSPACE,
      logger: silentLogger,
    });
    const chat = new ChatService({ agent: registry, logger: silentLogger });
    const transcripts = new SessionTranscriptStore();
    const host = connect(registry, chat, transcripts, messages);

    // A background session first, then the one the panel shows.
    await registry.open({ sessionId: 'sess-a' });
    await host.handleClientMessage({
      type: 'session/activate',
      payload: { sessionId: 'sess-b', cwd: WORKSPACE.cwd },
    });

    await host.handleClientMessage({
      type: 'chat/prompt',
      payload: { text: 'queued follow-up', sessionKey: 'sess-a' },
    });

    // It reached the addressed session, and only that one.
    expect(sent).toEqual([{ sessionId: 'sess-a', text: 'queued follow-up' }]);
    // Its transcript got the user item; the panel never switched to it.
    expect(transcripts.items('sess-a')).toHaveLength(1);
    expect(registry.activeKeyOf()).toBe('sess-b');
    expect(lastStateOf(messages)?.sessionId).toBe('sess-b');
  });
});

/**
 * The transport fires every client message without awaiting the last, so a
 * prompt used to run in parallel with the model or thinking pick it followed.
 * A fast Enter — switching to a model that has no reasoning, then immediately
 * sending — could reach the agent before the switch settled, and the prompt was
 * answered by the previous model's settings. The controller now orders the
 * mutating messages; these lock that down.
 */
describe('HostSessionController ordering of settings and prompts', () => {
  interface Ordering {
    host: HostSessionController;
    /** Resolves the parked `setModel` so the switch can finish. */
    release(): void;
    /** Every model the agent was told to switch to, in order. */
    models: ModelRef[];
    /** Every prompt that reached the agent, in order, with the model it saw. */
    prompts: { text: string; model: string | undefined }[];
    /** The model the agent currently holds, as the fake gateway sees it. */
    current(): ModelRef | undefined;
  }

  async function ordering(): Promise<Ordering> {
    const messages: HostToClientMessage[] = [];
    const models: ModelRef[] = [];
    const prompts: { text: string; model: string | undefined }[] = [];
    let current: ModelRef | undefined;
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const factory: AgentGatewayFactory = {
      create: () => {
        const gateway = fakeGateway({ sessionId: 'sess-1' });
        return Promise.resolve({
          ...gateway,
          // The switch parks, like pi re-reading the new model's levels does;
          // a switch to `broken` fails outright, to prove the chain survives it.
          setModel: (model: ModelRef) => {
            models.push(model);
            if (model.id === 'broken') {
              return Promise.reject(new Error('set_model refused'));
            }
            return gate.then(() => {
              current = model;
            });
          },
          prompt: (text: string) => {
            prompts.push({ text, model: current?.id });
            return Promise.resolve<PromptDisposition>('started');
          },
        });
      },
    };
    const registry = new SessionRegistry({
      factory,
      catalog: { list: () => Promise.resolve([]) },
      defaultWorkspace: WORKSPACE,
      logger: silentLogger,
    });
    const chat = new ChatService({ agent: registry, logger: silentLogger });
    const host = connect(registry, chat, new SessionTranscriptStore(), messages);
    await host.start();
    await host.handleClientMessage({ type: 'chat/prompt', payload: { text: 'first' } });
    // Only the prompt under test should be parked against the gate; the session
    // is warm now and the next two messages are the ones being ordered.
    current = { provider: 'mock', id: 'reasoner', name: 'Reasoner' };
    prompts.length = 0;
    return {
      host,
      release: () => release?.(),
      models,
      prompts,
      current: () => current,
    };
  }

  it('holds a prompt behind a slow model switch instead of racing it', async () => {
    const h = await ordering();

    // Fired the way the transport does: neither awaited before the next.
    const switching = h.host.handleClientMessage({
      type: 'model/set',
      payload: { provider: 'mock', id: 'plain' },
    });
    const sending = h.host.handleClientMessage({
      type: 'chat/prompt',
      payload: { text: 'answer me' },
    });

    await Promise.resolve();
    // The switch is still in flight, so the prompt must not have reached the
    // agent — and must not have been answered by the old model.
    expect(h.models.map((model) => model.id)).toEqual(['plain']);
    expect(h.prompts).toEqual([]);

    h.release();
    await switching;
    await sending;

    // The prompt ran on the model it was meant to follow, not the previous one.
    expect(h.prompts).toEqual([{ text: 'answer me', model: 'plain' }]);
  });

  it('keeps the chain alive after a failed message, so the next prompt still sends', async () => {
    const h = await ordering();

    // A switch that fails: the chain must not wedge on the rejected message.
    const failing = h.host.handleClientMessage({
      type: 'model/set',
      payload: { provider: 'mock', id: 'broken' },
    });
    await failing.catch(() => undefined);

    await h.host.handleClientMessage({
      type: 'chat/prompt',
      payload: { text: 'still reaches the agent' },
    });

    expect(h.prompts.map((prompt) => prompt.text)).toContain('still reaches the agent');
  });
});

/**
 * An extension dialog (`ui.select`/`input`) belongs to the session that raised
 * it. The bug: it was routed through whatever session happened to be in front,
 * and a dialog raised in a background conversation was dropped entirely — its
 * pi process then waited forever. These tests drive a real per-session gateway
 * that can emit events, so both halves are checked.
 */
describe('HostSessionController session-scoped dialogs', () => {
  interface Controlled {
    gateway: AgentGateway;
    emit(event: AgentEvent): void;
    respond: ReturnType<typeof vi.fn>;
  }

  function controlled(sessionId: string): Controlled {
    const listeners: AgentEventListener[] = [];
    const respond = vi.fn(async () => undefined);
    const state: AgentSessionState = {
      workspace: WORKSPACE,
      thinkingLevel: 'off',
      availableModels: [],
      availableThinkingLevels: [],
      availableCommands: [],
      streaming: true,
      sessionId,
    };
    const gateway: AgentGateway = {
      subscribe(listener) {
        listeners.push(listener);
        return () => {
          const index = listeners.indexOf(listener);
          if (index >= 0) {
            listeners.splice(index, 1);
          }
        };
      },
      state: () => Promise.resolve(state),
      history: () => Promise.resolve({ entries: [], hasOlder: false }),
      prompt: () => Promise.resolve<PromptDisposition>('started'),
      userMessages: () => Promise.resolve([]),
      rewrite: () => Promise.resolve({ text: '', cancelled: true }),
      clone: () => Promise.resolve({ cancelled: true }),
      fork: () => Promise.resolve({ text: '', cancelled: true }),
      abort: () => Promise.resolve(),
      abortChild: vi.fn(async () => undefined),
      setModel: () => Promise.resolve(),
      setThinkingLevel: () => Promise.resolve(),
      compact: () => Promise.resolve(),
      respondToInteraction: respond,
      dispose: () => Promise.resolve(),
    };
    return {
      gateway,
      emit: (event) => {
        for (const listener of [...listeners]) {
          listener(event);
        }
      },
      respond,
    };
  }

  async function twoSessions(): Promise<{
    host: HostSessionController;
    messages: HostToClientMessage[];
    created: Controlled[];
  }> {
    const messages: HostToClientMessage[] = [];
    const created: Controlled[] = [];
    const factory: AgentGatewayFactory = {
      create: (options) => {
        const sessionId = options.sessionId ?? `generated-${created.length + 1}`;
        const session = controlled(sessionId);
        created.push(session);
        return Promise.resolve(session.gateway);
      },
    };
    const registry = new SessionRegistry({
      factory,
      catalog: { list: () => Promise.resolve([]) },
      defaultWorkspace: WORKSPACE,
      logger: silentLogger,
    });
    const chat = new ChatService({ agent: registry, logger: silentLogger });
    const transcripts = new SessionTranscriptStore();
    const host = connect(registry, chat, transcripts, messages);
    await host.start();
    // sess-a is the one in front; sess-b stays hot in the background.
    await registry.open({ sessionId: 'sess-a' });
    await registry.open({ sessionId: 'sess-b' });
    await host.handleClientMessage({
      type: 'session/activate',
      payload: { sessionId: 'sess-a', cwd: WORKSPACE.cwd },
    });
    return { host, messages, created };
  }

  it('holds a background dialog until its session is in front, then answers there', async () => {
    const { host, messages, created } = await twoSessions();
    const request: AgentInteractionRequest = {
      requestId: 'req-1',
      kind: 'input',
      title: 'What is your name?',
      placeholder: 'name',
    };

    created[1].emit({ type: 'agent/interaction', at: Date.now(), request });
    await Promise.resolve();

    // The background dialog did not steal the panel's single slot...
    expect(messages.some((message) => message.type === 'interaction/request')).toBe(false);
    // ...but the navigator can mark the session that is waiting on it.
    const activity = messages.filter((message) => message.type === 'session/activity').at(-1);
    const waiting = activity?.payload.sessions.find((s) => s.sessionKey === 'sess-b');
    expect(waiting?.needsInput).toBe(true);

    // Switching to it puts the dialog back in the slot...
    await host.handleClientMessage({
      type: 'session/activate',
      payload: { sessionId: 'sess-b', cwd: WORKSPACE.cwd },
    });
    const shown = messages.filter((message) => message.type === 'interaction/request').at(-1);
    expect(shown?.payload.requestId).toBe('req-1');

    // ...and the answer goes to the session that asked, not the previous one.
    await host.handleClientMessage({
      type: 'interaction/respond',
      payload: { requestId: 'req-1', value: 'Ada' },
    });
    expect(created[1].respond).toHaveBeenCalledTimes(1);
    expect(created[0].respond).not.toHaveBeenCalled();
    expect(
      messages.some(
        (message) =>
          message.type === 'interaction/dismiss' && message.payload.requestId === 'req-1',
      ),
    ).toBe(true);
  });

  /**
   * A subagent has no registry entry: the parent process runs it. Its liveness
   * is the parent's spawning tool row, so activity must report the child while
   * that row runs and drop it the moment the row ends — otherwise the sidebar
   * and the tab strip never spin for a delegation child.
   */
  it('reports a running child as activity while its tool row is running', async () => {
    const { host, messages, created } = await twoSessions();
    const activity = () => messages.filter((message) => message.type === 'session/activity').at(-1);

    created[0].emit({
      type: 'agent/tool-start',
      at: Date.now(),
      toolCallId: 'call-1',
      name: 'task',
      title: 'split the module',
      childSession: { sessionId: 'kid', agent: 'explore' },
    });
    await Promise.resolve();

    expect(activity()?.payload.sessions.find((s) => s.sessionKey === 'kid')?.streaming).toBe(true);

    // Switching the visible conversation keeps the child's mark: the status is
    // the host's, not the panel's.
    await host.handleClientMessage({
      type: 'session/activate',
      payload: { sessionId: 'sess-b', cwd: WORKSPACE.cwd },
    });
    expect(activity()?.payload.sessions.find((s) => s.sessionKey === 'kid')?.streaming).toBe(true);

    // The end need not repeat the child link: the row knows which call it was.
    created[0].emit({
      type: 'agent/tool-end',
      at: Date.now(),
      toolCallId: 'call-1',
      status: 'ok',
      durationMs: 12,
    });
    await Promise.resolve();

    expect(activity()?.payload.sessions.some((s) => s.sessionKey === 'kid')).toBe(false);
  });

  it('keeps a background child running after its row and the parent run end, until the engine reports it idle', async () => {
    const { host, messages, created } = await twoSessions();
    const activity = () => messages.filter((message) => message.type === 'session/activity').at(-1);
    const kid = () => activity()?.payload.sessions.find((s) => s.sessionKey === 'kid');

    // OpenCode's `task` returns at once; the child runs on, and only the engine
    // says when it is done.
    created[0].emit({
      type: 'agent/tool-start',
      at: Date.now(),
      toolCallId: 'call-1',
      name: 'task',
      title: 'explore',
      childSession: { sessionId: 'kid' },
    });
    created[0].emit({ type: 'agent/tool-end', at: Date.now(), toolCallId: 'call-1', status: 'ok' });
    created[0].emit({
      type: 'agent/child',
      at: Date.now(),
      childSession: { sessionId: 'kid' },
      running: true,
    });
    await Promise.resolve();
    expect(kid()?.streaming).toBe(true);

    // The parent's turn can end while the child is still working.
    created[0].emit({ type: 'agent/run-end', at: Date.now(), reason: 'settled' });
    await Promise.resolve();
    expect(kid()?.streaming).toBe(true);

    created[0].emit({
      type: 'agent/child',
      at: Date.now(),
      childSession: { sessionId: 'kid' },
      running: false,
    });
    await Promise.resolve();
    expect(activity()?.payload.sessions.some((s) => s.sessionKey === 'kid')).toBe(false);
  });

  it('stops a spawned session through its parent, without stopping the parent run', async () => {
    const { host, created } = await twoSessions();

    await host.handleClientMessage({
      type: 'chat/abort',
      payload: { childSessionId: 'kid', parentSessionId: 'sess-a' },
    });

    expect(created[0].gateway.abortChild).toHaveBeenCalledWith('kid');
    expect(created[1].gateway.abortChild).not.toHaveBeenCalled();
  });

  it('sends a form to the frontend even when this host answers other kinds natively', async () => {
    const messages: HostToClientMessage[] = [];
    const created: Controlled[] = [];
    const factory: AgentGatewayFactory = {
      create: (options) => {
        const sessionId = options.sessionId ?? `generated-${created.length + 1}`;
        const session = controlled(sessionId);
        created.push(session);
        return Promise.resolve(session.gateway);
      },
    };
    const registry = new SessionRegistry({
      factory,
      catalog: { list: () => Promise.resolve([]) },
      defaultWorkspace: WORKSPACE,
      logger: silentLogger,
    });
    const chat = new ChatService({ agent: registry, logger: silentLogger });
    const transcripts = new SessionTranscriptStore();
    const dialogs = {
      select: vi.fn(async () => undefined),
      confirm: vi.fn(async () => false),
      input: vi.fn(async () => undefined),
      editor: vi.fn(async () => undefined),
    };
    // A VS Code host: QuickPick/InputBox answer the four single-value kinds.
    const host = new HostSessionController({
      services: { registry, chat },
      capabilities: CAPABILITIES,
      emit: (message) => messages.push(message),
      logger: silentLogger,
      transcripts,
      autoOpen: false,
      dialogs,
    });
    await host.start();
    await host.handleClientMessage({
      type: 'session/activate',
      payload: { sessionId: 'sess-a', cwd: WORKSPACE.cwd },
    });

    // A form is multi-field, so it must not go through QuickPick.
    created[0].emit({
      type: 'agent/interaction',
      at: Date.now(),
      request: {
        requestId: 'form-1',
        kind: 'form',
        title: 'Set up the task',
        message: 'Two answers',
        fields: [
          { key: 'name', label: 'Name', type: 'text', required: true },
          { key: 'retries', label: 'Retries', type: 'integer', min: 1, max: 9 },
          {
            key: 'details',
            label: 'Details',
            type: 'text',
            when: { field: 'name', equals: 'other' },
          },
        ],
      },
    });
    await Promise.resolve();

    const shown = messages.filter((message) => message.type === 'interaction/request').at(-1);
    expect(shown?.payload.kind).toBe('form');
    expect(
      shown?.payload.kind === 'form' ? shown.payload.fields.map((field) => field.key) : [],
    ).toEqual(['name', 'retries', 'details']);
    expect(dialogs.select).not.toHaveBeenCalled();
    expect(dialogs.input).not.toHaveBeenCalled();

    // The answer is the keyed map, not a single value.
    await host.handleClientMessage({
      type: 'interaction/respond',
      payload: { requestId: 'form-1', values: { name: 'Ada', retries: 3 } },
    });
    expect(created[0].respond).toHaveBeenCalledWith({
      requestId: 'form-1',
      values: { name: 'Ada', retries: 3 },
    });

    // The other kinds keep their native path.
    created[0].emit({
      type: 'agent/interaction',
      at: Date.now(),
      request: {
        requestId: 'sel-1',
        kind: 'select',
        title: 'Pick',
        options: [{ value: 'a', label: 'a' }],
      },
    });
    await Promise.resolve();
    expect(dialogs.select).toHaveBeenCalledTimes(1);
  });

  it('dismisses a dialog when the reader switches away from its session', async () => {
    const { host, messages, created } = await twoSessions();
    const request: AgentInteractionRequest = {
      requestId: 'req-2',
      kind: 'confirm',
      title: 'Proceed?',
      message: 'Continue with the change?',
    };
    created[1].emit({ type: 'agent/interaction', at: Date.now(), request });
    await host.handleClientMessage({
      type: 'session/activate',
      payload: { sessionId: 'sess-b', cwd: WORKSPACE.cwd },
    });

    await host.handleClientMessage({
      type: 'session/activate',
      payload: { sessionId: 'sess-a', cwd: WORKSPACE.cwd },
    });

    const dismissed = messages.filter((message) => message.type === 'interaction/dismiss').at(-1);
    expect(dismissed?.payload.requestId).toBe('req-2');
  });

  const SHARED_FORM: AgentInteractionRequest = {
    requestId: 'req-shared',
    kind: 'form',
    title: 'Composer fix',
    fields: [{ key: 'choice', label: 'Choice', type: 'text', required: true }],
  };

  async function twoDevices(count = 2) {
    const interactions = new InteractionHub();
    const sinks: HostToClientMessage[][] = Array.from({ length: count }, () => []);
    const created: Controlled[] = [];
    const factory: AgentGatewayFactory = {
      create: (options) => {
        const sessionId = options.sessionId ?? `generated-${created.length + 1}`;
        const session = controlled(sessionId);
        created.push(session);
        return Promise.resolve(session.gateway);
      },
    };
    const registry = new SessionRegistry({
      factory,
      catalog: { list: () => Promise.resolve([]) },
      defaultWorkspace: WORKSPACE,
      logger: silentLogger,
    });
    const chat = new ChatService({ agent: registry, logger: silentLogger });
    const transcripts = new SessionTranscriptStore();
    const hosts = sinks.map((sink) =>
      connect(
        registry,
        chat,
        transcripts,
        sink,
        undefined,
        undefined,
        undefined,
        undefined,
        interactions,
      ),
    );
    return { interactions, sinks, created, registry, chat, transcripts, hosts };
  }

  it('dismisses a form on every device when one device answers it', async () => {
    const { sinks, created, registry, hosts } = await twoDevices();
    for (const host of hosts) {
      await host.start();
    }
    await registry.open({ sessionId: 'sess-a' });
    for (const host of hosts) {
      await host.handleClientMessage({
        type: 'session/activate',
        payload: { sessionId: 'sess-a', cwd: WORKSPACE.cwd },
      });
    }

    created[0]!.emit({ type: 'agent/interaction', at: Date.now(), request: SHARED_FORM });
    await Promise.resolve();
    for (const messages of sinks) {
      const shown = messages.filter((message) => message.type === 'interaction/request').at(-1);
      expect(shown?.payload.requestId).toBe('req-shared');
    }

    await hosts[0]!.handleClientMessage({
      type: 'interaction/respond',
      payload: { requestId: 'req-shared', values: { choice: 'one' } },
    });
    for (const messages of sinks) {
      expect(
        messages.some(
          (message) =>
            message.type === 'interaction/dismiss' &&
            message.payload.requestId === 'req-shared',
        ),
      ).toBe(true);
    }
  });

  it('dismisses a form on every device when the engine settles it elsewhere', async () => {
    const { sinks, created, registry, hosts } = await twoDevices();
    for (const host of hosts) {
      await host.start();
    }
    await registry.open({ sessionId: 'sess-a' });
    for (const host of hosts) {
      await host.handleClientMessage({
        type: 'session/activate',
        payload: { sessionId: 'sess-a', cwd: WORKSPACE.cwd },
      });
    }

    created[0]!.emit({ type: 'agent/interaction', at: Date.now(), request: SHARED_FORM });
    await Promise.resolve();
    for (const messages of sinks) {
      expect(
        messages.some(
          (message) =>
            message.type === 'interaction/request' &&
            message.payload.requestId === 'req-shared',
        ),
      ).toBe(true);
    }

    // Another host or the engine's own TUI answered it: no reply ever reaches
    // this host, only the reconcile says the request is gone.
    created[0]!.emit({
      type: 'agent/interaction-settled',
      at: Date.now(),
      requestId: 'req-shared',
    });
    await Promise.resolve();
    for (const messages of sinks) {
      expect(
        messages.some(
          (message) =>
            message.type === 'interaction/dismiss' &&
            message.payload.requestId === 'req-shared',
        ),
      ).toBe(true);
    }
  });

  it('shows a pending form to a device that connects after the question was asked', async () => {
    const { interactions, sinks, created, registry, chat, transcripts, hosts } =
      await twoDevices(1);
    await hosts[0]!.start();
    await registry.open({ sessionId: 'sess-a' });
    await hosts[0]!.handleClientMessage({
      type: 'session/activate',
      payload: { sessionId: 'sess-a', cwd: WORKSPACE.cwd },
    });
    created[0]!.emit({ type: 'agent/interaction', at: Date.now(), request: SHARED_FORM });
    await Promise.resolve();

    // The second device joins while the first is still looking at the form.
    const late: HostToClientMessage[] = [];
    const lateHost = connect(
      registry,
      chat,
      transcripts,
      late,
      undefined,
      undefined,
      undefined,
      undefined,
      interactions,
    );
    await lateHost.start();
    await lateHost.handleClientMessage({
      type: 'session/activate',
      payload: { sessionId: 'sess-a', cwd: WORKSPACE.cwd },
    });
    await lateHost.handleClientMessage({
      type: 'client/ready',
      payload: { protocolVersion: PROTOCOL_VERSION },
    });

    expect(
      late.some(
        (message) =>
          message.type === 'interaction/request' && message.payload.requestId === 'req-shared',
      ),
    ).toBe(true);
  });
});

/**
 * A pinned client is a VS Code editor tab: it shows one session and must keep
 * addressing it. These lock the two ways that could go wrong — following some
 * other surface's `session/activate`, and acting on the host-wide active pointer.
 */
describe('HostSessionController (pinned to one session)', () => {
  /** A factory whose gateways record the prompts each session was sent. */
  function recordingRegistry(): {
    registry: SessionRegistry;
    promptsFor(sessionId: string): string[];
  } {
    const prompts = new Map<string, string[]>();
    const factory: AgentGatewayFactory = {
      create: (options) => {
        const sessionId = options.sessionId ?? `generated-${prompts.size + 1}`;
        const sent = prompts.get(sessionId) ?? [];
        prompts.set(sessionId, sent);
        const gateway = fakeGateway({ sessionId });
        return Promise.resolve({
          ...gateway,
          prompt: (text: string) => {
            sent.push(text);
            return Promise.resolve<PromptDisposition>('started');
          },
        });
      },
    };
    const registry = new SessionRegistry({
      factory,
      catalog: { list: () => Promise.resolve([]) },
      defaultWorkspace: WORKSPACE,
      logger: silentLogger,
    });
    return { registry, promptsFor: (id) => prompts.get(id) ?? [] };
  }

  /** Two sessions opened by a sidebar client, then a client pinned to sess-b. */
  async function pinned(): Promise<{
    host: HostSessionController;
    messages: HostToClientMessage[];
    registry: SessionRegistry;
    promptsFor(sessionId: string): string[];
  }> {
    const { registry, promptsFor } = recordingRegistry();
    const chat = new ChatService({ agent: registry, logger: silentLogger });
    const transcripts = new SessionTranscriptStore();
    const sidebar = connect(registry, chat, transcripts, []);
    await sidebar.start();
    await registry.open({ sessionId: 'sess-a' });
    await registry.open({ sessionId: 'sess-b' });
    await sidebar.handleClientMessage({
      type: 'session/activate',
      payload: { sessionId: 'sess-a', cwd: WORKSPACE.cwd },
    });

    const messages: HostToClientMessage[] = [];
    const host = connect(registry, chat, transcripts, messages, undefined, undefined, 'sess-b');
    await host.start();
    return { host, messages, registry, promptsFor };
  }

  it('adopts its own session on start, and shows it', async () => {
    const { messages } = await pinned();
    // Starting activates the pinned session (reusing a warm process), so the
    // host-wide pointer follows it — that is intended: one window has one
    // session in front, and the sidebar reattaches to whatever was last
    // activated. What matters is that this tab shows its own session.
    expect(lastStateOf(messages)?.sessionId).toBe('sess-b');
  });

  it('keeps its session after another surface activates a different one', async () => {
    const { host, messages } = await pinned();

    // The sidebar switches to sess-a; this tab must not follow it.
    await host.handleClientMessage({
      type: 'session/activate',
      payload: { sessionId: 'sess-a', cwd: WORKSPACE.cwd },
    });

    expect(lastStateOf(messages)?.sessionId).toBe('sess-b');
  });

  it('sends its prompt to its own session, not the host-wide active one', async () => {
    const { host, registry, promptsFor } = await pinned();
    // The sidebar moved the host-wide pointer away from this tab's session.
    await registry.activate('sess-a');

    await host.handleClientMessage({ type: 'chat/prompt', payload: { text: 'only here' } });

    expect(promptsFor('sess-b')).toEqual(['only here']);
    expect(promptsFor('sess-a')).toEqual([]);
  });

  it('falls back to the empty draft when its session is gone instead of adopting another', async () => {
    const { host, messages, registry } = await pinned();

    // The sidebar closes this tab's session out from under it.
    await registry.close('sess-b');
    await host.handleClientMessage({
      type: 'session/close',
      payload: { sessionId: 'sess-b' },
    });

    // Another live session exists, but showing it here would silently turn this
    // tab into a different conversation.
    expect(lastStateOf(messages)?.sessionId).toBeUndefined();
  });
});

describe('HostSessionController engine and mode picks', () => {
  const engines = [{ kind: 'pi' }, { kind: 'opencode' }] as unknown as SessionEngine[];
  const modes: AgentMode[] = [
    { id: 'build', name: 'Build', default: true },
    { id: 'plan', name: 'Plan' },
  ];
  const base = (): AgentSessionState => ({
    workspace: WORKSPACE,
    thinkingLevel: 'off',
    availableModels: [],
    availableThinkingLevels: [],
    availableCommands: [],
    streaming: false,
  });

  it('switches the draft engine, applies its default mode, and opens there', async () => {
    const switched: string[] = [];
    const h = harness({
      engines,
      mode: 'plan',
      availableModes: modes,
      onSetMode: (mode) => switched.push(mode),
      probeState: (_model, engine) =>
        engine === 'opencode' ? { ...base(), mode: 'plan', availableModes: modes } : base(),
    });
    await h.controller.start();
    expect(h.lastState()).toMatchObject({ draft: true, availableModes: [] });

    // A pick from the previous engine must not survive the switch.
    await h.controller.handleClientMessage({
      type: 'model/set',
      payload: { provider: 'pi', id: 'pi-model' },
    });
    expect(h.lastState()?.model).toMatchObject({ id: 'pi-model' });

    await h.controller.handleClientMessage({ type: 'engine/set', payload: { kind: 'opencode' } });
    expect(h.lastState()).toMatchObject({
      draft: true,
      engine: 'opencode',
      mode: 'plan',
      loadingEngine: false,
    });
    expect(h.lastState()?.availableModes?.map((mode) => mode.id)).toEqual(['build', 'plan']);
    expect(h.lastState()?.model).toBeUndefined();

    // The reader explicitly keeps plan (the default is already plan), so the
    // creation carries it rather than relying on OpenCode's default.
    await h.controller.handleClientMessage({ type: 'mode/set', payload: { mode: 'plan' } });
    expect(h.lastState()?.mode).toBe('plan');

    await h.controller.handleClientMessage({ type: 'chat/prompt', payload: { text: 'hello' } });
    expect(h.created().at(-1)).toMatchObject({ engine: 'opencode', mode: 'plan' });
    expect(h.lastState()).toMatchObject({ sessionId: 'sess-1', mode: 'plan' });
    expect(h.lastState()?.draft).toBeUndefined();

    await h.controller.handleClientMessage({ type: 'mode/set', payload: { mode: 'build' } });
    expect(switched).toEqual(['build']);
    expect(h.lastState()?.mode).toBe('build');

    // The mode belonged to the conversation; a fresh draft starts on the
    // engine's default again while the engine choice stays sticky.
    await h.controller.handleClientMessage({ type: 'session/new', payload: {} });
    expect(h.lastState()).toMatchObject({ draft: true, engine: 'opencode', mode: 'plan' });
  });

  it('ignores a slow probe for an engine the reader already left', async () => {
    let releaseOpenCode: (() => void) | undefined;
    const h = harness({
      engines,
      probeState: (_model, engine) =>
        engine === 'opencode'
          ? { ...base(), mode: 'plan', availableModes: modes }
          : { ...base(), availableModes: [] },
      probeGate: (call) =>
        call === 2
          ? new Promise<void>((resolve) => {
              releaseOpenCode = resolve;
            })
          : Promise.resolve(),
    });
    await h.controller.start();

    const toOpenCode = h.controller.handleClientMessage({
      type: 'engine/set',
      payload: { kind: 'opencode' },
    });
    await Promise.resolve();
    expect(h.lastState()?.loadingEngine).toBe(true);

    await h.controller.handleClientMessage({ type: 'engine/set', payload: { kind: 'pi' } });
    releaseOpenCode?.();
    await toOpenCode;

    expect(h.lastState()).toMatchObject({
      engine: 'pi',
      loadingEngine: false,
      availableModes: [],
    });
  });

  it('refuses a mode the draft engine does not offer', async () => {
    const h = harness({
      engines,
      probeState: () => base(),
    });
    await h.controller.start();
    await h.controller.handleClientMessage({ type: 'mode/set', payload: { mode: 'plan' } });

    expect(h.lastState()?.mode).toBeUndefined();
    expect(
      h.messages.some(
        (message) =>
          message.type === 'notice' &&
          message.payload.level === 'warn' &&
          message.payload.text.includes('does not offer'),
      ),
    ).toBe(true);
  });
});

describe('HostSessionController reported engine', () => {
  const engines = [{ kind: 'pi' }, { kind: 'opencode' }] as unknown as SessionEngine[];
  const base = (): AgentSessionState => ({
    workspace: WORKSPACE,
    thinkingLevel: 'off',
    availableModels: [],
    availableThinkingLevels: [],
    availableCommands: [],
    streaming: false,
  });

  it('reports the engine that owns a live session, not the draft pick', async () => {
    const h = harness({ engines, kind: 'opencode', probeState: () => base() });
    await h.controller.start();

    await h.controller.handleClientMessage({ type: 'chat/prompt', payload: { text: 'hello' } });
    expect(h.lastState()).toMatchObject({ sessionId: 'sess-1', engine: 'opencode' });

    // A fresh empty session still reports the engine it chose.
    await h.controller.handleClientMessage({ type: 'session/new', payload: {} });
    await h.controller.handleClientMessage({ type: 'engine/set', payload: { kind: 'pi' } });
    expect(h.lastState()).toMatchObject({ draft: true, engine: 'pi' });
  });

  it('names no engine in the switch gap, before the new session reports state', async () => {
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let opens = 0;
    const h = harness({
      engines,
      kind: 'opencode',
      probeState: () => base(),
      // The first open is the session in front; the switch parks on the second.
      openGate: () => {
        opens += 1;
        return opens === 1 ? Promise.resolve() : gate;
      },
    });
    await h.controller.start();
    await h.controller.handleClientMessage({ type: 'chat/prompt', payload: { text: 'hello' } });
    expect(h.lastState()).toMatchObject({ sessionId: 'sess-1', engine: 'opencode' });

    const switching = h.controller.handleClientMessage({
      type: 'session/activate',
      payload: { sessionId: 'sess-2', cwd: WORKSPACE.cwd },
    });
    // The gap: a tab is in front whose state has not arrived, so nothing here
    // knows an engine — the old draft path must not lend it one.
    expect(h.lastState()?.draft).toBe(false);
    expect(h.lastState()?.engine).toBeUndefined();

    release?.();
    await switching;
    expect(h.lastState()?.engine).toBe('opencode');
  });
});

/**
 * Bot mode's transport rule. `bot/*` is routed by prefix into the bot port when
 * the host has one, and a host without one behaves exactly as it always did for
 * a message it has no handler for: it says nothing. The frontend hides the mode
 * when `capabilities.bot` is off, so silence there is not a swallowed error.
 */
describe('HostSessionController bot messages', () => {
  const group = {
    id: 'group-1',
    kind: 'group' as const,
    title: 'reviewers',
    members: ['forge', 'sentinel'],
    chainCap: 4,
    updatedAt: 1,
  };

  function fakePort(overrides: Partial<BotControllerPort> = {}): BotControllerPort {
    return {
      roster: () => ({ bots: [], conversations: [] }),
      createBot: async () => undefined,
      deleteBot: async () => undefined,
      createGroup: () => group,
      updateGroup: async () => group,
      deleteGroup: async () => undefined,
      deleteThread: async () => undefined,
      probeModels: async () => [],
      open: () => [],
      send: () => Promise.resolve(),
      stop: () => undefined,
      newDiscussion: () => undefined,
      clear: async () => undefined,
      compact: async () => undefined,
      routing: () => null,
      usages: () => [],
      ...overrides,
    };
  }

  function botController(
    messages: HostToClientMessage[],
    bot?: BotControllerPort,
  ): HostSessionController {
    return new HostSessionController({
      services: { registry: {} as SessionRegistry, chat: {} as ChatService },
      capabilities: CAPABILITIES,
      emit: (message) => messages.push(message),
      logger: silentLogger,
      transcripts: new SessionTranscriptStore(),
      ...(bot === undefined ? {} : { bot }),
    });
  }

  it('ignores bot/* on a host with no bot service, like any unhandled type', async () => {
    const messages: HostToClientMessage[] = [];
    const controller = botController(messages);

    await controller.handleClientMessage({ type: 'bot/list', payload: {} });
    await controller.handleClientMessage({
      type: 'bot/send',
      payload: { conversationId: 'dm-x', text: 'hi' },
    });

    expect(messages).toEqual([]);
  });

  it('answers the roster, the probe and an open through the port', async () => {
    const messages: HostToClientMessage[] = [];
    const roster = { bots: [], conversations: [group] };
    const sent: [string, string][] = [];
    const probes: {
      kind: string;
      envVars: string[];
      credentials: { provider: string; apiKey: string }[];
    }[] = [];
    const controller = botController(
      messages,
      fakePort({
        roster: () => roster,
        probeModels: async (kind, envVars, credentials) => {
          probes.push({ kind, envVars, credentials });
          return [{ provider: kind, id: 'm', name: 'M' }];
        },
        // The port answers pages, so opening a conversation sends its newest one.
        open: () => ({
          entries: [{ id: 'line-1', author: { role: 'system' }, text: 'hello', at: 2 }],
          hasMore: true,
        }),
        history: (_conversationId, before) => ({
          entries: [{ id: 'line-0', author: { role: 'user' }, text: before ?? '', at: 1 }],
          hasMore: false,
        }),
        send: (conversationId, text) => {
          sent.push([conversationId, text]);
          return Promise.resolve();
        },
      }),
    );

    await controller.handleClientMessage({ type: 'bot/list', payload: {} });
    expect(messages.at(-1)).toEqual({ type: 'bot/roster', payload: roster });

    await controller.handleClientMessage({
      type: 'bot/probeModels',
      payload: {
        kind: 'pi',
        envVars: ['KEY'],
        credentials: [{ provider: 'anthropic', apiKey: 'sk-test' }],
        requestId: 'req-7',
      },
    });
    // The wizard's keys travel with the probe: an engine cannot list the models
    // a key unlocks without the key.
    expect(probes).toEqual([
      {
        kind: 'pi',
        envVars: ['KEY'],
        credentials: [{ provider: 'anthropic', apiKey: 'sk-test' }],
      },
    ]);
    expect(messages.at(-1)).toEqual({
      type: 'bot/models',
      payload: { requestId: 'req-7', kind: 'pi', models: [{ provider: 'pi', id: 'm', name: 'M' }] },
    });

    await controller.handleClientMessage({
      type: 'bot/open',
      payload: { conversationId: 'dm-x' },
    });
    // The transcript, then the two facts the service only pushes when they
    // change: a conversation opened mid-round must still say a bot is working,
    // and one with counters must still draw the ring.
    expect(messages.slice(-2)).toEqual([
      {
        type: 'bot/transcript',
        payload: {
          conversationId: 'dm-x',
          entries: [{ id: 'line-1', author: { role: 'system' }, text: 'hello', at: 2 }],
          replace: true,
          hasMore: true,
        },
      },
      { type: 'bot/routing', payload: { conversationId: 'dm-x', state: null } },
    ]);

    // Scrolling up asks for the page before the oldest line held, and the answer
    // is prepended rather than replacing what the chat already shows.
    await controller.handleClientMessage({
      type: 'bot/history',
      payload: { conversationId: 'dm-x', before: 'line-1' },
    });
    expect(messages.at(-1)).toEqual({
      type: 'bot/transcript',
      payload: {
        conversationId: 'dm-x',
        entries: [{ id: 'line-0', author: { role: 'user' }, text: 'line-1', at: 1 }],
        replace: false,
        prepend: true,
        hasMore: false,
      },
    });

    await controller.handleClientMessage({
      type: 'bot/send',
      payload: { conversationId: 'dm-x', text: 'hi' },
    });
    expect(sent).toEqual([['dm-x', 'hi']]);
  });

  it('edits and deletes a group through the bot port', async () => {
    const messages: HostToClientMessage[] = [];
    const updated: unknown[] = [];
    const removed: string[] = [];
    const controller = botController(
      messages,
      fakePort({
        updateGroup: async (input) => {
          updated.push(input);
          return group;
        },
        deleteGroup: async (id) => {
          removed.push(id);
        },
      }),
    );

    await controller.handleClientMessage({
      type: 'bot/groupUpdate',
      payload: { id: 'group-1', name: 'reviewers', members: ['forge'] },
    });
    await controller.handleClientMessage({
      type: 'bot/groupDelete',
      payload: { id: 'group-1' },
    });

    expect(updated).toEqual([{ id: 'group-1', name: 'reviewers', members: ['forge'] }]);
    expect(removed).toEqual(['group-1']);
    expect(messages.at(-1)).toEqual({
      type: 'bot/roster',
      payload: { bots: [], conversations: [] },
    });
  });

  it('deletes a thread through the bot port', async () => {
    const messages: HostToClientMessage[] = [];
    const removed: string[] = [];
    const controller = botController(
      messages,
      fakePort({
        deleteThread: async (id) => {
          removed.push(id);
        },
      }),
    );

    await controller.handleClientMessage({
      type: 'bot/threadDelete',
      payload: { id: 'thread-loom-sigil' },
    });

    expect(removed).toEqual(['thread-loom-sigil']);
    // The sidebar reads the roster, so its next push is what makes the row go.
    expect(messages.at(-1)).toEqual({ type: 'bot/roster', payload: { bots: [], conversations: [] } });
  });

  it('reports a refused send as a notice instead of throwing at the socket', async () => {
    const messages: HostToClientMessage[] = [];
    const controller = botController(
      messages,
      fakePort({
        send: () => Promise.reject(new Error('A round is already running in this conversation.')),
      }),
    );

    await controller.handleClientMessage({
      type: 'bot/send',
      payload: { conversationId: 'dm-x', text: 'hi' },
    });
    // `send` rejects asynchronously, and the handler never awaits it.
    await Promise.resolve();
    await Promise.resolve();

    expect(messages).toContainEqual({
      type: 'notice',
      payload: {
        level: 'error',
        text: 'A round is already running in this conversation.',
        at: expect.any(Number),
      },
    });
  });
});

/**
 * The transcript must know which model wrote each answer, and the host is the
 * only one that can say: the reader changes model mid-conversation, so the
 * controller feeds every `agent/state` it sees into the transcript, in front or
 * not, before that session's next answer lands.
 */
describe('HostSessionController transcript model', () => {
  const MODEL = { provider: 'zai', id: 'glm-5.3-flash', name: 'GLM-5.3-Flash' };

  /** A host whose factory hands out one hand-driven gateway per session. */
  async function setup(): Promise<{
    host: HostSessionController;
    transcripts: SessionTranscriptStore;
    emit(sessionId: string, event: AgentEvent): void;
    activate(sessionId: string): Promise<void>;
  }> {
    const bySession = new Map<string, { listeners: AgentEventListener[]; state: AgentSessionState }>();
    const gatewayFor = (sessionId: string): AgentGateway => {
      const box = {
        listeners: [] as AgentEventListener[],
        state: {
          workspace: WORKSPACE,
          thinkingLevel: 'off' as const,
          availableModels: [],
          availableThinkingLevels: [],
          availableCommands: [],
          streaming: true,
          sessionId,
        },
      };
      bySession.set(sessionId, box);
      return {
        subscribe(listener) {
          box.listeners.push(listener);
          return () => {
            const index = box.listeners.indexOf(listener);
            if (index >= 0) {
              box.listeners.splice(index, 1);
            }
          };
        },
        state: () => Promise.resolve({ ...box.state }),
        history: () => Promise.resolve({ entries: [], hasOlder: false }),
        prompt: () => Promise.resolve<PromptDisposition>('started'),
        userMessages: () => Promise.resolve([]),
        rewrite: () => Promise.resolve({ text: '', cancelled: true }),
        clone: () => Promise.resolve({ cancelled: true }),
        fork: () => Promise.resolve({ text: '', cancelled: true }),
        abort: () => Promise.resolve(),
        setModel: () => Promise.resolve(),
        setThinkingLevel: () => Promise.resolve(),
        compact: () => Promise.resolve(),
        respondToInteraction: () => Promise.resolve(),
        dispose: () => Promise.resolve(),
      };
    };
    const transcripts = new SessionTranscriptStore();
    const messages: HostToClientMessage[] = [];
    const registry = new SessionRegistry({
      factory: {
        create: (input) => Promise.resolve(gatewayFor(input.sessionId ?? 'unknown')),
      },
      catalog: { list: () => Promise.resolve([]) },
      defaultWorkspace: WORKSPACE,
      logger: silentLogger,
    });
    const chat = new ChatService({ agent: registry, logger: silentLogger });
    const host = connect(registry, chat, transcripts, messages);
    await host.start();
    return {
      host,
      transcripts,
      activate: async (sessionId) => {
        await host.handleClientMessage({
          type: 'session/activate',
          payload: { sessionId, cwd: WORKSPACE.cwd },
        });
      },
      emit: (sessionId, event) => {
        for (const listener of [...(bySession.get(sessionId)?.listeners ?? [])]) {
          listener(event);
        }
      },
    };
  }

  /** One answer from the session's gateway, after the model it is on is known. */
  function answer(emit: (sessionId: string, event: AgentEvent) => void, sessionId: string): void {
    emit(sessionId, {
      type: 'agent/state',
      at: Date.now(),
      state: {
        workspace: WORKSPACE,
        thinkingLevel: 'off',
        model: MODEL,
        availableModels: [],
        availableThinkingLevels: [],
        availableCommands: [],
        streaming: true,
        sessionId,
      },
    });
    emit(sessionId, { type: 'agent/delta', at: Date.now(), channel: 'text', delta: 'hi' });
    emit(sessionId, { type: 'agent/message', at: Date.now(), text: 'hi', thinking: '' });
  }

  it('feeds the model of the session in front', async () => {
    const h = await setup();
    await h.activate('sess-1');

    answer(h.emit, 'sess-1');

    expect(h.transcripts.items('sess-1').at(-1)).toMatchObject({
      kind: 'assistant',
      model: 'glm-5.3-flash',
    });
  });

  it('feeds the model of a session that is not in front', async () => {
    const h = await setup();
    // sess-2 is opened first and stays warm; sess-1 takes the front afterwards.
    await h.activate('sess-2');
    await h.activate('sess-1');

    answer(h.emit, 'sess-2');

    expect(h.transcripts.items('sess-2').at(-1)).toMatchObject({
      kind: 'assistant',
      model: 'glm-5.3-flash',
    });
  });
});

/**
 * Renaming writes Morse's index and republishes; deleting a project is the
 * per-session delete run over every row of one directory, with the count said
 * out loud. Both refuse bad input before touching anything.
 */
describe('HostSessionController rename and project delete', () => {
  function summary(id: string, title: string): SessionSummary {
    return { id, title, cwd: WORKSPACE.cwd, updatedAt: 1, messageCount: 1 };
  }

  async function setup(options: {
    sessions?: SessionSummary[];
    renames?: boolean;
    scope?: HostScopeOptions;
  } = {}): Promise<{
    host: HostSessionController;
    messages: HostToClientMessage[];
    transcripts: SessionTranscriptStore;
    catalog: {
      rows: SessionSummary[];
      renamed: Array<[string, string]>;
      idsRequested: string[];
      removed: string[];
    };
  }> {
    const rows = options.sessions ?? [summary('sess-1', 'Engine name')];
    const renamed: Array<[string, string]> = [];
    const idsRequested: string[] = [];
    const removed: string[] = [];
    const catalog: SessionCatalog = {
      list: () => Promise.resolve(rows.map((row) => ({ ...row }))),
      ...(options.renames === false
        ? {}
        : {
            rename: (id: string, title: string): Promise<boolean> => {
              renamed.push([id, title]);
              const row = rows.find((entry) => entry.id === id);
              if (row === undefined) {
                return Promise.resolve(false);
              }
              row.title = title;
              return Promise.resolve(true);
            },
          }),
      idsInProject: (cwd: string): Promise<string[]> => {
        idsRequested.push(cwd);
        return Promise.resolve(rows.filter((row) => row.cwd === cwd).map((row) => row.id));
      },
      remove: (id: string): Promise<void> => {
        removed.push(id);
        const index = rows.findIndex((row) => row.id === id);
        if (index >= 0) {
          rows.splice(index, 1);
        }
        return Promise.resolve();
      },
    };
    const registry = new SessionRegistry({
      factory: {
        create: (input) =>
          Promise.resolve(fakeGateway({ sessionId: input.sessionId ?? 'sess-1' })),
      },
      catalog,
      defaultWorkspace: WORKSPACE,
      logger: silentLogger,
    });
    const chat = new ChatService({ agent: registry, logger: silentLogger });
    const transcripts = new SessionTranscriptStore();
    const messages: HostToClientMessage[] = [];
    const host = connect(registry, chat, transcripts, messages, options.scope);
    await host.start();
    return {
      host,
      messages,
      transcripts,
      catalog: { rows, renamed, idsRequested, removed },
    };
  }

  function lists(messages: HostToClientMessage[]): SessionSummary[][] {
    return messages
      .filter(
        (message): message is Extract<HostToClientMessage, { type: 'session/list' }> =>
          message.type === 'session/list',
      )
      .map((message) => message.payload.sessions);
  }

  function notices(messages: HostToClientMessage[]): string[] {
    return messages.flatMap((message) =>
      message.type === 'notice' && typeof message.payload.text === 'string'
        ? [message.payload.text]
        : [],
    );
  }

  it('renames a session and republishes the list', async () => {
    const h = await setup();

    await h.host.handleClientMessage({
      type: 'session/rename',
      payload: { sessionId: 'sess-1', title: '  Release prep  ' },
    });

    expect(h.catalog.renamed).toEqual([['sess-1', 'Release prep']]);
    expect(lists(h.messages).at(-1)?.find((row) => row.id === 'sess-1')?.title).toBe(
      'Release prep',
    );
  });

  it('refuses an empty title and a title past 120 characters', async () => {
    const h = await setup();
    // The start-up publish is detached; let it land before counting.
    await new Promise((resolve) => setTimeout(resolve, 0));
    const before = lists(h.messages).length;

    await h.host.handleClientMessage({
      type: 'session/rename',
      payload: { sessionId: 'sess-1', title: '   ' },
    });
    await h.host.handleClientMessage({
      type: 'session/rename',
      payload: { sessionId: 'sess-1', title: 'x'.repeat(121) },
    });

    expect(h.catalog.renamed).toEqual([]);
    expect(lists(h.messages)).toHaveLength(before);
    expect(notices(h.messages).filter((text) => text.includes('120'))).toHaveLength(2);
  });

  it('accepts a title of exactly 120 characters', async () => {
    const h = await setup();
    const title = 'x'.repeat(120);

    await h.host.handleClientMessage({
      type: 'session/rename',
      payload: { sessionId: 'sess-1', title },
    });

    expect(h.catalog.renamed).toEqual([['sess-1', title]]);
  });

  it('names the session it could not rename', async () => {
    const h = await setup();
    h.catalog.rows.length = 0;

    await h.host.handleClientMessage({
      type: 'session/rename',
      payload: { sessionId: 'gone', title: 'Release prep' },
    });

    expect(notices(h.messages).some((text) => text.includes('no longer in the index'))).toBe(true);
  });

  it('deletes a project’s sessions, clears their transcripts and says how many', async () => {
    const h = await setup({
      sessions: [summary('sess-1', 'One'), summary('sess-2', 'Two')],
    });
    h.transcripts.userPrompt('sess-1', 'hello');
    h.transcripts.userPrompt('sess-2', 'hello');
    await h.host.handleClientMessage({
      type: 'session/activate',
      payload: { sessionId: 'sess-1', cwd: WORKSPACE.cwd },
    });

    await h.host.handleClientMessage({
      type: 'project/delete',
      payload: { path: WORKSPACE.cwd },
    });

    expect(h.catalog.removed).toEqual(['sess-1', 'sess-2']);
    expect(h.transcripts.items('sess-1')).toEqual([]);
    expect(h.transcripts.items('sess-2')).toEqual([]);
    expect(lists(h.messages).at(-1)).toEqual([]);
    expect(notices(h.messages).some((text) => text.includes('2 sessions'))).toBe(true);
  });

  it('refuses a project outside the host scope', async () => {
    const h = await setup({ scope: { kind: 'workspace', roots: [WORKSPACE.cwd] } });

    await h.host.handleClientMessage({
      type: 'project/delete',
      payload: { path: '/etc' },
    });

    expect(h.catalog.idsRequested).toEqual([]);
    expect(h.catalog.removed).toEqual([]);
    expect(notices(h.messages).some((text) => text.includes('not allowed'))).toBe(true);
  });
});

describe('draft cards', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  function cardHarness() {
    const dataDir = mkdtempSync(join(tmpdir(), 'morse-draft-cards-'));
    dirs.push(dataDir);
    const store = new DraftCardStore(dataDir, silentLogger);
    const h = harness({ draftCards: store, engines: [{ kind: 'pi' }] });
    return { ...h, store };
  }

  it('persists a draft model pick under its tab and replays it on hello', async () => {
    const h = cardHarness();
    await h.controller.start();
    await h.controller.handleClientMessage({
      type: 'model/set',
      payload: { provider: 'mock', id: 'plain', draftKey: 'draft-1' },
    });

    expect(h.store.all()).toMatchObject({ 'draft-1': { model: { provider: 'mock', id: 'plain' } } });
    // A reconnecting device restores the pick from the hello snapshot.
    const cards = h.messages.filter(
      (message): message is Extract<HostToClientMessage, { type: 'draft/cards' }> =>
        message.type === 'draft/cards',
    );
    expect(cards.at(-1)?.payload.cards['draft-1']?.model).toMatchObject({
      provider: 'mock',
      id: 'plain',
    });
  });

  it('keeps an engine pick and clears a closed tab', async () => {
    const h = cardHarness();
    await h.controller.start();
    await h.controller.handleClientMessage({
      type: 'engine/set',
      payload: { kind: 'pi', draftKey: 'draft-1' },
    });
    expect(h.store.all()['draft-1']).toMatchObject({ engine: 'pi' });

    await h.controller.handleClientMessage({
      type: 'draft/clear',
      payload: { draftKey: 'draft-1' },
    });
    expect(h.store.all()).toEqual({});
  });

  it('writes nothing without a draft key', async () => {
    const h = cardHarness();
    await h.controller.start();
    await h.controller.handleClientMessage({
      type: 'thinking/set',
      payload: { level: 'low' },
    });
    expect(h.store.all()).toEqual({});
  });
});
