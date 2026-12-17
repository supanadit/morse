import { basename, dirname, isAbsolute, join } from 'node:path';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { WorkspaceRef } from '@morse/agent';
import { morseDataDir } from '@morse/system';
import { FRONTEND_MANIFEST_FILE, frontendIdentity, parseFrontendManifest } from '@morse/protocol';
import type { FrontendIdentity } from '@morse/protocol';
import { DEFAULT_UPLOAD_DIR } from '../internal/uploads/upload-store.js';

export interface MorseServerConfig {
  host: string;
  port: number;
  /** Directory holding the built frontend (index.html + webview.manifest.json). */
  uiDir: string;
  workspace: WorkspaceRef;
  piPath?: string;
  nodeEntryPath?: string;
  sessionDir?: string;
  /**
   * The engine a new session goes to (`MORSE_ENGINE`), when the host has more
   * than one. `'pi'` by default; an engine that is not installed falls back to
   * whichever engine this machine can actually run.
   */
  engine?: string;
  codexPath?: string;
  /** Attach to a running OpenCode server instead of starting one. */
  opencodeUrl?: string;
  /** The password that OpenCode server asks for (it prints one on startup). */
  opencodePassword?: string;
  /** The OpenCode binary to spawn when no URL is configured (`MORSE_OPENCODE_BIN`). */
  opencodeBin?: string;
  noSession: boolean;
  requestTimeoutMs: number;
  /** Sessions of one project the sidebar lists before "Load more". */
  sessionsPerProject: number;
  /** Roots the agent may work in; empty means "any absolute path". */
  projects: string[];
  /** Where browser uploads land: relative to a session cwd, or absolute. */
  uploadDir: string;
  /**
   * The Morse data directory (`MORSE_HOME`, default `~/.morse`): where this host
   * keeps state that outlives a browser tab — the shell layout the reader left
   * behind. It is the same directory the `morse` CLI writes its state and logs to.
   */
  dataDir: string;
  /**
   * How long a detached shell keeps running before the host reclaims it. A
   * terminal survives a page reload, so the process needs its own expiry: only
   * an explicit close ends one sooner. `0` disables the timeout.
   */
  terminalIdleMs: number;
  /**
   * Whether the frontend may ask the registry for the latest release. On unless
   * `MORSE_UPDATE_CHECK=0`; an air-gapped host turns it off rather than letting
   * the panel try and fail.
   */
  updateCheck: boolean;
  /**
   * Whether the browser footer may install a newer Morse and relaunch this host
   * (`updateHost`). Off unless `MORSE_SELF_UPDATE=1`, because the browser UI is
   * unauthenticated and a global npm install can need root: a self-update
   * endpoint must be an explicit choice, never a default. The server additionally
   * checks that the running module is an npm-global install this user can write
   * to, and refuses non-loopback callers.
   */
  selfUpdate: boolean;
  /**
   * Opaque token the `morse` CLI mints for each daemon it spawns. Relayed by
   * `/api/health`, it lets the CLI prove which process is answering instead of
   * trusting a pid that the OS may have recycled to an unrelated process.
   * Undefined when the server is started without the CLI.
   */
  instance?: string;
  /**
   * Per-user workspace roots (`MORSE_WORKSPACE_ROOT`): when set, every login
   * user gets their own directory (`<root>/<username>`, created on demand) as
   * their default workspace, and the project policy narrows to it — so git
   * operations and terminals cannot cross into another user's tree. Unset
   * keeps today's global workspace. Only meaningful with `multiuser`.
   */
  workspaceRoot?: string;
  /**
   * Password protecting every browser-facing data route with the shared
   * login page (`MORSE_AUTH_PASSWORD`). Undefined means no gate: the default
   * loopback host needs none, and a LAN-exposed host opts in deliberately.
   * The bundle loads openly so the page can render; a successful login mints
   * a cookie, and plain HTTP Basic keeps working beside it for scripts. The
   * CLI health probe and the bot bus (which carries its own peer + bearer
   * check) stay open so `morse stop` and bot engines keep working untouched.
   */
  authPassword?: string;
  /**
   * User name required alongside `authPassword` (`MORSE_AUTH_USERNAME`).
   * Undefined means any user name is accepted; the password alone gates.
   */
  authUsername?: string;
  /**
   * Pepper for the single-user login cookie (`MORSE_AUTH_SECRET`). Undefined
   * means the password alone mints it. Set it to a random string and rotate
   * it (or the password) plus a restart whenever every browser must log in
   * again. Alone it does nothing: with no `authPassword` there is no gate.
   */
  authSecret?: string;
  /**
   * `morse config set multiuser true`). Env wins; otherwise the CLI's
   * `<MORSE_HOME>/config.json`; default off (today's single-user behavior).
   * Off means the union of every user's rows with no gate; owner metadata is
   * still preserved on the rows for the flip back.
   */
  multiuser: boolean;
  /**
   * PostgreSQL for multi-user sessions (`MORSE_PG_HOST/PORT/USER/PASSWORD/
   * DATABASE`). Only the `morse-web` host reads these; `server` dev and the
   * extension never touch Postgres.
   */
  pgHost?: string;
  pgPort: number;
  pgUser?: string;
  pgPassword?: string;
  pgDatabase?: string;
  /**
   * Generic OIDC / OAuth2 provider for multi-user login (optional). Env wins:
   * when any `MORSE_OIDC_*` value is set the settings page renders read-only
   * and this is the whole configuration. Otherwise the admin's settings page
   * (stored in Postgres) provides it. Either way local login keeps working.
   */
  oidc: MorseOidcEnv;
  /**
   * True when any `MORSE_OIDC_*` knob is set: the provider is env-managed and
   * the settings page disables its inputs instead of accepting writes.
   */
  oidcManagedByEnv: boolean;
  /**
   * The bundle this host serves, as its own manifest declares it. Relayed to
   * clients in `host/ready`, so a frontend can name itself (the About dialog) and
   * the host log says which build is talking. Undefined when the directory has no
   * usable manifest — a bare dev directory, say.
   */
  frontend?: FrontendIdentity;
}

