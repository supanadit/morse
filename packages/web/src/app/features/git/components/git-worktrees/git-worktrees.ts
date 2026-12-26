import {
  ChangeDetectionStrategy,
  Component,
  computed,
  effect,
  inject,
  input,
  output,
  signal,
  untracked,
} from '@angular/core';
import type { GitWorktreeInfo } from '@morse/protocol';
import { GitReposService } from '@features/git/services/git-repos.service';
import { GitWorktreesService } from '@features/git/services/git-worktrees.service';
import { GitRepoPicker } from '@features/git/components/git-repo-picker/git-repo-picker';

export type AddWorktreeMode = 'new-branch' | 'existing-branch' | 'detached';

/**
 * OpenIDEA-inspired Git Worktrees panel inside the bottom Git drawer:
 * - Left vertical toolbar: Refresh, Add, Remove, Open in session, Copy path,
 *   Lock/Unlock, Prune
 * - Main list: worktree name, branch/ref, status badges, and full path
 * - Modals: Add Worktree (new branch / existing branch / detached HEAD) and
 *   Remove Worktree confirmation (with optional force remove)
 */
@Component({
  selector: 'app-git-worktrees',
  imports: [GitRepoPicker],
  templateUrl: './git-worktrees.html',
  styleUrl: './git-worktrees.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: {
    '(document:keydown.escape)': 'onEscape()',
  },
})
export class GitWorktrees {
  readonly cwd = input<string | undefined>(undefined);
  readonly openWorktree = output<string>();

  protected readonly store = inject(GitWorktreesService);
  protected readonly gitRepos = inject(GitReposService);

  protected readonly addOpen = signal(false);
  protected readonly addMode = signal<AddWorktreeMode>('new-branch');
  protected readonly addBranch = signal('');
  protected readonly addExistingBranch = signal('');
  protected readonly addStartPoint = signal('');
  protected readonly addPath = signal('');
  protected readonly addPathTouched = signal(false);
  protected readonly addError = signal<string | null>(null);

  protected readonly removeTarget = signal<GitWorktreeInfo | null>(null);
  protected readonly removeForce = signal(false);
  protected readonly removeError = signal<string | null>(null);

  protected readonly canRemove = computed(() => {
    const wt = this.store.selectedWorktree();
    return Boolean(wt && !wt.isMain && !wt.current && !this.store.busy());
  });

  protected readonly canOpen = computed(() => {
    const wt = this.store.selectedWorktree();
    return Boolean(wt && !wt.current && !wt.bare && !wt.prunable);
  });

  protected readonly canCopyPath = computed(() =>
    Boolean(this.store.selectedWorktree()),
  );

  protected readonly canLock = computed(() => {
    const wt = this.store.selectedWorktree();
    return Boolean(wt && !wt.isMain && !this.store.busy());
  });

  protected readonly canPrune = computed(
    () => this.store.isRepo() && !this.store.busy(),
  );

  protected readonly checkedOutBranches = computed<ReadonlySet<string>>(() => {
    const set = new Set<string>();
    for (const wt of this.store.worktrees()) {
      if (wt.branch) set.add(wt.branch);
    }
    return set;
  });

  protected readonly availableLocalBranches = computed<readonly string[]>(() => {
    const inUse = this.checkedOutBranches();
    return this.store.branches().local.filter((b) => !inUse.has(b));
  });

  protected readonly startPointOptions = computed<readonly string[]>(() => {
    const b = this.store.branches();
    return [...b.local, ...b.remote, ...b.tags];
  });

  protected readonly canSubmitAdd = computed(() => {
    if (this.store.busy()) return false;
    if (!this.addPath().trim()) return false;
    const mode = this.addMode();
    if (mode === 'new-branch') return this.addBranch().trim().length > 0;
    if (mode === 'existing-branch')
      return this.addExistingBranch().trim().length > 0;
    return true;
  });

  constructor() {
    effect(() => {
      const dir = this.cwd();
      untracked(() => {
        this.addOpen.set(false);
        this.removeTarget.set(null);
        void this.store.setCwd(dir);
      });
    });
  }

  protected refreshAll(): void {
    void this.store.refresh();
    if (this.gitRepos.isMultiRepo()) {
      void this.gitRepos.refresh();
    }
  }

  protected selectRow(wt: GitWorktreeInfo): void {
    this.store.selectWorktree(wt.path);
  }

  protected onRowDblClick(wt: GitWorktreeInfo): void {
    if (!wt.current && !wt.bare && !wt.prunable) {
      this.openWorktree.emit(wt.path);
    }
  }

  protected refLabel(wt: GitWorktreeInfo): string {
    if (wt.bare) return '(bare)';
    if (wt.branch) return wt.branch;
    if (wt.detached && wt.head) return wt.head.slice(0, 7);
    if (wt.detached) return 'detached';
    return wt.head?.slice(0, 7) ?? '';
  }

  protected openAddModal(): void {
    if (!this.store.isRepo() || this.store.busy()) return;
    this.addMode.set('new-branch');
    this.addBranch.set('');
    this.addStartPoint.set('');
    this.addPath.set('');
    this.addPathTouched.set(false);
    this.addError.set(null);
    void this.store.refreshBranches();
    const firstAvailable = this.availableLocalBranches()[0] ?? '';
    this.addExistingBranch.set(firstAvailable);
    this.addOpen.set(true);
  }

