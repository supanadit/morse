import type {
  GitBranches,
  GitMutationResult,
  GitStatus,
  GitSync,
  GitSyncMutationResult,
} from '@morse/protocol';
import { BadRequestError } from '../errors.js';
import { ensureWorkspaceRoot, getGitStatus, gitText } from './workspace-files.js';
import {
  describeCommitFailure,
  gitExec,
  gitRefusal,
  isInsideWorkTree,
  isValidBranchName,
  nonEmptyLines,
  parseAheadBehind,
  resolveRelativePaths,
} from './git-exec.js';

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
      throw new BadRequestError(
        gitRefusal(res.output) ?? 'Failed to stage files.',
      );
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
