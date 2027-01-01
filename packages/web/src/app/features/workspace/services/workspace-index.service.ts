import { Injectable, inject, signal } from '@angular/core';
import type { GitRepoInfo, GitStatus } from '@morse/protocol';
import { WorkspaceApiService } from '@core/api/workspace-api.service';
import {
  changeKind,
  statusByPath,
  type ChangeKind,
} from '@shared/domain/git-status';
import { normalizeRelativePath } from '@shared/domain/workspace-paths';
import { normalizeCwd } from './workspace-changes.service';

export interface ResolvedRepoTarget {
  readonly cwd: string;
  readonly path: string;
}

export interface RefreshWorkspaceGitStatusOptions {
  readonly ensureRepos?: boolean;
  readonly refreshRepos?: boolean;
  readonly onStatus?: (root: string, status: GitStatus) => void;
}

const STATUS_FETCH_CONCURRENCY = 8;

/**
 * Resolve a workspace-relative file path to its owning git repository root and
 * repo-relative path using longest segment-boundary prefix matching.
 */
export function resolveRepoTargetForRepos(
  workspaceCwd: string,
  rawPath: string,
  repos: readonly GitRepoInfo[],
): ResolvedRepoTarget {
  const relPath = normalizeRelativePath(rawPath);
  if (!workspaceCwd || !relPath || repos.length === 0) {
    return { cwd: workspaceCwd, path: relPath };
  }

  let best: GitRepoInfo | undefined;
  for (const repo of repos) {
    const repoPath = normalizeRelativePath(repo.path);
    if (!repoPath) {
      if (!best) best = repo;
      continue;
    }
    if (relPath.startsWith(`${repoPath}/`)) {
      if (!best || repoPath.length > normalizeRelativePath(best.path).length) {
        best = repo;
      }
    }
  }

  if (!best) {
    return { cwd: workspaceCwd, path: relPath };
  }
  const bestPath = normalizeRelativePath(best.path);
  return {
    cwd: best.root,
    path: bestPath ? relPath.slice(bestPath.length + 1) : relPath,
  };
}

/**
 * Merge cached per-repository git statuses into a single workspace-relative
 * status map so tree views spanning multiple repositories show every change.
 */
export function aggregateStatusByPath(
  workspaceCwd: string,
  statusMap: ReadonlyMap<string, GitStatus>,
  repos: readonly GitRepoInfo[],
): Map<string, ChangeKind> {
  if (repos.length === 0) {
    return statusByPath(statusMap.get(workspaceCwd));
  }
  if (repos.length === 1 && !normalizeRelativePath(repos[0]!.path)) {
    const root = repos[0]!.root;
    return statusByPath(statusMap.get(root) ?? statusMap.get(workspaceCwd));
  }

  const ordered = [...repos].sort(
    (a, b) =>
      normalizeRelativePath(a.path).length -
      normalizeRelativePath(b.path).length,
  );
  const out = new Map<string, ChangeKind>();
  for (const repo of ordered) {
    const status = statusMap.get(repo.root);
    if (!status) continue;
    const repoPath = normalizeRelativePath(repo.path);
    const prefix = repoPath ? `${repoPath}/` : '';
    for (const file of status.files) {
      const kind = changeKind(file.status);
      if (kind) {
        out.set(`${prefix}${file.path}`, kind);
      }
    }
  }
  return out;
}

/**
 * Caches per-workspace discovered git repositories, per-repository git status,
 * and file index lookups fetched from the workspace API, independent of open
 * file-tab state.
 */
@Injectable({ providedIn: 'root' })
export class WorkspaceIndexService {
  private readonly api = inject(WorkspaceApiService);

  private readonly gitReposMap = signal<
    ReadonlyMap<string, readonly GitRepoInfo[]>
  >(new Map());
  private readonly gitStatusMap = signal<ReadonlyMap<string, GitStatus>>(
    new Map(),
  );
  private readonly filesIndexMap = signal<
    ReadonlyMap<string, readonly string[]>
  >(new Map());
  private readonly repoScanInFlight = new Map<
    string,
    Promise<readonly GitRepoInfo[]>
  >();
  private readonly repoScanSeq = new Map<string, number>();
  private readonly statusRefreshInFlight = new Set<string>();
  private readonly statusRefreshPending = new Map<
    string,
    {
      refreshRepos: boolean;
      ensureRepos: boolean;
      onStatus?: (root: string, status: GitStatus) => void;
    }
  >();

