import {
  ChangeDetectionStrategy,
  Component,
  type ComponentRef,
  type ElementRef,
  ViewContainerRef,
  computed,
  effect,
  inject,
  input,
  signal,
  untracked,
  viewChild,
  type OutputEmitterRef,
  type Type,
} from '@angular/core';
import type { DiffViewMode } from '@morse/protocol';
import { WorkspaceApiService } from '@core/api/workspace-api.service';
import { CodePinsService } from '@features/workspace/services/code-pins.service';
import {
  WorkspaceTabsService,
} from '@features/workspace/services/workspace-tabs.service';
import type { FileTabState } from '@features/workspace/models/workspace-tab.models';
import { addedFileDiff, parseUnifiedDiff } from '@features/workspace/utils/diff-parser';
import { formatBytes, isImagePath, isSvgPath } from '@shared/utils/file-tree';
import { isApple } from '@core/shortcuts/shortcuts.catalog';
import {
  noteFirstLineLabel,
  pinRangeLabel,
  planPinMerge,
  type CodeRangePin,
  type PinRangeRequest,
} from '@shared/domain/pin';
import {
  CODE_VIEWER_LOADER,
  type CodeViewerLoader,
} from '@features/workspace/components/code-viewer/code-viewer-loader';
import { ImagePreview } from '@features/workspace/components/image-preview/image-preview';

interface ViewerOutputs {
  readonly pinRequested: OutputEmitterRef<PinRangeRequest>;
  readonly noteEdited: OutputEmitterRef<{ id: string; note: string }>;
  readonly unpinned: OutputEmitterRef<{ id: string }>;
  readonly selectionChanged: OutputEmitterRef<PinRangeRequest | null>;
  readonly scrollTopChanged?: OutputEmitterRef<number>;
  readonly findOpenChange?: OutputEmitterRef<boolean>;
  clearSelection(): void;
  openFind?(seed?: string): void;
  closeFind?(focusEditor?: boolean): void;
  toggleFind?(): void;
  findNext?(): void;
  findPrevious?(): void;
}

interface ViewerInputs {
  readonly text: string;
  readonly path: string;
  readonly mode: DiffViewMode;
  readonly diff: string | undefined;
  readonly line: number | undefined;
  readonly endLine: number | undefined;
  readonly focusNonce: number;
  readonly initialScrollTop: number | undefined;
  readonly pins: readonly CodeRangePin[];
  readonly wrap: boolean;
}

type MountedViewer = ComponentRef<unknown> & {
  instance: ViewerOutputs;
  setInput<K extends keyof ViewerInputs>(name: K, value: ViewerInputs[K]): void;
};

/**
 * File-tab container chrome (path, git status badge, File/Unified/Split switch,
 * diff stats, Pin selection button, range jumper, language, size, reload) that
 * mounts `CodeViewer` lazily through `CODE_VIEWER_LOADER`.
 */
@Component({
  selector: 'app-file-preview',
  imports: [ImagePreview],
  templateUrl: './file-preview.html',
  styleUrl: './file-preview.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: {
    '(document:pointerdown)': 'onDocumentPointerDown($event)',
    '(document:keydown.escape)': 'onEscape()',
    '(window:keydown)': 'onWindowKeydown($event)',
  },
})
export class FilePreview {
  readonly tab = input.required<FileTabState>();

  private readonly workspaceApi = inject(WorkspaceApiService);
  private readonly workspaceTabs = inject(WorkspaceTabsService);
  private readonly codePins = inject(CodePinsService);
  private readonly loader = inject<CodeViewerLoader>(CODE_VIEWER_LOADER);

  private readonly viewerHost = viewChild('viewerHost', {
    read: ViewContainerRef,
  });
  private readonly pinsWrapRef = viewChild<ElementRef<HTMLElement>>('pinsWrap');

