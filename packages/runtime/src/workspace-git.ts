import { execFile } from 'node:child_process';
import { relative } from 'node:path';
import type {
  GitBranches,
  GitMutationResult,
  GitStatus,
  GitSync,
  GitSyncMutationResult,
} from '@morse/protocol';
import { BadRequestError } from './errors.js';
import {
  ensureWorkspaceRoot,
  getGitStatus,
  gitText,
  resolveWithin,
  toPosixPath,
} from './workspace-files.js';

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

function nonEmptyLines(raw: string | undefined): string[] {
  return (raw ?? '')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

function parseAheadBehind(raw: string): [number, number] {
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

function gitRefusal(output: string): string | undefined {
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

function describeCommitFailure(output: string): string | undefined {
  if (
    /nothing to commit|no changes added to commit|nothing added to commit/i.test(
      output,
    )
  ) {
    return 'Nothing is staged to commit. Stage a change first.';
  }
  return gitRefusal(output);
}

async function resolveRelativePaths(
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

async function isInsideWorkTree(root: string): Promise<boolean> {
  const out = await gitText(['rev-parse', '--is-inside-work-tree'], root);
  return out?.trim() === 'true';
}

/**
 * Stage one or more workspace-relative paths (`git add -- <paths>`) and return
 * the updated working-tree status.
 */
export async function stageGitPaths(
  cwd: string,
  requested: readonly string[],
): Promise<GitStatus> {
  const root = await ensureWorkspaceRoot(cwd);
  const paths = await resolveRelativePaths(root, requested);
  if (paths.length > 0) {
    const res = await gitExec(['add', '--', ...paths], root);
    if (!res.ok) {
      throw new BadRequestError(gitRefusal(res.output) ?? 'Failed to stage files.');
    }
  }
  return getGitStatus(root);
}

/**
 * Unstage one or more workspace-relative paths (`git reset HEAD -- <paths>`),
 * falling back to `git rm --cached` when `HEAD` is unborn (no commits yet).
 */
export async function unstageGitPaths(
  cwd: string,
  requested: readonly string[],
): Promise<GitStatus> {
  const root = await ensureWorkspaceRoot(cwd);
  const paths = await resolveRelativePaths(root, requested);
  if (paths.length > 0) {
    const reset = await gitExec(
      ['reset', '--quiet', 'HEAD', '--', ...paths],
      root,
    );
    if (!reset.ok) {
      const rm = await gitExec(
        ['rm', '--cached', '--quiet', '--', ...paths],
        root,
      );
      if (!rm.ok) {
        throw new BadRequestError(
          gitRefusal(rm.output) ?? 'Failed to unstage files.',
        );
      }
    }
  }
  return getGitStatus(root);
}

/** Commit staged changes with `message`, optionally amending `HEAD`. */
export async function commitGit(
  cwd: string,
  message: string,
  amend = false,
): Promise<GitMutationResult> {
  const root = await ensureWorkspaceRoot(cwd);
  const text = (message ?? '').trim();
  if (text.length === 0 && !amend) {
    return { ok: false, message: 'A commit needs a message.' };
  }
  if (!(await isInsideWorkTree(root))) {
    return { ok: false, message: 'This project is not a git repository.' };
  }
  const args = ['commit'];
  if (amend) {
    args.push('--amend');
  }
  if (text.length > 0) {
    args.push('-m', text);
  } else {
    args.push('--no-edit');
  }
  const result = await gitExec(args, root, 60_000);
  if (result.ok) {
    return { ok: true };
  }
  return { ok: false, message: describeCommitFailure(result.output) };
}

/** List current branch, local branches, remote-tracking branches, and tags. */
export async function getGitBranches(cwd: string): Promise<GitBranches> {
  const root = await ensureWorkspaceRoot(cwd);
  if (!(await isInsideWorkTree(root))) {
    return { isRepo: false, local: [], remote: [], tags: [] };
  }
  const [current, local, remote, tags] = await Promise.all([
    gitText(['rev-parse', '--abbrev-ref', 'HEAD'], root),
    gitText(['for-each-ref', '--format=%(refname:short)', 'refs/heads'], root),
    gitText(['for-each-ref', '--format=%(refname:short)', 'refs/remotes'], root),
    gitText(['for-each-ref', '--format=%(refname:short)', 'refs/tags'], root),
  ]);
  const currentName = current?.trim();
  return {
    isRepo: true,
    ...(currentName && currentName !== 'HEAD' ? { current: currentName } : {}),
    local: nonEmptyLines(local),
    remote: nonEmptyLines(remote).filter((name) => !name.endsWith('/HEAD')),
    tags: nonEmptyLines(tags),
  };
}

/** Switch to an existing branch/ref or create a new branch (`git checkout -b`). */
export async function checkoutGitBranch(
  cwd: string,
  branch: string,
  create = false,
): Promise<GitMutationResult> {
  const root = await ensureWorkspaceRoot(cwd);
  const name = (branch ?? '').trim();
  if (!isValidBranchName(name)) {
    return { ok: false, message: 'That is not a usable branch name.' };
  }
  if (!(await isInsideWorkTree(root))) {
    return { ok: false, message: 'This project is not a git repository.' };
  }
  const args = create ? ['checkout', '-b', name] : ['checkout', name];
  const result = await gitExec(args, root, 60_000);
  return {
    ok: result.ok,
    ...(result.ok ? {} : { message: gitRefusal(result.output) }),
  };
}

/** Read current branch, upstream tracking ref, and ahead/behind commit counts. */
export async function getGitSync(cwd: string): Promise<GitSync> {
  const root = await ensureWorkspaceRoot(cwd);
  if (!(await isInsideWorkTree(root))) {
    return { isRepo: false, ahead: 0, behind: 0 };
  }
  const [branch, upstream] = await Promise.all([
    gitText(['rev-parse', '--abbrev-ref', 'HEAD'], root),
    gitText(
      ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}'],
      root,
    ),
  ]);
  const branchName = branch?.trim() || undefined;
  const upstreamName = upstream?.trim() || undefined;
  if (!upstreamName) {
    return {
      isRepo: true,
      ...(branchName ? { branch: branchName } : {}),
      ahead: 0,
      behind: 0,
    };
  }
  const counts = await gitText(
    ['rev-list', '--left-right', '--count', `${upstreamName}...HEAD`],
    root,
  );
  const [behind, ahead] = parseAheadBehind(counts ?? '');
  return {
    isRepo: true,
    ...(branchName ? { branch: branchName } : {}),
    upstream: upstreamName,
    ahead,
    behind,
  };
}

/** Pull from the current branch's upstream and report the updated sync state. */
export async function pullGit(cwd: string): Promise<GitSyncMutationResult> {
  const root = await ensureWorkspaceRoot(cwd);
  if (!(await isInsideWorkTree(root))) {
    return {
      ok: false,
      message: 'This project is not a git repository.',
      sync: { isRepo: false, ahead: 0, behind: 0 },
    };
  }
  const result = await gitExec(['pull', '--no-edit'], root, 180_000);
  const sync = await getGitSync(root);
  return {
    ok: result.ok,
    ...(result.ok ? {} : { message: gitRefusal(result.output) }),
    sync,
  };
}

/** Push `HEAD` (with `--follow-tags`) and report the updated sync state. */
export async function pushGit(cwd: string): Promise<GitSyncMutationResult> {
  const root = await ensureWorkspaceRoot(cwd);
  if (!(await isInsideWorkTree(root))) {
    return {
      ok: false,
      message: 'This project is not a git repository.',
      sync: { isRepo: false, ahead: 0, behind: 0 },
    };
  }
  const result = await gitExec(['push', '--follow-tags'], root, 180_000);
  const sync = await getGitSync(root);
  return {
    ok: result.ok,
    ...(result.ok ? {} : { message: gitRefusal(result.output) }),
    sync,
  };
}