  reposFor(cwd: string | undefined): readonly GitRepoInfo[] {
    const key = normalizeCwd(cwd);
    if (!key) return [];
    return this.gitReposMap().get(key) ?? [];
  }

  gitStatusFor(cwd: string | undefined): GitStatus | undefined {
    if (!cwd) return undefined;
    return this.gitStatusMap().get(cwd);
  }

  resolveRepoTarget(cwd: string, rawPath: string): ResolvedRepoTarget {
    return resolveRepoTargetForRepos(cwd, rawPath, this.reposFor(cwd));
  }

  fileChangeKindFor(
    cwd: string | undefined,
    rawPath: string,
  ): ChangeKind | undefined {
    if (!cwd || !rawPath) return undefined;
    const target = this.resolveRepoTarget(cwd, rawPath);
    const status =
      this.gitStatusMap().get(target.cwd) ??
      (target.cwd !== cwd ? undefined : this.gitStatusMap().get(cwd));
    if (!status) return undefined;
    const match = status.files.find((file) => file.path === target.path);
    return match ? changeKind(match.status) : undefined;
  }

  statusMapFor(cwd: string | undefined): Map<string, ChangeKind> {
    if (!cwd) return new Map();
    return aggregateStatusByPath(cwd, this.gitStatusMap(), this.reposFor(cwd));
  }

  filesFor(cwd: string | undefined): readonly string[] {
    if (!cwd) return [];
    return this.filesIndexMap().get(cwd) ?? [];
  }

  setGitStatus(cwd: string, status: GitStatus): void {
    if (!cwd) return;
    this.gitStatusMap.update((prev) => {
      const next = new Map(prev);
      next.set(cwd, status);
      return next;
    });
  }

  /** Keeps cached repo branch & dirty count live after status reads or git mutations. */
  updateGitRepoMeta(
    root: string,
    patch: { branch?: string; changedCount?: number },
  ): void {
    if (!root) return;
    const targetKey = normalizeCwd(root);
    this.gitReposMap.update((prev) => {
      let mapChanged = false;
      const next = new Map(prev);
      for (const [wsKey, list] of prev) {
        let listChanged = false;
        const updatedList = list.map((repo) => {
          if (normalizeCwd(repo.root) !== targetKey) return repo;
          const nextBranch = patch.branch ?? repo.branch;
          const nextCount = patch.changedCount ?? repo.changedCount;
          if (nextBranch === repo.branch && nextCount === repo.changedCount) {
            return repo;
          }
          listChanged = true;
          return {
            ...repo,
            ...(nextBranch !== undefined ? { branch: nextBranch } : {}),
            ...(nextCount !== undefined ? { changedCount: nextCount } : {}),
          };
        });
        if (listChanged) {
          next.set(wsKey, updatedList);
          mapChanged = true;
        }
      }
      return mapChanged ? next : prev;
    });
  }

  /** Reuse a cached or in-flight repo scan for `cwd` instead of duplicating the request. */
  async ensureGitRepos(cwd: string): Promise<readonly GitRepoInfo[]> {
    const key = normalizeCwd(cwd);
    if (!key) return [];
    if (this.gitReposMap().has(key)) {
      return this.gitReposMap().get(key)!;
    }
    const pending = this.repoScanInFlight.get(key);
    if (pending) {
      return pending;
    }
    return this.refreshGitRepos(cwd);
  }

  /** Force a fresh repository discovery scan for `cwd`. */
  refreshGitRepos(cwd: string): Promise<readonly GitRepoInfo[]> {
    const key = normalizeCwd(cwd);
    if (!key) return Promise.resolve([]);
    const seq = (this.repoScanSeq.get(key) ?? 0) + 1;
    this.repoScanSeq.set(key, seq);

    const task = (async (): Promise<readonly GitRepoInfo[]> => {
      try {
        const res = await this.api.gitRepos(cwd);
        if (this.repoScanSeq.get(key) !== seq) {
          return this.gitReposMap().get(key) ?? [];
        }
        const list = res.repos ?? [];
        this.gitReposMap.update((prev) => {
          const next = new Map(prev);
          next.set(key, list);
          return next;
        });
        return list;
      } catch {
        if (this.repoScanSeq.get(key) !== seq) {
          return this.gitReposMap().get(key) ?? [];
        }
        this.gitReposMap.update((prev) => {
          const next = new Map(prev);
          next.set(key, []);
          return next;
        });
        return [];
      } finally {
        if (this.repoScanSeq.get(key) === seq) {
          this.repoScanInFlight.delete(key);
        }
      }
    })();

    this.repoScanInFlight.set(key, task);
    return task;
  }

