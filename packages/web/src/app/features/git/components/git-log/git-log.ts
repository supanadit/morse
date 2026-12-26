import {
  ChangeDetectionStrategy,
  Component,
  ElementRef,
  computed,
  effect,
  inject,
  input,
  output,
  signal,
  untracked,
} from '@angular/core';
import type { GitCommit } from '@morse/protocol';
import { GitLogService } from '@features/git/services/git-log.service';
import { GitReposService } from '@features/git/services/git-repos.service';
import {
  buildBranchTree,
  buildCommitFileTree,
  formatCommitFullDate,
  formatCommitShortDate,
  layoutGraph,
  projectLog,
  refBadgeKind,
  refBadgeLabel,
  type BranchTreeRow,
  type CommitFileTreeRow,
  type GraphEdge,
  type GraphRow,
} from '@features/git/utils/git-graph';
import { FileIcon } from '@shared/ui/file-icon/file-icon';
import { GitRepoPicker } from '@features/git/components/git-repo-picker/git-repo-picker';

export interface OpenCommitFileEvent {
  readonly path: string;
  readonly commitHash: string;
}

interface CommitRowView {
  readonly commit: GitCommit;
  readonly graph: GraphRow;
  readonly visibleRefs: readonly string[];
  readonly hiddenRefCount: number;
  readonly hiddenRefsTitle: string;
}

const LANE_WIDTH = 14;
const ROW_HEIGHT = 26;
const MAX_REF_PILLS = 2;
const LANE_PALETTE = [
  '#5b9dff',
  '#34d399',
  '#f59e0b',
  '#c084fc',
  '#f472b6',
  '#38bdf8',
  '#a3e635',
];

const DEFAULT_TREE_WIDTH = 215;
const MIN_TREE_WIDTH = 150;
const MAX_TREE_WIDTH = 380;
const DEFAULT_DETAILS_WIDTH = 330;
const MIN_DETAILS_WIDTH = 220;
const MAX_DETAILS_WIDTH = 560;
const COMPACT_CONTAINER_WIDTH = 720;

/**
 * OpenIDEA / JetBrains-inspired 3-pane Git Log panel:
 * - Left: searchable branch & tag tree (scopes the log without checkout)
 * - Center: commit graph (SVG lanes + bezier curves), text/hash & author filters, infinite scroll
 * - Right: collapsible changed-files tree (click opens commit diff) + commit metadata card
 */
@Component({
  selector: 'app-git-log',
  imports: [FileIcon, GitRepoPicker],
  templateUrl: './git-log.html',
  styleUrl: './git-log.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: {
    '(document:keydown.escape)': 'onEscape()',
    '(window:pointermove)': 'onPointerMove($event)',
    '(window:pointerup)': 'onPointerUp()',
  },
})
export class GitLog {
  readonly cwd = input<string | undefined>(undefined);
  readonly openCommitFile = output<OpenCommitFileEvent>();

  protected readonly store = inject(GitLogService);
  protected readonly gitRepos = inject(GitReposService);
  private readonly hostRef = inject(ElementRef<HTMLElement>);

  protected readonly rowHeight = ROW_HEIGHT;
  protected readonly isCompact = signal(
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia(`(max-width: ${COMPACT_CONTAINER_WIDTH}px)`).matches
      : false,
  );
  protected readonly branchesDrawerOpen = signal(false);
  protected readonly detailsDrawerOpen = signal(false);
  protected readonly activeRefLabel = computed(() => {
    const ref = this.store.activeRef();
    if (ref === '--all') return 'All';
    return ref.split('/').pop() || ref;
  });
  protected readonly branchFilter = signal('');
  protected readonly query = signal('');
  protected readonly author = signal('');
  protected readonly copiedHash = signal<string | null>(null);
  protected readonly bodyExpanded = signal(false);