  protected readonly viewerClass = signal<Type<unknown> | null>(null);
  protected readonly viewerFailed = signal(false);
  protected readonly pendingPin = signal<PinRangeRequest | null>(null);
  protected readonly pinsMenuOpen = signal(false);
  protected readonly findOpen = signal(false);
  protected readonly svgViewMode = signal<'preview' | 'code'>('preview');
  protected readonly pinRangeLabel = pinRangeLabel;
  protected readonly findShortcutLabel = isApple() ? '⌘F' : 'Ctrl+F';
  protected readonly wordWrap = this.workspaceTabs.wordWrap;

  private viewerRef?: MountedViewer;
  private lastSvgTabId: string | undefined;
  private lastSvgFocusNonce = 0;

  protected readonly sizeLabel = computed(() => formatBytes(this.tab().size));
  protected readonly isImageFile = computed(
    () =>
      isImagePath(this.tab().path) ||
      Boolean(this.tab().mimeType?.startsWith('image/')),
  );
  protected readonly isSvgFile = computed(
    () =>
      isSvgPath(this.tab().path) || this.tab().mimeType === 'image/svg+xml',
  );
  protected readonly showImagePreview = computed(
    () =>
      this.mode() === 'file' &&
      this.isImageFile() &&
      (!this.isSvgFile() || this.svgViewMode() === 'preview'),
  );
  protected readonly imageSrc = computed(() => {
    const tab = this.tab();
    return this.workspaceApi.rawImageUrl(tab.cwd, tab.path, tab.reloadNonce);
  });
  protected readonly languageBadge = computed(() =>
    this.isSvgFile() && this.showImagePreview() ? 'svg' : this.tab().language,
  );
  protected readonly gitBadge = computed(() =>
    this.workspaceTabs.statusMapFor(this.tab().cwd).get(this.tab().path),
  );
  protected readonly diffable = computed(
    () => this.gitBadge() !== undefined || this.tab().commitHash !== undefined,
  );
  protected readonly mode = computed<DiffViewMode>(() => {
    const tab = this.tab();
    if (!this.diffable()) return 'file';
    if (tab.commitHash) {
      return tab.mode === 'split' ? 'split' : 'unified';
    }
    return tab.mode;
  });

  protected readonly diffText = computed(() => {
    if (!this.diffable()) return '';
    const tab = this.tab();
    if (tab.diff && tab.diff.trim().length > 0) {
      return tab.diff;
    }
    if (this.gitBadge() === 'U' && tab.content && !tab.binary) {
      return addedFileDiff(tab.content);
    }
    return tab.diff ?? '';
  });

  protected readonly parsedDiff = computed(() => parseUnifiedDiff(this.diffText()));
  protected readonly diffStats = computed(() => {
    const parsed = this.parsedDiff();
    return `+${parsed.additions} −${parsed.deletions}`;
  });

  protected readonly pins = computed(() =>
    this.codePins.pinsForFile(
      this.tab().sessionId,
      this.tab().cwd,
      this.tab().path,
    ),
  );
  protected readonly pendingMergePlan = computed(() => {
    const req = this.pendingPin();
    if (!req) return null;
    return planPinMerge(this.pins(), req, this.tab().content);
  });
  protected readonly pendingPinTooltip = computed(() => {
    const plan = this.pendingMergePlan();
    if (!plan) return '';
    if (plan.kind === 'covered') {
      return 'Selected range is already inside an existing pin';
    }
    if (plan.kind === 'merge') {
      const label = pinRangeLabel(plan.merged);
      const count = plan.colliding.length;
      const suffix = plan.note ? ' (existing notes preserved)' : '';
      return `Merge with ${count} overlapping ${count === 1 ? 'pin' : 'pins'} into ${label}${suffix}`;
    }
    return 'Highlight & attach selected lines to chat';
  });
  protected readonly hasSecondaryMeta = computed(
    () =>
      this.diffable() ||
      (this.isSvgFile() && this.mode() === 'file') ||
      this.pendingPin() !== null ||
      this.pins().length > 0,
  );
  protected readonly canSearch = computed(() => {
    if (!this.viewerClass() || this.showImagePreview()) return false;
    const tab = this.tab();
    if (this.mode() === 'file') {
      return !tab.loading && !tab.error && !tab.binary;
    }
    return (
      !(tab.diffLoading && this.diffText().length === 0) &&
      !tab.diffError &&
      !this.parsedDiff().binary &&
      this.parsedDiff().hunks.length > 0
    );
  });

