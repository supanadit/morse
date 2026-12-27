import { execFile } from 'node:child_process';
import { relative } from 'node:path';
import { BadRequestError } from '../errors.js';
import { gitText, resolveWithin, toPosixPath } from './workspace-files.js';

export interface GitExecResult {
  ok: boolean;
  output: string;
}

/**
 * Execute a git command non-interactively and capture its verdict plus trimmed
 * stderr/stdout so git's own refusal reason can be shown directly in the UI.
 */
export function gitExec(
  args: string[],
  cwd: string,
  timeout = 10_000,
): Promise<GitExecResult> {
  return new Promise((resolvePromise) => {
    execFile(
      'git',
      args,
      {
        cwd,
        timeout,
        maxBuffer: 8 * 1024 * 1024,
        windowsHide: true,
        env: {
          ...process.env,
          GIT_TERMINAL_PROMPT: '0',
          GIT_EDITOR: 'true',
          GIT_MERGE_AUTOEDIT: 'no',
        },
      },
      (error, stdout, stderr) => {
        if (error === null) {
          resolvePromise({ ok: true, output: stdout.trim() });
          return;
        }
        const combined = [stderr.trim(), stdout.trim()]
          .filter((part) => part.length > 0)
          .join('\n');
        resolvePromise({
          ok: false,
          output: combined.length > 0 ? combined : error.message.trim(),
        });
      },
    );
  });
}

/** Conservative git refname guard rejecting flags, whitespace, and rev syntax. */
export function isValidBranchName(name: string): boolean {
  return (
    name.length > 0 &&
    !name.startsWith('-') &&
    !name.startsWith('/') &&
    !name.endsWith('/') &&
    !name.endsWith('.') &&
    !name.endsWith('.lock') &&
    !name.includes('..') &&
    !name.includes('//') &&
    !name.includes('@{') &&
    !/\s/.test(name) &&
    !/[~^:?*[\\]/.test(name)
  );
}

export function isCommitHash(hash: string): boolean {
  return /^[0-9a-fA-F]{4,40}$/.test(hash);
}

export function nonEmptyLines(raw: string | undefined): string[] {
  return (raw ?? '')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

export function parseAheadBehind(raw: string): [number, number] {
  const parts = raw
    .trim()
    .split(/\s+/)
    .map((value) => Number.parseInt(value, 10));
  const behind = parts[0] ?? 0;
  const ahead = parts[1] ?? 0;
  return [
    Number.isFinite(behind) ? behind : 0,
    Number.isFinite(ahead) ? ahead : 0,
  ];
}

export function gitRefusal(output: string): string | undefined {
  const line = output
    .split('\n')
    .map((candidate) => candidate.trim())
    .find(
      (candidate) =>
        candidate.length > 0 &&
        !candidate.startsWith('Command failed:') &&
        !/^On branch /.test(candidate) &&
        !/^Your branch /.test(candidate),
    );
  if (!line) return undefined;
  return line.length > 220 ? `${line.slice(0, 217)}…` : line;
}

export function describeCommitFailure(output: string): string | undefined {
  if (
    /nothing to commit|no changes added to commit|nothing added to commit/i.test(
      output,
    )
  ) {
    return 'Nothing is staged to commit. Stage a change first.';
  }
  return gitRefusal(output);
}

export async function resolveRelativePaths(
  root: string,
  requested: readonly string[],
): Promise<string[]> {
  if (!Array.isArray(requested)) {
    throw new BadRequestError('Expected an array of file paths.');
  }
  const paths: string[] = [];
  for (const item of requested) {
    if (typeof item !== 'string' || item.trim().length === 0) continue;
    const target = resolveWithin(root, item);
    paths.push(toPosixPath(relative(root, target)));
  }
  return paths;
}

export async function isInsideWorkTree(root: string): Promise<boolean> {
  const out = await gitText(['rev-parse', '--is-inside-work-tree'], root);
  return out?.trim() === 'true';
}

export function normalizeComparablePath(inputPath: string): string {
  const posix = toPosixPath(inputPath).replace(/\/+$/, '');
  return process.platform === 'win32' ? posix.toLowerCase() : posix;
}

export async function mapBounded<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from(
    { length: Math.min(limit, items.length) },
    async () => {
      while (next < items.length) {
        const index = next;
        next += 1;
        results[index] = await fn(items[index]!);
      }
    },
  );
  await Promise.all(workers);
  return results;
}