  protected readonly localSectionOpen = signal(true);
  protected readonly remoteSectionOpen = signal(true);
  protected readonly tagsSectionOpen = signal(false);
  protected readonly expandedBranchFolders = signal<ReadonlySet<string>>(
    new Set(),
  );
  protected readonly collapsedFileDirs = signal<ReadonlySet<string>>(new Set());

  protected readonly treeWidth = signal(DEFAULT_TREE_WIDTH);
  protected readonly detailsWidth = signal(DEFAULT_DETAILS_WIDTH);
  private draggingPane: 'tree' | 'details' | null = null;
  private dragStartX = 0;
  private dragStartWidth = 0;

  protected readonly refBadgeKind = refBadgeKind;
  protected readonly refBadgeLabel = refBadgeLabel;
  protected readonly formatShortDate = formatCommitShortDate;
  protected readonly formatFullDate = formatCommitFullDate;

  protected readonly filteredLocalBranches = computed(() =>
    filterStrings(this.store.branches()?.local ?? [], this.branchFilter()),
  );
  protected readonly filteredRemoteBranches = computed(() =>
    filterStrings(this.store.branches()?.remote ?? [], this.branchFilter()),
  );
  protected readonly filteredTags = computed(() =>
    filterStrings(this.store.branches()?.tags ?? [], this.branchFilter()),
  );

  protected readonly localTreeRows = computed<readonly BranchTreeRow[]>(() =>
    buildBranchTree(
      this.filteredLocalBranches(),
      'local',
      this.effectiveBranchFolders(),
    ),
  );

  protected readonly remoteTreeRows = computed<readonly BranchTreeRow[]>(() =>
    buildBranchTree(
      this.filteredRemoteBranches(),
      'remote',
      this.effectiveBranchFolders(),
    ),
  );

  protected readonly commitRows = computed<readonly CommitRowView[]>(() => {
    const all = this.store.commits();
    if (all.length === 0) return [];
    const q = this.query().trim().toLowerCase();
    const authorFilter = this.author();

    const matched = all.filter((c) => {
      if (authorFilter && c.author !== authorFilter) return false;
      if (!q) return true;
      return (
        c.subject.toLowerCase().includes(q) ||
        c.hash.toLowerCase().includes(q) ||
        c.shortHash.toLowerCase().includes(q) ||
        (c.body?.toLowerCase().includes(q) ?? false) ||
        c.refs.some((r) => r.toLowerCase().includes(q))
      );
    });

    const projected = projectLog(all, matched);
    const layout = layoutGraph(projected);

    return projected.map((commit, idx) => {
      const visibleRefs = commit.refs.slice(0, MAX_REF_PILLS);
      const hidden = commit.refs.slice(MAX_REF_PILLS);
      return {
        commit,
        graph: layout.rows[idx]!,
        visibleRefs,
        hiddenRefCount: hidden.length,
        hiddenRefsTitle: hidden.join(', '),
      };
    });
  });

  protected readonly fileTreeRows = computed<readonly CommitFileTreeRow[]>(() =>
    buildCommitFileTree(
      this.store.selectedCommitFiles().files,
      this.collapsedFileDirs(),
    ),
  );

  protected readonly selectedCommitHasLongBody = computed(() => {
    const body = this.store.selectedCommit()?.body ?? '';
    return body.length > 260 || body.split('\n').length > 5;
  });