export interface MorseOidcEnv {
  enabled: boolean;
  displayName: string;
  discoveryUrl?: string;
  authUrl?: string;
  tokenUrl?: string;
  userinfoUrl?: string;
  endSessionUrl?: string;
  clientId?: string;
  clientSecret?: string;
  scopes: string;
  allowSignup: boolean;
  /** False hides the username/password form: SSO is the only door. */
  allowPassword: boolean;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): MorseServerConfig {
  const workspacePath = resolveWorkspacePath(env);
  const configuredUiDir = env.MORSE_UI_DIR;
  // ESM has no __dirname. In the monorepo this file lives in
  // <repo>/packages/server/dist/app, so the Angular build sits three levels up;
  // in the published bundle the frontend is copied next to the bundled server
  // (<pkg>/dist/ui). Pick whichever actually holds an index.html.
  const moduleDir = dirname(fileURLToPath(import.meta.url));
  const bundledUiDir = join(moduleDir, 'ui');
  const monorepoUiDir = join(moduleDir, '..', '..', '..', 'ui-angular', 'dist');
  const defaultUiDir = existsSync(join(bundledUiDir, 'index.html'))
    ? bundledUiDir
    : monorepoUiDir;
  const defaultHost = '127.0.0.1';
  const uiDir = configuredUiDir
    ? isAbsolute(configuredUiDir)
      ? configuredUiDir
      : join(process.cwd(), configuredUiDir)
    : defaultUiDir;

  const dataDir = resolveDataDir(env);

  return {
    host: env.MORSE_HOST ?? defaultHost,
    port: parsePositiveInt(env.MORSE_PORT, 4399),
    uiDir,
    frontend: readFrontendIdentity(uiDir),
    workspace: { cwd: workspacePath, name: basename(workspacePath) || workspacePath },
    piPath: env.MORSE_PI_PATH,
    nodeEntryPath: env.MORSE_PI_ENTRY,
    sessionDir: env.MORSE_SESSION_DIR,
    engine: env.MORSE_ENGINE?.trim() || undefined,
    codexPath: env.MORSE_CODEX_PATH?.trim() || undefined,
    opencodeUrl: env.MORSE_OPENCODE_URL?.trim() || undefined,
    opencodePassword: env.MORSE_OPENCODE_PASSWORD?.trim() || undefined,
    opencodeBin: env.MORSE_OPENCODE_BIN?.trim() || undefined,
    noSession: env.MORSE_NO_SESSION === '1',
    requestTimeoutMs: parsePositiveInt(env.MORSE_REQUEST_TIMEOUT_MS, 30_000),
    sessionsPerProject: parsePositiveInt(env.MORSE_SESSIONS_PER_PROJECT, 10),
    projects: parseList(env.MORSE_PROJECTS),
    workspaceRoot: env.MORSE_WORKSPACE_ROOT?.trim() || undefined,
    uploadDir: env.MORSE_UPLOAD_DIR?.trim() || DEFAULT_UPLOAD_DIR,
    dataDir,
    multiuser: readMultiuser(env, dataDir),
    pgHost: env.MORSE_PG_HOST?.trim() || undefined,
    pgPort: parsePositiveInt(env.MORSE_PG_PORT, 5432),
    pgUser: env.MORSE_PG_USER?.trim() || undefined,
    pgPassword: env.MORSE_PG_PASSWORD ?? undefined,
    pgDatabase: env.MORSE_PG_DATABASE?.trim() || undefined,
    terminalIdleMs: parsePositiveInt(env.MORSE_TERMINAL_IDLE_MS, 30 * 60_000),
    updateCheck: !isOff(env.MORSE_UPDATE_CHECK),
    selfUpdate: isOn(env.MORSE_SELF_UPDATE),
    instance: env.MORSE_INSTANCE?.trim() || undefined,
    authPassword: env.MORSE_AUTH_PASSWORD?.trim() || undefined,
    authUsername: env.MORSE_AUTH_USERNAME?.trim() || undefined,
    authSecret: env.MORSE_AUTH_SECRET?.trim() || undefined,
    oidc: readOidcEnv(env),
    oidcManagedByEnv: isOidcEnvManaged(env),
  };
}

