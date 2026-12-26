import { Injectable, computed, inject, signal } from '@angular/core';
import type { GitRepoInfo } from '@morse/protocol';
import { WorkspaceApiService } from '@core/api/workspace-api.service';

/**
 * Discovers and coordinates Git repositories within the active session's
 * workspace directory — including multi-repo parent folders (like `erp-system/`
 * holding dozens of sibling checkouts).
 *
 * Shared by the right Git sidebar and bottom Git Log panel so switching the
 * active repository keeps both views in lockstep.
 */
@Injectable({ providedIn: 'root' })
export class GitReposService {
  private readonly api = inject(WorkspaceApiService);

  private readonly workspaceCwdState = signal<string | undefined>(undefined);
  private readonly reposState = signal<readonly GitRepoInfo[]>([]);
  private readonly selectedRootState = signal<string | undefined>(undefined);
  private readonly loadingState = signal(false);

  private readonly selectedByWorkspace = new Map<string, string>();
  private scanSeq = 0;

  readonly workspaceCwd = this.workspaceCwdState.asReadonly();
  readonly repos = this.reposState.asReadonly();
  readonly loading = this.loadingState.asReadonly();

  readonly isMultiRepo = computed(() => this.reposState().length > 1);

  readonly activeRepo = computed<GitRepoInfo | undefined>(() => {
    const list = this.reposState();
    if (list.length === 0) return undefined;
    const chosen = this.selectedRootState();
    return list.find((r) => r.root === chosen) ?? list[0];
  });

  /**
   * Effective repository `cwd` to pass to Git endpoints: the selected
   * repository's root when one or more repositories exist, or the workspace
   * directory itself otherwise.
   */
  readonly activeRepoCwd = computed<string | undefined>(
    () => this.activeRepo()?.root ?? this.workspaceCwdState(),
  );

  /** Sum of uncommitted changes across every discovered repository. */
  readonly totalChangedCount = computed(() =>
    this.reposState().reduce((sum, repo) => sum + (repo.changedCount ?? 0), 0),
  );

  /** Repositories sorted with dirty repos first, then alphabetically by path/name. */
  readonly sortedRepos = computed<readonly GitRepoInfo[]>(() => {
    const list = this.reposState();
    return [...list].sort((a, b) => {
      if (a.current !== b.current) return a.current ? -1 : 1;
      const aDirty = (a.changedCount ?? 0) > 0;
      const bDirty = (b.changedCount ?? 0) > 0;
      if (aDirty !== bDirty) return aDirty ? -1 : 1;
      return (a.path || a.name).localeCompare(b.path || b.name);
    });
  });

  private scannedWorkspaceCwd: string | undefined;

  async setWorkspaceCwd(cwd: string | undefined): Promise<void> {
    if (cwd === this.workspaceCwdState() && cwd === this.scannedWorkspaceCwd) {
      return;
    }
    this.workspaceCwdState.set(cwd);
    this.scannedWorkspaceCwd = cwd;
    if (!cwd) {
      this.reposState.set([]);
      this.selectedRootState.set(undefined);
      return;
    }
    await this.refresh();
  }

  async refresh(): Promise<void> {
    const cwd = this.workspaceCwdState();
    if (!cwd) return;
    const seq = ++this.scanSeq;
    this.loadingState.set(true);
    try {
      const res = await this.api.gitRepos(cwd);
      if (seq !== this.scanSeq) return;
      const list = res.repos ?? [];
      this.reposState.set(list);
      this.pickBestSelection(cwd, list);
    } catch {
      if (seq !== this.scanSeq) return;
      this.reposState.set([]);
      this.selectedRootState.set(undefined);
    } finally {
      if (seq === this.scanSeq) {
        this.loadingState.set(false);
      }
    }
  }

  selectRepo(root: string): void {
    const match = this.reposState().find((r) => r.root === root);
    if (!match) return;
    this.selectedRootState.set(match.root);
    const ws = this.workspaceCwdState();
    if (ws) {
      this.selectedByWorkspace.set(ws, match.root);
    }
  }

  /** Keeps per-repo branch & dirty count live after mutations without rescanning all repos. */
  updateRepoMeta(
    root: string,
    patch: { branch?: string; changedCount?: number },
  ): void {
    this.reposState.update((list) => {
      let changed = false;
      const next = list.map((repo) => {
        if (repo.root !== root) return repo;
        const nextBranch = patch.branch ?? repo.branch;
        const nextCount = patch.changedCount ?? repo.changedCount;
        if (nextBranch === repo.branch && nextCount === repo.changedCount) {
          return repo;
        }
        changed = true;
        return {
          ...repo,
          ...(nextBranch !== undefined ? { branch: nextBranch } : {}),
          ...(nextCount !== undefined ? { changedCount: nextCount } : {}),
        };
      });
      return changed ? next : list;
    });
  }

  private pickBestSelection(
    cwd: string,
    list: readonly GitRepoInfo[],
  ): void {
    if (list.length === 0) {
      this.selectedRootState.set(undefined);
      return;
    }
    const remembered = this.selectedByWorkspace.get(cwd);
    if (remembered && list.some((r) => r.root === remembered)) {
      this.selectedRootState.set(remembered);
      return;
    }
    const current = list.find((r) => r.current);
    if (current) {
      this.selectedRootState.set(current.root);
      return;
    }
    const firstDirty = list.find((r) => (r.changedCount ?? 0) > 0);
    const chosen = (firstDirty ?? list[0])!.root;
    this.selectedRootState.set(chosen);
    this.selectedByWorkspace.set(cwd, chosen);
  }
}