  constructor() {
    effect((onCleanup) => {
      const hostEl = this.hostRef.nativeElement;
      if (typeof ResizeObserver === 'undefined') return;
      const syncCompact = () => {
        const width = hostEl.getBoundingClientRect().width;
        if (width > 0) {
          const next = width <= COMPACT_CONTAINER_WIDTH;
          if (this.isCompact() !== next) {
            this.isCompact.set(next);
            if (!next) {
              this.branchesDrawerOpen.set(false);
              this.detailsDrawerOpen.set(false);
            }
          }
        }
      };
      syncCompact();
      const observer = new ResizeObserver(() => syncCompact());
      observer.observe(hostEl);
      onCleanup(() => observer.disconnect());
    });

    effect(() => {
      const dir = this.cwd();
      untracked(() => {
        void this.store.setCwd(dir);
      });
    });

    effect(() => {
      const branches = this.store.branches();
      if (!branches) return;
      // Auto-expand the folder chain containing the current branch so it is
      // visible immediately (e.g. `feat/angular-frontend` expands `local/feat`).
      const current = branches.current;
      if (!current || !current.includes('/')) return;
      untracked(() => {
        const parts = current.split('/');
        const next = new Set(this.expandedBranchFolders());
        let key = 'local';
        let changed = false;
        for (let i = 0; i < parts.length - 1; i += 1) {
          key = `${key}/${parts[i]}`;
          if (!next.has(key)) {
            next.add(key);
            changed = true;
          }
        }
        if (changed) {
          this.expandedBranchFolders.set(next);
        }
      });
    });

    effect(() => {
      this.store.selectedHash();
      untracked(() => {
        this.collapsedFileDirs.set(new Set());
        this.bodyExpanded.set(false);
      });
    });
  }

  protected onBranchFilterInput(event: Event): void {
    this.branchFilter.set((event.target as HTMLInputElement).value);
  }

  protected onQueryInput(event: Event): void {
    this.query.set((event.target as HTMLInputElement).value);
  }

  protected onAuthorChange(event: Event): void {
    this.author.set((event.target as HTMLSelectElement).value);
  }

  protected refreshAll(): void {
    void this.store.refresh();
    if (this.gitRepos.isMultiRepo()) {
      void this.gitRepos.refresh();
    }
  }

  protected selectRef(ref: string): void {
    void this.store.selectRef(ref);
    if (this.isCompact()) {
      this.branchesDrawerOpen.set(false);
    }
  }

  protected toggleBranchesDrawer(): void {
    const next = !this.branchesDrawerOpen();
    this.branchesDrawerOpen.set(next);
    if (next) {
      this.detailsDrawerOpen.set(false);
    }
  }

  protected closeDrawers(): void {
    this.branchesDrawerOpen.set(false);
    this.detailsDrawerOpen.set(false);
  }

  protected onEscape(): void {
    if (
      this.isCompact() &&
      (this.branchesDrawerOpen() || this.detailsDrawerOpen())
    ) {
      this.closeDrawers();
    }
  }

