import { existsSync, readFileSync, watch } from 'node:fs';
import { connect } from 'node:net';
import { join } from 'node:path';
import type {
  SessionBackgroundTask,
  StopBackgroundTaskResponse,
} from '@morse/protocol';
import { asArray, asFiniteNumber, asObject, asString } from '../shared/json.js';
import { summarizeText } from '../shared/transcript.js';
import { resolveHermesHome } from './paths.js';

const HERMES_SOCKET_TIMEOUT_MS = 2_000;
const HERMES_TASK_PREFIX = 'hermes-proc-';
const HERMES_DELEGATION_PREFIX = 'hermes-del-';
const HERMES_CRON_PREFIX = 'hermes-cron-';

export interface HermesProcessCheckpointEntry {
  session_id?: unknown;
  command?: unknown;
  pid?: unknown;
  pid_scope?: unknown;
  host_start_time?: unknown;
  cwd?: unknown;
  started_at?: unknown;
  task_id?: unknown;
  owner_task_id?: unknown;
  session_key?: unknown;
  parent_session_id?: unknown;
  output_log?: unknown;
  exited?: unknown;
}

export interface HermesActiveWorkUnit {
  kind?: unknown;
  process_id?: unknown;
  delegation_id?: unknown;
  job_id?: unknown;
  command?: unknown;
  goal?: unknown;
  pid?: unknown;
  elapsed_s?: unknown;
  session?: unknown;
  parent_session_id?: unknown;
  route?: unknown;
  exited?: unknown;
}

/**
 * Queries Hermes Agent's own live runtime sources for currently active
 * background processes and delegations (never parsed from session transcripts
 * or message tables):
 *
 * 1. `$HERMES_HOME/gateway.sock` (`{"verb":"active-work"}`) for the running
 *    Hermes gateway's live in-memory work units.
 * 2. `$HERMES_HOME/processes.json`, the shared atomic checkpoint written by
 *    `terminal_backends.process_registry.ProcessRegistry` across every local
 *    Hermes interpreter (including `hermes acp`).
 */
export async function listHermesBackgroundTasks(
  sessionId: string,
  env: NodeJS.ProcessEnv = process.env,
  options?: {
    home?: string;
    isPidAlive?: (pid: number) => boolean;
    queryActiveWork?: (socketPath: string) => Promise<HermesActiveWorkUnit[] | undefined>;
  },
): Promise<SessionBackgroundTask[] | undefined> {
  const home = options?.home ?? resolveHermesHome(env);
  const trimmedSession = sessionId.trim();
  const isAlive = options?.isPidAlive ?? isHostPidAlive;
  const querySocket = options?.queryActiveWork ?? queryHermesActiveWork;

  const processesPath = join(home, 'processes.json');
  const socketPath = join(home, 'gateway.sock');
  const hasProcessesFile = existsSync(processesPath);
  const hasSocket = existsSync(socketPath);
  const canQuerySocket = hasSocket || Boolean(options?.queryActiveWork);

  if (!hasProcessesFile && !canQuerySocket) {
    return undefined;
  }

  const byEngineTaskId = new Map<string, SessionBackgroundTask>();

  if (canQuerySocket) {
    const units = await querySocket(socketPath);
    if (units) {
      for (const unit of units) {
        const task = mapActiveWorkUnit(unit, trimmedSession);
        if (task?.engineTaskId) {
          byEngineTaskId.set(task.engineTaskId, task);
        }
      }
    }
  }

  if (hasProcessesFile) {
    const entries = readHermesProcessCheckpoint(processesPath);
    for (const entry of entries) {
      const task = mapProcessCheckpointEntry(entry, trimmedSession, isAlive);
      if (task?.engineTaskId && !byEngineTaskId.has(task.engineTaskId)) {
        byEngineTaskId.set(task.engineTaskId, task);
      }
    }
  }

  return [...byEngineTaskId.values()];
}

/**
 * Watches `$HERMES_HOME` for atomic updates/renames to `processes.json` so
 * live background processes appear and clear immediately without polling.
 */
export function watchHermesBackgroundTasks(
  onChange: () => void,
  env: NodeJS.ProcessEnv = process.env,
  options?: { home?: string },
): () => void {
  const home = options?.home ?? resolveHermesHome(env);
  if (!existsSync(home)) {
    return () => {};
  }
  try {
    const watcher = watch(home, (_eventType, filename) => {
      if (filename && filename !== 'processes.json') {
        return;
      }
      onChange();
    });
    watcher.unref?.();
    return () => watcher.close();
  } catch {
    return () => {};
  }
}