  async fetchGitStatus(cwd: string): Promise<GitStatus | undefined> {
    if (!cwd) return undefined;
    try {
      return await this.api.gitStatus(cwd);
    } catch {
      return undefined;
    }
  }

  /**
   * Refresh git status for a workspace, fanning out with bounded concurrency to
   * dirty repositories only when the workspace holds nested/multiple git repos.
   */
  async refreshWorkspaceGitStatus(
    cwd: string,
    options: RefreshWorkspaceGitStatusOptions = {},
  ): Promise<void> {
    if (!cwd) return;
    const key = normalizeCwd(cwd);
    if (!key) return;

    if (this.statusRefreshInFlight.has(key)) {
      const prev = this.statusRefreshPending.get(key);
      this.statusRefreshPending.set(key, {
        refreshRepos: Boolean(prev?.refreshRepos || options.refreshRepos),
        ensureRepos: Boolean(prev?.ensureRepos || options.ensureRepos),
        onStatus: options.onStatus ?? prev?.onStatus,
      });
      return;
    }

    this.statusRefreshInFlight.add(key);
    let nextOptions: RefreshWorkspaceGitStatusOptions = options;
    try {
      while (true) {
        const applyStatus =
          nextOptions.onStatus ??
          ((root: string, status: GitStatus) => this.setGitStatus(root, status));

        let repos: readonly GitRepoInfo[];
        if (nextOptions.refreshRepos) {
          repos = await this.refreshGitRepos(cwd);
        } else if (nextOptions.ensureRepos) {
          repos = await this.ensureGitRepos(cwd);
        } else {
          repos = this.reposFor(cwd);
        }

        const hasNestedRepos = repos.some(
          (repo) => normalizeRelativePath(repo.path).length > 0,
        );

        if (!hasNestedRepos) {
          const target = repos[0]?.root ?? cwd;
          const status = await this.fetchGitStatus(target);
          if (status) {
            applyStatus(target, status);
            if (normalizeCwd(target) !== key) {
              applyStatus(cwd, status);
            }
            if (repos[0]) {
              this.updateGitRepoMeta(repos[0].root, {
                ...(status.branch ? { branch: status.branch } : {}),
                changedCount: status.files.length,
              });
            }
          }
        } else {
          const dirtyRepos: GitRepoInfo[] = [];
          for (const repo of repos) {
            if ((repo.changedCount ?? 0) > 0) {
              dirtyRepos.push(repo);
            } else {
              const existing = this.gitStatusMap().get(repo.root);
              if (existing && existing.files.length > 0) {
                applyStatus(repo.root, {
                  isRepo: true,
                  files: [],
                  ...(repo.branch ? { branch: repo.branch } : {}),
                });
              }
            }
          }

          await mapWithConcurrency(
            dirtyRepos,
            STATUS_FETCH_CONCURRENCY,
            async (repo) => {
              const status = await this.fetchGitStatus(repo.root);
              if (!status) return;
              applyStatus(repo.root, status);
              this.updateGitRepoMeta(repo.root, {
                ...(status.branch ? { branch: status.branch } : {}),
                changedCount: status.files.length,
              });
            },
          );
        }

        const pending = this.statusRefreshPending.get(key);
        if (!pending) break;
        this.statusRefreshPending.delete(key);
        nextOptions = pending;
      }
    } finally {
      this.statusRefreshInFlight.delete(key);
      this.statusRefreshPending.delete(key);
    }
  }

  async refreshFilesIndex(cwd: string): Promise<readonly string[]> {
    if (!cwd) return [];
    try {
      const listing = await this.api.listFiles(cwd);
      this.filesIndexMap.update((prev) => {
        const next = new Map(prev);
        next.set(cwd, listing.files);
        return next;
      });
      return listing.files;
    } catch {
      return this.filesFor(cwd);
    }
  }
}

async function mapWithConcurrency<T>(
  items: readonly T[],
  limit: number,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  if (items.length === 0) return;
  const count = Math.min(limit, items.length);
  let cursor = 0;
  await Promise.all(
    Array.from({ length: count }, async () => {
      while (cursor < items.length) {
        const item = items[cursor]!;
        cursor += 1;
        await worker(item);
      }
    }),
  );
}
