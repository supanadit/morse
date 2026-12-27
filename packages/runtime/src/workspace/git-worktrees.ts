import { basename, resolve } from 'node:path';
import type {
  GitMutationResult,
  GitWorktreeAddRequest,
  GitWorktreeInfo,
  GitWorktrees,
} from '@morse/protocol';
import { ensureWorkspaceRoot, gitText, toPosixPath } from './workspace-files.js';
import {
  gitExec,
  gitRefusal,
  isCommitHash,
  isInsideWorkTree,
  isValidBranchName,
  nonEmptyLines,
  normalizeComparablePath,
} from './git-exec.js';

/**
 * Parse `git worktree list --porcelain` output into normalized entries.
 */
export function parseWorktreeListPorcelain(
  raw: string,
  currentTopLevel?: string,
): GitWorktreeInfo[] {
  const blocks = raw.split(/\r?\n\r?\n/);
  const currentNorm = currentTopLevel
    ? normalizeComparablePath(currentTopLevel)
    : undefined;
  const worktrees: GitWorktreeInfo[] = [];

  for (const block of blocks) {
    const lines = block
      .split(/\r?\n/)
      .map((line) => line.replace(/\r$/, ''))
      .filter((line) => line.length > 0);
    if (lines.length === 0) continue;

    let path = '';
    let head: string | undefined;
    let branch: string | undefined;
    let bare = false;
    let detached = false;
    let locked = false;
    let lockReason: string | undefined;
    let prunable = false;
    let pruneReason: string | undefined;

    for (const line of lines) {
      if (line.startsWith('worktree ')) {
        path = line.slice('worktree '.length).trim();
      } else if (line.startsWith('HEAD ')) {
        head = line.slice('HEAD '.length).trim() || undefined;
      } else if (line.startsWith('branch ')) {
        const fullRef = line.slice('branch '.length).trim();
        branch = fullRef.startsWith('refs/heads/')
          ? fullRef.slice('refs/heads/'.length)
          : fullRef || undefined;
      } else if (line === 'bare') {
        bare = true;
      } else if (line === 'detached') {
        detached = true;
      } else if (line === 'locked') {
        locked = true;
      } else if (line.startsWith('locked ')) {
        locked = true;
        lockReason = line.slice('locked '.length).trim() || undefined;
      } else if (line === 'prunable') {
        prunable = true;
      } else if (line.startsWith('prunable ')) {
        prunable = true;
        pruneReason = line.slice('prunable '.length).trim() || undefined;
      }
    }

    if (!path) continue;
    const isMain = worktrees.length === 0;
    const current =
      currentNorm !== undefined &&
      normalizeComparablePath(path) === currentNorm;

    worktrees.push({
      path: toPosixPath(path),
      name: basename(path) || path,
      ...(head ? { head } : {}),
      ...(branch ? { branch } : {}),
      bare,
      detached,
      locked,
      ...(lockReason ? { lockReason } : {}),
      prunable,
      ...(pruneReason ? { pruneReason } : {}),
      isMain,
      current,
    });
  }

  return worktrees;
}

/** List all git worktrees belonging to the repository containing `cwd`. */
export async function getGitWorktrees(cwd: string): Promise<GitWorktrees> {
  const root = await ensureWorkspaceRoot(cwd);
  if (!(await isInsideWorkTree(root))) {
    return { isRepo: false, worktrees: [] };
  }
  const [raw, topLevel] = await Promise.all([
    gitText(['worktree', 'list', '--porcelain'], root),
    gitText(['rev-parse', '--show-toplevel'], root),
  ]);
  const worktrees = parseWorktreeListPorcelain(
    raw ?? '',
    topLevel?.trim() || root,
  );
  return { isRepo: true, worktrees };
}

/**
 * Create a new git worktree (`git worktree add`).
 * Supports checking out an existing branch, creating a new branch from an
 * optional start point, or creating a detached HEAD worktree.
 */
export async function addGitWorktree(
  cwd: string,
  options: Omit<GitWorktreeAddRequest, 'cwd'>,
): Promise<GitMutationResult> {
  const root = await ensureWorkspaceRoot(cwd);
  if (!(await isInsideWorkTree(root))) {
    return { ok: false, message: 'This project is not a git repository.' };
  }

  const rawPath = (options.path ?? '').trim();
  if (!rawPath) {
    return { ok: false, message: 'A target directory path is required.' };
  }
  const targetPath = resolve(root, rawPath);
  const branch = (options.branch ?? '').trim();
  const startPoint = (options.startPoint ?? '').trim();
  const createBranch = Boolean(options.createBranch);
  const detach = Boolean(options.detach);

  if (startPoint && !isValidBranchName(startPoint) && !isCommitHash(startPoint)) {
    return { ok: false, message: 'That is not a usable start point ref.' };
  }

  const args = ['worktree', 'add'];
  if (detach) {
    args.push('--detach', targetPath);
    if (startPoint) {
      args.push(startPoint);
    }
  } else if (createBranch) {
    if (!isValidBranchName(branch)) {
      return { ok: false, message: 'That is not a usable branch name.' };
    }
    args.push('-b', branch, targetPath);
    if (startPoint) {
      args.push(startPoint);
    }
  } else {
    if (!isValidBranchName(branch)) {
      return { ok: false, message: 'Select a valid branch to check out.' };
    }
    args.push(targetPath, branch);
  }

  const result = await gitExec(args, root, 120_000);
  return {
    ok: result.ok,
    ...(result.ok ? {} : { message: gitRefusal(result.output) }),
  };
}