/**
 * Stops a live Hermes background process by re-reading `$HERMES_HOME/processes.json`
 * so we only ever signal a PID currently registered by Hermes itself.
 */
export async function stopHermesBackgroundTask(
  taskId: string,
  options?: {
    force?: boolean;
    env?: NodeJS.ProcessEnv;
    home?: string;
    isPidAlive?: (pid: number) => boolean;
    signalPid?: (pid: number, signal: NodeJS.Signals) => void;
  },
): Promise<StopBackgroundTaskResponse | undefined> {
  const home = options?.home ?? resolveHermesHome(options?.env ?? process.env);
  const processesPath = join(home, 'processes.json');
  if (!existsSync(processesPath)) {
    return undefined;
  }

  const rawId = taskId.startsWith(HERMES_TASK_PREFIX)
    ? taskId.slice(HERMES_TASK_PREFIX.length)
    : taskId;
  const entries = readHermesProcessCheckpoint(processesPath);
  const entry = entries.find((item) => asString(item.session_id)?.trim() === rawId);
  if (!entry) {
    return {
      ok: true,
      mode: 'kill',
      status: 'completed',
      message: 'Process is no longer active in Hermes.',
    };
  }

  const pidScope = (asString(entry.pid_scope) ?? 'host').toLowerCase();
  const pid = asFiniteNumber(entry.pid);
  if (pidScope !== 'host' || pid === undefined || !Number.isInteger(pid) || pid <= 0) {
    return undefined;
  }

  const isAlive = options?.isPidAlive ?? isHostPidAlive;
  if (!isAlive(pid)) {
    return {
      ok: true,
      mode: 'kill',
      status: 'completed',
      message: `Process ${pid} had already exited.`,
    };
  }

  const signalPid = options?.signalPid ?? ((target, sig) => process.kill(target, sig));
  const sig: NodeJS.Signals = options?.force ? 'SIGKILL' : 'SIGTERM';
  try {
    signalPid(pid, sig);
    return {
      ok: true,
      mode: 'kill',
      status: 'killed',
      message: `Sent ${sig} to PID ${pid}.`,
    };
  } catch (error: unknown) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === 'ESRCH') {
      return {
        ok: true,
        mode: 'kill',
        status: 'completed',
        message: `Process ${pid} had already exited.`,
      };
    }
    return {
      ok: false,
      mode: 'kill',
      status: 'running',
      message: error instanceof Error ? error.message : `Failed to signal PID ${pid}`,
    };
  }
}

export function readHermesProcessCheckpoint(
  filePath: string,
): HermesProcessCheckpointEntry[] {
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as unknown;
    const arr = asArray(parsed);
    if (!arr) {
      return [];
    }
    return arr.filter((item): item is HermesProcessCheckpointEntry => Boolean(asObject(item)));
  } catch {
    return [];
  }
}

function mapProcessCheckpointEntry(
  entry: HermesProcessCheckpointEntry,
  targetSessionId: string,
  isAlive: (pid: number) => boolean,
): SessionBackgroundTask | undefined {
  if (entry.exited === true) {
    return undefined;
  }
  const procId = asString(entry.session_id)?.trim();
  if (!procId) {
    return undefined;
  }

  if (targetSessionId) {
    const candidates = [
      asString(entry.parent_session_id)?.trim(),
      asString(entry.session_key)?.trim(),
      asString(entry.task_id)?.trim(),
      asString(entry.owner_task_id)?.trim(),
    ].filter((v): v is string => Boolean(v));
    if (candidates.length === 0 || !candidates.includes(targetSessionId)) {
      return undefined;
    }
  }

  const pidScope = (asString(entry.pid_scope) ?? 'host').toLowerCase();
  const rawPid = asFiniteNumber(entry.pid);
  const validPid =
    rawPid !== undefined && Number.isInteger(rawPid) && rawPid > 0
      ? rawPid
      : undefined;
  if (pidScope === 'host' && validPid !== undefined && !isAlive(validPid)) {
    return undefined;
  }

  const command = asString(entry.command)?.trim();
  const startedAtSec = asFiniteNumber(entry.started_at);
  const logPath = asString(entry.output_log)?.trim();

  return {
    id: `${HERMES_TASK_PREFIX}${procId}`,
    kind: 'process',
    title: command ? summarizeText(command) : `Background process ${procId}`,
    ...(command ? { detail: command } : {}),
    status: 'running',
    ...(startedAtSec !== undefined && startedAtSec > 0
      ? { startedAt: new Date(startedAtSec * 1000).toISOString() }
      : {}),
    ...(validPid !== undefined ? { pid: validPid } : {}),
    ...(pidScope === 'host' && validPid !== undefined
      ? { stoppable: 'kill' as const }
      : {}),
    engineTaskId: procId,
    ...(logPath ? { logPath } : {}),
  };
}

