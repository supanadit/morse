export interface GitFileStatus {
  path: string;
  /** Two-letter `git status --porcelain=v1` code (e.g. ` M`, `M `, `??`, `A `). */
  status: string;
}

export interface GitStatus {
  isRepo: boolean;
  files: GitFileStatus[];
  branch?: string;
  refs?: string;
}

export interface GitSync {
  isRepo: boolean;
  branch?: string;
  upstream?: string;
  ahead: number;
  behind: number;
}

export interface GitBranches {
  isRepo: boolean;
  current?: string;
  local: string[];
  remote: string[];
  tags: string[];
}

export interface GitCommit {
  hash: string;
  shortHash: string;
  parents: string[];
  refs: string[];
  author: string;
  authorEmail?: string;
  date: string;
  subject: string;
  body?: string;
}

export interface GitLog {
  isRepo: boolean;
  root?: string;
  branch?: string;
  commits: GitCommit[];
  hasMore?: boolean;
}

export interface GitCommitFiles {
  isRepo: boolean;
  hash: string;
  files: GitFileStatus[];
}

export interface GitRepoInfo {
  /** Path relative to workspace cwd (`''` when cwd itself is the repo). */
  path: string;
  /** Absolute path to the repository root. */
  root: string;
  /** Display name (folder basename). */
  name: string;
  /** True when the workspace cwd itself belongs to this repository. */
  current: boolean;
  branch?: string;
  changedCount?: number;
}

export interface GitRepos {
  isRepo: boolean;
  repos: GitRepoInfo[];
}

export interface GitMutationResult {
  ok: boolean;
  message?: string;
}

export interface GitSyncMutationResult extends GitMutationResult {
  sync: GitSync;
}

export interface GitCwdRequest {
  cwd?: string;
}

export interface GitPathsRequest {
  cwd?: string;
  paths: string[];
}

export interface GitCommitRequest {
  cwd?: string;
  message: string;
  amend?: boolean;
}

export interface GitCheckoutRequest {
  cwd?: string;
  branch: string;
  create?: boolean;
}

export interface GitWorktreeInfo {
  /** Absolute path to the worktree directory. */
  path: string;
  /** Display name (directory basename). */
  name: string;
  /** Full commit hash checked out in this worktree, if any. */
  head?: string;
  /** Short local branch name, omitted when detached or bare. */
  branch?: string;
  /** True when the worktree is a bare repository. */
  bare: boolean;
  /** True when HEAD is detached. */
  detached: boolean;
  /** True when the worktree is locked (`git worktree lock`). */
  locked: boolean;
  /** Optional lock reason reported by git. */
  lockReason?: string;
  /** True when git reports the worktree as prunable/stale. */
  prunable: boolean;
  /** Optional prune reason reported by git. */
  pruneReason?: string;
  /** True when this is the main worktree for the repository. */
  isMain: boolean;
  /** True when the requested `cwd` belongs to this worktree. */
  current: boolean;
}

export interface GitWorktrees {
  isRepo: boolean;
  worktrees: GitWorktreeInfo[];
}

export interface GitWorktreeAddRequest {
  cwd?: string;
  /** Target directory path (absolute, or relative to repository root). */
  path: string;
  /** Branch name to checkout or create. */
  branch?: string;
  /** When true, create a new branch (`-b <branch>`) from `startPoint` or `HEAD`. */
  createBranch?: boolean;
  /** Optional commit/branch/tag start point when creating a branch or detaching. */
  startPoint?: string;
  /** When true, checkout a detached HEAD (`--detach`). */
  detach?: boolean;
}

export interface GitWorktreeRemoveRequest {
  cwd?: string;
  path: string;
  force?: boolean;
}

export interface GitWorktreeLockRequest {
  cwd?: string;
  path: string;
  reason?: string;
}

export interface GitWorktreePathRequest {
  cwd?: string;
  path: string;
}

export interface WorkspaceGitDiff {
  path: string;
  diff: string;
}

export type DiffViewMode = 'file' | 'unified' | 'split';
