import {
  ChangeDetectionStrategy,
  Component,
  type ElementRef,
  computed,
  inject,
  input,
  output,
  signal,
  viewChild,
} from '@angular/core';
import type { SessionSummary } from '@morse/protocol';
import { HostDialogService } from '@core/host/host-dialog.service';
import {
  canonicalCwdKey,
  normalizeDisplayCwd,
  projectBaseName,
} from '@core/utils/cwd';
import {
  readStorage,
  removeStorage,
  writeStorage,
} from '@core/utils/storage';

const DEFAULT_PAGE_SIZE = 10;
const STORAGE_PROJECT_FILTER_KEY = 'morse.v2.sidebarProjectFilter';
const NO_WORKSPACE_LABEL = '(No workspace)';

export interface SessionTreeRow {
  session: SessionSummary;
  depth: number;
  hasChildren: boolean;
  childCount: number;
  expanded: boolean;
  kind: 'session' | 'subagent' | 'fork' | 'edit';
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

export interface ProjectFilterOption {
  key: string;
  cwd: string;
  name: string;
  count: number;
  latestUpdatedAt: string;
  disambiguate: boolean;
}

type SidebarContextMenu =
  | {
      kind: 'session';
      session: SessionSummary;
      x: number;
      y: number;
    }
  | {
      kind: 'project';
      cwd: string;
      name: string;
      sessionCount: number;
      x: number;
      y: number;
    };

@Component({
  selector: 'app-session-sidebar',
  templateUrl: './session-sidebar.html',
  styleUrl: './session-sidebar.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: {
    '(document:click)': 'onDocumentClick($event)',
    '(document:keydown.escape)': 'onEscape()',
  },
})
export class SessionSidebar {
  private readonly dialog = inject(HostDialogService);

  readonly sessions = input.required<SessionSummary[]>();
  readonly activeSessionId = input<string | null>(null);
  readonly openTabIds = input<string[]>([]);
  readonly allowProjectFilter = input<boolean>(true);
  readonly reconciling = input<boolean>(false);
  readonly deletingSessionIds = input<ReadonlySet<string>>(new Set());
  readonly deletingProjectCwds = input<ReadonlySet<string>>(new Set());

  readonly newSession = output<string | undefined>();
  readonly selectSession = output<string>();
  readonly closeSession = output<string>();
  readonly deleteSession = output<string>();
  readonly deleteProject = output<string>();
  readonly renameSession = output<{ id: string; title: string }>();
  readonly reconcile = output<void>();

  private readonly searchInputRef =
    viewChild<ElementRef<HTMLInputElement>>('searchInput');
  private readonly projectFilterWrapRef =
    viewChild<ElementRef<HTMLElement>>('projectFilterWrap');
  private readonly projectFilterSearchRef =
    viewChild<ElementRef<HTMLInputElement>>('projectFilterSearch');

  protected readonly searchQuery = signal('');
  protected readonly selectedProjectKey = signal<string | null>(
    readStorage(STORAGE_PROJECT_FILTER_KEY) || null,
  );
  protected readonly projectFilterOpen = signal(false);
  protected readonly projectFilterQuery = signal('');
  protected readonly collapsedProjects = signal<ReadonlySet<string>>(new Set());
  protected readonly expandedParents = signal<ReadonlySet<string>>(new Set());
  protected readonly pageLimits = signal<ReadonlyMap<string, number>>(
    new Map(),
  );
  protected readonly editingId = signal<string | null>(null);
  protected readonly editingTitle = signal('');
  protected readonly contextMenu = signal<SidebarContextMenu | null>(null);

  protected readonly activeProjectKey = computed<string | null>(() =>
    this.allowProjectFilter() ? this.selectedProjectKey() : null,
  );

  private readonly sessionTree = computed(() => {
    const all = this.sessions();
    const byId = new Map(all.map((s) => [s.id, s]));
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

    return { byId, childrenByParent, roots };
  });