/**
 * Which frontend this host is serving, read from the directory it will serve. The
 * manifest is the frontend's own statement about itself; the host only relays it,
 * exactly like the VS Code host relays the same file.
 */
function readFrontendIdentity(uiDir: string): FrontendIdentity | undefined {
  try {
    return frontendIdentity(
      parseFrontendManifest(readFileSync(join(uiDir, FRONTEND_MANIFEST_FILE), 'utf8')),
    );
  } catch {
    return undefined;
  }
}

/** `MORSE_HOME` wins, else the same `~/.morse` the CLI uses — one helper shared with the VS Code host. */
function resolveDataDir(env: NodeJS.ProcessEnv): string {
  return morseDataDir(env);
}

/**
 * Whether sessions are scoped per user. Env (`MORSE_MULTIUSER`) wins when set;
 * otherwise the CLI-persisted `<dataDir>/config.json` (`morse config set
 * multiuser true|false`); default off so upgrades never lock an operator out.
 */
function readMultiuser(env: NodeJS.ProcessEnv, dataDir: string): boolean {
  const fromEnv = env.MORSE_MULTIUSER?.trim().toLowerCase();
  if (fromEnv !== undefined && fromEnv.length > 0) {
    return isOn(env.MORSE_MULTIUSER);
  }
  try {
    const parsed = JSON.parse(readFileSync(join(dataDir, 'config.json'), 'utf8')) as {
      multiuser?: unknown;
    };
    return parsed.multiuser === true;
  } catch {
    return false;
  }
}

