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
import { GitPanelService } from '@features/git/services/git-panel.service';
import { GitReposService } from '@features/git/services/git-repos.service';
import type { GitChangeGroup, GitChangeItem } from '@features/git/utils/git-status';
import { GitRepoPicker } from '@features/git/components/git-repo-picker/git-repo-picker';
import { GitBranchPicker } from './git-branch-picker';
import { GitChangeList } from './git-change-list';

/**
 * Right-hand Git sidebar: branch switcher/creator, ahead/behind sync bar,
 * commit form (with Amend), and Staged / Unstaged change lists.
 */
@Component({
  selector: 'app-git-panel',
  imports: [GitBranchPicker, GitChangeList, GitRepoPicker],
  templateUrl: './git-panel.html',
  styleUrl: './git-panel.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class GitPanel {
  readonly cwd = input<string | undefined>(undefined);
  readonly activeFilePath = input<string | undefined>(undefined);

  readonly openFile = output<string>();
  readonly closePanel = output<void>();

  protected readonly git = inject(GitPanelService);
  protected readonly gitRepos = inject(GitReposService);
  protected readonly branchPickerMode = signal<'closed' | 'list' | 'create'>(
    'closed',
  );

  protected readonly branchLabel = computed(
    () => this.git.currentBranch() ?? 'Detached HEAD',
  );

  protected readonly commitButtonLabel = computed(() => {
    if (this.git.busy()) return 'Working…';
    if (this.git.amend()) return 'Amend';
    const staged = this.git.stagedCount();
    return staged > 0 ? `Commit (${staged})` : 'Commit';
  });

  protected readonly emptyChangesMessage = computed(() =>
    this.git.filter().trim().length > 0
      ? `No changes match “${this.git.filter().trim()}”.`
      : 'No uncommitted changes',
  );

  constructor() {
    effect(() => {
      const dir = this.cwd();
      untracked(() => {
        this.branchPickerMode.set('closed');
        void this.git.load(dir);
      });
    });
  }

  protected refreshAll(): void {
    void this.git.refresh();
    if (this.gitRepos.isMultiRepo()) {
      void this.gitRepos.refresh();
    }
  }

  protected toggleBranchPicker(): void {
    if (this.branchPickerMode() === 'list') {
      this.branchPickerMode.set('closed');
      return;
    }
    this.branchPickerMode.set('list');
    void this.git.refreshBranches();
  }

  protected openCreateBranch(): void {
    if (this.branchPickerMode() === 'create') {
      this.branchPickerMode.set('closed');
      return;
    }
    this.branchPickerMode.set('create');
    void this.git.refreshBranches();
  }

  protected closeBranchPicker(): void {
    this.branchPickerMode.set('closed');
  }

  protected async onPickBranch(branch: string): Promise<void> {
    const ok = await this.git.checkout(branch, false);
    if (ok) {
      this.branchPickerMode.set('closed');
    }
  }

  protected async onCreateBranch(branch: string): Promise<void> {
    const ok = await this.git.checkout(branch, true);
    if (ok) {
      this.branchPickerMode.set('closed');
    }
  }

  protected onCommitInput(event: Event): void {
    this.git.setCommitMessage((event.target as HTMLTextAreaElement).value);
  }

  protected onCommitKeydown(event: KeyboardEvent): void {
    if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
      event.preventDefault();
      if (this.git.canCommit()) {
        void this.git.commit();
      }
    }
  }

  protected onAmendChange(event: Event): void {
    this.git.setAmend((event.target as HTMLInputElement).checked);
  }

  protected onFilterInput(event: Event): void {
    this.git.setFilter((event.target as HTMLInputElement).value);
  }

  protected onToggleAll(group: GitChangeGroup): void {
    if (group.id === 'staged') {
      void this.git.unstageAll(group.rows);
    } else {
      void this.git.stageAll(group.rows);
    }
  }

  protected onToggleRow(event: { path: string; staged: boolean }): void {
    if (event.staged) {
      void this.git.stage([event.path]);
    } else {
      void this.git.unstage([event.path]);
    }
  }

  protected onOpenRow(row: GitChangeItem): void {
    this.openFile.emit(row.path);
  }
}