  protected toggleBranchFolder(key: string): void {
    this.expandedBranchFolders.update((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }

  protected isBranchFolderExpanded(key: string): boolean {
    return this.effectiveBranchFolders().has(key);
  }

  protected selectCommit(commit: GitCommit): void {
    this.store.selectCommit(commit.hash);
    if (this.isCompact()) {
      this.detailsDrawerOpen.set(true);
      this.branchesDrawerOpen.set(false);
    }
  }

  protected selectParentCommit(parentHash: string): void {
    if (this.store.commits().some((c) => c.hash === parentHash)) {
      this.store.selectCommit(parentHash);
    }
  }

  protected closeDetails(): void {
    this.detailsDrawerOpen.set(false);
    if (!this.isCompact()) {
      this.store.selectCommit(null);
    }
  }

  protected onCommitsScroll(event: Event): void {
    const el = event.target as HTMLElement;
    if (el.scrollHeight - el.scrollTop - el.clientHeight < 140) {
      void this.store.loadMore();
    }
  }

  protected toggleFileDir(dirPath: string): void {
    this.collapsedFileDirs.update((prev) => {
      const next = new Set(prev);
      if (next.has(dirPath)) next.delete(dirPath);
      else next.add(dirPath);
      return next;
    });
  }

  protected expandAllFileDirs(): void {
    this.collapsedFileDirs.set(new Set());
  }

  protected collapseAllFileDirs(): void {
    const dirs = new Set<string>();
    for (const file of this.store.selectedCommitFiles().files) {
      const parts = file.path.split('/');
      let prefix = '';
      for (let i = 0; i < parts.length - 1; i += 1) {
        prefix = prefix ? `${prefix}/${parts[i]}` : parts[i]!;
        dirs.add(prefix);
      }
    }
    this.collapsedFileDirs.set(dirs);
  }

  protected onFileRowClick(row: CommitFileTreeRow): void {
    if (row.isFolder && row.path) {
      this.toggleFileDir(row.path);
      return;
    }
    const hash = this.store.selectedHash();
    if (!hash || !row.path) return;
    this.openCommitFile.emit({ path: row.path, commitHash: hash });
  }

  protected async copyHash(hash: string): Promise<void> {
    try {
      await navigator.clipboard?.writeText(hash);
      this.copiedHash.set(hash);
      setTimeout(() => {
        if (this.copiedHash() === hash) {
          this.copiedHash.set(null);
        }
      }, 1400);
    } catch {
      // Clipboard may be blocked in non-HTTPS or headless contexts
    }
  }

  protected laneX(lane: number): number {
    return lane * LANE_WIDTH + LANE_WIDTH / 2 + 2;
  }

  protected graphWidth(row: GraphRow): number {
    return Math.max(1, row.width) * LANE_WIDTH + 6;
  }

  protected laneColor(colorIndex: number): string {
    return LANE_PALETTE[Math.abs(colorIndex) % LANE_PALETTE.length]!;
  }

  protected edgePath(edge: GraphEdge): string {
    const x1 = this.laneX(edge.fromLane);
    const y1 = edge.fromY * ROW_HEIGHT;
    const x2 = this.laneX(edge.toLane);
    const y2 = edge.toY * ROW_HEIGHT;
    if (x1 === x2) {
      return `M ${x1} ${y1} L ${x2} ${y2}`;
    }
    const midY = (y1 + y2) / 2;
    return `M ${x1} ${y1} C ${x1} ${midY}, ${x2} ${midY}, ${x2} ${y2}`;
  }

  protected startResize(pane: 'tree' | 'details', event: PointerEvent): void {
    event.preventDefault();
    this.draggingPane = pane;
    this.dragStartX = event.clientX;
    this.dragStartWidth =
      pane === 'tree' ? this.treeWidth() : this.detailsWidth();
  }

  protected resetResize(pane: 'tree' | 'details'): void {
    if (pane === 'tree') this.treeWidth.set(DEFAULT_TREE_WIDTH);
    else this.detailsWidth.set(DEFAULT_DETAILS_WIDTH);
  }

  protected onPointerMove(event: PointerEvent): void {
    if (!this.draggingPane) return;
    const dx = event.clientX - this.dragStartX;
    if (this.draggingPane === 'tree') {
      const next = Math.max(
        MIN_TREE_WIDTH,
        Math.min(MAX_TREE_WIDTH, Math.round(this.dragStartWidth + dx)),
      );
      this.treeWidth.set(next);
    } else {
      const next = Math.max(
        MIN_DETAILS_WIDTH,
        Math.min(MAX_DETAILS_WIDTH, Math.round(this.dragStartWidth - dx)),
      );
      this.detailsWidth.set(next);
    }
  }

  protected onPointerUp(): void {
    this.draggingPane = null;
  }

  private effectiveBranchFolders(): ReadonlySet<string> {
    if (this.branchFilter().trim().length === 0) {
      return this.expandedBranchFolders();
    }
    // When filtering branches, auto-expand every matching folder so results are visible.
    const all = new Set<string>();
    const addParents = (refs: readonly string[], prefix: string) => {
      for (const ref of refs) {
        const parts = ref.split('/');
        let key = prefix;
        for (let i = 0; i < parts.length - 1; i += 1) {
          key = `${key}/${parts[i]}`;
          all.add(key);
        }
      }
    };
    addParents(this.filteredLocalBranches(), 'local');
    addParents(this.filteredRemoteBranches(), 'remote');
    return all;
  }
}

function filterStrings(
  items: readonly string[],
  rawQuery: string,
): readonly string[] {
  const q = rawQuery.trim().toLowerCase();
  if (!q) return items;
  return items.filter((item) => item.toLowerCase().includes(q));
}