function mapActiveWorkUnit(
  unit: HermesActiveWorkUnit,
  targetSessionId: string,
): SessionBackgroundTask | undefined {
  const kind = asString(unit.kind)?.trim();
  if (!kind || kind === 'chat' || kind === 'notice' || kind === 'api' || kind === 'deferred') {
    return undefined;
  }
  if (unit.exited === true) {
    return undefined;
  }

  const sessionRefs = [
    asString(unit.parent_session_id)?.trim(),
    asString(unit.session)?.trim(),
    asString(unit.route)?.trim(),
  ].filter((v): v is string => Boolean(v));
  if (targetSessionId) {
    if (sessionRefs.length === 0 || !sessionRefs.includes(targetSessionId)) {
      return undefined;
    }
  }

  const elapsedSec = asFiniteNumber(unit.elapsed_s);
  const startedAt =
    elapsedSec !== undefined && elapsedSec >= 0
      ? new Date(Date.now() - elapsedSec * 1000).toISOString()
      : undefined;
  const rawPid = asFiniteNumber(unit.pid);
  const validPid =
    rawPid !== undefined && Number.isInteger(rawPid) && rawPid > 0
      ? rawPid
      : undefined;

  if (kind === 'process') {
    const procId = asString(unit.process_id)?.trim();
    if (!procId) return undefined;
    const command = asString(unit.command)?.trim();
    return {
      id: `${HERMES_TASK_PREFIX}${procId}`,
      kind: 'process',
      title: command ? summarizeText(command) : `Background process ${procId}`,
      ...(command ? { detail: command } : {}),
      status: 'running',
      ...(startedAt ? { startedAt } : {}),
      ...(validPid !== undefined ? { pid: validPid, stoppable: 'kill' as const } : {}),
      engineTaskId: procId,
    };
  }

  if (kind === 'delegation') {
    const delegationId = asString(unit.delegation_id)?.trim();
    if (!delegationId) return undefined;
    const goal = asString(unit.goal)?.trim();
    return {
      id: `${HERMES_DELEGATION_PREFIX}${delegationId}`,
      kind: 'subagent',
      title: goal ? summarizeText(goal) : `Delegation ${delegationId}`,
      ...(goal ? { detail: goal } : {}),
      status: 'running',
      ...(startedAt ? { startedAt } : {}),
      ...(validPid !== undefined ? { pid: validPid } : {}),
      engineTaskId: delegationId,
    };
  }

  if (kind === 'cron') {
    const jobId = asString(unit.job_id)?.trim();
    if (!jobId) return undefined;
    return {
      id: `${HERMES_CRON_PREFIX}${jobId}`,
      kind: 'timer',
      title: `Cron job ${jobId}`,
      status: 'running',
      ...(startedAt ? { startedAt } : {}),
      ...(validPid !== undefined ? { pid: validPid } : {}),
      engineTaskId: jobId,
    };
  }

  return undefined;
}

function queryHermesActiveWork(
  socketPath: string,
): Promise<HermesActiveWorkUnit[] | undefined> {
  return new Promise((resolve) => {
    let settled = false;
    let buffer = '';
    const finish = (value: HermesActiveWorkUnit[] | undefined) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(value);
    };

    const socket = connect(socketPath);
    socket.setTimeout(HERMES_SOCKET_TIMEOUT_MS, () => finish(undefined));
    socket.on('error', () => finish(undefined));
    socket.on('connect', () => {
      socket.write(`${JSON.stringify({ verb: 'active-work' })}\n`);
    });
    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      const nl = buffer.indexOf('\n');
      if (nl === -1) {
        return;
      }
      try {
        const parsed = asObject(JSON.parse(buffer.slice(0, nl)));
        const result = asObject(parsed?.['result']);
        const units = asArray(result?.['active_work']);
        if (!units) {
          finish(undefined);
          return;
        }
        finish(
          units.filter((u): u is HermesActiveWorkUnit => Boolean(asObject(u))),
        );
      } catch {
        finish(undefined);
      }
    });
    socket.on('end', () => finish(undefined));
  });
}

function isHostPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error: unknown) {
    return (error as NodeJS.ErrnoException)?.code === 'EPERM';
  }
}