  protected readonly allTopLevelCount = computed(
    () => this.sessionTree().roots.length,
  );

  protected readonly projectOptions = computed<ProjectFilterOption[]>(() => {
    const { roots } = this.sessionTree();
    const buckets = new Map<
      string,
      { cwd: string; name: string; count: number; latestUpdatedAt: string }
    >();

    for (const root of roots) {
      const displayCwd = normalizeDisplayCwd(root.cwd) || NO_WORKSPACE_LABEL;
      const key = canonicalCwdKey(root.cwd) || NO_WORKSPACE_LABEL;
      const existing = buckets.get(key);
      if (existing) {
        existing.count += 1;
        if (root.updatedAt > existing.latestUpdatedAt) {
          existing.latestUpdatedAt = root.updatedAt;
        }
      } else {
        buckets.set(key, {
          cwd: displayCwd,
          name: projectBaseName(displayCwd),
          count: 1,
          latestUpdatedAt: root.updatedAt,
        });
      }
    }

    const nameCounts = new Map<string, number>();
    for (const entry of buckets.values()) {
      const lower = entry.name.toLowerCase();
      nameCounts.set(lower, (nameCounts.get(lower) ?? 0) + 1);
    }

    return [...buckets.entries()]
      .map(([key, entry]) => ({
        key,
        ...entry,
        disambiguate: (nameCounts.get(entry.name.toLowerCase()) ?? 0) > 1,
      }))
      .sort((a, b) => b.latestUpdatedAt.localeCompare(a.latestUpdatedAt));
  });

  protected readonly activeProjectFilter = computed<ProjectFilterOption | null>(
    () => {
      const key = this.activeProjectKey();
      if (!key) return null;
      const match = this.projectOptions().find((opt) => opt.key === key);
      if (match) return match;
      return {
        key,
        cwd: key,
        name: projectBaseName(key),
        count: 0,
        latestUpdatedAt: '',
        disambiguate: false,
      };
    },
  );

  protected readonly filteredProjectOptions = computed<ProjectFilterOption[]>(
    () => {
      const q = this.projectFilterQuery().trim().toLowerCase();
      const options = this.projectOptions();
      if (!q) return options;
      return options.filter(
        (opt) =>
          opt.name.toLowerCase().includes(q) ||
          opt.cwd.toLowerCase().includes(q) ||
          opt.key.toLowerCase().includes(q),
      );
    },
  );

  protected readonly showAllProjectsOption = computed(() => {
    const q = this.projectFilterQuery().trim().toLowerCase();
    return !q || 'all projects'.includes(q);
  });

  protected readonly runningSessions = computed(() => {
    const filterKey = this.activeProjectKey();
    const { byId } = this.sessionTree();
    return this.sessions().filter((s) => {
      if (s.streaming !== true && s.backgroundActive !== true) return false;
      if (!filterKey) return true;
      return this.rootProjectKey(s, byId) === filterKey;
    });
  });

  protected readonly totalTopLevelCount = computed(() => {
    const filterKey = this.activeProjectKey();
    const { roots } = this.sessionTree();
    if (!filterKey) return roots.length;
    return roots.filter(
      (r) => (canonicalCwdKey(r.cwd) || NO_WORKSPACE_LABEL) === filterKey,
    ).length;
  });

  focusSearch(): void {
    this.searchInputRef()?.nativeElement.focus();
  }

