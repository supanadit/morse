import type {
  SessionBackgroundTask,
  StopBackgroundTaskResponse,
} from '@morse/protocol';
import { execCliFile } from '../../transport/spawn-cli.js';
import type { EngineNativeContext } from '../adapter.js';
import { asArray, asFiniteNumber, asObject, asString } from '../shared/json.js';
import { normalizeOpenClawSessionKey } from './history.js';

const OPENCLAW_PROCESSES_TIMEOUT_MS = 10_000;
const OPENCLAW_PROCESSES_MAX_BUFFER_BYTES = 2 * 1024 * 1024;
const OPENCLAW_PROC_PREFIX = 'openclaw-proc-';

export interface OpenClawSessionProcessSummary {
  processId: string;
  instanceId: string;
  name: string;
  status: 'running' | 'completed' | 'failed' | 'killed';
  startedAt: number;
  endedAt?: number;
  tail?: string;
  canStop?: boolean;
}

export interface OpenClawSessionProcessesResult {
  sessionId: string;
  processes: OpenClawSessionProcessSummary[];
  truncated?: boolean;
}

export function parseOpenClawSessionProcessesResult(
  stdout: string,
): OpenClawSessionProcessesResult | undefined {
  let parsed: Record<string, unknown> | undefined;
  try {
    parsed = asObject(JSON.parse(stdout));
  } catch {
    return undefined;
  }
  if (!parsed || parsed['ok'] === false) {
    return undefined;
  }
  const sessionId = asString(parsed['sessionId'])?.trim();
  const rawList = asArray(parsed['processes']);
  if (!sessionId || !rawList) {
    return undefined;
  }

  const processes: OpenClawSessionProcessSummary[] = [];
  for (const item of rawList) {
    const rec = asObject(item);
    const processId = asString(rec?.['processId'])?.trim();
    const instanceId = asString(rec?.['instanceId'])?.trim();
    const status = asString(rec?.['status'])?.trim();
    const startedAt = asFiniteNumber(rec?.['startedAt']);
    if (
      !processId ||
      !instanceId ||
      startedAt === undefined ||
      (status !== 'running' &&
        status !== 'completed' &&
        status !== 'failed' &&
        status !== 'killed')
    ) {
      continue;
    }
    const name = asString(rec?.['name'])?.trim() || processId;
    const endedAt = asFiniteNumber(rec?.['endedAt']);
    const tail = asString(rec?.['tail']);
    processes.push({
      processId,
      instanceId,
      name,
      status,
      startedAt,
      ...(endedAt !== undefined ? { endedAt } : {}),
      ...(tail !== undefined ? { tail } : {}),
      ...(rec?.['canStop'] === true ? { canStop: true } : {}),
    });
  }

  return {
    sessionId,
    processes,
    ...(parsed['truncated'] === true ? { truncated: true } : {}),
  };
}

/**
 * Calls OpenClaw Gateway's live `sessions.processes.list` RPC and projects only
 * currently running processes.
 */
export async function listOpenClawBackgroundTasks(
  context: EngineNativeContext,
  sessionId: string,
): Promise<SessionBackgroundTask[] | undefined> {
  const result = await fetchOpenClawSessionProcesses(context, sessionId);
  if (!result) {
    return undefined;
  }
  return result.processes
    .filter((proc) => proc.status === 'running')
    .map((proc) => {
      const lastLine = proc.tail
        ?.split('\n')
        .map((line) => line.trim())
        .filter(Boolean)
        .at(-1);
      return {
        id: `${OPENCLAW_PROC_PREFIX}${proc.processId}`,
        kind: 'process',
        title: proc.name,
        status: 'running',
        ...(proc.startedAt > 0
          ? { startedAt: new Date(proc.startedAt).toISOString() }
          : {}),
        ...(proc.canStop ? { stoppable: 'kill' as const } : {}),
        engineTaskId: proc.processId,
        ...(lastLine
          ? {
              currentActivity:
                lastLine.length > 120 ? `${lastLine.slice(0, 117)}...` : lastLine,
            }
          : {}),
      };
    });
}

/**
 * Stops a running OpenClaw background process via the Gateway's live
 * `sessions.processes.stop` RPC.
 */
export async function stopOpenClawBackgroundTask(
  context: EngineNativeContext,
  sessionId: string,
  taskId: string,
): Promise<StopBackgroundTaskResponse | undefined> {
  const result = await fetchOpenClawSessionProcesses(context, sessionId);
  if (!result) {
    return undefined;
  }
  const processId = taskId.startsWith(OPENCLAW_PROC_PREFIX)
    ? taskId.slice(OPENCLAW_PROC_PREFIX.length)
    : taskId;
  const target = result.processes.find(
    (proc) => proc.processId === processId && proc.status === 'running',
  );
  if (!target) {
    return {
      ok: true,
      mode: 'kill',
      status: 'completed',
      message: 'Process is no longer running in OpenClaw.',
    };
  }
  const key = normalizeOpenClawSessionKey(sessionId);
  const params = JSON.stringify({
    key,
    sessionId: result.sessionId,
    processId: target.processId,
    instanceId: target.instanceId,
  });
  const { stdout } = await execCliFile(
    context.command,
    ['gateway', 'call', 'sessions.processes.stop', '--params', params, '--json'],
    {
      env: context.env,
      timeout: OPENCLAW_PROCESSES_TIMEOUT_MS,
      maxBuffer: OPENCLAW_PROCESSES_MAX_BUFFER_BYTES,
    },
  );
  const parsed = asObject(JSON.parse(stdout));
  const requested = parsed?.['requested'] === true;
  return requested
    ? {
        ok: true,
        mode: 'kill',
        status: 'killed',
        message: 'Requested OpenClaw to stop process.',
      }
    : {
        ok: false,
        mode: 'kill',
        status: 'running',
        message: 'OpenClaw did not accept the stop request.',
      };
}

async function fetchOpenClawSessionProcesses(
  context: EngineNativeContext,
  sessionId: string,
): Promise<OpenClawSessionProcessesResult | undefined> {
  const key = normalizeOpenClawSessionKey(sessionId);
  const params = JSON.stringify({ key });
  try {
    const { stdout } = await execCliFile(
      context.command,
      ['gateway', 'call', 'sessions.processes.list', '--params', params, '--json'],
      {
        env: context.env,
        timeout: OPENCLAW_PROCESSES_TIMEOUT_MS,
        maxBuffer: OPENCLAW_PROCESSES_MAX_BUFFER_BYTES,
      },
    );
    return parseOpenClawSessionProcessesResult(stdout);
  } catch {
    return undefined;
  }
}