  constructor() {
    void this.loadViewer();

    effect(() => {
      const tab = this.tab();
      if (!this.isSvgFile()) {
        this.lastSvgTabId = undefined;
        this.lastSvgFocusNonce = 0;
        return;
      }
      const tabChanged = tab.id !== this.lastSvgTabId;
      const focusChanged =
        tab.focusLine !== undefined && tab.focusNonce !== this.lastSvgFocusNonce;
      if (tabChanged) {
        this.lastSvgTabId = tab.id;
        this.lastSvgFocusNonce = tab.focusNonce;
        this.svgViewMode.set(tab.focusLine !== undefined ? 'code' : 'preview');
      } else if (focusChanged) {
        this.lastSvgFocusNonce = tab.focusNonce;
        this.svgViewMode.set('code');
      }
    });

    effect(() => {
      const host = this.viewerHost();
      const cls = this.viewerClass();
      if (!host || !cls) {
        if (this.viewerRef) {
          this.viewerRef.destroy();
          this.viewerRef = undefined;
        }
        this.findOpen.set(false);
        return;
      }
      if (!this.viewerRef) {
        const ref = host.createComponent(cls) as MountedViewer;
        ref.instance.pinRequested.subscribe((req) => {
          this.codePins.addPin(
            this.tab().sessionId,
            this.tab().cwd,
            this.tab().path,
            req,
            this.mode() === 'file'
              ? { sourceText: this.tab().content }
              : undefined,
          );
        });
        ref.instance.noteEdited.subscribe(({ id, note }) => {
          this.codePins.updateNote(id, note);
        });
        ref.instance.unpinned.subscribe(({ id }) => {
          this.codePins.removePin(id);
        });
        ref.instance.selectionChanged.subscribe((req) => {
          this.pendingPin.set(req);
        });
        ref.instance.scrollTopChanged?.subscribe((top) => {
          this.workspaceTabs.setScrollTop(this.tab().id, top);
        });
        ref.instance.findOpenChange?.subscribe((open) => {
          this.findOpen.set(open);
        });
        this.viewerRef = ref;
      }
      this.syncInputs();
    });

    effect(() => {
      this.tab();
      this.mode();
      this.diffText();
      this.pins();
      this.wordWrap();
      untracked(() => this.syncInputs());
    });

    effect(() => {
      const tab = this.tab();
      const badge = this.gitBadge();
      if (
        badge &&
        badge !== 'U' &&
        !tab.binary &&
        tab.diff === undefined &&
        !tab.diffLoading &&
        !tab.diffError
      ) {
        untracked(() => this.workspaceTabs.ensureDiff(tab.id));
      }
    });
  }

  protected async loadViewer(): Promise<void> {
    this.viewerFailed.set(false);
    try {
      const cls = await this.loader();
      this.viewerClass.set(cls);
    } catch {
      this.viewerFailed.set(true);
    }
  }

  protected setMode(mode: DiffViewMode): void {
    this.pendingPin.set(null);
    this.workspaceTabs.setMode(this.tab().id, mode);
  }

  protected setSvgViewMode(view: 'preview' | 'code'): void {
    if (view === 'preview') {
      this.pendingPin.set(null);
    }
    this.svgViewMode.set(view);
  }

  protected toggleFind(): void {
    if (!this.canSearch()) return;
    this.viewerRef?.instance.toggleFind?.();
  }

