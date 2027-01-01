import { Injectable, computed, inject, signal } from '@angular/core';
import type { GitRepoInfo } from '@morse/protocol';
import { WorkspaceIndexService } from '@features/workspace/services/workspace-index.service';

/**
 * Coordinates the active Git repository selection within the active session's
 * workspace directory — including multi-repo parent folders (like `erp-system/`
 * holding dozens of sibling checkouts).
 *
 * Shared by the right Git sidebar and bottom Git Log panel so switching the
 * active repository keeps both views in lockstep. Repository discovery itself
 * is owned by `WorkspaceIndexService`.
 */
@Injectable({ providedIn: 'root' })
export class GitReposService {
  private readonly workspaceIndex = inject(WorkspaceIndexService);

  private readonly workspaceCwdState = signal<string | undefined>(undefined);
  private readonly selectedRootState = signal<string | undefined>(undefined);
  private readonly loadingState = signal(false);

  private readonly selectedByWorkspace = new Map<string, string>();
  private scanSeq = 0;

  readonly workspaceCwd = this.workspaceCwdState.asReadonly();
  readonly repos = computed<readonly GitRepoInfo[]>(() =>
    this.workspaceIndex.reposFor(this.workspaceCwdState()),
  );
  readonly loading = this.loadingState.asReadonly();

  readonly isMultiRepo = computed(() => this.repos().length > 1);

  readonly activeRepo = computed<GitRepoInfo | undefined>(() => {
    const list = this.repos();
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
    this.repos().reduce((sum, repo) => sum + (repo.changedCount ?? 0), 0),
  );

  /** Repositories sorted with dirty repos first, then alphabetically by path/name. */
  readonly sortedRepos = computed<readonly GitRepoInfo[]>(() => {
    const list = this.repos();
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
      const list = await this.workspaceIndex.refreshGitRepos(cwd);
      if (seq !== this.scanSeq) return;
      this.pickBestSelection(cwd, list);
    } finally {
      if (seq === this.scanSeq) {
        this.loadingState.set(false);
      }
    }
  }

  selectRepo(root: string): void {
    const match = this.repos().find((r) => r.root === root);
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
    this.workspaceIndex.updateGitRepoMeta(root, patch);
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