  protected readonly projectGroups = computed<ProjectGroup[]>(() => {
    const { byId, childrenByParent, roots } = this.sessionTree();
    const filterKey = this.activeProjectKey();
    const q = this.searchQuery().trim().toLowerCase();
    const searching = q.length > 0;
    const activeId = this.activeSessionId();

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

    const groupedRoots = new Map<
      string,
      { displayCwd: string; items: SessionSummary[] }
    >();
    for (const root of roots) {
      const key = canonicalCwdKey(root.cwd) || NO_WORKSPACE_LABEL;
      if (filterKey && key !== filterKey) continue;
      if (!subtreeMatches(root)) continue;
      const displayCwd = normalizeDisplayCwd(root.cwd) || NO_WORKSPACE_LABEL;
      const bucket = groupedRoots.get(key);
      if (bucket) {
        bucket.items.push(root);
      } else {
        groupedRoots.set(key, { displayCwd, items: [root] });
      }
    }

    const collapsed = this.collapsedProjects();
    const expandedSet = this.expandedParents();
    const limits = this.pageLimits();

    const visited = new Set<string>();
    const flattenNode = (
      node: SessionSummary,
      depth: number,
      out: SessionTreeRow[],
    ): void => {
      if (visited.has(node.id)) return;
      visited.add(node.id);
      const rawChildren = childrenByParent.get(node.id) ?? [];
      const kids = searching ? rawChildren.filter(subtreeMatches) : rawChildren;
      const hasChildren = kids.length > 0;
      const expanded =
        hasChildren &&
        (searching || expandedSet.has(node.id) || activeAncestors.has(node.id));
      const kind: SessionTreeRow['kind'] =
        node.subagent || node.origin === 'subagent'
          ? 'subagent'
          : node.origin === 'edit'
            ? 'edit'
            : node.origin === 'fork' || depth > 0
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
          flattenNode(child, depth + 1, out);
        }
      }
    };

