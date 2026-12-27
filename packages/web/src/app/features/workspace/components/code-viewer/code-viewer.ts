import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  type ElementRef,
  ViewEncapsulation,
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
import {
  Compartment,
  EditorSelection,
  EditorState,
  type Extension,
  type Range,
} from '@codemirror/state';
import { Decoration, EditorView } from '@codemirror/view';
import type { LanguageSupport } from '@codemirror/language';
import type { DiffViewMode } from '@morse/protocol';
import {
  computeFileDiffGutter,
  parseUnifiedDiff,
  type FileDiffGutterEntry,
} from '@features/workspace/utils/diff-parser';
import {
  pinRangeLabel,
  type CodeRangePin,
  type PinRangeRequest,
} from '@features/workspace/utils/pin';
import type { PopoverAnchor } from '@shared/utils/popover-placement';
import { PinActions } from '@features/workspace/components/pin-annotation/pin-actions';
import {
  PinAnnotation,
  type AnnotationTarget,
} from '@features/workspace/components/pin-annotation/pin-annotation';
import {
  bandCandidates,
  buildDiffExtensions,
  buildSplitDocuments,
  buildUnifiedDocument,
  diffDocumentText,
  repinDiffView,
  revealDiffLine,
  type DiffDocument,
  type DiffSide,
} from './code-viewer-diff';
import {
  buildViewerExtensions,
  flashExtension,
  pinLineDeco,
  pinMarkDeco,
  pinTintField,
  revealAndHighlightRange,
  searchCurrentMatchDeco,
  searchMatchDeco,
  setGitGutterEffect,
  setJumpHighlightEffect,
  setPinTintsEffect,
  setSearchMatchesEffect,
} from './code-viewer-extensions';
import { loadLanguage } from './code-viewer-languages';
import {
  buildDiffOverviewSegments,
  buildFileOverviewSegments,
  computeOverviewViewport,
  type OverviewSegment,
} from './code-viewer-overview';
import {
  findDocumentMatches,
  mergeSplitMatches,
  pickNearestMatchIndex,
  type ViewerSearchMatch,
} from './code-viewer-search';
import {
  computeStickyBandPosition,
  pinAtLine,
  pinFromText,
} from './code-viewer-selection';

const FLASH_MS = 900;

interface BandAction {
  readonly pin: CodeRangePin;
  readonly bandTop: number;
  readonly bandBottom: number;
  readonly top: number;
  readonly visible: boolean;
  readonly pane: 'left' | 'right';
}

interface NoteEditorState {
  readonly pin: CodeRangePin;
  readonly anchor: PopoverAnchor;
}

interface MountedSurface {
  readonly view: EditorView;
  readonly diffDoc?: DiffDocument;
}

/**
 * Lazy-loaded read-only CodeMirror 6 surface shared by file view, unified diff,
 * and split diff modes. Supports syntax highlighting, folding, sticky scroll,
 * search (`Ctrl+F`), gutter drag-to-pin, change-block click-to-pin, and inline
 * Markdown annotation notes.
 */
@Component({
  selector: 'app-code-viewer',
  imports: [PinActions, PinAnnotation],
  templateUrl: './code-viewer.html',
  styleUrl: './code-viewer.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
  // CodeMirror owns its generated DOM, so every selector in code-viewer.css
  // is explicitly scoped under `app-code-viewer`.
  encapsulation: ViewEncapsulation.None,
  host: {
    '[attr.aria-label]':
      "mode() === 'file' ? 'File ' + path() : 'Changes to ' + path()",
  },
})
export class CodeViewer {
  readonly text = input.required<string>();
  readonly path = input.required<string>();
  readonly mode = input<DiffViewMode>('file');
  readonly diff = input<string | undefined>(undefined);
  readonly line = input<number | undefined>(undefined);
  readonly endLine = input<number | undefined>(undefined);
  readonly focusNonce = input<number>(0);
  readonly initialScrollTop = input<number | undefined>(undefined);
  readonly pins = input<readonly CodeRangePin[]>([]);
  readonly wrap = input<boolean | undefined>(undefined);

  readonly pinRequested = output<PinRangeRequest>();
  readonly noteEdited = output<{ id: string; note: string }>();
  readonly unpinned = output<{ id: string }>();
  readonly selectionChanged = output<PinRangeRequest | null>();
  readonly scrollTopChanged = output<number>();
  readonly findOpenChange = output<boolean>();

  private readonly areaRef = viewChild<ElementRef<HTMLElement>>('area');
  private readonly hostRef = viewChild<ElementRef<HTMLElement>>('host');
  private readonly rightHostRef = viewChild<ElementRef<HTMLElement>>('rightHost');
  private readonly bandTrackRef = viewChild<ElementRef<HTMLElement>>('bandTrack');
  private readonly overviewRef = viewChild<ElementRef<HTMLElement>>('overview');
  private readonly overviewThumbRef =
    viewChild<ElementRef<HTMLElement>>('overviewThumb');
  private readonly findInputRef =
    viewChild<ElementRef<HTMLInputElement>>('findInput');

