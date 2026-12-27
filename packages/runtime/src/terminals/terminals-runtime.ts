import { randomUUID } from 'node:crypto';
import { existsSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import type {
  CreateShellTerminalRequest,
  CreateTerminalRequest,
  CreateTuiTerminalRequest,
  EngineTuiAction,
  TerminalCapabilities,
  TerminalKind,
  TerminalSessionInfo,
  TerminalStreamEvent,
} from '@morse/protocol';
import type { EnginesRuntime } from '../engines/engines-runtime.js';
import { BadRequestError, NotFoundError } from '../errors.js';
import { killPtyTree } from './process-tree.js';
import { ptyAvailable, spawnPty, type IPty, type PtySpawn } from './pty.js';
import {
  detectShellProfiles,
  resolveShellSelection,
} from './shell-profiles.js';
import { TERMINAL_BUFFER_CHARS, trimTail } from './terminal-buffer.js';

const EXIT_RETAIN_TUI_MS = 30_000;
const DEFAULT_COLS = 100;
const DEFAULT_ROWS = 30;
const DEFAULT_INITIAL_INPUT_DELAY_MS = 800;

const STRIPPED_MORSE_ENV_KEYS = [
  'MORSE_PORT',
  'MORSE_HOST',
  'MORSE_INSTANCE',
  'MORSE_UI_DIR',
  'NODE_CHANNEL_FD',
  'NODE_CHANNEL_SERIALIZATION_MODE',
];

interface ManagedTerminal {
  info: TerminalSessionInfo;
  command: string;
  args: string[];
  pty?: IPty;
  listeners: Set<(event: TerminalStreamEvent) => void>;
  buffer: string;
  generation: number;
  exitEvent?: { type: 'exit'; exitCode: number | null; signal?: string };
  initialInput?: string;
  initialInputDelayMs: number;
  initialInputSent: boolean;
  initialInputTimer?: ReturnType<typeof setTimeout>;
  cleanupTimer?: ReturnType<typeof setTimeout>;
}

export interface TerminalsRuntimeOptions {
  engines: EnginesRuntime;
  defaultCwd?: () => string;
  env?: () => NodeJS.ProcessEnv | undefined;
  spawnPty?: PtySpawn;
  ptyAvailable?: boolean;
}

export function buildTerminalEnv(
  base: NodeJS.ProcessEnv = process.env,
  extra?: NodeJS.ProcessEnv,
): Record<string, string> {
  const merged: Record<string, string> = {};
  for (const [key, value] of Object.entries(base)) {
    if (value !== undefined && !STRIPPED_MORSE_ENV_KEYS.includes(key)) {
      merged[key] = value;
    }
  }
  if (extra) {
    for (const [key, value] of Object.entries(extra)) {
      if (value !== undefined) {
        merged[key] = value;
      }
    }
  }
  merged['TERM'] = 'xterm-256color';
  merged['COLORTERM'] = 'truecolor';
  return merged;
}

function isTuiRequest(
  request: CreateTerminalRequest,
): request is CreateTuiTerminalRequest {
  if (!request || typeof request !== 'object') return false;
  if (request.kind === 'tui') return true;
  const candidate = request as Partial<CreateTuiTerminalRequest>;
  return (
    typeof candidate.engineId === 'string' &&
    candidate.engineId.trim().length > 0 &&
    typeof candidate.actionId === 'string' &&
    candidate.actionId.trim().length > 0
  );
}

function resolveWorkingDirectory(
  requested: string | undefined,
  fallback: () => string,
): string {
  const candidates = [requested?.trim(), fallback(), homedir()];
  for (const candidate of candidates) {
    if (!candidate) continue;
    try {
      if (existsSync(candidate) && statSync(candidate).isDirectory()) {
        return candidate;
      }
    } catch {
      // Try next fallback directory.
    }
  }
  return process.cwd();
}

export class TerminalsRuntime {
  private readonly engines: EnginesRuntime;
  private readonly defaultCwd: () => string;
  private readonly envProvider?: () => NodeJS.ProcessEnv | undefined;
  private readonly ptySpawner: PtySpawn;
  private readonly available: boolean;
  private readonly sessions = new Map<string, ManagedTerminal>();

  constructor(options: TerminalsRuntimeOptions) {
    this.engines = options.engines;
    this.defaultCwd = options.defaultCwd ?? (() => process.cwd());
    this.envProvider = options.env;
    this.ptySpawner = options.spawnPty ?? spawnPty;
    this.available = options.ptyAvailable ?? ptyAvailable;
  }

  isAvailable(): boolean {
    return this.available;
  }

  capabilities(): TerminalCapabilities {
    const shells = detectShellProfiles();
    const defaultProfile = shells.find((s) => s.isDefault) ?? shells[0];
    return {
      available: this.available,
      defaultShell: defaultProfile?.command ?? '',
      shells,
    };
  }

  list(kind: TerminalKind = 'shell'): TerminalSessionInfo[] {
    const result: TerminalSessionInfo[] = [];
    for (const managed of this.sessions.values()) {
      if (managed.info.kind === kind) {
        result.push({ ...managed.info });
      }
    }
    return result;
  }

  get(id: string): TerminalSessionInfo {
    return { ...this.requireSession(id).info };
  }

  /**
   * Launches either an interactive persistent shell terminal or an allowlisted
   * engine TUI action inside a real pseudo-terminal (`@lydell/node-pty`).
   */
  create(request: CreateTerminalRequest = {}): TerminalSessionInfo {
    if (isTuiRequest(request)) {
      const action = this.engines.resolveTuiAction(
        request.engineId,
        request.actionId,
      );
      if (!action) {
        throw new NotFoundError(
          `Unknown TUI action "${request.actionId}" for engine "${request.engineId}"`,
        );
      }
      return this.spawnAction(request.engineId, action, {
        cwd: request.cwd,
        cols: request.cols,
        rows: request.rows,
      });
    }
    return this.spawnShell(request);
  }

  /**
   * Spawns an interactive shell terminal that survives browser refreshes,
   * tab closes, and browser restarts until explicitly closed or `morse stop`.
   */
  spawnShell(options: CreateShellTerminalRequest = {}): TerminalSessionInfo {
    this.assertAvailable();
    const resolved = resolveShellSelection(options.shell, options.args);
    const cwd = resolveWorkingDirectory(options.cwd, this.defaultCwd);
    const cols = clampDim(options.cols, DEFAULT_COLS, 20, 400);
    const rows = clampDim(options.rows, DEFAULT_ROWS, 5, 200);
    const title = options.title?.trim() || this.nextShellTitle(options.shell ? resolved.label : 'Local');
    const commandLabel = [resolved.command, ...resolved.args].join(' ');

    const info: TerminalSessionInfo = {
      id: randomUUID(),
      kind: 'shell',
      title,
      commandLabel,
      cwd,
      shell: resolved.command,
      status: 'running',
      exitCode: null,
      createdAt: new Date().toISOString(),
      cols,
      rows,
    };

    const managed = this.createManaged(info, resolved.command, resolved.args);
    this.launchPty(managed);
    return { ...managed.info };
  }

  /** Spawns a validated `EngineTuiAction`. Exposed for direct unit testing. */
  spawnAction(
    engineId: string,
    action: EngineTuiAction,
    options: { cwd?: string; cols?: number; rows?: number } = {},
  ): TerminalSessionInfo {
    if (!action.command.trim()) {
      throw new BadRequestError('TUI action command cannot be empty');
    }
    this.assertAvailable();

    const cwd = resolveWorkingDirectory(options.cwd, this.defaultCwd);
    const cols = clampDim(options.cols, DEFAULT_COLS, 20, 400);
    const rows = clampDim(options.rows, DEFAULT_ROWS, 5, 200);
    const args = [...(action.args ?? [])];
    const commandLabel = [action.command, ...args].join(' ');

    const info: TerminalSessionInfo = {
      id: randomUUID(),
      kind: 'tui',
      engineId,
      actionId: action.id,
      title: action.label,
      commandLabel,
      cwd,
      status: 'running',
      exitCode: null,
      createdAt: new Date().toISOString(),
      cols,
      rows,
    };

    const managed = this.createManaged(info, action.command, args, {
      initialInput: action.initialInput,
      initialInputDelayMs:
        action.initialInputDelayMs ?? DEFAULT_INITIAL_INPUT_DELAY_MS,
    });
    this.launchPty(managed);
    return { ...managed.info };
  }

  rename(id: string, title: string): TerminalSessionInfo {
    const managed = this.requireSession(id);
    const trimmed = title.trim();
    if (!trimmed) {
      throw new BadRequestError('Terminal title cannot be empty');
    }
    managed.info.title = trimmed.slice(0, 80);
    return { ...managed.info };
  }

  restart(id: string): TerminalSessionInfo {
    this.assertAvailable();
    const managed = this.requireSession(id);
    if (managed.cleanupTimer) {
      clearTimeout(managed.cleanupTimer);
      managed.cleanupTimer = undefined;
    }
    if (managed.initialInputTimer) {
      clearTimeout(managed.initialInputTimer);
      managed.initialInputTimer = undefined;
    }
    managed.generation += 1;
    const oldPty = managed.pty;
    managed.pty = undefined;
    killPtyTree(oldPty);

    managed.buffer = '';
    managed.exitEvent = undefined;
    managed.initialInputSent = false;
    managed.info.status = 'running';
    managed.info.exitCode = null;
    this.launchPty(managed);
    return { ...managed.info };
  }

  clear(id: string): void {
    const managed = this.requireSession(id);
    managed.buffer = '';
    try {
      managed.pty?.clear();
    } catch {
      // Ignore if already exited.
    }
  }

  subscribe(
    id: string,
    listener: (event: TerminalStreamEvent) => void,
  ): () => void {
    const managed = this.requireSession(id);
    if (managed.buffer) {
      listener({ type: 'data', data: managed.buffer });
    }
    if (managed.exitEvent) {
      listener(managed.exitEvent);
    }
    managed.listeners.add(listener);
    return () => {
      // Detach only — never kill the underlying shell when a browser tab closes.
      managed.listeners.delete(listener);
    };
  }

  write(id: string, data: string): void {
    const managed = this.requireSession(id);
    if (!managed.pty || managed.info.status === 'exited' || !data) return;
    try {
      managed.pty.write(data);
    } catch {
      // Ignore write failures on closing PTYs.
    }
  }

  resize(id: string, cols: number, rows: number): void {
    const managed = this.requireSession(id);
    const nextCols = clampDim(cols, DEFAULT_COLS, 20, 400);
    const nextRows = clampDim(rows, DEFAULT_ROWS, 5, 200);
    managed.info.cols = nextCols;
    managed.info.rows = nextRows;
    if (!managed.pty || managed.info.status === 'exited') return;
    try {
      managed.pty.resize(nextCols, nextRows);
    } catch {
      // Ignore resize failures on closing PTYs.
    }
  }

  close(id: string): void {
    const managed = this.sessions.get(id);
    if (!managed) return;
    if (managed.initialInputTimer) {
      clearTimeout(managed.initialInputTimer);
      managed.initialInputTimer = undefined;
    }
    if (managed.cleanupTimer) {
      clearTimeout(managed.cleanupTimer);
      managed.cleanupTimer = undefined;
    }
    managed.generation += 1;
    const pty = managed.pty;
    managed.pty = undefined;
    managed.listeners.clear();
    this.sessions.delete(id);
    killPtyTree(pty);
  }

  dispose(): void {
    for (const managed of [...this.sessions.values()]) {
      if (managed.initialInputTimer) {
        clearTimeout(managed.initialInputTimer);
        managed.initialInputTimer = undefined;
      }
      if (managed.cleanupTimer) {
        clearTimeout(managed.cleanupTimer);
        managed.cleanupTimer = undefined;
      }
      managed.generation += 1;
      const pty = managed.pty;
      managed.pty = undefined;
      managed.listeners.clear();
      killPtyTree(pty, { immediate: true });
    }
    this.sessions.clear();
  }

  private assertAvailable(): void {
    if (!this.available) {
      throw new BadRequestError(
        'Interactive terminal is unavailable on this host (no prebuilt PTY binary found for this platform).',
      );
    }
  }

  private nextShellTitle(base: string): string {
    const existing = new Set(
      [...this.sessions.values()]
        .filter((s) => s.info.kind === 'shell')
        .map((s) => s.info.title.toLowerCase()),
    );
    if (!existing.has(base.toLowerCase())) {
      return base;
    }
    let idx = 2;
    while (existing.has(`${base} (${idx})`.toLowerCase())) {
      idx += 1;
    }
    return `${base} (${idx})`;
  }

  private createManaged(
    info: TerminalSessionInfo,
    command: string,
    args: string[],
    opts: { initialInput?: string; initialInputDelayMs?: number } = {},
  ): ManagedTerminal {
    const managed: ManagedTerminal = {
      info,
      command,
      args,
      listeners: new Set(),
      buffer: '',
      generation: 0,
      initialInput: opts.initialInput,
      initialInputDelayMs:
        opts.initialInputDelayMs ?? DEFAULT_INITIAL_INPUT_DELAY_MS,
      initialInputSent: false,
    };
    this.sessions.set(info.id, managed);
    return managed;
  }

  private launchPty(managed: ManagedTerminal): void {
    const generation = ++managed.generation;
    let pty: IPty;
    try {
      pty = this.ptySpawner(managed.command, managed.args, {
        name: 'xterm-256color',
        cols: managed.info.cols,
        rows: managed.info.rows,
        cwd: managed.info.cwd,
        env: buildTerminalEnv(process.env, this.envProvider?.()),
      });
    } catch (error) {
      const msg =
        error instanceof Error ? error.message : 'Failed to start terminal';
      this.emitData(managed, `Failed to start terminal: ${msg}\r\n`);
      this.finalizeExit(managed, generation, 1);
      return;
    }

    managed.pty = pty;

    pty.onData((chunk) => {
      if (managed.generation !== generation) return;
      if (chunk) {
        this.emitData(managed, chunk);
        this.scheduleInitialInputOnOutput(managed);
      }
    });

    pty.onExit(({ exitCode, signal }) => {
      if (managed.generation !== generation) return;
      managed.pty = undefined;
      this.finalizeExit(
        managed,
        generation,
        typeof exitCode === 'number' ? exitCode : null,
        signal ? String(signal) : undefined,
      );
    });

    if (managed.initialInput) {
      managed.initialInputTimer = setTimeout(() => {
        this.flushInitialInput(managed);
      }, Math.max(managed.initialInputDelayMs * 2, 2000));
    }
  }

  private requireSession(id: string): ManagedTerminal {
    const managed = this.sessions.get(id);
    if (!managed) {
      throw new NotFoundError(`Terminal session not found: ${id}`);
    }
    return managed;
  }

  private scheduleInitialInputOnOutput(managed: ManagedTerminal): void {
    if (!managed.initialInput || managed.initialInputSent) {
      return;
    }
    if (managed.initialInputTimer) {
      clearTimeout(managed.initialInputTimer);
    }
    managed.initialInputTimer = setTimeout(() => {
      this.flushInitialInput(managed);
    }, managed.initialInputDelayMs);
  }

  private flushInitialInput(managed: ManagedTerminal): void {
    if (
      !managed.initialInput ||
      managed.initialInputSent ||
      managed.info.status === 'exited'
    ) {
      return;
    }
    managed.initialInputSent = true;
    if (managed.initialInputTimer) {
      clearTimeout(managed.initialInputTimer);
      managed.initialInputTimer = undefined;
    }
    try {
      managed.pty?.write(managed.initialInput);
    } catch {
      // Ignore write failures on closing PTYs.
    }
  }

  private emitData(managed: ManagedTerminal, data: string): void {
    managed.buffer += data;
    if (managed.buffer.length > TERMINAL_BUFFER_CHARS * 1.5) {
      managed.buffer = trimTail(managed.buffer, TERMINAL_BUFFER_CHARS);
    }
    const event: TerminalStreamEvent = { type: 'data', data };
    for (const listener of [...managed.listeners]) {
      listener(event);
    }
  }

  private finalizeExit(
    managed: ManagedTerminal,
    generation: number,
    exitCode: number | null,
    signal?: string,
  ): void {
    if (managed.generation !== generation || managed.info.status === 'exited') {
      return;
    }
    managed.info.status = 'exited';
    managed.info.exitCode = exitCode;
    if (managed.initialInputTimer) {
      clearTimeout(managed.initialInputTimer);
      managed.initialInputTimer = undefined;
    }
    const exitEvent: TerminalStreamEvent = {
      type: 'exit',
      exitCode,
      ...(signal ? { signal } : {}),
    };
    managed.exitEvent = exitEvent;
    for (const listener of [...managed.listeners]) {
      listener(exitEvent);
    }
    // Persistent shell terminals stay listed until explicitly closed or `morse stop`.
    // Ephemeral engine TUI modals auto-expire shortly after exit.
    if (managed.info.kind === 'tui') {
      managed.cleanupTimer = setTimeout(() => {
        if (managed.generation === generation) {
          this.sessions.delete(managed.info.id);
        }
      }, EXIT_RETAIN_TUI_MS);
      managed.cleanupTimer.unref?.();
    }
  }
}

function clampDim(
  value: number | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return fallback;
  }
  return Math.min(max, Math.max(min, Math.round(value)));
}