    return [...groupedRoots.values()]
      .map(({ displayCwd: cwd, items }) => {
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

  protected toggleProjectFilter(event: Event): void {
    event.stopPropagation();
    if (!this.allowProjectFilter()) return;
    this.closeContextMenu();
    const next = !this.projectFilterOpen();
    this.projectFilterOpen.set(next);
    if (next) {
      this.projectFilterQuery.set('');
      queueMicrotask(() => this.projectFilterSearchRef()?.nativeElement.focus());
    }
  }

  protected onProjectFilterQueryInput(event: Event): void {
    this.projectFilterQuery.set((event.target as HTMLInputElement).value);
  }

  protected onProjectFilterEscape(event: Event): void {
    event.stopPropagation();
    this.closeProjectFilter();
  }

  protected selectProjectFilter(key: string | null): void {
    if (!this.allowProjectFilter()) return;
    this.selectedProjectKey.set(key);
    if (key) {
      writeStorage(STORAGE_PROJECT_FILTER_KEY, key);
    } else {
      removeStorage(STORAGE_PROJECT_FILTER_KEY);
    }
    this.closeProjectFilter();
  }

  protected clearProjectFilter(event: Event): void {
    event.stopPropagation();
    this.selectProjectFilter(null);
  }

  private closeProjectFilter(): void {
    if (this.projectFilterOpen()) {
      this.projectFilterOpen.set(false);
    }
    if (this.projectFilterQuery()) {
      this.projectFilterQuery.set('');
    }
  }

  private rootProjectKey(
    session: SessionSummary,
    byId: ReadonlyMap<string, SessionSummary>,
  ): string {
    const visited = new Set<string>();
    let cur = session;
    while (cur.parentId && byId.has(cur.parentId) && !visited.has(cur.id)) {
      visited.add(cur.id);
      cur = byId.get(cur.parentId)!;
    }
    return canonicalCwdKey(cur.cwd) || NO_WORKSPACE_LABEL;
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

  protected rowIndentPx(depth: number): number {
    return 6 + Math.min(depth, 8) * 14;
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
    this.newSession.emit(cwd === NO_WORKSPACE_LABEL ? undefined : cwd);
  }

  protected startRename(event: Event, session: SessionSummary): void {
    event.stopPropagation();
    this.beginRename(session);
  }

  private beginRename(session: SessionSummary): void {
    this.editingId.set(session.id);
    this.editingTitle.set(session.title);
    setTimeout(() => {
      const input = document.querySelector<HTMLInputElement>('.rename-input');
      input?.focus();
      input?.select();
    }, 0);
  }

  protected onSessionContextMenu(
    event: MouseEvent,
    session: SessionSummary,
  ): void {
    event.preventDefault();
    event.stopPropagation();
    const menuWidth = 196;
    const menuHeight = 128;
    const x = Math.min(
      event.clientX,
      Math.max(8, window.innerWidth - menuWidth - 8),
    );
    const y = Math.min(
      event.clientY,
      Math.max(8, window.innerHeight - menuHeight - 8),
    );
    this.closeProjectFilter();
    this.contextMenu.set({ kind: 'session', session, x, y });
  }

  protected onProjectContextMenu(
    event: MouseEvent,
    group: ProjectGroup,
  ): void {
    event.preventDefault();
    event.stopPropagation();
    const menuWidth = 220;
    const menuHeight = 84;
    const x = Math.min(
      event.clientX,
      Math.max(8, window.innerWidth - menuWidth - 8),
    );
    const y = Math.min(
      event.clientY,
      Math.max(8, window.innerHeight - menuHeight - 8),
    );
    this.closeProjectFilter();
    this.contextMenu.set({
      kind: 'project',
      cwd: group.cwd,
      name: group.name,
      sessionCount: group.totalRootCount,
      x,
      y,
    });
  }

  protected closeContextMenu(): void {
    if (this.contextMenu()) {
      this.contextMenu.set(null);
    }
  }

  protected isSessionOpenInTab(sessionId: string): boolean {
    return (
      this.activeSessionId() === sessionId ||
      this.openTabIds().includes(sessionId)
    );
  }

  protected onMenuRenameSession(): void {
    const menu = this.contextMenu();
    this.contextMenu.set(null);
    if (!menu || menu.kind !== 'session' || menu.session.subagent) return;
    this.beginRename(menu.session);
  }

  protected onMenuCloseSession(): void {
    const menu = this.contextMenu();
    this.contextMenu.set(null);
    if (!menu || menu.kind !== 'session') return;
    if (!this.isSessionOpenInTab(menu.session.id)) return;
    this.closeSession.emit(menu.session.id);
  }

  protected async onMenuDeleteSession(): Promise<void> {
    const menu = this.contextMenu();
    this.contextMenu.set(null);
    if (!menu || menu.kind !== 'session') return;
    const ok = await this.dialog.confirmAction({
      title: 'Delete session',
      message: `Delete session "${menu.session.title}"? This cannot be undone.`,
      confirmLabel: 'Delete',
      danger: true,
    });
    if (!ok) return;
    this.deleteSession.emit(menu.session.id);
  }

  protected async onMenuDeleteProject(): Promise<void> {
    const menu = this.contextMenu();
    this.contextMenu.set(null);
    if (!menu || menu.kind !== 'project') return;
    const noun = menu.sessionCount === 1 ? 'session' : 'sessions';
    const ok = await this.dialog.confirmAction({
      title: 'Delete project',
      message: `Delete project "${menu.name}" and all ${menu.sessionCount} ${noun}? This cannot be undone.`,
      confirmLabel: 'Delete',
      danger: true,
    });
    if (!ok) return;
    this.deleteProject.emit(menu.cwd === NO_WORKSPACE_LABEL ? '' : menu.cwd);
  }

  protected onDocumentClick(event?: Event): void {
    this.closeContextMenu();
    if (!this.projectFilterOpen()) return;
    const wrap = this.projectFilterWrapRef()?.nativeElement;
    const target = event?.target;
    if (wrap && target instanceof Node && wrap.contains(target)) {
      return;
    }
    this.closeProjectFilter();
  }

  protected onEscape(): void {
    this.closeContextMenu();
    this.closeProjectFilter();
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

  protected isDeletingSession(id: string): boolean {
    return this.deletingSessionIds().has(id);
  }

  protected isDeletingProject(cwd: string): boolean {
    const normalized = cwd === NO_WORKSPACE_LABEL ? '' : cwd;
    return (
      this.deletingProjectCwds().has(cwd) ||
      this.deletingProjectCwds().has(normalized)
    );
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