  protected openFind(): void {
    if (!this.canSearch()) return;
    this.viewerRef?.instance.openFind?.();
  }

  protected toggleWordWrap(): void {
    this.workspaceTabs.toggleWordWrap();
  }

  protected reload(): void {
    void this.workspaceTabs.reload(this.tab().id);
  }

  protected pinPending(): void {
    const req = this.pendingPin();
    const plan = this.pendingMergePlan();
    if (!req || !plan || plan.kind === 'covered') return;
    this.codePins.addPin(
      this.tab().sessionId,
      this.tab().cwd,
      this.tab().path,
      req,
      { sourceText: this.tab().content },
    );
    this.pendingPin.set(null);
    this.viewerRef?.instance.clearSelection();
  }

  protected togglePinsMenu(event: MouseEvent): void {
    event.stopPropagation();
    this.pinsMenuOpen.update((open) => !open);
  }

  protected closePinsMenu(): void {
    this.pinsMenuOpen.set(false);
  }

  protected jumpToPin(pin: CodeRangePin): void {
    this.pinsMenuOpen.set(false);
    this.workspaceTabs.jumpToLine(this.tab().id, pin.startLine, pin.endLine);
  }

  protected removePin(event: MouseEvent, pin: CodeRangePin): void {
    event.stopPropagation();
    this.codePins.removePin(pin.id);
    if (this.pins().length === 0) {
      this.pinsMenuOpen.set(false);
    }
  }

  protected clearFilePins(event: MouseEvent): void {
    event.stopPropagation();
    for (const pin of [...this.pins()]) {
      this.codePins.removePin(pin.id);
    }
    this.pinsMenuOpen.set(false);
  }

  protected pinPreviewLine(pin: CodeRangePin): string {
    if (pin.note && pin.note.trim().length > 0) {
      return noteFirstLineLabel(pin.note);
    }
    const first = (pin.text ?? '')
      .split('\n')
      .map((line) => line.trim())
      .find((line) => line.length > 0);
    return first ?? '';
  }

  protected onDocumentPointerDown(event: PointerEvent): void {
    if (!this.pinsMenuOpen()) return;
    const el = this.pinsWrapRef()?.nativeElement;
    const target = event.target;
    if (el && target instanceof Node && el.contains(target)) {
      return;
    }
    this.pinsMenuOpen.set(false);
  }

  protected onEscape(): void {
    if (this.pinsMenuOpen()) {
      this.pinsMenuOpen.set(false);
    }
  }

  protected onWindowKeydown(event: KeyboardEvent): void {
    if (event.defaultPrevented || !this.canSearch()) return;
    if (document.querySelector('[role="dialog"][aria-modal="true"]')) {
      return;
    }
    const mod = isApple() ? event.metaKey : event.ctrlKey;
    if (
      mod &&
      !event.shiftKey &&
      !event.altKey &&
      event.key.toLowerCase() === 'f'
    ) {
      event.preventDefault();
      this.openFind();
      return;
    }
    if (this.findOpen() && event.key === 'F3') {
      event.preventDefault();
      if (event.shiftKey) {
        this.viewerRef?.instance.findPrevious?.();
      } else {
        this.viewerRef?.instance.findNext?.();
      }
    }
  }

  private syncInputs(): void {
    const ref = this.viewerRef;
    if (!ref) return;
    const tab = this.tab();
    ref.setInput('text', tab.content);
    ref.setInput('path', tab.path);
    ref.setInput('mode', this.mode());
    ref.setInput('diff', this.diffText());
    ref.setInput('line', tab.focusLine);
    ref.setInput('endLine', tab.focusEndLine);
    ref.setInput('focusNonce', tab.focusNonce);
    ref.setInput(
      'initialScrollTop',
      this.workspaceTabs.getRestorableScrollTop(tab.id),
    );
    ref.setInput('pins', this.pins());
    ref.setInput('wrap', this.wordWrap());
  }
}
