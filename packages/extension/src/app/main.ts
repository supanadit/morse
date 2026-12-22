import { codexCandidates, CODEX_INSTALL_COMMAND, resolveCodexSpawn } from '@morse/integration-codex';
import { readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import * as vscode from 'vscode';
import {
  createPiRpcAdapter,
  findOnPathBinary,
  PI_INSTALL_COMMAND,
  type PiRpcAdapterConfig,
} from '@morse/integration-pi';
import {
  findOpenCodeBinary,
  OPENCODE_INSTALL_COMMAND,
  openOpenCodeEngine,
} from '@morse/integration-opencode';
import {
  AgentRouter,
  ChatService,
  FileSessionStore,
  SessionRegistry,
  describeError,
  expandConfiguredPath,
  morseSessionsDir,
} from '@morse/system';
import {
  bindTranscriptsToRegistry,
  planEngineRegistration,
  SessionTranscriptStore,
} from '@morse/system';
import {
  FRONTEND_MANIFEST_FILE,
  PROTOCOL_VERSION,
  frontendIdentity,
  parseFrontendManifest,
  type FrontendManifest,
} from '@morse/protocol';
import { MorseChatViewProvider } from '../internal/vscode/chat-view-provider';
import {
  readDefaultEngine,
  readOpenCodeConfig,
  readCodexPath,
  readPiAdapterConfig,
  readWorkspaceRef,
  readWorkspaceRoots,
} from '../internal/vscode/config';
import { OutputChannelLogger } from '../internal/vscode/logger';
import { VsCodeProjectPolicy } from '../internal/vscode/project-policy';
import { VsCodeContextProvider } from '../internal/vscode/vscode-context-provider';
import { deleteSessionFile } from '../internal/vscode/session-files';
import { loginShellPath } from '../internal/vscode/shell-path';
import { warmFileIndex } from '../internal/vscode/workspace-index';

/**
 * VS Code composition root (clean-architecture R7). The only file that knows
 * both the concrete pi adapter and the VS Code delivery — exactly like
 * `packages/server/src/main.ts` does for the NestJS host. Wiring only.
 */
export async function activate(context: vscode.ExtensionContext): Promise<void> {
  const logger = new OutputChannelLogger();
  try {
    // A first-time window opens the folder untrusted, and trust can be granted
    // while the sidebar view is already visible. A trust change does not re-fire
    // `onView`, so without this an already-drawn panel would stay blank until a
    // manual window reload. Start on the trust grant instead.
    if (!vscode.workspace.isTrusted) {
      logger.info('Morse is waiting for the workspace to be trusted');
      const granted = vscode.workspace.onDidGrantWorkspaceTrust(() => {
        granted.dispose();
        void startHost(context, logger);
      });
      context.subscriptions.push(granted);
      return;
    }
    await startHost(context, logger);
  } catch (error: unknown) {
    // An unhandled activation error leaves the view contributed by the manifest
    // but never registered, which looks exactly like a blank panel.
    logger.error('Morse failed to activate', error);
    const action = await vscode.window.showErrorMessage(
      `Morse could not start: ${describeError(error)}`,
      'Show log',
    );
    if (action === 'Show log') {
      logger.show();
    }
  }
}

async function startHost(
  context: vscode.ExtensionContext,
  logger: OutputChannelLogger,
): Promise<void> {
  const webviewRoot = vscode.Uri.joinPath(context.extensionUri, 'media', 'webview');
  const manifest = await readFrontendManifest(webviewRoot);

  if (!manifest) {
    logger.warn(
      'No frontend build found in media/webview. Run `npm run sync-webview` in packages/extension.',
    );
  } else if (manifest.protocolVersion !== PROTOCOL_VERSION) {
    logger.error(
      `Frontend ${manifest.name}@${manifest.version} speaks protocol ${manifest.protocolVersion}, ` +
        `but this host speaks ${PROTOCOL_VERSION}. Rebuild the webview bundle.`,
    );
  }

  // The catalog deletes a session the VS Code way (workspace filesystem, into
  // the OS trash); the browser host keeps the adapter's default `unlink`.
  const piConfig = readPiAdapterConfig();
  const openCodeConfig = readOpenCodeConfig();
  const env = await resolveSpawnEnv(piConfig, openCodeConfig, logger);
  const adapter = createPiRpcAdapter(
    {
      ...piConfig,
      removeSessionFile: deleteSessionFile,
      clientVersion: frontendIdentity(manifest)?.version,
      // Derived session stats (speed) live beside this window's other state,
      // exactly like the workbench layout.
      dataDir: workbenchDataDir(context),
      ...(env ? { env } : {}),
    },
    logger,
  );
  const workspace = readWorkspaceRef();

  // The derived ids are the same in every host, so a shared index keeps a
  // session listed no matter which window — or which host — created it. The
  // shell layout stays per-workspace.
  // OpenCode registers only when this window can reach it: a configured server,
  // or a binary on PATH (including the login shell's, resolved above). A
  // pi-only window never starts an OpenCode server.
  const openCode = await openOpenCodeEngine({
    logger,
    ...openCodeConfig,
    ...(env ? { env } : {}),
    maxSessionsPerProject: piConfig.maxSessionsPerProject,
  });
  // Only engines this window can actually start are registered, so a machine
  // with a single engine reports a single engine: the composer then offers no
  // choice and every new session starts in it.
  const piAvailable = piResolves(adapter);
  const preferredEngine = readDefaultEngine();
  const candidates = [
    {
      kind: adapter.engine.kind,
      label: 'pi',
      engine: adapter.engine,
      catalog: adapter.catalog,
      extras: adapter.extras,
      available: piAvailable,
      preferred: preferredEngine === 'pi',
    },
    ...(openCode === undefined
      ? []
      : [
          {
            kind: openCode.engine.kind,
            label: 'OpenCode',
            engine: openCode.engine,
            catalog: openCode.catalog,
            extras: openCode.extras,
            available: true,
            preferred: preferredEngine === 'opencode',
          },
        ]),
    ...codexCandidates(readCodexPath(), preferredEngine, env, logger),
  ];

  // The session index lives in Morse's own data directory — the same one the
  // browser host uses — so a Morse-side change (a session renamed in one host)
  // is one truth on this machine instead of a per-host copy that never meets
  // the others. Older installs kept it under global storage; those records are
  // merged in once below.
  const sharedSessionsDir = morseSessionsDir();
  await mergeLegacySessionStore(
    join(context.globalStorageUri.fsPath, 'sessions'),
    sharedSessionsDir,
    logger,
  );
  const store = new FileSessionStore(sharedSessionsDir);
  const router = new AgentRouter({ store, defaultWorkspace: workspace, logger });
  for (const planned of planEngineRegistration(candidates)) {
    const candidate = candidates.find((entry) => entry.kind === planned.kind);
    if (candidate === undefined) {
      continue;
    }
    router.register(candidate.engine, {
      label: candidate.label,
      catalog: candidate.catalog,
      extras: candidate.extras,
      default: planned.default,
    });
  }
  if (router.engineOptions().length === 0) {
    logger.warn('No coding agent was found. See the setup screen for installation options.');
  }
  const extras = router.defaultExtras();
  const sessions = new SessionRegistry({
    factory: router,
    catalog: router,
    defaultWorkspace: workspace,
    logger,
    engines: router.registeredEngines(),
  });
  const chat = new ChatService({ agent: sessions, logger });
  const editor = new VsCodeContextProvider();

  const transcripts = new SessionTranscriptStore();
  // Warm transcripts follow the registry's live set: a closed session drops
  // its transcript and paging cursor with its process.
  const detachTranscripts = bindTranscriptsToRegistry(sessions, transcripts);

  const provider = new MorseChatViewProvider({
    registry: sessions,
    transcripts,
    chat,
    engines: router.engineOptions(),
    // The setup screen a machine with no engine at all sees: Morse is only the
    // interface, so it offers every agent this window can drive. Each host names
    // its own setting, and the integrations own the install commands.
    engineSetup: [
      {
        kind: 'codex',
        label: 'Codex',
        install: CODEX_INSTALL_COMMAND,
        hint: 'Set "morse.codex.path" to the Codex CLI, then reload the window.',
      },
      {
        kind: 'pi',
        label: 'pi',
        install: PI_INSTALL_COMMAND,
        hint: 'Set "morse.pi.path" to the pi CLI, or install it so that it is on PATH, then reload the window.',
      },
      {
        kind: 'opencode',
        label: 'OpenCode',
        install: OPENCODE_INSTALL_COMMAND,
        hint: 'Set "morse.opencode.path" to the OpenCode CLI or "morse.opencode.url" to a running server, then reload the window.',
      },
    ],
    editor,
    policy: new VsCodeProjectPolicy(),
    roots: readWorkspaceRoots(),
    logger,
    webviewRoot,
    frontend: frontendIdentity(manifest),
    ...(extras?.mcp === undefined ? {} : { mcp: extras.mcp }),
    inspector: adapter.inspector,
    ...(extras?.prompts === undefined ? {} : { prompts: extras.prompts }),
    ...(extras?.fix === undefined ? {} : { fix: extras.fix }),
    ...(extras?.providers === undefined ? {} : { providers: extras.providers }),
    mcpAvailable: extras?.mcp !== undefined && extras.cli !== undefined,
    ...(extras?.version === undefined ? {} : { piVersion: extras.version() }),
    workbenchDataDir: workbenchDataDir(context),
  });

  let stopping: Promise<void> | undefined;
  shutdown = () => stopping ??= sessions.dispose().finally(async () => {
    await Promise.all(router.registeredEngines().map((engine) => engine.dispose?.()));
  });
  context.subscriptions.push(
    logger,
    { dispose: () => void shutdown?.() },
    { dispose: detachTranscripts },
    vscode.window.registerWebviewViewProvider(MorseChatViewProvider.viewType, provider, {
      webviewOptions: { retainContextWhenHidden: true },
    }),
    vscode.commands.registerCommand('morse.openChat', () => provider.focus()),
    vscode.commands.registerCommand('morse.newSession', () => provider.newSession()),
    vscode.commands.registerCommand('morse.attachSelection', () => provider.attachSelection()),
    // A whole session in an editor tab. With no session named (the palette, a
    // keybinding) it asks which one; the sidebar's own session menu passes the
    // id it was opened on, so that click never asks.
    vscode.commands.registerCommand('morse.openSessionTab', (sessionId?: string, title?: string) =>
      typeof sessionId === 'string' && sessionId.length > 0
        ? provider.openSessionTab(sessionId, title)
        : provider.pickSessionTab(),
    ),
    vscode.commands.registerCommand('morse.showOutput', () => logger.show()),
  );
  // A window reload restores the MCP editor panel (and its half-filled form).
  provider.registerSerializers(context);

  // Index the workspace while the user is still reading the panel, so the file
  // picker opens with its list ready.
  warmFileIndex(logger);

  logger.info(
    `Morse activated — workspace ${workspace.cwd}, pi from ${describePi(adapter)}` +
      (manifest ? `, frontend ${manifest.name}@${manifest.version}` : ''),
  );
}

let shutdown: (() => Promise<void>) | undefined;

export async function deactivate(): Promise<void> {
  await shutdown?.();
}

/**
 * An explicitly configured binary counts as visible only when it names a PATH
 * lookup (no separator — enrichment may still find it) or an existing file
 * (after `~`/`$VAR` expansion). A typo'd absolute path otherwise suppresses
 * the login-shell enrichment that would have found the real install.
 */
function configuredPathExists(configured: string | undefined): boolean {
  if (configured === undefined) {
    return false;
  }
  const expanded = expandConfiguredPath(configured.trim());
  if (expanded.length === 0) {
    return false;
  }
  if (!expanded.includes('/') && !expanded.includes('\\')) {
    return true;
  }
  return existsSync(expanded);
}

/**
 * Where this window stores its shell layout. `storageUri` is per-workspace, so two
 * windows on two folders keep their own sessions in front instead of fighting over
 * one file; a window with no folder open (an empty window) falls back to the
 * extension's global storage.
 */
function workbenchDataDir(context: vscode.ExtensionContext): string {
  return (context.storageUri ?? context.globalStorageUri).fsPath;
}

function describePi(adapter: { describe(): { source: string; command: string } }): string {
  try {
    const spawn = adapter.describe();
    return `${spawn.source} (${spawn.command})`;
  } catch (error: unknown) {
    return `not found (${error instanceof Error ? error.message.split('\n')[0] : 'unknown error'})`;
  }
}

/**
 * Whether pi resolves in this window, without starting it: `describe()` only
 * locates the binary, and throws the actionable "not found" error otherwise.
 */
function piResolves(adapter: { describe(): unknown }): boolean {
  try {
    adapter.describe();
    return true;
  } catch {
    return false;
  }
}

/**
 * The environment the adapters resolve and spawn with.
 *
 * VS Code started from the Dock/launcher does not source the user's profile, so
 * a `pi` (or `opencode`) installed through nvm, asdf, volta or fnm is on the
 * login shell's PATH but not the extension host's — the setup screen then claims
 * the agent is missing while it works in the integrated terminal. Only when an
 * engine is not already visible do we pay for running the login shell, and an
 * explicit path always wins. The enriched PATH is handed to both adapters, so a
 * spawned agent finds its own `node` too.
 */
async function resolveSpawnEnv(
  piConfig: Pick<PiRpcAdapterConfig, 'piPath'>,
  openCodeConfig: { url?: string; bin?: string },
  logger: OutputChannelLogger,
): Promise<NodeJS.ProcessEnv | undefined> {
  const piVisible =
    configuredPathExists(piConfig.piPath) ||
    findOnPathBinary('pi', process.env) !== undefined;
  const openCodeVisible =
    openCodeConfig.url !== undefined ||
    configuredPathExists(openCodeConfig.bin) ||
    findOpenCodeBinary('opencode', process.env) !== undefined;
  const codexVisible = resolveCodexSpawn(readCodexPath()).found;
  if (piVisible && openCodeVisible && codexVisible) {
    return undefined;
  }
  const path = await loginShellPath(process.env);
  if (path === undefined) {
    return undefined;
  }
  const enriched = { ...process.env, PATH: path };
  const gainedPi = !piVisible && findOnPathBinary('pi', enriched) !== undefined;
  const gainedOpenCode = !openCodeVisible && findOpenCodeBinary('opencode', enriched) !== undefined;
  const gainedCodex = !codexVisible && resolveCodexSpawn(readCodexPath(), enriched).found;
  if (!gainedPi && !gainedOpenCode && !gainedCodex) {
    return undefined;
  }
  logger.info(
    `An agent was not on the extension host PATH; using the login shell PATH instead` +
      `${gainedPi ? ' (pi)' : ''}${gainedOpenCode ? ' (opencode)' : ''}${gainedCodex ? ' (codex)' : ''}`,
  );
  return enriched;
}


async function readFrontendManifest(
  webviewRoot: vscode.Uri,
): Promise<FrontendManifest | undefined> {
  const manifestUri = vscode.Uri.joinPath(webviewRoot, FRONTEND_MANIFEST_FILE);
  const raw = await readFile(manifestUri.fsPath, 'utf8').catch(() => undefined);
  return parseFrontendManifest(raw);
}

/**
 * One-time move of the records an older build indexed under the extension's
 * global storage into the shared directory. Only rows the shared store does not
 * have yet are copied — the shared store is the truth now, and a row that is
 * stale (deleted at the engine meanwhile) is dropped by the next reconcile, so
 * the merge cannot resurrect a conversation for long. The old directory is left
 * in place untouched; it is a few hundred small files the reader can delete.
 */
async function mergeLegacySessionStore(
  legacyDir: string,
  sharedDir: string,
  logger: OutputChannelLogger,
): Promise<void> {
  if (legacyDir === sharedDir) {
    return;
  }
  const legacy = new FileSessionStore(legacyDir);
  const records = await legacy.list();
  if (records.length === 0) {
    return;
  }
  const shared = new FileSessionStore(sharedDir);
  const tokens = await legacy.tokens();
  let moved = 0;
  for (const record of records) {
    const existing = await shared.read(record.id);
    if (existing === undefined) {
      await shared.write(record, tokens.get(record.id));
      moved += 1;
      continue;
    }
    // The same engine session can exist in both (both hosts scan the same
    // engine). A rename the reader made in this extension while it still had
    // its own store is exactly what must survive: carry the title and its pin
    // over, but never overwrite a pin the shared store already holds, and keep
    // the shared row's own fields (cwd, counts) instead of the legacy copies.
    if (record.titlePinned === true && existing.titlePinned !== true) {
      await shared.write({ ...existing, title: record.title, titlePinned: true });
      moved += 1;
    }
  }
  if (moved > 0) {
    logger.info(
      `Moved ${moved} session record(s) from the extension's storage to ${sharedDir}`,
    );
  }
}
