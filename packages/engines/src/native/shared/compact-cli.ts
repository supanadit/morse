import type { EngineCompactResult } from '@morse/core';
import { spawnCli } from '../../transport/spawn-cli.js';

const DEFAULT_CLI_TIMEOUT_MS = 90_000;

export interface CliCommandOptions {
  command: string;
  args: string[];
  cwd: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
}

export type CliCompactSpawnOptions = CliCommandOptions;

/**
 * Runs a headless CLI command and returns stdout once it exits with code 0.
 * Kills the child process with SIGTERM if it exceeds `timeoutMs`.
 */
export function runCliCommand(options: CliCommandOptions): Promise<string> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_CLI_TIMEOUT_MS;
  return new Promise((resolve, reject) => {
    const child = spawnCli(options.command, options.args, {
      cwd: options.cwd,
      env: options.env ?? process.env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill('SIGTERM');
      reject(
        new Error(
          `${options.command} timed out after ${Math.round(timeoutMs / 1000)}s`,
        ),
      );
    }, timeoutMs);

    child.stdout?.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });

    child.once('error', (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(error);
    });

    child.once('exit', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code === 0) {
        resolve(stdout);
        return;
      }
      const detail = [stderr.trim(), stdout.trim()].filter(Boolean).join(' — ');
      reject(
        new Error(
          detail || `${options.command} exited with code ${code ?? 'null'}`,
        ),
      );
    });
  });
}

/**
 * Runs a headless CLI command (e.g. `claude -r <id> -p "/compact"` or
 * `agy -r <id> -p "/compact"`) and captures stdout/stderr with a timeout.
 */
export async function runHeadlessCliCompact(
  options: CliCompactSpawnOptions,
): Promise<EngineCompactResult> {
  const stdout = await runCliCommand(options);
  const summary = stdout.trim();
  return summary ? { summary } : {};
}

/**
 * Sends a single JSON-RPC `compact` request over stdin/stdout to a Pi-family
 * CLI running in `--mode rpc` (non-ACP) and resolves once the matching response
 * frame arrives.
 */
export function runPiRpcCompact(options: {
  command: string;
  args: string[];
  cwd: string;
  instructions?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
}): Promise<EngineCompactResult> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_CLI_TIMEOUT_MS;
  const requestId = 'morse-compact';

  return new Promise((resolve, reject) => {
    const child = spawnCli(options.command, options.args, {
      cwd: options.cwd,
      env: options.env ?? process.env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    let buffer = '';
    let stderr = '';
    let settled = false;

    const finish = (fn: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        child.stdin?.end();
      } catch {
        // Ignore close errors.
      }
      try {
        child.kill('SIGTERM');
      } catch {
        // Ignore kill errors.
      }
      fn();
    };

    const timer = setTimeout(() => {
      finish(() =>
        reject(
          new Error(
            `${options.command} RPC compaction timed out after ${Math.round(timeoutMs / 1000)}s`,
          ),
        ),
      );
    }, timeoutMs);

    child.stdout?.on('data', (chunk: Buffer) => {
      buffer += chunk.toString('utf8');
      let newlineIdx = buffer.indexOf('\n');
      while (newlineIdx !== -1) {
        const line = buffer.slice(0, newlineIdx).trim();
        buffer = buffer.slice(newlineIdx + 1);
        newlineIdx = buffer.indexOf('\n');
        if (!line) continue;
        let parsed: Record<string, unknown>;
        try {
          parsed = JSON.parse(line) as Record<string, unknown>;
        } catch {
          continue;
        }
        if (
          parsed['type'] === 'response' &&
          (parsed['id'] === requestId || parsed['command'] === 'compact')
        ) {
          if (parsed['success'] === false) {
            const errMsg =
              typeof parsed['error'] === 'string'
                ? parsed['error']
                : 'RPC compaction failed';
            finish(() => reject(new Error(errMsg)));
            return;
          }
          const data = parsed['data'] as Record<string, unknown> | undefined;
          const summary =
            typeof data?.['summary'] === 'string'
              ? data['summary'].trim()
              : undefined;
          const tokensBefore =
            typeof data?.['tokensBefore'] === 'number' &&
            Number.isFinite(data['tokensBefore'])
              ? data['tokensBefore']
              : undefined;
          finish(() =>
            resolve({
              ...(summary ? { summary } : {}),
              ...(tokensBefore !== undefined ? { tokensBefore } : {}),
            }),
          );
          return;
        }
      }
    });

    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });

    child.once('error', (error) => {
      finish(() => reject(error));
    });

    child.once('exit', (code) => {
      if (settled) return;
      const detail = stderr.trim();
      finish(() =>
        reject(
          new Error(
            detail ||
              `${options.command} RPC exited with code ${code ?? 'null'} before completing compaction`,
          ),
        ),
      );
    });

    const trimmed = options.instructions?.trim();
    const payload = {
      id: requestId,
      type: 'compact',
      ...(trimmed ? { customInstructions: trimmed } : {}),
    };
    child.stdin?.write(`${JSON.stringify(payload)}\n`);
  });
}
