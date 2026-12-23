import {
  ChangeDetectionStrategy,
  Component,
  type ElementRef,
  computed,
  effect,
  input,
  output,
  signal,
  viewChild,
} from '@angular/core';
import type { GitBranches } from '@morse/protocol';

/**
 * Filterable popover for switching branches/tags or creating a new branch.
 * Emits user intent (`pick` / `create`) without mutating git directly.
 */
@Component({
  selector: 'app-git-branch-picker',
  standalone: true,
  templateUrl: './git-branch-picker.html',
  styleUrl: './git-branch-picker.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class GitBranchPicker {
  readonly branches = input.required<GitBranches>();
  readonly busy = input(false);
  readonly initialMode = input<'list' | 'create'>('list');

  readonly pick = output<string>();
  readonly create = output<string>();
  readonly dismiss = output<void>();

  private readonly filterInputRef =
    viewChild<ElementRef<HTMLInputElement>>('filterInput');
  private readonly createInputRef =
    viewChild<ElementRef<HTMLInputElement>>('createInput');

  protected readonly mode = signal<'list' | 'create'>('list');
  protected readonly filter = signal('');
  protected readonly newBranchName = signal('');

  protected readonly locals = computed(() =>
    this.filterList(this.branches().local),
  );
  protected readonly remotes = computed(() =>
    this.filterList(this.branches().remote),
  );
  protected readonly tags = computed(() =>
    this.filterList(this.branches().tags),
  );
  protected readonly hasMatches = computed(
    () =>
      this.locals().length > 0 ||
      this.remotes().length > 0 ||
      this.tags().length > 0,
  );

  constructor() {
    effect(() => {
      this.mode.set(this.initialMode());
    });

    effect(() => {
      const m = this.mode();
      queueMicrotask(() => {
        if (m === 'create') {
          this.createInputRef()?.nativeElement.focus();
        } else {
          this.filterInputRef()?.nativeElement.focus();
        }
      });
    });
  }

  private filterList(list: readonly string[]): string[] {
    const query = this.filter().trim().toLowerCase();
    const matched =
      query.length === 0
        ? [...list]
        : list.filter((name) => name.toLowerCase().includes(query));
    return matched.sort((a, b) => a.localeCompare(b));
  }

  protected remoteShortName(remote: string): string {
    const slash = remote.indexOf('/');
    return slash === -1 ? remote : remote.slice(slash + 1);
  }

  protected onFilterInput(event: Event): void {
    this.filter.set((event.target as HTMLInputElement).value);
  }

  protected onNewBranchInput(event: Event): void {
    this.newBranchName.set((event.target as HTMLInputElement).value);
  }

  protected choose(branch: string): void {
    if (this.busy()) return;
    this.pick.emit(branch);
  }

  protected startCreate(): void {
    this.newBranchName.set(this.filter().trim());
    this.mode.set('create');
  }

  protected backToList(): void {
    this.mode.set('list');
  }

  protected confirmCreate(): void {
    const name = this.newBranchName().trim();
    if (!name || this.busy()) return;
    this.create.emit(name);
  }
}
