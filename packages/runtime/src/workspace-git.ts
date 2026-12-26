import { execFile } from 'node:child_process';
import { readdir } from 'node:fs/promises';
import { basename, join, relative, resolve } from 'node:path';
import type {
  GitBranches,
  GitCommit,
  GitCommitFiles,
  GitFileStatus,
  GitLog,
  GitMutationResult,
  GitRepoInfo,
  GitRepos,
  GitStatus,
  GitSync,
  GitSyncMutationResult,
  GitWorktreeAddRequest,
  GitWorktreeInfo,
  GitWorktrees,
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

const DEFAULT_LOG_MAX = 200;
const HARD_LOG_MAX = 500;
const LOG_FIELD = '\u001f';
const LOG_RECORD = '\u001e';
const LOG_PRETTY =
  ['%H', '%h', '%P', '%D', '%an', '%ae', '%aI', '%s', '%b'].join(LOG_FIELD) +
  LOG_RECORD;

export interface GitLogOptions {
  readonly max?: number;
  readonly skip?: number;
  readonly ref?: string;
}

/**
 * Read paginated git commit history for `cwd`. Supports `ref` (`HEAD`,
 * `'--all'`, or a validated branch/tag refname) and returns an accurate
 * `hasMore` flag by probing one extra commit.
 */
export async function getGitLog(
  cwd: string,
  options: GitLogOptions = {},
): Promise<GitLog> {
  const root = await ensureWorkspaceRoot(cwd);
  if (!(await isInsideWorkTree(root))) {
    return { isRepo: false, commits: [], hasMore: false };
  }

  const max = clampLogMax(options.max);
  const skip = clampLogSkip(options.skip);
  const rawRef = options.ref?.trim();
  const isAll = rawRef === '--all';
  if (rawRef && !isAll && !isValidBranchName(rawRef)) {
    throw new BadRequestError('That is not a usable git ref.');
  }

  const logArgs = [
    'log',
    '--date-order',
    `--skip=${skip}`,
    `--max-count=${max + 1}`,
    `--pretty=format:${LOG_PRETTY}`,
    ...(isAll ? ['--all'] : ['--end-of-options', rawRef || 'HEAD']),
  ];

  const [repoRoot, branch, raw] = await Promise.all([
    gitText(['rev-parse', '--show-toplevel'], root),
    gitText(['rev-parse', '--abbrev-ref', 'HEAD'], root),
    gitText(logArgs, root),
  ]);

  const parsed = parseGitCommits(raw ?? '');
  const hasMore = parsed.length > max;
  return {
    isRepo: true,
    root: repoRoot?.trim() || root,
    ...(branch?.trim() ? { branch: branch.trim() } : {}),
    commits: hasMore ? parsed.slice(0, max) : parsed,
    hasMore,
  };
}

/**
 * Read the list of changed files and their status letters for a single commit
 * (`git show --name-status -z --find-renames --relative <hash>`).
 */
export async function getGitCommitFiles(
  cwd: string,
  requestedHash: string,
): Promise<GitCommitFiles> {
  const root = await ensureWorkspaceRoot(cwd);
  const hash = (requestedHash ?? '').trim();
  if (!isCommitHash(hash)) {
    throw new BadRequestError('Invalid commit hash.');
  }
  if (!(await isInsideWorkTree(root))) {
    return { isRepo: false, hash, files: [] };
  }
  const raw = await gitText(
    [
      'show',
      '--name-status',
      '--format=',
      '-z',
      '--find-renames',
      '--relative',
      hash,
    ],
    root,
  );
  return {
    isRepo: true,
    hash,
    files: parseNameStatus(raw ?? ''),
  };
}

const REPO_SCAN_MAX_DEPTH = 3;
const REPO_PROBE_CONCURRENCY = 16;
const REPO_SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  'dist',
  'build',
  'out',
  '.turbo',
  '.angular',
  '.next',
  '.nuxt',
  '.cache',
  'coverage',
  'target',
  'vendor',
  '.venv',
  'venv',
  '__pycache__',
  '.idea',
  '.vscode',
]);

/**
 * Discover git repositories inside `cwd`: `cwd`'s own repository (if any) plus
 * any nested repositories up to depth 3 (such as multi-repo workspaces like
 * `erp-system/` or git submodules). Prunes traversal at `.git` markers and
 * probes branch + uncommitted change counts with bounded concurrency.
 */