async function findRegisteredWorktree(
  root: string,
  targetPath: string,
): Promise<GitWorktreeInfo | undefined> {
  const { worktrees } = await getGitWorktrees(root);
  const targetNorm = normalizeComparablePath(resolve(root, targetPath));
  return worktrees.find(
    (wt) => normalizeComparablePath(wt.path) === targetNorm,
  );
}

/**
 * Remove a registered linked git worktree (`git worktree remove`).
 * Refuses to remove the main worktree.
 */
export async function removeGitWorktree(
  cwd: string,
  targetPath: string,
  force = false,
): Promise<GitMutationResult> {
  const root = await ensureWorkspaceRoot(cwd);
  if (!(await isInsideWorkTree(root))) {
    return { ok: false, message: 'This project is not a git repository.' };
  }
  const rawPath = (targetPath ?? '').trim();
  if (!rawPath) {
    return { ok: false, message: 'A worktree path is required.' };
  }
  const match = await findRegisteredWorktree(root, rawPath);
  if (!match) {
    return {
      ok: false,
      message: 'Worktree is not registered in this repository.',
    };
  }
  if (match.isMain) {
    return { ok: false, message: 'The main worktree cannot be removed.' };
  }

  const args = ['worktree', 'remove'];
  if (force) {
    args.push('--force');
  }
  args.push(match.path);

  const result = await gitExec(args, root, 60_000);
  return {
    ok: result.ok,
    ...(result.ok ? {} : { message: gitRefusal(result.output) }),
  };
}

/** Lock a linked git worktree so it cannot be pruned or removed accidentally. */
export async function lockGitWorktree(
  cwd: string,
  targetPath: string,
  reason?: string,
): Promise<GitMutationResult> {
  const root = await ensureWorkspaceRoot(cwd);
  if (!(await isInsideWorkTree(root))) {
    return { ok: false, message: 'This project is not a git repository.' };
  }
  const rawPath = (targetPath ?? '').trim();
  if (!rawPath) {
    return { ok: false, message: 'A worktree path is required.' };
  }
  const match = await findRegisteredWorktree(root, rawPath);
  if (!match) {
    return {
      ok: false,
      message: 'Worktree is not registered in this repository.',
    };
  }
  if (match.isMain) {
    return { ok: false, message: 'The main worktree cannot be locked.' };
  }

  const args = ['worktree', 'lock'];
  const trimmedReason = (reason ?? '').trim();
  if (trimmedReason) {
    args.push('--reason', trimmedReason);
  }
  args.push(match.path);

  const result = await gitExec(args, root);
  return {
    ok: result.ok,
    ...(result.ok ? {} : { message: gitRefusal(result.output) }),
  };
}

/** Unlock a previously locked git worktree. */
export async function unlockGitWorktree(
  cwd: string,
  targetPath: string,
): Promise<GitMutationResult> {
  const root = await ensureWorkspaceRoot(cwd);
  if (!(await isInsideWorkTree(root))) {
    return { ok: false, message: 'This project is not a git repository.' };
  }
  const rawPath = (targetPath ?? '').trim();
  if (!rawPath) {
    return { ok: false, message: 'A worktree path is required.' };
  }
  const match = await findRegisteredWorktree(root, rawPath);
  if (!match) {
    return {
      ok: false,
      message: 'Worktree is not registered in this repository.',
    };
  }

  const result = await gitExec(['worktree', 'unlock', match.path], root);
  return {
    ok: result.ok,
    ...(result.ok ? {} : { message: gitRefusal(result.output) }),
  };
}

/** Prune stale worktree metadata (`git worktree prune -v`). */
export async function pruneGitWorktrees(
  cwd: string,
): Promise<GitMutationResult> {
  const root = await ensureWorkspaceRoot(cwd);
  if (!(await isInsideWorkTree(root))) {
    return { ok: false, message: 'This project is not a git repository.' };
  }
  const result = await gitExec(['worktree', 'prune', '-v'], root);
  if (!result.ok) {
    return { ok: false, message: gitRefusal(result.output) };
  }
  const lines = nonEmptyLines(result.output);
  return {
    ok: true,
    message:
      lines.length > 0
        ? `Pruned ${lines.length} stale ${lines.length === 1 ? 'worktree' : 'worktrees'}.`
        : 'No stale worktrees to prune.',
  };
}