  private readonly languageCompartment = new Compartment();
  private readonly wrapCompartment = new Compartment();
  private mainView?: EditorView;
  private leftView?: EditorView;
  private mainDiffDoc?: DiffDocument;
  private leftDiffDoc?: DiffDocument;
  private shapeKey = '';
  private loadedPath?: string;
  private grammar: LanguageSupport | null = null;
  private flashTimer?: ReturnType<typeof setTimeout>;
  private activeJumpRange: { startLine: number; endLine: number } | null = null;
  private previousPins: readonly CodeRangePin[] = [];
  private reportedSelectionKey: string | null = null;
  private lastPointer?: { clientY: number; view: EditorView };
  private lastAppliedFocusNonce = -1;
  private restoringScroll = false;
  private gutterDragCleanup?: () => void;
  private gitGutterMap: ReadonlyMap<number, FileDiffGutterEntry> = new Map();
  private overviewDocRatio = 1;
  private overviewDragPointerId: number | null = null;
  private overviewThumbGrabOffset = 0;
  private areaResizeObserver?: ResizeObserver;

  protected readonly bandActions = signal<readonly BandAction[]>([]);
  protected readonly hoveredPinId = signal<string | undefined>(undefined);
  protected readonly dismissed = signal(false);
  protected readonly noteEditing = signal<NoteEditorState | undefined>(undefined);
  protected readonly overviewSegments = signal<readonly OverviewSegment[]>([]);
  protected readonly overviewScrollable = signal(false);
  protected readonly overviewCaretPct = signal<number | null>(null);
  protected readonly overviewScrollPercent = signal(0);
  protected readonly draggingOverview = signal(false);
  protected readonly findOpen = signal(false);
  protected readonly findQuery = signal('');
  protected readonly findCaseSensitive = signal(false);
  protected readonly findWholeWord = signal(false);
  protected readonly findRegex = signal(false);
  protected readonly findMatches = signal<readonly ViewerSearchMatch[]>([]);
  protected readonly findCapped = signal(false);
  protected readonly findError = signal<string | null>(null);
  protected readonly findActiveIndex = signal(-1);
  protected readonly findCountLabel = computed(() => {
    if (this.findError()) return 'Invalid regex';
    if (!this.findQuery()) return '';
    const count = this.findMatches().length;
    if (count === 0) return 'No results';
    const total = this.findCapped() ? `${count}+` : String(count);
    return `${Math.max(1, this.findActiveIndex() + 1)} of ${total}`;
  });
  protected readonly findNoResults = computed(
    () =>
      this.findError() !== null ||
      (this.findQuery().length > 0 && this.findMatches().length === 0),
  );
  protected readonly showOverview = computed(
    () =>
      this.overviewScrollable() || this.overviewSegments().length > 0,
  );
  protected readonly pinRangeLabel = pinRangeLabel;

  protected readonly noteTarget = computed<AnnotationTarget | undefined>(() => {
    const editing = this.noteEditing();
    if (!editing) return undefined;
    return { path: this.path(), range: pinRangeLabel(editing.pin) };
  });

  private readonly onScroll = () => {
    this.syncBandPositions();
    this.syncOverviewViewport();
    this.syncHoveredFromLastPointer();
    if (!this.restoringScroll && this.mainView) {
      this.scrollTopChanged.emit(this.mainView.scrollDOM.scrollTop);
    }
  };
  private readonly onLeftScroll = () =>
    this.syncPairedScroll(this.leftView, this.mainView);
  private readonly onRightScroll = () =>
    this.syncPairedScroll(this.mainView, this.leftView);

  constructor() {
    afterNextRender(() => {
      this.rebuild();
      const areaEl = this.areaRef()?.nativeElement;
      if (areaEl && typeof ResizeObserver !== 'undefined') {
        this.areaResizeObserver = new ResizeObserver(() => {
          this.refreshOverview();
        });
        this.areaResizeObserver.observe(areaEl);
      }
    });

    effect(() => {
      this.overviewThumbRef();
      untracked(() => this.syncOverviewViewport());
    });

    effect(() => {
      this.mode();
      this.diff();
      this.hostRef();
      this.rightHostRef();
      untracked(() => this.rebuild());
    });

    effect(() => {
      const text = this.text();
      untracked(() => this.replaceFileText(text));
    });

    effect(() => {
      const path = this.path();
      untracked(() => void this.applyLanguage(path));
    });

    effect(() => {
      this.pins();
      untracked(() => this.applyPins());
    });

    effect(() => {
      this.diff();
      this.mode();
      untracked(() => this.applyGitGutter());
    });

    effect(() => {
      const wrap = this.wrap();
      if (wrap === undefined) return;
      untracked(() => this.applyWrap(wrap));
    });

    effect(() => {
      const line = this.line();
      const endLine = this.endLine();
      const nonce = this.focusNonce();
      const restored = untracked(() => this.initialScrollTop());
      if (line !== undefined) {
        if (restored !== undefined && this.lastAppliedFocusNonce === -1) {
          this.lastAppliedFocusNonce = nonce;
          return;
        }
        this.lastAppliedFocusNonce = nonce;
        untracked(() => this.revealRange(line, endLine));
      } else {
        untracked(() => this.clearJumpHighlight());
      }
    });

    inject(DestroyRef).onDestroy(() => {
      if (this.flashTimer !== undefined) {
        clearTimeout(this.flashTimer);
      }
      this.areaResizeObserver?.disconnect();
      this.gutterDragCleanup?.();
      this.destroyViews();
    });
  }

  /** Clear the current editor selection after a pin is created from the header. */
  clearSelection(): void {
    const view = this.mainView;
    if (!view) return;
    const head = view.state.selection.main.head;
    view.dispatch({ selection: EditorSelection.cursor(head) });
    this.reportedSelectionKey = null;
    this.selectionChanged.emit(null);
  }