export async function getGitRepos(cwd: string): Promise<GitRepos> {
  const root = await ensureWorkspaceRoot(cwd);
  const seen = new Set<string>();
  const found: Array<{ path: string; root: string; current: boolean }> = [];

  const own = await gitText(['rev-parse', '--show-toplevel'], root);
  const ownRoot = own?.trim();
  if (ownRoot) {
    seen.add(ownRoot);
    found.push({ path: '', root: ownRoot, current: true });
  }

  const nested: string[] = [];
  await scanNestedRepos(root, root, 0, nested);
  nested.sort((a, b) => a.localeCompare(b));

  for (const relPath of nested) {
    const abs = resolveWithin(root, relPath);
    if (seen.has(abs)) continue;
    seen.add(abs);
    found.push({ path: toPosixPath(relPath), root: abs, current: false });
  }

  const meta = await mapBounded(found, REPO_PROBE_CONCURRENCY, async (entry) => {
    const [branchRaw, statusRaw] = await Promise.all([
      gitText(['rev-parse', '--abbrev-ref', 'HEAD'], entry.root),
      gitText(
        ['status', '--porcelain=v1', '-uall', '--ignore-submodules=dirty'],
        entry.root,
      ),
    ]);
    const branch = branchRaw?.trim() || undefined;
    const changedCount = statusRaw
      ? statusRaw.split('\n').filter((line) => line.length >= 3).length
      : 0;
    return { branch, changedCount };
  });

  const repos: GitRepoInfo[] = found.map((entry, idx) => ({
    path: entry.path,
    root: entry.root,
    name: basename(entry.root) || basename(root),
    current: entry.current,
    ...(meta[idx]?.branch ? { branch: meta[idx]!.branch } : {}),
    changedCount: meta[idx]?.changedCount ?? 0,
  }));

  return { isRepo: repos.length > 0, repos };
}

async function scanNestedRepos(
  workspaceRoot: string,
  dir: string,
  depth: number,
  out: string[],
): Promise<void> {
  if (depth >= REPO_SCAN_MAX_DEPTH) return;
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }

  // If this subdirectory itself contains a `.git` entry, record it and stop
  // descending into its tree so scanning dozens of sibling checkouts stays fast.
  if (depth > 0 && entries.some((entry) => entry.name === '.git')) {
    out.push(toPosixPath(relative(workspaceRoot, dir)));
    return;
  }

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    if (REPO_SKIP_DIRS.has(entry.name)) continue;
    if (entry.name.startsWith('.') && entry.name !== '.github') continue;
    await scanNestedRepos(
      workspaceRoot,
      join(dir, entry.name),
      depth + 1,
      out,
    );
  }
}

async function mapBounded<T, R>(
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

function clampLogMax(requested?: number): number {
  if (requested === undefined || !Number.isFinite(requested)) {
    return DEFAULT_LOG_MAX;
  }
  return Math.max(1, Math.min(HARD_LOG_MAX, Math.floor(requested)));
}

function clampLogSkip(requested?: number): number {
  if (requested === undefined || !Number.isFinite(requested)) {
    return 0;
  }
  return Math.max(0, Math.floor(requested));
}

function isCommitHash(hash: string): boolean {
  return /^[0-9a-fA-F]{4,40}$/.test(hash);
}

function parseGitCommits(raw: string): GitCommit[] {
  const commits: GitCommit[] = [];
  for (const record of raw.split(LOG_RECORD)) {
    const cleaned = record.replace(/^\r?\n+/, '');
    if (cleaned.trim().length === 0) continue;
    const fields = cleaned.split(LOG_FIELD);
    const [hash, shortHash, parents, refs, author, authorEmail, date, subject, body] =
      fields;
    if (!hash || !shortHash || !date) continue;
    const trimmedBody = (body ?? '').trim();
    commits.push({
      hash,
      shortHash,
      parents: (parents ?? '').split(' ').filter((p) => p.length > 0),
      refs: (refs ?? '')
        .split(',')
        .map((r) => r.trim())
        .filter((r) => r.length > 0),
      author: author ?? '',
      ...(authorEmail ? { authorEmail } : {}),
      date,
      subject: subject ?? '',
      ...(trimmedBody.length > 0 ? { body: trimmedBody } : {}),
    });
  }
  return commits;
}

function parseNameStatus(raw: string): GitFileStatus[] {
  const tokens = raw.split('\0');
  const files: GitFileStatus[] = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const status = tokens[i];
    if (!status) continue;
    const letter = status[0] ?? '';
    const isRenameOrCopy = letter === 'R' || letter === 'C';
    const path = tokens[i + (isRenameOrCopy ? 2 : 1)];
    i += isRenameOrCopy ? 2 : 1;
    if (path) {
      files.push({ path: toPosixPath(path), status: `${letter} ` });
    }
  }
  return files;
}

function normalizeComparablePath(inputPath: string): string {
  const posix = toPosixPath(inputPath).replace(/\/+$/, '');
  return process.platform === 'win32' ? posix.toLowerCase() : posix;
}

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
    return { ok: false, message: 'Worktree is not registered in this repository.' };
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
    return { ok: false, message: 'Worktree is not registered in this repository.' };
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
    return { ok: false, message: 'Worktree is not registered in this repository.' };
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