  protected closeAddModal(): void {
    if (this.store.busy()) return;
    this.addOpen.set(false);
    this.addError.set(null);
  }

  protected setAddMode(mode: AddWorktreeMode): void {
    this.addMode.set(mode);
    this.addError.set(null);
    if (mode === 'existing-branch' && !this.addExistingBranch()) {
      this.addExistingBranch.set(this.availableLocalBranches()[0] ?? '');
    }
    if (!this.addPathTouched()) {
      this.updateSuggestedPath();
    }
  }

  protected onAddBranchInput(event: Event): void {
    this.addBranch.set((event.target as HTMLInputElement).value);
    this.addError.set(null);
    if (!this.addPathTouched()) {
      this.updateSuggestedPath();
    }
  }

  protected onAddExistingBranchChange(event: Event): void {
    this.addExistingBranch.set((event.target as HTMLSelectElement).value);
    this.addError.set(null);
    if (!this.addPathTouched()) {
      this.updateSuggestedPath();
    }
  }

  protected onAddStartPointChange(event: Event): void {
    this.addStartPoint.set((event.target as HTMLSelectElement).value);
    this.addError.set(null);
  }

  protected onAddPathInput(event: Event): void {
    this.addPath.set((event.target as HTMLInputElement).value);
    this.addPathTouched.set(true);
    this.addError.set(null);
  }

  protected async submitAdd(): Promise<void> {
    if (!this.canSubmitAdd()) return;
    const mode = this.addMode();
    const targetPath = this.addPath().trim();
    const startPoint = this.addStartPoint().trim() || undefined;

    const result = await this.store.add(
      mode === 'new-branch'
        ? {
            path: targetPath,
            branch: this.addBranch().trim(),
            createBranch: true,
            startPoint,
          }
        : mode === 'existing-branch'
          ? {
              path: targetPath,
              branch: this.addExistingBranch().trim(),
              createBranch: false,
            }
          : {
              path: targetPath,
              detach: true,
              startPoint,
            },
    );

    if (result.ok) {
      this.addOpen.set(false);
      this.addError.set(null);
    } else {
      this.addError.set(result.message ?? 'Failed to create worktree.');
    }
  }

  protected openRemoveModal(): void {
    const wt = this.store.selectedWorktree();
    if (!wt || wt.isMain || wt.current || this.store.busy()) return;
    this.removeTarget.set(wt);
    this.removeForce.set(false);
    this.removeError.set(null);
  }

  protected closeRemoveModal(): void {
    if (this.store.busy()) return;
    this.removeTarget.set(null);
    this.removeError.set(null);
  }

  protected onRemoveForceChange(event: Event): void {
    this.removeForce.set((event.target as HTMLInputElement).checked);
  }

  protected async confirmRemove(): Promise<void> {
    const target = this.removeTarget();
    if (!target || this.store.busy()) return;
    const result = await this.store.remove(target.path, this.removeForce());
    if (result.ok) {
      this.removeTarget.set(null);
      this.removeError.set(null);
    } else {
      this.removeError.set(result.message ?? 'Failed to remove worktree.');
    }
  }

  protected onOpenSelected(): void {
    const wt = this.store.selectedWorktree();
    if (!wt || wt.current || wt.bare || wt.prunable) return;
    this.openWorktree.emit(wt.path);
  }

  protected async onCopySelectedPath(): Promise<void> {
    const wt = this.store.selectedWorktree();
    if (!wt) return;
    try {
      await navigator.clipboard?.writeText(wt.path);
      this.store.setNotice(`Copied path: ${wt.path}`);
    } catch {
      this.store.setNotice(wt.path);
    }
  }

  protected onToggleLockSelected(): void {
    const wt = this.store.selectedWorktree();
    if (!wt || wt.isMain || this.store.busy()) return;
    void this.store.toggleLock(wt);
  }

  protected onPrune(): void {
    if (!this.canPrune()) return;
    void this.store.prune();
  }

  protected onEscape(): void {
    if (this.addOpen()) {
      this.closeAddModal();
    } else if (this.removeTarget()) {
      this.closeRemoveModal();
    }
  }

  private updateSuggestedPath(): void {
    const main =
      this.store.worktrees().find((wt) => wt.isMain) ??
      this.store.worktrees()[0];
    const basePath = main?.path ?? this.cwd() ?? '';
    if (!basePath) return;

    const normalized = basePath.split('\\').join('/').replace(/\/+$/, '');
    const slash = normalized.lastIndexOf('/');
    const parent = slash > 0 ? normalized.slice(0, slash) : normalized;
    const repoName = slash >= 0 ? normalized.slice(slash + 1) : normalized;

    const mode = this.addMode();
    const rawSuffix =
      mode === 'new-branch'
        ? this.addBranch().trim()
        : mode === 'existing-branch'
          ? this.addExistingBranch().trim()
          : 'detached';
    const suffix = rawSuffix
      .replace(/[^a-zA-Z0-9._-]+/g, '-')
      .replace(/^-+|-+$/g, '');

    if (!suffix) {
      this.addPath.set('');
      return;
    }
    this.addPath.set(`${parent}/${repoName}-${suffix}`);
  }
}
