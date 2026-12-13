import {
  ChangeDetectionStrategy,
  Component,
  type ElementRef,
  computed,
  input,
  output,
  signal,
  viewChild,
} from '@angular/core';
import type { SessionSummary } from '@morse/protocol';

const DEFAULT_PAGE_SIZE = 10;

export interface ProjectGroup {
  cwd: string;
  name: string;
  sessions: SessionSummary[];
  visibleSessions: SessionSummary[];
  totalCount: number;
  hasMore: boolean;
  collapsed: boolean;
}

@Component({
  selector: 'app-session-sidebar',
  standalone: true,
  templateUrl: './session-sidebar.html',
  styleUrl: './session-sidebar.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class SessionSidebar {
  readonly sessions = input.required<SessionSummary[]>();
  readonly activeSessionId = input<string | null>(null);
  readonly reconciling = input<boolean>(false);

  readonly newSession = output<string | undefined>();
  readonly selectSession = output<string>();
  readonly deleteSession = output<string>();
  readonly renameSession = output<{ id: string; title: string }>();
  readonly reconcile = output<void>();

  private readonly searchInputRef =
    viewChild<ElementRef<HTMLInputElement>>('searchInput');

  protected readonly searchQuery = signal('');
  protected readonly collapsedProjects = signal<ReadonlySet<string>>(new Set());
  protected readonly pageLimits = signal<ReadonlyMap<string, number>>(
    new Map(),
  );
  protected readonly editingId = signal<string | null>(null);
  protected readonly editingTitle = signal('');

  protected readonly runningSessions = computed(() =>
    this.sessions().filter((s) => s.streaming === true),
  );

  focusSearch(): void {
    this.searchInputRef()?.nativeElement.focus();
  }

  protected readonly filteredSessions = computed(() => {
    const q = this.searchQuery().trim().toLowerCase();
    const list = this.sessions();
    if (!q) {
      return list;
    }
    return list.filter(
      (s) =>
        s.title.toLowerCase().includes(q) ||
        s.cwd.toLowerCase().includes(q) ||
        s.engineId.toLowerCase().includes(q),
    );
  });

  protected readonly projectGroups = computed<ProjectGroup[]>(() => {
    const grouped = new Map<string, SessionSummary[]>();
    for (const session of this.filteredSessions()) {
      const key = session.cwd || '(No workspace)';
      const bucket = grouped.get(key);
      if (bucket) {
        bucket.push(session);
      } else {
        grouped.set(key, [session]);
      }
    }

    const collapsed = this.collapsedProjects();
    const limits = this.pageLimits();
    const searching = this.searchQuery().trim().length > 0;

    return [...grouped.entries()]
      .map(([cwd, items]) => {
        const limit = searching
          ? items.length
          : (limits.get(cwd) ?? DEFAULT_PAGE_SIZE);
        const visibleSessions = items.slice(0, limit);
        return {
          cwd,
          name: projectBaseName(cwd),
          sessions: items,
          visibleSessions,
          totalCount: items.length,
          hasMore: visibleSessions.length < items.length,
          collapsed: !searching && collapsed.has(cwd),
        };
      })
      .sort((a, b) => {
        const aTime = a.sessions[0]?.updatedAt ?? '';
        const bTime = b.sessions[0]?.updatedAt ?? '';
        return bTime.localeCompare(aTime);
      });
  });

  protected onSearchInput(event: Event): void {
    const value = (event.target as HTMLInputElement).value;
    this.searchQuery.set(value);
  }

  protected toggleProject(cwd: string): void {
    this.collapsedProjects.update((prev) => {
      const next = new Set(prev);
      if (next.has(cwd)) {
        next.delete(cwd);
      } else {
        next.add(cwd);
      }
      return next;
    });
  }

  protected loadMore(cwd: string): void {
    this.pageLimits.update((prev) => {
      const next = new Map(prev);
      const current = next.get(cwd) ?? DEFAULT_PAGE_SIZE;
      next.set(cwd, current + DEFAULT_PAGE_SIZE);
      return next;
    });
  }

  protected onNewInProject(event: Event, cwd: string): void {
    event.stopPropagation();
    this.newSession.emit(cwd === '(No workspace)' ? undefined : cwd);
  }

  protected startRename(event: Event, session: SessionSummary): void {
    event.stopPropagation();
    this.editingId.set(session.id);
    this.editingTitle.set(session.title);
  }

  protected onEditInput(event: Event): void {
    this.editingTitle.set((event.target as HTMLInputElement).value);
  }

  protected commitRename(id: string): void {
    const next = this.editingTitle().trim();
    this.editingId.set(null);
    if (next) {
      this.renameSession.emit({ id, title: next });
    }
  }

  protected cancelRename(): void {
    this.editingId.set(null);
  }

  protected onDelete(event: Event, id: string): void {
    event.stopPropagation();
    this.deleteSession.emit(id);
  }

  protected formatRelativeTime(iso: string): string {
    const ms = Date.parse(iso);
    if (!Number.isFinite(ms)) {
      return '';
    }
    const diffSec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
    if (diffSec < 60) return 'now';
    const mins = Math.floor(diffSec / 60);
    if (mins < 60) return `${mins}m`;
    const hours = Math.floor(mins / 60);
    if (hours < 24) return `${hours}h`;
    const days = Math.floor(hours / 24);
    return `${days}d`;
  }
}

function projectBaseName(cwd: string): string {
  const parts = cwd.split(/[\\/]/).filter((part) => part.length > 0);
  return parts.at(-1) ?? cwd;
}
