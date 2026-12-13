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

export interface SessionTreeRow {
  session: SessionSummary;
  depth: number;
  hasChildren: boolean;
  childCount: number;
  expanded: boolean;
  kind: 'session' | 'subagent' | 'fork';
}

export interface ProjectGroup {
  cwd: string;
  name: string;
  rows: SessionTreeRow[];
  visibleRootCount: number;
  totalRootCount: number;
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
  protected readonly expandedParents = signal<ReadonlySet<string>>(new Set());
  protected readonly pageLimits = signal<ReadonlyMap<string, number>>(
    new Map(),
  );
  protected readonly editingId = signal<string | null>(null);
  protected readonly editingTitle = signal('');

  protected readonly runningSessions = computed(() =>
    this.sessions().filter((s) => s.streaming === true),
  );

  protected readonly totalTopLevelCount = computed(() => {
    const all = this.sessions();
    const ids = new Set(all.map((s) => s.id));
    return all.filter((s) => !s.parentId || !ids.has(s.parentId)).length;
  });

  focusSearch(): void {
    this.searchInputRef()?.nativeElement.focus();
  }

  protected readonly projectGroups = computed<ProjectGroup[]>(() => {
    const all = this.sessions();
    const q = this.searchQuery().trim().toLowerCase();
    const searching = q.length > 0;
    const activeId = this.activeSessionId();
    const byId = new Map(all.map((s) => [s.id, s]));

    // Build parent -> children adjacency map
    const childrenByParent = new Map<string, SessionSummary[]>();
    const roots: SessionSummary[] = [];

    for (const s of all) {
      if (s.parentId && byId.has(s.parentId)) {
        const list = childrenByParent.get(s.parentId);
        if (list) list.push(s);
        else childrenByParent.set(s.parentId, [s]);
      } else {
        roots.push(s);
      }
    }

    // Track ancestors of the active session so its branch auto-expands
    const activeAncestors = new Set<string>();
    if (activeId) {
      let cur = byId.get(activeId);
      while (cur?.parentId && byId.has(cur.parentId) && !activeAncestors.has(cur.parentId)) {
        activeAncestors.add(cur.parentId);
        cur = byId.get(cur.parentId);
      }
    }

    const matchesQuery = (s: SessionSummary): boolean =>
      s.title.toLowerCase().includes(q) ||
      s.cwd.toLowerCase().includes(q) ||
      s.engineId.toLowerCase().includes(q);

    const subtreeMatches = (s: SessionSummary): boolean => {
      if (!searching) return true;
      if (matchesQuery(s)) return true;
      const kids = childrenByParent.get(s.id);
      return kids ? kids.some(subtreeMatches) : false;
    };

    const groupedRoots = new Map<string, SessionSummary[]>();
    for (const root of roots) {
      if (!subtreeMatches(root)) continue;
      const key = root.cwd || '(No workspace)';
      const bucket = groupedRoots.get(key);
      if (bucket) bucket.push(root);
      else groupedRoots.set(key, [root]);
    }

    const collapsed = this.collapsedProjects();
    const expandedSet = this.expandedParents();
    const limits = this.pageLimits();

    const flattenNode = (
      node: SessionSummary,
      depth: number,
      out: SessionTreeRow[],
    ): void => {
      const rawChildren = childrenByParent.get(node.id) ?? [];
      const kids = searching ? rawChildren.filter(subtreeMatches) : rawChildren;
      const hasChildren = kids.length > 0;
      const expanded =
        hasChildren &&
        (searching || expandedSet.has(node.id) || activeAncestors.has(node.id));
      const kind: SessionTreeRow['kind'] = node.subagent
        ? 'subagent'
        : depth > 0
          ? 'fork'
          : 'session';

      out.push({
        session: node,
        depth,
        hasChildren,
        childCount: kids.length,
        expanded,
        kind,
      });

      if (expanded) {
        for (const child of kids) {
          flattenNode(child, Math.min(depth + 1, 4), out);
        }
      }
    };

    return [...groupedRoots.entries()]
      .map(([cwd, items]) => {
        const limit = searching
          ? items.length
          : (limits.get(cwd) ?? DEFAULT_PAGE_SIZE);
        const visibleRoots = items.slice(0, limit);
        const rows: SessionTreeRow[] = [];
        for (const root of visibleRoots) {
          flattenNode(root, 0, rows);
        }
        return {
          cwd,
          name: projectBaseName(cwd),
          rows,
          visibleRootCount: visibleRoots.length,
          totalRootCount: items.length,
          hasMore: visibleRoots.length < items.length,
          collapsed: !searching && collapsed.has(cwd),
        };
      })
      .sort((a, b) => {
        const aTime = a.rows[0]?.session.updatedAt ?? '';
        const bTime = b.rows[0]?.session.updatedAt ?? '';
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

  protected toggleParent(event: Event, id: string): void {
    event.stopPropagation();
    this.expandedParents.update((prev) => {
      const next = new Set(prev);
      if (next.has(id)) {
        next.delete(id);
      } else {
        next.add(id);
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