  /** Open (or focus) the in-file Find bar, seeding from any single-line selection. */
  openFind(seed?: string): void {
    if (seed !== undefined) {
      this.findQuery.set(seed);
    } else {
      const selected = this.selectedSingleLineText();
      if (selected) {
        this.findQuery.set(selected);
      }
    }
    const wasOpen = this.findOpen();
    if (!wasOpen) {
      this.findOpen.set(true);
      this.findOpenChange.emit(true);
    }
    this.runSearch(true);
    this.focusFindInput();
  }

  /** Close the in-file Find bar and clear search highlights. */
  closeFind(focusEditor = true): void {
    if (!this.findOpen()) return;
    this.findOpen.set(false);
    this.findOpenChange.emit(false);
    this.findMatches.set([]);
    this.findCapped.set(false);
    this.findError.set(null);
    this.findActiveIndex.set(-1);
    this.applySearchDecorations();
    this.refreshOverview();
    if (focusEditor) {
      this.mainView?.focus();
    }
  }

  /** Toggle the in-file Find bar. */
  toggleFind(): void {
    if (this.findOpen()) {
      this.closeFind(true);
    } else {
      this.openFind();
    }
  }

  /** Jump to the next search match (wraps around). */
  findNext(): void {
    const matches = this.findMatches();
    if (matches.length === 0) return;
    const next = (this.findActiveIndex() + 1) % matches.length;
    this.setActiveSearchMatch(next, true);
  }

  /** Jump to the previous search match (wraps around). */
  findPrevious(): void {
    const matches = this.findMatches();
    if (matches.length === 0) return;
    const current = this.findActiveIndex();
    const prev =
      current <= 0 ? matches.length - 1 : (current - 1) % matches.length;
    this.setActiveSearchMatch(prev, true);
  }

  protected onFindInput(event: Event): void {
    const value = (event.target as HTMLInputElement).value;
    this.findQuery.set(value);
    this.runSearch(true);
  }

  protected toggleFindCaseSensitive(): void {
    this.findCaseSensitive.update((v) => !v);
    this.runSearch(true);
    this.focusFindInput(false);
  }

  protected toggleFindWholeWord(): void {
    this.findWholeWord.update((v) => !v);
    this.runSearch(true);
    this.focusFindInput(false);
  }

  protected toggleFindRegex(): void {
    this.findRegex.update((v) => !v);
    this.runSearch(true);
    this.focusFindInput(false);
  }

