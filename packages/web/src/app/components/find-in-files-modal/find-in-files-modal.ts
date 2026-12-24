import {
  ChangeDetectionStrategy,
  Component,
  type ElementRef,
  HostListener,
  OnDestroy,
  afterNextRender,
  computed,
  effect,
  inject,
  input,
  output,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import { DomSanitizer, type SafeHtml } from '@angular/platform-browser';
import type {
  WorkspaceFilePreview,
  WorkspaceSearchResponse,
  WorkspaceSearchResult,
} from '@morse/protocol';
import { WorkspaceApiService } from '../../services/workspace-api.service';
import { isApple } from '../../services/shortcuts.catalog';
import {
  fileBaseName,
  fileDirName,
  fileIconKind,
  languageLabelForPath,
  type FileIconKind,
} from '../../utils/file-tree';
import {
  FIND_FILE_MASKS,
  compilePreviewRegExp,
  findPreviewRanges,
  formatSearchSummary,
  injectMarksIntoHighlightedHtml,
  splitLineSegments,
  type FindScope,
  type TextSegment,
} from '../../utils/find-in-files';
import { highlightCode } from '../../utils/highlight';
import { FileIcon } from '../file-icon/file-icon';

export interface OpenSearchMatchEvent {
  readonly path: string;
  readonly line: number;
  readonly column: number;
  readonly keepOpen: boolean;
}

interface StoredFindState {
  query?: string;
  matchCase?: boolean;
  wholeWord?: boolean;
  regex?: boolean;
  fileMaskEnabled?: boolean;
  fileMask?: string;
  scope?: FindScope;
  pinned?: boolean;
  splitRatio?: number;
}

interface ResultRow {
  readonly key: string;
  readonly index: number;
  readonly result: WorkspaceSearchResult;
  readonly baseName: string;
  readonly dirName: string;
  readonly showDir: boolean;
  readonly segments: readonly TextSegment[];
}

interface PreviewLine {
  readonly lineNumber: number;
  readonly html: SafeHtml;
  readonly isActive: boolean;
  readonly hasMatch: boolean;
}

const STORAGE_KEY = 'morse.v2.findInFiles';
const SEARCH_DEBOUNCE_MS = 140;
const PAGE_STEP = 12;
const MAX_PREVIEW_LINES = 600;
const PREVIEW_RADIUS = 120;
const DEFAULT_SPLIT_RATIO = 0.46;
const MIN_SPLIT_RATIO = 0.18;
const MAX_SPLIT_RATIO = 0.82;
const MIN_SPLIT_PANE_PX = 96;

function clampSplitRatio(ratio: number): number {
  if (!Number.isFinite(ratio)) return DEFAULT_SPLIT_RATIO;
  return Math.min(MAX_SPLIT_RATIO, Math.max(MIN_SPLIT_RATIO, ratio));
}

function readStoredState(): StoredFindState {
  try {
    const raw = globalThis.localStorage?.getItem(STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? (parsed as StoredFindState) : {};
  } catch {
    return {};
  }
}

function writeStoredState(state: StoredFindState): void {
  try {
    globalThis.localStorage?.setItem(STORAGE_KEY, JSON.stringify(state));
  } catch {
    // Ignore storage quota or privacy-mode errors.
  }
}

/**
 * OpenIDEA-style "Find in Files" modal with regex/case/word toggles, file mask,
 * project/directory/open-files scopes, keyboard shortcuts, and live code preview.
 */
@Component({
  selector: 'app-find-in-files-modal',
  standalone: true,
  imports: [FileIcon],
  templateUrl: './find-in-files-modal.html',
  styleUrl: './find-in-files-modal.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class FindInFilesModal implements OnDestroy {
  readonly cwd = input.required<string>();
  readonly openFiles = input<readonly string[]>([]);
  readonly initialDirectory = input<string>('');
  readonly initialQuery = input<string>('');

  readonly openMatch = output<OpenSearchMatchEvent>();
  readonly dismiss = output<void>();

  private readonly api = inject(WorkspaceApiService);
  private readonly sanitizer = inject(DomSanitizer);

  private readonly inputRef =
    viewChild<ElementRef<HTMLInputElement>>('searchInput');
  private readonly maskInputRef =
    viewChild<ElementRef<HTMLInputElement>>('maskInput');
  private readonly listRef = viewChild<ElementRef<HTMLElement>>('resultsList');
  private readonly splitPaneRef =
    viewChild<ElementRef<HTMLElement>>('splitPane');
  private readonly previewRef =
    viewChild<ElementRef<HTMLElement>>('previewBody');

  private readonly stored = readStoredState();
  private readonly apple = isApple();
  private readonly previewCache = new Map<string, WorkspaceFilePreview>();
  private searchTimer: ReturnType<typeof setTimeout> | null = null;
  private searchSeq = 0;
  private previewSeq = 0;
  private initialized = false;
  private splitDragStartY = 0;
  private splitDragStartRatio = DEFAULT_SPLIT_RATIO;
  private splitDragHeight = 0;

  protected readonly fileMasks = FIND_FILE_MASKS;
  protected readonly query = signal(this.stored.query ?? '');
  protected readonly matchCase = signal(Boolean(this.stored.matchCase));
  protected readonly wholeWord = signal(Boolean(this.stored.wholeWord));
  protected readonly regex = signal(Boolean(this.stored.regex));
  protected readonly fileMaskEnabled = signal(
    Boolean(this.stored.fileMaskEnabled),
  );
  protected readonly fileMask = signal(this.stored.fileMask ?? '*.ts');
  protected readonly maskMenuOpen = signal(false);
  protected readonly scope = signal<FindScope>(
    this.stored.scope === 'directory' || this.stored.scope === 'open'
      ? this.stored.scope
      : 'project',
  );
  protected readonly directory = signal('');
  protected readonly pinned = signal(Boolean(this.stored.pinned));
  protected readonly splitRatio = signal(
    clampSplitRatio(this.stored.splitRatio ?? DEFAULT_SPLIT_RATIO),
  );
  protected readonly resizingSplit = signal(false);
  protected readonly resultsFlexPercent = computed(
    () => `${Math.round(this.splitRatio() * 1000) / 10}%`,
  );
  protected readonly previewFlexPercent = computed(
    () => `${Math.round((1 - this.splitRatio()) * 1000) / 10}%`,
  );

  protected readonly searching = signal(false);
  protected readonly searchError = signal<string | undefined>(undefined);
  protected readonly response = signal<WorkspaceSearchResponse | null>(null);
  protected readonly activeIndex = signal(0);

  protected readonly previewLoading = signal(false);
  protected readonly previewError = signal<string | undefined>(undefined);
  protected readonly previewFile = signal<WorkspaceFilePreview | null>(null);

  protected readonly openInNewHint = this.apple ? '⌘Enter' : 'Ctrl+Enter';
  protected readonly altLabel = this.apple ? '⌥' : 'Alt+';

  protected readonly rows = computed<readonly ResultRow[]>(() => {
    const res = this.response();
    if (!res) return [];
    const nameCounts = new Map<string, number>();
    for (const item of res.results) {
      const base = fileBaseName(item.path).toLowerCase();
      nameCounts.set(base, (nameCounts.get(base) ?? 0) + 1);
    }
    return res.results.map((result, index) => {
      const baseName = fileBaseName(result.path);
      const dirName = fileDirName(result.path);
      const showDir =
        dirName.length > 0 &&
        (nameCounts.get(baseName.toLowerCase()) ?? 0) > 1;
      return {
        key: `${result.path}:${result.line}:${index}`,
        index,
        result,
        baseName,
        dirName,
        showDir,
        segments: splitLineSegments(result.lineText, result.matches),
      };
    });
  });

  protected readonly activeRow = computed<ResultRow | undefined>(
    () => this.rows()[this.activeIndex()],
  );

  protected readonly summaryLabel = computed(() => {
    if (this.searching()) return 'Searching…';
    if (this.searchError()) return '';
    const res = this.response();
    if (!res || !this.query()) return '';
    return formatSearchSummary(res);
  });

  protected readonly activeIcon = computed<FileIconKind>(() => {
    const row = this.activeRow();
    return row ? fileIconKind(row.result.path, false) : 'file';
  });

  protected readonly previewMeta = computed<{
    lines: PreviewLine[];
    startLine: number;
    truncatedNotice: boolean;
  }>(() => {
    const file = this.previewFile();
    const active = this.activeRow()?.result;
    if (!file || !active || file.binary) {
      return { lines: [], startLine: 1, truncatedNotice: false };
    }
    const allLines = file.content.split('\n');
    const total = allLines.length;
    const focusIdx = Math.max(0, Math.min(total - 1, active.line - 1));
    let startIdx = 0;
    let endIdx = total;
    let truncatedNotice = file.truncated;
    if (total > MAX_PREVIEW_LINES) {
      startIdx = Math.max(0, focusIdx - PREVIEW_RADIUS);
      endIdx = Math.min(total, startIdx + MAX_PREVIEW_LINES);
      startIdx = Math.max(0, endIdx - MAX_PREVIEW_LINES);
      truncatedNotice = true;
    }

    const slice = allLines.slice(startIdx, endIdx).map((raw) =>
      raw.endsWith('\r') ? raw.slice(0, -1) : raw,
    );
    const lang = languageLabelForPath(file.path);
    const highlighted = highlightCode(slice.join('\n'), lang).html;
    const htmlLines = splitHighlightedLines(highlighted);

    const matcher = compilePreviewRegExp(this.query(), {
      matchCase: this.matchCase(),
      wholeWord: this.wholeWord(),
      regex: this.regex(),
    });

    const lines: PreviewLine[] = slice.map((rawText, offset) => {
      const lineNumber = startIdx + offset + 1;
      const lineHtml = htmlLines[offset] ?? '';
      const ranges = findPreviewRanges(rawText, matcher);
      const decorated =
        ranges.length > 0
          ? injectMarksIntoHighlightedHtml(lineHtml, ranges, 'fif-match')
          : lineHtml;
      return {
        lineNumber,
        html: this.sanitizer.bypassSecurityTrustHtml(decorated || ' '),
        isActive: lineNumber === active.line,
        hasMatch: ranges.length > 0,
      };
    });

    return { lines, startLine: startIdx + 1, truncatedNotice };
  });

  protected readonly emptyMessage = computed(() => {
    if (!this.query()) {
      return 'Type to search across files in this workspace.';
    }
    if (this.searching()) {
      return 'Searching…';
    }
    if (this.scope() === 'open' && this.openFiles().length === 0) {
      return 'No files are currently open in tabs.';
    }
    if (this.searchError()) {
      return this.searchError()!;
    }
    return 'No matches found.';
  });

  constructor() {
    effect(
      () => {
        const seedQuery = this.initialQuery();
        const seedDir = this.initialDirectory();
        if (!this.initialized) {
          this.initialized = true;
          if (seedQuery) {
            this.query.set(seedQuery);
          }
          if (seedDir) {
            this.directory.set(seedDir);
          }
        }
      },
      { allowSignalWrites: true },
    );

    effect(() => {
      // Persist filter preferences whenever they change.
      writeStoredState({
        query: this.query(),
        matchCase: this.matchCase(),
        wholeWord: this.wholeWord(),
        regex: this.regex(),
        fileMaskEnabled: this.fileMaskEnabled(),
        fileMask: this.fileMask(),
        scope: this.scope(),
        pinned: this.pinned(),
        splitRatio: this.splitRatio(),
      });
    });

    effect(() => {
      this.cwd();
      this.query();
      this.matchCase();
      this.wholeWord();
      this.regex();
      this.fileMaskEnabled();
      this.fileMask();
      this.scope();
      this.directory();
      this.openFiles();
      untracked(() => this.scheduleSearch());
    });

    effect(() => {
      const row = this.activeRow();
      const cwd = this.cwd();
      untracked(() => {
        if (!row) {
          this.previewFile.set(null);
          this.previewError.set(undefined);
          this.previewLoading.set(false);
          return;
        }
        void this.loadPreview(cwd, row.result.path, row.result.line);
      });
      queueMicrotask(() => this.revealActiveRow());
    });

    afterNextRender(() => {
      const el = this.inputRef()?.nativeElement;
      if (!el) return;
      el.focus();
      el.select();
    });
  }

  ngOnDestroy(): void {
    if (this.searchTimer !== null) {
      clearTimeout(this.searchTimer);
      this.searchTimer = null;
    }
  }

  protected onQueryInput(event: Event): void {
    this.query.set((event.target as HTMLInputElement).value);
    this.activeIndex.set(0);
  }

  protected clearQuery(): void {
    this.query.set('');
    this.response.set(null);
    this.searchError.set(undefined);
    this.activeIndex.set(0);
    this.inputRef()?.nativeElement.focus();
  }

  protected toggleMatchCase(): void {
    this.matchCase.update((v) => !v);
    this.activeIndex.set(0);
  }

  protected toggleWholeWord(): void {
    this.wholeWord.update((v) => !v);
    this.activeIndex.set(0);
  }

  protected toggleRegex(): void {
    this.regex.update((v) => !v);
    this.activeIndex.set(0);
  }

  protected toggleMaskEnabled(): void {
    this.fileMaskEnabled.update((v) => !v);
    if (this.fileMaskEnabled()) {
      queueMicrotask(() => this.maskInputRef()?.nativeElement.focus());
    }
    this.activeIndex.set(0);
  }

  protected onMaskInput(event: Event): void {
    const value = (event.target as HTMLInputElement).value;
    this.fileMask.set(value);
    if (!this.fileMaskEnabled() && value.trim()) {
      this.fileMaskEnabled.set(true);
    }
    this.activeIndex.set(0);
  }

  protected toggleMaskMenu(event: MouseEvent): void {
    event.stopPropagation();
    this.maskMenuOpen.update((v) => !v);
  }

  protected pickMask(mask: string): void {
    this.fileMask.set(mask);
    this.fileMaskEnabled.set(true);
    this.maskMenuOpen.set(false);
    this.activeIndex.set(0);
    this.inputRef()?.nativeElement.focus();
  }

  protected setScope(scope: FindScope): void {
    this.scope.set(scope);
    this.activeIndex.set(0);
  }

  protected cycleScope(): void {
    const order: FindScope[] = ['project', 'directory', 'open'];
    const idx = order.indexOf(this.scope());
    this.setScope(order[(idx + 1) % order.length]!);
  }

  protected onDirectoryInput(event: Event): void {
    this.directory.set((event.target as HTMLInputElement).value);
    this.activeIndex.set(0);
  }

  protected togglePinned(): void {
    this.pinned.update((v) => !v);
  }

  protected onSplitResizeStart(event: PointerEvent): void {
    if (event.button !== 0) return;
    const container = this.splitPaneRef()?.nativeElement;
    if (!container) return;
    event.preventDefault();
    this.splitDragStartY = event.clientY;
    this.splitDragStartRatio = this.splitRatio();
    this.splitDragHeight = container.getBoundingClientRect().height;
    this.resizingSplit.set(true);
  }

  protected resetSplitRatio(): void {
    this.splitRatio.set(DEFAULT_SPLIT_RATIO);
  }

  @HostListener('window:pointermove', ['$event'])
  protected onSplitResizeMove(event: PointerEvent): void {
    if (!this.resizingSplit() || this.splitDragHeight <= 0) return;
    const deltaRatio = (event.clientY - this.splitDragStartY) / this.splitDragHeight;
    const minByPx = MIN_SPLIT_PANE_PX / this.splitDragHeight;
    const min = Math.max(MIN_SPLIT_RATIO, minByPx);
    const max = Math.min(MAX_SPLIT_RATIO, 1 - minByPx);
    const raw = this.splitDragStartRatio + deltaRatio;
    this.splitRatio.set(Math.min(max, Math.max(min, raw)));
  }

  @HostListener('window:pointerup')
  @HostListener('window:pointercancel')
  protected onSplitResizeEnd(): void {
    if (this.resizingSplit()) {
      this.resizingSplit.set(false);
    }
  }

  protected selectRow(index: number): void {
    this.activeIndex.set(index);
  }

  protected openRow(row: ResultRow, forceKeepOpen = false): void {
    this.openMatch.emit({
      path: row.result.path,
      line: row.result.line,
      column: row.result.column,
      keepOpen: forceKeepOpen || this.pinned(),
    });
  }

  protected openActive(forceKeepOpen = false): void {
    const row = this.activeRow();
    if (row) {
      this.openRow(row, forceKeepOpen);
    }
  }

  protected close(): void {
    this.dismiss.emit();
  }

  protected optionDomId(index: number): string {
    return `fif-row-${index}`;
  }

  @HostListener('document:click')
  protected onDocumentClick(): void {
    if (this.maskMenuOpen()) {
      this.maskMenuOpen.set(false);
    }
  }

  @HostListener('document:keydown', ['$event'])
  protected onDocumentKeydown(event: KeyboardEvent): void {
    if (event.defaultPrevented || event.isComposing) {
      return;
    }

    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      if (this.maskMenuOpen()) {
        this.maskMenuOpen.set(false);
        return;
      }
      this.close();
      return;
    }

    if (event.altKey && !event.ctrlKey && !event.metaKey) {
      const lower = event.key.toLowerCase();
      if (lower === 'c') {
        event.preventDefault();
        this.toggleMatchCase();
        return;
      }
      if (lower === 'w') {
        event.preventDefault();
        this.toggleWholeWord();
        return;
      }
      if (lower === 'x') {
        event.preventDefault();
        this.toggleRegex();
        return;
      }
      if (lower === 'm') {
        event.preventDefault();
        this.toggleMaskEnabled();
        return;
      }
      if (lower === 'p') {
        event.preventDefault();
        this.cycleScope();
        return;
      }
      if (lower === 'l') {
        event.preventDefault();
        this.togglePinned();
        return;
      }
    }

    const target = event.target as HTMLElement | null;
    const inAuxInput =
      target !== null &&
      target.tagName === 'INPUT' &&
      target !== this.inputRef()?.nativeElement;
    const rows = this.rows();

    switch (event.key) {
      case 'ArrowDown':
        if (inAuxInput || rows.length === 0) return;
        event.preventDefault();
        this.activeIndex.update((i) => Math.min(i + 1, rows.length - 1));
        return;
      case 'ArrowUp':
        if (inAuxInput || rows.length === 0) return;
        event.preventDefault();
        this.activeIndex.update((i) => Math.max(0, i - 1));
        return;
      case 'PageDown':
        if (inAuxInput || rows.length === 0) return;
        event.preventDefault();
        this.activeIndex.update((i) => Math.min(i + PAGE_STEP, rows.length - 1));
        return;
      case 'PageUp':
        if (inAuxInput || rows.length === 0) return;
        event.preventDefault();
        this.activeIndex.update((i) => Math.max(0, i - PAGE_STEP));
        return;
      case 'Home':
        if (target?.tagName === 'INPUT' || rows.length === 0) return;
        event.preventDefault();
        this.activeIndex.set(0);
        return;
      case 'End':
        if (target?.tagName === 'INPUT' || rows.length === 0) return;
        event.preventDefault();
        this.activeIndex.set(rows.length - 1);
        return;
      case 'Enter': {
        if (rows.length === 0) return;
        const keepOpen = this.apple ? event.metaKey : event.ctrlKey;
        if (inAuxInput && !keepOpen) {
          this.scheduleSearch(true);
          return;
        }
        event.preventDefault();
        this.openActive(keepOpen);
        return;
      }
      default:
        return;
    }
  }

  private scheduleSearch(immediate = false): void {
    if (this.searchTimer !== null) {
      clearTimeout(this.searchTimer);
      this.searchTimer = null;
    }
    const query = this.query();
    if (!query) {
      this.searchSeq += 1;
      this.searching.set(false);
      this.searchError.set(undefined);
      this.response.set(null);
      return;
    }
    if (immediate) {
      void this.runSearch();
      return;
    }
    this.searching.set(true);
    this.searchTimer = setTimeout(() => {
      this.searchTimer = null;
      void this.runSearch();
    }, SEARCH_DEBOUNCE_MS);
  }

  private async runSearch(): Promise<void> {
    const seq = ++this.searchSeq;
    const cwd = this.cwd();
    const query = this.query();
    if (!cwd || !query) {
      this.searching.set(false);
      this.response.set(null);
      return;
    }

    const scope = this.scope();
    const openFiles = this.openFiles();
    if (scope === 'open' && openFiles.length === 0) {
      this.searching.set(false);
      this.searchError.set(undefined);
      this.response.set({
        cwd,
        query,
        results: [],
        totalMatches: 0,
        matchedFiles: 0,
        scannedFiles: 0,
        truncated: false,
      });
      return;
    }

    this.searching.set(true);
    this.searchError.set(undefined);
    try {
      const res = await this.api.searchText({
        cwd,
        query,
        matchCase: this.matchCase(),
        wholeWord: this.wholeWord(),
        regex: this.regex(),
        ...(this.fileMaskEnabled() && this.fileMask().trim()
          ? { fileMask: this.fileMask().trim() }
          : {}),
        ...(scope === 'directory' && this.directory().trim()
          ? { directory: this.directory().trim() }
          : {}),
        ...(scope === 'open' ? { paths: [...openFiles] } : {}),
      });
      if (seq !== this.searchSeq) return;
      this.response.set(res);
      this.activeIndex.set(0);
    } catch (error) {
      if (seq !== this.searchSeq) return;
      this.response.set(null);
      const msg =
        (error as { error?: { message?: string } })?.error?.message ??
        (error instanceof Error ? error.message : String(error));
      this.searchError.set(msg);
    } finally {
      if (seq === this.searchSeq) {
        this.searching.set(false);
      }
    }
  }

  private async loadPreview(
    cwd: string,
    path: string,
    line: number,
  ): Promise<void> {
    const cacheKey = `${cwd}::${path}`;
    const cached = this.previewCache.get(cacheKey);
    if (cached) {
      this.previewFile.set(cached);
      this.previewError.set(undefined);
      this.previewLoading.set(false);
      queueMicrotask(() => this.scrollPreviewToLine(line));
      return;
    }

    const seq = ++this.previewSeq;
    this.previewLoading.set(true);
    this.previewError.set(undefined);
    try {
      const file = await this.api.readFile(cwd, path);
      if (seq !== this.previewSeq) return;
      this.previewCache.set(cacheKey, file);
      this.previewFile.set(file);
      queueMicrotask(() => this.scrollPreviewToLine(line));
    } catch (error) {
      if (seq !== this.previewSeq) return;
      this.previewFile.set(null);
      this.previewError.set(
        error instanceof Error ? error.message : String(error),
      );
    } finally {
      if (seq === this.previewSeq) {
        this.previewLoading.set(false);
      }
    }
  }

  private revealActiveRow(): void {
    const container = this.listRef()?.nativeElement;
    if (!container) return;
    const row = container.querySelector<HTMLElement>(
      `#${this.optionDomId(this.activeIndex())}`,
    );
    if (!row) return;
    const view = container.getBoundingClientRect();
    const rect = row.getBoundingClientRect();
    if (rect.top < view.top) {
      container.scrollTop -= view.top - rect.top;
    } else if (rect.bottom > view.bottom) {
      container.scrollTop += rect.bottom - view.bottom;
    }
  }

  private scrollPreviewToLine(lineNumber: number): void {
    const container = this.previewRef()?.nativeElement;
    if (!container) return;
    const target = container.querySelector<HTMLElement>(
      `[data-line="${lineNumber}"]`,
    );
    if (!target) return;
    const desiredTop =
      target.offsetTop - Math.max(0, (container.clientHeight - target.offsetHeight) / 2);
    container.scrollTop = Math.max(0, desiredTop);
  }
}

/**
 * Split highlight.js HTML across newlines while closing and reopening any
 * open `<span>` tags so each line is self-contained valid HTML.
 */
function splitHighlightedLines(html: string): string[] {
  const lines: string[] = [];
  const openTags: string[] = [];
  let current = '';
  let i = 0;

  while (i < html.length) {
    const ch = html[i]!;
    if (ch === '\n') {
      current += openTags
        .slice()
        .reverse()
        .map(() => '</span>')
        .join('');
      lines.push(current);
      current = openTags.join('');
      i += 1;
      continue;
    }
    if (ch === '<') {
      const close = html.indexOf('>', i);
      if (close === -1) {
        current += html.slice(i);
        break;
      }
      const tag = html.slice(i, close + 1);
      if (tag.startsWith('</span')) {
        openTags.pop();
      } else if (tag.startsWith('<span')) {
        openTags.push(tag);
      }
      current += tag;
      i = close + 1;
      continue;
    }
    current += ch;
    i += 1;
  }

  current += openTags
    .slice()
    .reverse()
    .map(() => '</span>')
    .join('');
  lines.push(current);
  return lines;
}
