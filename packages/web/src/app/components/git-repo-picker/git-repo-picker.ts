import {
  ChangeDetectionStrategy,
  Component,
  type ElementRef,
  HostListener,
  computed,
  inject,
  signal,
  viewChild,
} from '@angular/core';
import type { GitRepoInfo } from '@morse/protocol';
import { GitReposService } from '../../services/git-repos.service';

/**
 * Compact searchable repository switcher rendered inside `GitPanel` and
 * `GitLog` whenever the active workspace holds multiple Git repositories
 * (e.g. `erp-system/` with dozens of sibling checkouts).
 */
@Component({
  selector: 'app-git-repo-picker',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @if (repos.isMultiRepo()) {
      <div class="grp-wrap" #wrap>
        <button
          type="button"
          class="grp-trigger"
          [class.open]="open()"
          aria-haspopup="listbox"
          [attr.aria-expanded]="open()"
          [title]="activeLabel() + ' — Switch repository (' + repos.repos().length + ' repos)'"
          (click)="toggle($event)"
        >
          <span class="grp-glyph" aria-hidden="true">▤</span>
          <span class="grp-name">{{ activeLabel() }}</span>
          @if ((repos.activeRepo()?.changedCount ?? 0) > 0) {
            <span
              class="grp-dirty"
              [title]="repos.activeRepo()!.changedCount + ' uncommitted changes'"
            >
              {{ repos.activeRepo()!.changedCount }}
            </span>
          }
          <span class="grp-total" title="Total repositories in workspace">
            {{ repos.repos().length }}
          </span>
          <span class="grp-caret" aria-hidden="true">▾</span>
        </button>

        @if (open()) {
          <div class="grp-popover" role="listbox" aria-label="Repositories">
            <div class="grp-search-row">
              <input
                #searchInput
                type="search"
                class="grp-search"
                placeholder="Filter repositories..."
                aria-label="Filter repositories"
                [value]="query()"
                (input)="onQuery($event)"
              />
            </div>

            <div class="grp-list">
              @if (filtered().length === 0) {
                <div class="grp-empty">No matching repositories.</div>
              } @else {
                @for (repo of filtered(); track repo.root) {
                  <button
                    type="button"
                    role="option"
                    class="grp-row"
                    [class.active]="repos.activeRepo()?.root === repo.root"
                    [attr.aria-selected]="repos.activeRepo()?.root === repo.root"
                    [title]="repo.root"
                    (click)="choose(repo)"
                  >
                    <span class="grp-row-main">
                      <span class="grp-row-name">{{ labelFor(repo) }}</span>
                      @if (repo.branch) {
                        <span class="grp-row-branch">{{ repo.branch }}</span>
                      }
                    </span>
                    @if ((repo.changedCount ?? 0) > 0) {
                      <span class="grp-dirty">{{ repo.changedCount }}</span>
                    }
                  </button>
                }
              }
            </div>
          </div>
        }
      </div>
    }
  `,
  styles: `
    :host {
      display: block;
      min-width: 0;
    }

    .grp-wrap {
      position: relative;
      width: 100%;
    }

    .grp-trigger {
      width: 100%;
      height: 26px;
      display: flex;
      align-items: center;
      gap: 6px;
      padding: 0 7px;
      border: 1px solid var(--border-subtle);
      border-radius: 5px;
      background: var(--surface-main);
      color: var(--text-primary);
      font-family: inherit;
      font-size: 11.5px;
      text-align: left;
      cursor: pointer;
    }

    .grp-trigger:hover,
    .grp-trigger.open {
      border-color: var(--border-strong);
      background: var(--surface-hover);
    }

    .grp-glyph {
      font-size: 10.5px;
      color: var(--text-muted);
      flex-shrink: 0;
    }

    .grp-name {
      flex: 1;
      min-width: 0;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      font-weight: 500;
    }

    .grp-dirty {
      flex-shrink: 0;
      min-width: 16px;
      height: 15px;
      padding: 0 4px;
      border-radius: 999px;
      background: color-mix(in srgb, var(--warning, #f59e0b) 22%, transparent);
      color: var(--warning, #fbbf24);
      font-family: var(--morse-font-mono);
      font-size: 10px;
      font-weight: 600;
      display: inline-flex;
      align-items: center;
      justify-content: center;
    }

    .grp-total {
      flex-shrink: 0;
      padding: 0 4px;
      border-radius: 4px;
      background: var(--surface-elevated);
      color: var(--text-muted);
      font-family: var(--morse-font-mono);
      font-size: 9.5px;
    }

    .grp-caret {
      font-size: 9.5px;
      color: var(--text-muted);
      flex-shrink: 0;
    }

    .grp-popover {
      position: absolute;
      top: calc(100% + 4px);
      left: 0;
      right: 0;
      min-width: 240px;
      max-height: 290px;
      z-index: 60;
      display: flex;
      flex-direction: column;
      border: 1px solid var(--border-strong);
      border-radius: 8px;
      background: var(--surface-elevated);
      box-shadow: 0 12px 32px rgb(0 0 0 / 50%);
      overflow: hidden;
    }

    .grp-search-row {
      padding: 6px;
      border-bottom: 1px solid var(--border-subtle);
    }

    .grp-search {
      width: 100%;
      height: 24px;
      padding: 0 8px;
      border: 1px solid var(--border-subtle);
      border-radius: 5px;
      background: var(--surface-main);
      color: var(--text-primary);
      font-family: inherit;
      font-size: 11.5px;
      outline: none;
    }

    .grp-search:focus {
      border-color: var(--accent);
    }

    .grp-list {
      flex: 1;
      overflow-y: auto;
      padding: 4px;
      display: flex;
      flex-direction: column;
      gap: 1px;
    }

    .grp-row {
      width: 100%;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      padding: 5px 7px;
      border: 0;
      border-radius: 5px;
      background: transparent;
      color: var(--text-primary);
      font-family: inherit;
      font-size: 11.5px;
      text-align: left;
      cursor: pointer;
    }

    .grp-row:hover {
      background: var(--surface-hover);
    }

    .grp-row.active {
      background: var(--accent-soft);
      box-shadow: inset 2px 0 0 var(--accent);
    }

    .grp-row-main {
      display: flex;
      align-items: baseline;
      gap: 6px;
      min-width: 0;
      flex: 1;
    }

    .grp-row-name {
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      font-weight: 500;
    }

    .grp-row-branch {
      flex-shrink: 0;
      max-width: 110px;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      font-family: var(--morse-font-mono);
      font-size: 10px;
      color: var(--text-muted);
    }

    .grp-empty {
      padding: 10px;
      text-align: center;
      font-size: 11.5px;
      color: var(--text-muted);
    }
  `,
})
export class GitRepoPicker {
  protected readonly repos = inject(GitReposService);

  private readonly wrapRef = viewChild<ElementRef<HTMLElement>>('wrap');
  private readonly searchRef =
    viewChild<ElementRef<HTMLInputElement>>('searchInput');

  protected readonly open = signal(false);
  protected readonly query = signal('');

  protected readonly activeLabel = computed(() => {
    const active = this.repos.activeRepo();
    return active ? this.labelFor(active) : 'Repository';
  });

  protected readonly filtered = computed<readonly GitRepoInfo[]>(() => {
    const q = this.query().trim().toLowerCase();
    const list = this.repos.sortedRepos();
    if (!q) return list;
    return list.filter(
      (repo) =>
        repo.name.toLowerCase().includes(q) ||
        repo.path.toLowerCase().includes(q) ||
        (repo.branch?.toLowerCase().includes(q) ?? false),
    );
  });

  protected labelFor(repo: GitRepoInfo): string {
    return repo.path || repo.name;
  }

  protected toggle(event: MouseEvent): void {
    event.stopPropagation();
    const next = !this.open();
    this.open.set(next);
    if (next) {
      this.query.set('');
      queueMicrotask(() => this.searchRef()?.nativeElement.focus());
    }
  }

  protected onQuery(event: Event): void {
    this.query.set((event.target as HTMLInputElement).value);
  }

  protected choose(repo: GitRepoInfo): void {
    this.repos.selectRepo(repo.root);
    this.open.set(false);
  }

  @HostListener('document:pointerdown', ['$event'])
  protected onOutsidePointer(event: PointerEvent): void {
    if (!this.open()) return;
    const el = this.wrapRef()?.nativeElement;
    const target = event.target;
    if (el && target instanceof Node && el.contains(target)) {
      return;
    }
    this.open.set(false);
  }

  @HostListener('document:keydown.escape')
  protected onEscape(): void {
    if (this.open()) {
      this.open.set(false);
    }
  }
}