  protected onFindKeydown(event: KeyboardEvent): void {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      this.closeFind(true);
      return;
    }
    if (event.key === 'Enter' || event.key === 'F3') {
      event.preventDefault();
      event.stopPropagation();
      if (event.shiftKey) {
        this.findPrevious();
      } else {
        this.findNext();
      }
      return;
    }
    if (event.altKey && !event.ctrlKey && !event.metaKey) {
      const lower = event.key.toLowerCase();
      if (lower === 'c') {
        event.preventDefault();
        this.toggleFindCaseSensitive();
      } else if (lower === 'w') {
        event.preventDefault();
        this.toggleFindWholeWord();
      } else if (lower === 'r') {
        event.preventDefault();
        this.toggleFindRegex();
      }
    }
  }

  private selectedSingleLineText(): string | null {
    for (const view of [this.mainView, this.leftView]) {
      if (!view) continue;
      const sel = view.state.selection.main;
      if (sel.empty || sel.to - sel.from > 200) continue;
      const text = view.state.sliceDoc(sel.from, sel.to);
      if (text && !text.includes('\n') && !text.includes('\r')) {
        return text;
      }
    }
    return null;
  }

  private focusFindInput(select = true): void {
    queueMicrotask(() => {
      const input = this.findInputRef()?.nativeElement;
      if (!input) return;
      input.focus();
      if (select) {
        input.select();
      }
    });
  }

  private runSearch(scrollToMatch: boolean): void {
    if (!this.findOpen()) return;
    const options = {
      query: this.findQuery(),
      caseSensitive: this.findCaseSensitive(),
      wholeWord: this.findWholeWord(),
      regex: this.findRegex(),
    };
    if (!options.query) {
      this.findMatches.set([]);
      this.findCapped.set(false);
      this.findError.set(null);
      this.findActiveIndex.set(-1);
      this.applySearchDecorations();
      this.refreshOverview();
      return;
    }

    const mainRes = this.mainView
      ? findDocumentMatches(this.mainView.state.doc, 'main', options)
      : { matches: [], capped: false, error: null };
    if (mainRes.error) {
      this.findMatches.set([]);
      this.findCapped.set(false);
      this.findError.set(mainRes.error);
      this.findActiveIndex.set(-1);
      this.applySearchDecorations();
      this.refreshOverview();
      return;
    }

    const leftRes = this.leftView
      ? findDocumentMatches(this.leftView.state.doc, 'left', options)
      : { matches: [], capped: false, error: null };

    const merged = this.leftView
      ? mergeSplitMatches(leftRes.matches, mainRes.matches)
      : mainRes.matches;

    this.findError.set(null);
    this.findMatches.set(merged);
    this.findCapped.set(mainRes.capped || leftRes.capped);

    if (merged.length === 0) {
      this.findActiveIndex.set(-1);
      this.applySearchDecorations();
      this.refreshOverview();
      return;
    }

    const anchor = this.resolveSearchAnchor();
    const index = pickNearestMatchIndex(
      merged,
      anchor.pane,
      anchor.pos,
      anchor.line,
    );
    this.setActiveSearchMatch(index, scrollToMatch);
  }

  private resolveSearchAnchor(): {
    pane: 'main' | 'left';
    pos: number;
    line?: number;
  } {
    const view = this.mainView;
    if (!view) return { pane: 'main', pos: 0 };
    const sel = view.state.selection.main;
    if (!sel.empty || sel.head > 0) {
      const line = view.state.doc.lineAt(sel.from).number;
      return { pane: 'main', pos: sel.from, line };
    }
    const scrollTop = view.scrollDOM.scrollTop;
    if (scrollTop > 0) {
      const block = view.lineBlockAtHeight(scrollTop);
      const line = view.state.doc.lineAt(block.from).number;
      return { pane: 'main', pos: block.from, line };
    }
    return { pane: 'main', pos: 0, line: 1 };
  }

  private setActiveSearchMatch(index: number, scroll: boolean): void {
    const matches = this.findMatches();
    if (index < 0 || index >= matches.length) {
      this.findActiveIndex.set(-1);
      this.applySearchDecorations();
      this.refreshOverview();
      return;
    }
    this.findActiveIndex.set(index);
    this.applySearchDecorations();
    this.refreshOverview();
    if (scroll) {
      const active = matches[index]!;
      const view =
        active.pane === 'left' && this.leftView ? this.leftView : this.mainView;
      if (view) {
        view.dispatch({
          effects: EditorView.scrollIntoView(active.from, { y: 'center' }),
        });
      }
    }
  }

  private applySearchDecorations(): void {
    const matches = this.findOpen() ? this.findMatches() : [];
    const activeIndex = this.findActiveIndex();
    const mainRanges: Range<Decoration>[] = [];
    const leftRanges: Range<Decoration>[] = [];

    for (let i = 0; i < matches.length; i += 1) {
      const match = matches[i]!;
      const deco = i === activeIndex ? searchCurrentMatchDeco : searchMatchDeco;
      if (match.pane === 'left') {
        leftRanges.push(deco.range(match.from, match.to));
      } else {
        mainRanges.push(deco.range(match.from, match.to));
      }
    }

    if (this.mainView) {
      this.mainView.dispatch({
        effects: setSearchMatchesEffect.of(Decoration.set(mainRanges, true)),
      });
    }
    if (this.leftView) {
      this.leftView.dispatch({
        effects: setSearchMatchesEffect.of(Decoration.set(leftRanges, true)),
      });
    }
  }

  protected trackPointer(event: PointerEvent): void {
    const targetEl = event.target as HTMLElement | null;
    if (targetEl?.closest('.cv-band-actions')) {
      return;
    }
    const view = this.resolveViewAtPointer(event.target);
    if (!view) return;
    this.lastPointer = { clientY: event.clientY, view };
    this.updateHoveredPin(view, event.clientY);
  }

  protected clearPointer(): void {
    this.lastPointer = undefined;
    this.hoveredPinId.set(undefined);
  }

  private syncHoveredFromLastPointer(): void {
    if (!this.lastPointer) return;
    this.updateHoveredPin(this.lastPointer.view, this.lastPointer.clientY);
  }

  private updateHoveredPin(view: EditorView, clientY: number): void {
    const block = view.lineBlockAtHeight(clientY - view.documentTop);
    const lineNum = view.state.doc.lineAt(block.from).number;
    const surface = this.surfaces().find((s) => s.view === view);
    const docLine = surface?.diffDoc
      ? surface.diffDoc.lines[lineNum - 1]?.newAnchor
      : lineNum;
    const match = pinAtLine(this.pins(), docLine);
    if (match?.id !== this.hoveredPinId()) {
      this.dismissed.set(false);
      this.hoveredPinId.set(match?.id);
    }
  }

  protected openNote(pin: CodeRangePin, anchorEl: HTMLElement): void {
    const rect = anchorEl.getBoundingClientRect();
    this.noteEditing.set({
      pin,
      anchor: {
        top: rect.top,
        left: rect.left,
        width: rect.width,
        height: rect.height,
      },
    });
  }

  protected saveNote(note: string): void {
    const editing = this.noteEditing();
    if (!editing) return;
    this.noteEditing.set(undefined);
    this.noteEdited.emit({ id: editing.pin.id, note });
  }

  protected unpinPin(pin: CodeRangePin): void {
    if (this.noteEditing()?.pin.id === pin.id) {
      this.noteEditing.set(undefined);
    }
    this.unpinned.emit({ id: pin.id });
  }

  protected onOverviewPointerDown(event: PointerEvent): void {
    if (event.button !== 0) return;
    const overviewEl = this.overviewRef()?.nativeElement;
    const view = this.mainView;
    if (!overviewEl || !view) return;

    event.preventDefault();
    event.stopPropagation();

    const thumbEl = this.overviewThumbRef()?.nativeElement;
    const trackRect = overviewEl.getBoundingClientRect();
    const thumbRect = thumbEl?.getBoundingClientRect();
    if (
      thumbRect &&
      event.clientY >= thumbRect.top &&
      event.clientY <= thumbRect.bottom
    ) {
      this.overviewThumbGrabOffset = event.clientY - thumbRect.top;
    } else {
      const halfThumb = thumbRect ? thumbRect.height / 2 : 0;
      this.overviewThumbGrabOffset = halfThumb;
      this.scrubOverviewTo(event.clientY, trackRect);
    }

    this.overviewDragPointerId = event.pointerId;
    this.draggingOverview.set(true);
    try {
      overviewEl.setPointerCapture(event.pointerId);
    } catch {
      // Synthetic events or unsupported environments may reject capture.
    }
  }

  protected onOverviewPointerMove(event: PointerEvent): void {
    if (this.overviewDragPointerId !== event.pointerId) return;
    const overviewEl = this.overviewRef()?.nativeElement;
    if (!overviewEl) return;
    event.preventDefault();
    this.scrubOverviewTo(event.clientY, overviewEl.getBoundingClientRect());
  }

  protected onOverviewPointerUp(event: PointerEvent): void {
    if (this.overviewDragPointerId !== event.pointerId) return;
    this.overviewDragPointerId = null;
    this.draggingOverview.set(false);
    const overviewEl = this.overviewRef()?.nativeElement;
    try {
      overviewEl?.releasePointerCapture(event.pointerId);
    } catch {
      // Ignore if pointer capture was already released.
    }
  }

  private scrubOverviewTo(clientY: number, trackRect: DOMRect): void {
    const view = this.mainView;
    if (!view || trackRect.height <= 0) return;
    const scroller = view.scrollDOM;
    const maxScroll = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
    if (maxScroll <= 0) return;
    const topPx = clientY - trackRect.top - this.overviewThumbGrabOffset;
    const ratio = topPx / trackRect.height;
    const nextScrollTop = Math.max(
      0,
      Math.min(maxScroll, ratio * scroller.scrollHeight),
    );
    scroller.scrollTop = nextScrollTop;
    if (this.leftView) {
      this.leftView.scrollDOM.scrollTop = nextScrollTop;
    }
    this.syncOverviewViewport();
  }

  private rebuild(): void {
    const hostEl = this.hostRef()?.nativeElement;
    if (!hostEl) return;

    const mode = this.mode();
    const diffRaw = this.diff() ?? '';
    const rightEl = this.rightHostRef()?.nativeElement;

    if (mode === 'split' && !rightEl) {
      return;
    }

    const nextKey = `${mode}\u0000${mode === 'file' ? '' : diffRaw}`;
    if (nextKey === this.shapeKey && this.mainView) {
      return;
    }
    this.shapeKey = nextKey;
    this.destroyViews();

    if (mode === 'file') {
      this.mainView = this.createView(hostEl, this.text(), 'new', true, []);
    } else {
      const parsed = parseUnifiedDiff(diffRaw);
      if (mode === 'unified') {
        const doc = buildUnifiedDocument(parsed);
        this.mainDiffDoc = doc;
        this.mainView = this.createView(
          hostEl,
          diffDocumentText(doc),
          'both',
          false,
          [
            buildDiffExtensions({
              document: doc,
              side: 'both',
              pins: this.pins(),
              onPin: (req) => this.pinRequested.emit(req),
            }),
          ],
        );
      } else {
        const split = buildSplitDocuments(parsed);
        this.leftDiffDoc = split.left;
        this.mainDiffDoc = split.right;
        this.leftView = this.createView(
          hostEl,
          diffDocumentText(split.left),
          'old',
          false,
          [
            buildDiffExtensions({
              document: split.left,
              side: 'old',
              pins: this.pins(),
              onPin: (req) => this.pinRequested.emit(req),
            }),
          ],
        );
        this.mainView = this.createView(
          rightEl!,
          diffDocumentText(split.right),
          'new',
          false,
          [
            buildDiffExtensions({
              document: split.right,
              side: 'new',
              pins: this.pins(),
              onPin: (req) => this.pinRequested.emit(req),
            }),
          ],
        );
      }
    }

    this.applyGrammar();
    this.applyGitGutter();
    this.applyPins();
    if (this.findOpen()) {
      this.runSearch(false);
    }
    this.refreshOverview();
    const restoredScroll = this.initialScrollTop();
    const targetLine = this.line();
    if (restoredScroll !== undefined) {
      this.restoreViewScroll(restoredScroll);
    } else if (targetLine !== undefined) {
      this.revealRange(targetLine, this.endLine());
    }
  }

  private restoreViewScroll(scrollTop: number): void {
    this.restoringScroll = true;
    const apply = () => {
      if (this.mainView) {
        this.mainView.scrollDOM.scrollTop = scrollTop;
      }
      if (this.leftView) {
        this.leftView.scrollDOM.scrollTop = scrollTop;
      }
      this.syncBandPositions();
      this.syncOverviewViewport();
    };
    requestAnimationFrame(() => {
      apply();
      requestAnimationFrame(() => {
        apply();
        this.restoringScroll = false;
      });
    });
  }

  private createView(
    parent: HTMLElement,
    docText: string,
    side: DiffSide,
    isFile: boolean,
    extra: Extension[],
  ): EditorView {
    const initialWrap = this.wrap() ?? (isFile || side === 'both');
    const view = new EditorView({
      parent,
      state: EditorState.create({
        doc: docText,
        extensions: [
          buildViewerExtensions({
            gutters: isFile,
            sticky: isFile,
            wrap: false,
          }),
          this.wrapCompartment.of(initialWrap ? EditorView.lineWrapping : []),
          flashExtension,
          this.languageCompartment.of([]),
          ...(isFile ? [pinTintField] : []),
          EditorView.updateListener.of((update) => {
            if (
              isFile &&
              (update.selectionSet || update.docChanged || update.geometryChanged)
            ) {
              this.reportSelection(update.view);
            }
            if (update.selectionSet || update.docChanged || update.geometryChanged) {
              this.syncOverviewCaret();
            }
            if (
              update.docChanged ||
              update.viewportChanged ||
              update.geometryChanged
            ) {
              this.refreshBands();
              this.refreshOverview();
            }
          }),
          ...(isFile
            ? [
                EditorView.domEventHandlers({
                  mousedown: (event, current) =>
                    this.startGutterDrag(event, current),
                }),
              ]
            : []),
          ...extra,
        ],
      }),
    });

    view.scrollDOM.addEventListener('scroll', this.onScroll, { passive: true });
    view.scrollDOM.addEventListener(
      'scroll',
      side === 'old' ? this.onLeftScroll : this.onRightScroll,
      { passive: true },
    );
    return view;
  }

  private surfaces(): MountedSurface[] {
    const list: MountedSurface[] = [];
    if (this.mainView) {
      list.push({ view: this.mainView, diffDoc: this.mainDiffDoc });
    }
    if (this.leftView) {
      list.push({ view: this.leftView, diffDoc: this.leftDiffDoc });
    }
    return list;
  }

  private destroyViews(): void {
    for (const view of [this.mainView, this.leftView]) {
      if (!view) continue;
      view.scrollDOM.removeEventListener('scroll', this.onScroll);
      view.scrollDOM.removeEventListener('scroll', this.onLeftScroll);
      view.scrollDOM.removeEventListener('scroll', this.onRightScroll);
      view.destroy();
    }
    this.mainView = undefined;
    this.leftView = undefined;
    this.mainDiffDoc = undefined;
    this.leftDiffDoc = undefined;
  }

  private resolveViewAtPointer(target: EventTarget | null): EditorView | undefined {
    const node = target as Node | null;
    if (!node) return this.mainView;
    if (this.leftView?.dom.contains(node)) return this.leftView;
    if (this.mainView?.dom.contains(node)) return this.mainView;
    return this.mainView;
  }

  private syncPairedScroll(from?: EditorView, to?: EditorView): void {
    if (!from || !to) return;
    if (Math.abs(to.scrollDOM.scrollTop - from.scrollDOM.scrollTop) < 1) return;
    to.scrollDOM.scrollTop = from.scrollDOM.scrollTop;
  }

  private syncBandPositions(): void {
    const track = this.bandTrackRef()?.nativeElement;
    if (!track) return;
    const actions = this.bandActions();
    if (actions.length === 0) return;

    const elements = new Map<string, HTMLElement>();
    for (const el of track.querySelectorAll<HTMLElement>('[data-pin-id]')) {
      const id = el.dataset['pinId'];
      if (id) elements.set(id, el);
    }

    for (const action of actions) {
      const el = elements.get(action.pin.id);
      if (!el) continue;
      const view =
        action.pane === 'left' && this.leftView ? this.leftView : this.mainView;
      if (!view) continue;
      const pos = computeStickyBandPosition(
        action.bandTop,
        action.bandBottom,
        view.scrollDOM.scrollTop,
        view.scrollDOM.clientHeight,
      );
      el.style.top = `${pos.top}px`;
      if (pos.visible) {
        el.removeAttribute('data-offscreen');
      } else {
        el.setAttribute('data-offscreen', '');
      }
    }
  }

  private reportSelection(view: EditorView): void {
    const sel = view.state.selection.main;
    const req = pinFromText(view.state.doc, sel.from, sel.to);
    const key = req
      ? `${req.startLine}:${req.endLine ?? ''}:${req.startColumn ?? ''}:${req.endColumn ?? ''}`
      : null;
    if (key === this.reportedSelectionKey) return;
    this.reportedSelectionKey = key;
    this.selectionChanged.emit(req);
  }

  private lineRangeAt(
    view: EditorView,
    clientY: number,
  ): { from: number; to: number } | null {
    const block = view.lineBlockAtHeight(clientY - view.documentTop);
    const line = view.state.doc.lineAt(block.from);
    const to =
      line.to === line.from ? Math.min(line.to + 1, view.state.doc.length) : line.to;
    return to > line.from ? { from: line.from, to } : null;
  }

  private startGutterDrag(event: MouseEvent, view: EditorView): boolean {
    const target = event.target as HTMLElement | null;
    if (!target || !target.closest('.cm-lineNumbers')) {
      return false;
    }
    const first = this.lineRangeAt(view, event.clientY);
    if (!first) return false;

    event.preventDefault();
    let from = first.from;
    let to = first.to;
    const apply = (clientY: number) => {
      const next = this.lineRangeAt(view, clientY);
      if (!next) return;
      from = Math.min(first.from, next.from);
      to = Math.max(first.to, next.to);
      view.dispatch({
        selection: EditorSelection.range(from, to),
        scrollIntoView: false,
      });
    };
    apply(event.clientY);

    this.gutterDragCleanup?.();

    const onMove = (pointer: PointerEvent) => apply(pointer.clientY);
    const cleanup = () => {
      document.removeEventListener('pointermove', onMove);
      document.removeEventListener('pointerup', onUp);
      document.removeEventListener('pointercancel', onCancel);
      if (this.gutterDragCleanup === cleanup) {
        this.gutterDragCleanup = undefined;
      }
    };
    const onUp = (pointer: PointerEvent) => {
      cleanup();
      apply(pointer.clientY);
      const req = pinFromText(view.state.doc, from, to, { lineOnly: true });
      if (req) {
        this.dismissed.set(true);
        this.pinRequested.emit(req);
        this.clearSelection();
      }
    };
    const onCancel = () => {
      cleanup();
    };
    this.gutterDragCleanup = cleanup;
    document.addEventListener('pointermove', onMove);
    document.addEventListener('pointerup', onUp);
    document.addEventListener('pointercancel', onCancel);
    return true;
  }

  private applyGitGutter(): void {
    const view = this.mainView;
    if (this.mode() !== 'file' || !view) {
      this.gitGutterMap = new Map();
      this.refreshOverview();
      return;
    }
    const raw = this.diff();
    const markers =
      raw && raw.trim().length > 0
        ? computeFileDiffGutter(parseUnifiedDiff(raw), view.state.doc.lines)
        : new Map<number, FileDiffGutterEntry>();
    this.gitGutterMap = markers;
    view.dispatch({
      effects: setGitGutterEffect.of(markers),
    });
    this.refreshOverview();
  }

  private applyPins(): void {
    const pins = this.pins();
    const nextIds = new Set(pins.map((pin) => pin.id));
    const removed = this.previousPins.filter((pin) => !nextIds.has(pin.id));
    this.previousPins = pins;
    if (
      this.activeJumpRange &&
      removed.some((pin) => this.matchesJumpRange(pin, this.activeJumpRange!)) &&
      !pins.some((pin) => this.matchesJumpRange(pin, this.activeJumpRange!))
    ) {
      this.clearJumpHighlight();
    }
    if (this.mode() === 'file') {
      const view = this.mainView;
      if (view) {
        const doc = view.state.doc;
        const ranges: Range<Decoration>[] = [];
        for (const pin of pins) {
          const first = Math.min(Math.max(1, pin.startLine), doc.lines);
          const last = Math.min(Math.max(first, pin.endLine ?? first), doc.lines);
          if (pin.startColumn !== undefined && pin.endColumn !== undefined) {
            const firstLine = doc.line(first);
            const lastLine = doc.line(last);
            const fromOffset =
              firstLine.from +
              Math.max(0, Math.min(pin.startColumn - 1, firstLine.length));
            const toOffset =
              lastLine.from +
              Math.max(0, Math.min(pin.endColumn, lastLine.length));
            if (fromOffset < toOffset) {
              ranges.push(pinMarkDeco.range(fromOffset, toOffset));
              continue;
            }
          }
          for (let lineNum = first; lineNum <= last; lineNum += 1) {
            ranges.push(pinLineDeco.range(doc.line(lineNum).from));
          }
        }
        view.dispatch({
          effects: setPinTintsEffect.of(Decoration.set(ranges, true)),
        });
      }
    } else {
      for (const surface of this.surfaces()) {
        repinDiffView(surface.view, pins);
      }
    }
    this.refreshBands();
    this.refreshOverview();
  }

  private refreshOverview(): void {
    const view = this.mainView;
    if (!view) {
      this.overviewSegments.set([]);
      this.overviewScrollable.set(false);
      this.overviewCaretPct.set(null);
      return;
    }

    const scroller = view.scrollDOM;
    const scrollHeight = Math.max(scroller.scrollHeight, scroller.clientHeight, 1);
    const docBottom =
      view.state.doc.length > 0
        ? view.lineBlockAt(view.state.doc.length).bottom
        : view.defaultLineHeight;
    const docRatio = Math.max(0.05, Math.min(1, docBottom / scrollHeight));
    this.overviewDocRatio = docRatio;

    const searchMatches = this.findOpen() ? this.findMatches() : [];
    const searchLines =
      searchMatches.length > 0 ? searchMatches.map((m) => m.line) : undefined;
    const activeSearch =
      this.findActiveIndex() >= 0
        ? searchMatches[this.findActiveIndex()]
        : undefined;
    const currentSearchLine = activeSearch?.line ?? null;

    const segments =
      this.mode() === 'file'
        ? buildFileOverviewSegments(
            this.gitGutterMap,
            this.pins(),
            this.activeJumpRange,
            view.state.doc.lines,
            docRatio,
            searchLines,
            currentSearchLine,
          )
        : this.mainDiffDoc
          ? buildDiffOverviewSegments(
              this.mainDiffDoc,
              this.leftDiffDoc,
              this.pins(),
              this.activeJumpRange,
              docRatio,
              searchLines,
              currentSearchLine,
            )
          : [];

    this.overviewSegments.set(segments);
    this.syncOverviewViewport();
    this.syncOverviewCaret();
  }

  private syncOverviewViewport(): void {
    const view = this.mainView;
    if (!view) return;
    const scroller = view.scrollDOM;
    const vp = computeOverviewViewport(
      scroller.scrollTop,
      scroller.scrollHeight,
      scroller.clientHeight,
    );
    if (this.overviewScrollable() !== vp.scrollable) {
      this.overviewScrollable.set(vp.scrollable);
    }
    const maxScroll = Math.max(1, scroller.scrollHeight - scroller.clientHeight);
    const pct = Math.round((scroller.scrollTop / maxScroll) * 100);
    if (this.overviewScrollPercent() !== pct) {
      this.overviewScrollPercent.set(pct);
    }
    const thumb = this.overviewThumbRef()?.nativeElement;
    if (thumb) {
      thumb.style.top = `${vp.topPct}%`;
      thumb.style.height = `${vp.heightPct}%`;
    }
  }

  private syncOverviewCaret(): void {
    const view = this.mainView;
    if (!view || view.state.doc.lines === 0) {
      this.overviewCaretPct.set(null);
      return;
    }
    const head = view.state.selection.main.head;
    const lineNum = view.state.doc.lineAt(head).number;
    const pct = Math.max(
      0,
      Math.min(
        99.5,
        ((lineNum - 1) / Math.max(1, view.state.doc.lines)) *
          this.overviewDocRatio *
          100,
      ),
    );
    this.overviewCaretPct.set(pct);
  }

  private refreshBands(): void {
    const surfaces = this.surfaces();
    if (surfaces.length === 0) {
      this.bandActions.set([]);
      return;
    }
    const actions: BandAction[] = [];
    for (const pin of this.pins()) {
      let best:
        | {
            surface: MountedSurface;
            startLine: number;
            endLine: number;
            rank: number;
          }
        | undefined;
      for (const surface of surfaces) {
        const candidates = surface.diffDoc
          ? bandCandidates(surface.diffDoc, pin)
          : [
              {
                startLine: pin.startLine,
                endLine: pin.endLine ?? pin.startLine,
                rank: 0,
              },
            ];
        for (const candidate of candidates) {
          if (!best || candidate.rank < best.rank) {
            best = { surface, ...candidate };
          }
        }
      }
      if (!best) continue;
      const view = best.surface.view;
      const doc = view.state.doc;
      const startNum = Math.min(Math.max(1, best.startLine), doc.lines);
      const endNum = Math.min(Math.max(startNum, best.endLine), doc.lines);
      const bandTop = view.lineBlockAt(doc.line(startNum).from).top;
      const bandBottom = view.lineBlockAt(doc.line(endNum).from).bottom;
      const pos = computeStickyBandPosition(
        bandTop,
        bandBottom,
        view.scrollDOM.scrollTop,
        view.scrollDOM.clientHeight,
      );
      actions.push({
        pin,
        bandTop,
        bandBottom,
        top: pos.top,
        visible: pos.visible,
        pane: view === this.leftView ? 'left' : 'right',
      });
    }
    this.bandActions.set(actions);
    this.syncBandPositions();
  }

  private replaceFileText(text: string): void {
    const view = this.mainView;
    if (this.mode() !== 'file' || !view || view.state.doc.toString() === text) {
      return;
    }
    view.dispatch({
      changes: { from: 0, to: view.state.doc.length, insert: text },
    });
    this.applyGitGutter();
    if (this.findOpen()) {
      this.runSearch(false);
    }
    const restoredScroll = this.initialScrollTop();
    const targetLine = this.line();
    if (restoredScroll !== undefined) {
      this.restoreViewScroll(restoredScroll);
    } else if (targetLine !== undefined) {
      this.revealRange(targetLine, this.endLine());
    }
  }

  private async applyLanguage(path: string): Promise<void> {
    if (this.loadedPath === path) return;
    this.loadedPath = path;
    this.grammar = null;
    const grammar = await loadLanguage(path);
    if (this.loadedPath !== path) return;
    this.grammar = grammar;
    this.applyGrammar();
  }

  private applyGrammar(): void {
    for (const surface of this.surfaces()) {
      surface.view.dispatch({
        effects: this.languageCompartment.reconfigure(this.grammar ?? []),
      });
    }
  }

  private applyWrap(wrap: boolean): void {
    for (const surface of this.surfaces()) {
      surface.view.dispatch({
        effects: this.wrapCompartment.reconfigure(
          wrap ? EditorView.lineWrapping : [],
        ),
      });
    }
  }

  private matchesJumpRange(
    pin: CodeRangePin,
    range: { startLine: number; endLine: number },
  ): boolean {
    return (
      pin.startLine === range.startLine &&
      (pin.endLine ?? pin.startLine) === range.endLine
    );
  }

  private revealRange(startLine: number, endLine?: number): void {
    this.activeJumpRange = {
      startLine,
      endLine: Math.max(startLine, endLine ?? startLine),
    };
    for (const surface of this.surfaces()) {
      const targetStart = surface.diffDoc
        ? revealDiffLine(surface.diffDoc, startLine)
        : startLine;
      if (targetStart !== undefined) {
        const targetEnd =
          endLine !== undefined
            ? surface.diffDoc
              ? revealDiffLine(surface.diffDoc, endLine) ?? targetStart
              : endLine
            : targetStart;
        this.highlightJump(surface.view, targetStart, targetEnd);
        return;
      }
    }
    if (this.mainView) {
      this.highlightJump(this.mainView, startLine, endLine);
    }
    this.refreshOverview();
  }

  private clearJumpHighlight(): void {
    this.activeJumpRange = null;
    if (this.flashTimer !== undefined) {
      clearTimeout(this.flashTimer);
      this.flashTimer = undefined;
    }
    this.mainView?.dispatch({ effects: setJumpHighlightEffect.of(null) });
    this.leftView?.dispatch({ effects: setJumpHighlightEffect.of(null) });
    this.refreshOverview();
  }

  private highlightJump(
    view: EditorView,
    startLine: number,
    endLine?: number,
  ): void {
    const settled = revealAndHighlightRange(view, startLine, endLine);
    if (this.flashTimer !== undefined) {
      clearTimeout(this.flashTimer);
    }
    // After the brief entry pulse, keep the referenced line range visibly
    // highlighted until the reader jumps somewhere else.
    this.flashTimer = setTimeout(() => {
      view.dispatch({
        effects: setJumpHighlightEffect.of({ ...settled, pulse: false }),
      });
    }, FLASH_MS);
  }
}