function parsePositiveInt(value: string | undefined, fallback: number): number {
  if (!value) {
    return fallback;
  }
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

/** `MORSE_UPDATE_CHECK=0` (or `false`/`off`) turns the release check off. */
function isOff(value: string | undefined): boolean {
  const normalized = value?.trim().toLowerCase();
  return normalized === '0' || normalized === 'false' || normalized === 'off';
}

/**
 * `MORSE_SELF_UPDATE=1` (or `true`/`on`/`yes`) opts into one-click self-update.
 * Off for anything else, including an unset variable: this is the switch that has
 * to be thrown deliberately.
 */
function isOn(value: string | undefined): boolean {
  const normalized = value?.trim().toLowerCase();
  return normalized === '1' || normalized === 'true' || normalized === 'on' || normalized === 'yes';
}

/** `MORSE_PROJECTS=/a:/b` or `MORSE_PROJECTS=/a,/b` -> ['/a', '/b']. */
function parseList(value: string | undefined): string[] {
  if (!value) {
    return [];
  }
  return value
    .split(/[:,]/)
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}

/** Any `MORSE_OIDC_*` knob set means the provider is env-managed (read-only UI). */
function isOidcEnvManaged(env: NodeJS.ProcessEnv): boolean {
  return (
    env.MORSE_OIDC_ENABLED !== undefined ||
    env.MORSE_OIDC_DISPLAY_NAME !== undefined ||
    env.MORSE_OIDC_DISCOVERY_URL !== undefined ||
    env.MORSE_OIDC_AUTH_URL !== undefined ||
    env.MORSE_OIDC_TOKEN_URL !== undefined ||
    env.MORSE_OIDC_USERINFO_URL !== undefined ||
    env.MORSE_OIDC_END_SESSION_URL !== undefined ||
    env.MORSE_OIDC_CLIENT_ID !== undefined ||
    env.MORSE_OIDC_CLIENT_SECRET !== undefined ||
    env.MORSE_OIDC_SCOPES !== undefined ||
    env.MORSE_OIDC_ALLOW_SIGNUP !== undefined ||
    env.MORSE_OIDC_ALLOW_PASSWORD !== undefined
  );
}

/** Optional generic OIDC/OAuth2 provider from the environment (all unset = off). */
function readOidcEnv(env: NodeJS.ProcessEnv): MorseOidcEnv {
  return {
    enabled: isOn(env.MORSE_OIDC_ENABLED),
    displayName: env.MORSE_OIDC_DISPLAY_NAME?.trim() || 'Single sign-on',
    discoveryUrl: env.MORSE_OIDC_DISCOVERY_URL?.trim() || undefined,
    authUrl: env.MORSE_OIDC_AUTH_URL?.trim() || undefined,
    tokenUrl: env.MORSE_OIDC_TOKEN_URL?.trim() || undefined,
    userinfoUrl: env.MORSE_OIDC_USERINFO_URL?.trim() || undefined,
    endSessionUrl: env.MORSE_OIDC_END_SESSION_URL?.trim() || undefined,
    clientId: env.MORSE_OIDC_CLIENT_ID?.trim() || undefined,
    clientSecret: env.MORSE_OIDC_CLIENT_SECRET?.trim() || undefined,
    scopes: env.MORSE_OIDC_SCOPES?.trim() || 'openid profile email',
    allowSignup: env.MORSE_OIDC_ALLOW_SIGNUP === undefined ? true : isOn(env.MORSE_OIDC_ALLOW_SIGNUP),
    allowPassword: env.MORSE_OIDC_ALLOW_PASSWORD === undefined ? true : isOn(env.MORSE_OIDC_ALLOW_PASSWORD),
  };
}

/**
 * Where the agent runs. `MORSE_WORKSPACE` wins; otherwise use the current
 * directory, except when that is a package inside a workspace monorepo —
 * `npm run -w @morse/server` sets the cwd to `packages/server`, which is
 * almost never the project the user wants the agent to work on.
 */
function resolveWorkspacePath(env: NodeJS.ProcessEnv): string {
  const explicit = env.MORSE_WORKSPACE;
  if (explicit && explicit.trim().length > 0) {
    return explicit;
  }

  const start = process.cwd();
  let directory = start;
  for (;;) {
    const manifest = join(directory, 'package.json');
    if (existsSync(manifest) && declaresWorkspaces(manifest)) {
      return directory;
    }
    const parent = dirname(directory);
    if (parent === directory) {
      return start;
    }
    directory = parent;
  }
}

function declaresWorkspaces(manifestPath: string): boolean {
  try {
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as { workspaces?: unknown };
    return manifest.workspaces !== undefined;
  } catch {
    return false;
  }
}
