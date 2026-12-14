import {
  ChangeDetectionStrategy,
  Component,
  type ElementRef,
  HostListener,
  computed,
  effect,
  inject,
  input,
  output,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import { FormsModule } from '@angular/forms';
import { DomSanitizer, type SafeHtml } from '@angular/platform-browser';
import type {
  EngineCapabilitiesDto,
  EngineInfo,
  PromptAttachment,
  SessionUsage,
} from '@morse/protocol';
import { highlightComposerMarkdown } from '../../utils/composer-markdown';
import { ContextUsage } from '../context-usage/context-usage';
import {
  UiDropdown,
  type DropdownOption,
} from '../ui-dropdown/ui-dropdown';

export interface ModelOption {
  id: string;
  label: string;
  provider?: string;
  description?: string;
  contextWindow?: number;
  outputLimit?: number;
  capabilities?: string[];
}

export interface ComposerSubmitEvent {
  text: string;
  attachments: PromptAttachment[];
}

const MIN_EDITOR_HEIGHT = 48;
const MAX_AUTO_HEIGHT = 220;
const MAX_TEXT_FILE_BYTES = 256 * 1024;
const MAX_IMAGE_FILE_BYTES = 10 * 1024 * 1024;
const MAX_MEDIA_FILE_BYTES = 25 * 1024 * 1024;

@Component({
  selector: 'app-chat-composer',
  standalone: true,
  imports: [FormsModule, UiDropdown, ContextUsage],
  templateUrl: './chat-composer.html',
  styleUrl: './chat-composer.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: {
    '[class.folded]': 'folded()',
    '[class.maximized]': 'maximized()',
  },
})
export class ChatComposer {
  private readonly sanitizer = inject(DomSanitizer);

  private readonly textareaRef =
    viewChild<ElementRef<HTMLTextAreaElement>>('promptEl');
  private readonly mirrorRef =
    viewChild<ElementRef<HTMLDivElement>>('mirrorEl');
  private readonly fileInputRef =
    viewChild<ElementRef<HTMLInputElement>>('fileInput');

  readonly engines = input<EngineInfo[]>([]);
  readonly selectedEngineId = input<string | null>(null);
  readonly loadingEngines = input<boolean>(false);
  readonly loadingModels = input<boolean>(false);
  readonly isFreshSession = input<boolean>(true);

  readonly models = input<ModelOption[]>([
    { id: 'default', label: 'Default model' },
  ]);
  readonly selectedModel = input<string>('default');

  readonly modes = input<ModelOption[]>([]);
  readonly selectedMode = input<string | undefined>(undefined);

  readonly thinkingLevels = input<ModelOption[]>([]);
  readonly selectedThinking = input<string | undefined>(undefined);

  readonly engineLabel = input<string | undefined>(undefined);
  readonly engineCapabilities = input<EngineCapabilitiesDto | undefined>(
    undefined,
  );
  readonly workspaceLabel = input<string | undefined>(undefined);
  readonly sessionId = input<string | undefined>(undefined);
  readonly sessionTitle = input<string | undefined>(undefined);
  readonly usage = input<SessionUsage | undefined>(undefined);
  readonly workingStartedAt = input<number | undefined>(undefined);
  readonly outputChars = input<number>(0);
  readonly baselineChars = input<number>(0);
  readonly disabled = input<boolean>(false);
  readonly streaming = input<boolean>(false);

  private readonly tick = signal(0);
  protected readonly tokensPerSecond = signal<number | undefined>(undefined);
  private readonly throughputSamples: Array<{ at: number; chars: number }> = [];

  protected readonly streamedTokens = computed(() =>
    Math.round(Math.max(0, this.outputChars() - this.baselineChars()) / 4),
  );

  protected readonly workingElapsedLabel = computed(() => {
    this.tick();
    const start = this.workingStartedAt();
    if (start === undefined) return '0.0s';
    const ms = Math.max(0, Date.now() - start);
    if (ms < 1000) return `${(ms / 1000).toFixed(1)}s`;
    const seconds = ms / 1000;
    if (seconds < 60) {
      return `${seconds < 10 ? seconds.toFixed(1) : Math.round(seconds)}s`;
    }
    const minutes = Math.floor(seconds / 60);
    return `${minutes}m ${Math.round(seconds % 60)}s`;
  });

  readonly engineChange = output<string>();
  readonly modeChange = output<string>();
  readonly modelChange = output<string>();
  readonly thinkingChange = output<string>();
  readonly submitPrompt = output<ComposerSubmitEvent>();
  readonly abortTurn = output<void>();
  readonly previewImage = output<{ src: string; name: string }>();

  protected readonly draft = signal('');
  protected readonly attachments = signal<PromptAttachment[]>([]);
  protected readonly folded = signal(false);
  protected readonly maximized = signal(false);
  protected readonly composing = signal(false);
  protected readonly draggingOver = signal(false);
  protected readonly resizing = signal(false);
  protected readonly manualHeight = signal<number | null>(null);
  protected readonly autoHeight = signal<number>(MIN_EDITOR_HEIGHT);

  private resizeStartY = 0;
  private resizeStartHeight = MIN_EDITOR_HEIGHT;

  protected readonly highlightedHtml = computed<SafeHtml>(() => {
    const html = highlightComposerMarkdown(this.draft());
    return this.sanitizer.bypassSecurityTrustHtml(html);
  });

  protected readonly editorHeightPx = computed<number | null>(() => {
    if (this.maximized()) return null;
    return this.manualHeight() ?? this.autoHeight();
  });

  protected readonly attachmentWarnings = computed<string[]>(() => {
    const atts = this.attachments();
    if (atts.length === 0) return [];
    const model = this.selectedModelOption();
    const modelCaps = model?.capabilities;
    const promptMedia = this.engineCapabilities()?.promptMedia;
    const engineName = this.engineLabel() || 'Current';
    const warnings = new Set<string>();

    for (const att of atts) {
      const kind = mediaKindOf(att);
      if (!kind) continue;
      const modelKnown = Array.isArray(modelCaps) && modelCaps.length > 0;
      const modelSupports = !modelKnown || modelCaps.includes(kind);
      if (!modelSupports) {
        warnings.add(
          `Selected model (${model?.label ?? 'current'}) does not support ${kind} input.`,
        );
      }
      if (promptMedia && promptMedia[kind] === false) {
        warnings.add(
          modelSupports && modelKnown
            ? `${engineName} ACP agent does not support ${kind} input (even though the selected model supports it).`
            : `${engineName} ACP agent does not support ${kind} input.`,
        );
      }
    }
    return [...warnings];
  });

  protected readonly canSend = computed(
    () =>
      !this.disabled() &&
      !this.loadingEngines() &&
      !this.loadingModels() &&
      !this.streaming() &&
      this.attachmentWarnings().length === 0 &&
      (this.draft().trim().length > 0 || this.attachments().length > 0),
  );

  protected readonly selectedModelOption = computed(() => {
    const id = this.selectedModel();
    return this.models().find((m) => m.id === id);
  });

  protected readonly selectedModelProvider = computed(() => {
    const opt = this.selectedModelOption();
    if (opt?.provider) return opt.provider;
    const id = this.selectedModel();
    const slash = id.indexOf('/');
    return slash > 0 ? id.slice(0, slash) : undefined;
  });

  protected readonly selectedModelLabel = computed(
    () => this.selectedModelOption()?.label ?? this.selectedModel(),
  );

  protected readonly selectedModelContextWindow = computed(
    () => this.selectedModelOption()?.contextWindow,
  );

  protected readonly selectedModelOutputLimit = computed(
    () => this.selectedModelOption()?.outputLimit,
  );

  constructor() {
    effect((onCleanup) => {
      const isStreaming = this.streaming();
      const sessionId = this.sessionId();
      void sessionId;
      if (!isStreaming) {
        this.tokensPerSecond.set(undefined);
        this.throughputSamples.length = 0;
        return;
      }
      this.tokensPerSecond.set(undefined);
      this.throughputSamples.length = 0;
      const handle = setInterval(() => {
        this.tick.update((v) => v + 1);
        this.sampleThroughput();
      }, 250);
      onCleanup(() => {
        clearInterval(handle);
      });
    });
  }

  private sampleThroughput(): void {
    const now = Date.now();
    const chars = untracked(() => this.outputChars());
    this.throughputSamples.push({ at: now, chars });
    while (this.throughputSamples.length > 0) {
      const oldest = this.throughputSamples[0];
      if (!oldest || now - oldest.at <= 2000) {
        break;
      }
      this.throughputSamples.shift();
    }
    const first = this.throughputSamples[0];
    if (!first) return;
    const elapsed = now - first.at;
    if (elapsed < 500) return;
    const tokens = (chars - first.chars) / 4;
    this.tokensPerSecond.set(
      Math.max(0, Math.round((tokens / elapsed) * 10_000) / 10),
    );
  }

  protected readonly speedSummary = computed<string | null>(() => {
    const u = this.usage();
    if (!u) return null;
    const rate = u.speed?.lastTokensPerSecond ?? u.speed?.avgTokensPerSecond;
    const parts: string[] = [];
    if (u.outputTokens && u.outputTokens > 0) {
      parts.push(`↓${Math.round(u.outputTokens)}`);
    }
    if (rate !== undefined && Number.isFinite(rate) && rate > 0) {
      const formatted = rate >= 100 ? `${Math.round(rate)}` : rate.toFixed(1);
      parts.push(`${formatted} t/s`);
    }
    return parts.length > 0 ? parts.join(' · ') : null;
  });

  protected readonly engineOptions = computed<DropdownOption[]>(() =>
    this.engines().map((e) => ({
      id: e.id,
      label: e.name,
      badge: e.available ? undefined : 'Unavailable',
      disabled: !e.available,
    })),
  );

  protected readonly modelOptions = computed<DropdownOption[]>(() =>
    this.models().map((m) => {
      const slash = !m.provider && m.id.includes('/') ? m.id.indexOf('/') : -1;
      const group =
        m.provider ?? (slash > 0 ? m.id.slice(0, slash) : undefined);
      const cleanLabel =
        group && m.label.startsWith(`${group}/`)
          ? m.label.slice(group.length + 1)
          : m.label;
      return {
        id: m.id,
        label: cleanLabel,
        group,
        description: m.description,
        tags: m.capabilities,
        meta: formatContextLimit(m.contextWindow),
      };
    }),
  );

  protected readonly modeOptions = computed<DropdownOption[]>(() =>
    this.modes().map((m) => ({
      id: m.id,
      label: m.label,
      description: m.description,
    })),
  );

  protected readonly thinkingOptions = computed<DropdownOption[]>(() =>
    this.thinkingLevels().map((t) => ({ id: t.id, label: t.label })),
  );

  protected onDraftInput(value: string): void {
    this.draft.set(value);
    this.recomputeAutoHeight();
    queueMicrotask(() => this.syncMirrorScroll());
  }

  protected onCompositionStart(): void {
    this.composing.set(true);
  }

  protected onCompositionEnd(): void {
    this.composing.set(false);
  }

  protected syncMirrorScroll(): void {
    const ta = this.textareaRef()?.nativeElement;
    const mirror = this.mirrorRef()?.nativeElement;
    if (!ta || !mirror) return;
    mirror.scrollTop = ta.scrollTop;
    mirror.scrollLeft = ta.scrollLeft;
  }

  protected onKeydown(event: KeyboardEvent): void {
    if (this.composing()) return;
    if (event.key === 'Escape' && this.maximized()) {
      event.preventDefault();
      this.maximized.set(false);
      return;
    }
    if (event.key === 'Enter' && !event.shiftKey && !this.maximized()) {
      event.preventDefault();
      this.send();
      return;
    }
    if (
      event.key === 'Enter' &&
      (event.ctrlKey || event.metaKey) &&
      this.maximized()
    ) {
      event.preventDefault();
      this.send();
    }
  }

  protected toggleFolded(): void {
    this.folded.update((v) => !v);
    if (this.folded()) {
      this.maximized.set(false);
    }
  }

  protected toggleMaximized(): void {
    this.maximized.update((v) => !v);
    if (this.maximized()) {
      this.folded.set(false);
      setTimeout(() => this.textareaRef()?.nativeElement.focus(), 0);
    }
  }

  protected openFileDialog(): void {
    this.fileInputRef()?.nativeElement.click();
  }

  protected onFilesSelected(event: Event): void {
    const input = event.target as HTMLInputElement | null;
    const files = input?.files;
    if (files && files.length > 0) {
      void this.addFiles(Array.from(files));
    }
    if (input) {
      input.value = '';
    }
  }

  protected onPaste(event: ClipboardEvent): void {
    const items = event.clipboardData?.items;
    if (!items) return;
    const files: File[] = [];
    for (const item of Array.from(items)) {
      if (item.kind === 'file') {
        const f = item.getAsFile();
        if (f) files.push(f);
      }
    }
    if (files.length > 0) {
      void this.addFiles(files);
    }
  }

  protected onDragOver(event: DragEvent): void {
    if (event.dataTransfer?.types.includes('Files')) {
      event.preventDefault();
      this.draggingOver.set(true);
    }
  }

  protected onDragLeave(event: DragEvent): void {
    const related = event.relatedTarget as Node | null;
    const current = event.currentTarget as HTMLElement | null;
    if (!current || !related || !current.contains(related)) {
      this.draggingOver.set(false);
    }
  }

  protected onDrop(event: DragEvent): void {
    event.preventDefault();
    this.draggingOver.set(false);
    const files = event.dataTransfer?.files;
    if (files && files.length > 0) {
      void this.addFiles(Array.from(files));
    }
  }

  protected removeAttachment(id: string): void {
    this.attachments.update((list) => list.filter((item) => item.id !== id));
  }

  protected onResizeStart(event: PointerEvent): void {
    if (this.maximized()) return;
    event.preventDefault();
    this.resizing.set(true);
    this.resizeStartY = event.clientY;
    const ta = this.textareaRef()?.nativeElement;
    this.resizeStartHeight =
      this.manualHeight() ??
      (ta ? Math.max(MIN_EDITOR_HEIGHT, ta.clientHeight) : this.autoHeight());
  }

  protected resetResize(): void {
    this.manualHeight.set(null);
    this.recomputeAutoHeight();
  }

  @HostListener('window:pointermove', ['$event'])
  protected onResizeMove(event: PointerEvent): void {
    if (!this.resizing()) return;
    const deltaY = this.resizeStartY - event.clientY;
    const maxHeight = Math.max(240, Math.round(window.innerHeight * 0.65));
    const next = Math.min(
      maxHeight,
      Math.max(MIN_EDITOR_HEIGHT, Math.round(this.resizeStartHeight + deltaY)),
    );
    this.manualHeight.set(next);
  }

  @HostListener('window:pointerup')
  protected onResizeEnd(): void {
    if (this.resizing()) {
      this.resizing.set(false);
    }
  }

  protected send(): void {
    if (!this.canSend()) return;
    const text = this.draft().trim();
    const files = this.attachments();
    this.draft.set('');
    this.attachments.set([]);
    this.autoHeight.set(MIN_EDITOR_HEIGHT);
    if (this.maximized()) {
      this.maximized.set(false);
    }
    this.submitPrompt.emit({ text, attachments: files });
  }

  protected isImage(att: PromptAttachment): boolean {
    return att.mimeType.startsWith('image/') && Boolean(att.dataUrl);
  }

  protected openImagePreview(att: PromptAttachment): void {
    if (!att.dataUrl || !att.mimeType.startsWith('image/')) return;
    this.previewImage.emit({ src: att.dataUrl, name: att.name });
  }

  protected attachmentIcon(att: PromptAttachment): string {
    if (att.mimeType.startsWith('audio/')) return '🎵';
    if (att.mimeType.startsWith('video/')) return '🎬';
    return '📎';
  }

  protected formatSize(bytes: number): string {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }

  private recomputeAutoHeight(): void {
    if (this.manualHeight() !== null || this.maximized()) return;
    const ta = this.textareaRef()?.nativeElement;
    if (!ta) return;
    ta.style.height = 'auto';
    const next = Math.min(
      MAX_AUTO_HEIGHT,
      Math.max(MIN_EDITOR_HEIGHT, ta.scrollHeight),
    );
    ta.style.height = `${next}px`;
    this.autoHeight.set(next);
  }

  private async addFiles(files: File[]): Promise<void> {
    const added: PromptAttachment[] = [];
    for (const file of files) {
      const mimeType = file.type || 'application/octet-stream';
      const att: PromptAttachment = {
        id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        name: file.name || 'attachment',
        mimeType,
        size: file.size,
      };
      if (mimeType.startsWith('image/') && file.size <= MAX_IMAGE_FILE_BYTES) {
        att.dataUrl = await readAsDataUrl(file);
      } else if (
        (mimeType.startsWith('audio/') || mimeType.startsWith('video/')) &&
        file.size <= MAX_MEDIA_FILE_BYTES
      ) {
        att.dataUrl = await readAsDataUrl(file);
      } else if (isLikelyTextFile(file) && file.size <= MAX_TEXT_FILE_BYTES) {
        att.textContent = await readAsText(file);
      }
      added.push(att);
    }
    if (added.length > 0) {
      this.attachments.update((prev) => [...prev, ...added]);
    }
  }
}

function mediaKindOf(
  att: PromptAttachment,
): 'image' | 'audio' | 'video' | undefined {
  if (att.mimeType.startsWith('image/')) return 'image';
  if (att.mimeType.startsWith('audio/')) return 'audio';
  if (att.mimeType.startsWith('video/')) return 'video';
  return undefined;
}

function isLikelyTextFile(file: File): boolean {
  if (file.type.startsWith('text/')) return true;
  if (
    file.type === 'application/json' ||
    file.type === 'application/xml' ||
    file.type === 'application/javascript'
  ) {
    return true;
  }
  return /\.(ts|tsx|js|jsx|mjs|cjs|json|md|txt|yaml|yml|toml|ini|env|sh|bash|py|go|rs|java|kt|dart|css|scss|html|xml|sql|csv|log|dockerfile)$/i.test(
    file.name,
  );
}

function readAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result ?? ''));
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });
}

function readAsText(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result ?? ''));
    reader.onerror = () => reject(reader.error);
    reader.readAsText(file);
  });
}

function formatContextLimit(tokens: number | undefined): string | undefined {
  if (!tokens || tokens <= 0) return undefined;
  if (tokens >= 1_000_000) {
    return `${(tokens / 1_000_000).toFixed(1)}M`;
  }
  if (tokens >= 1_000) {
    return `${Math.round(tokens / 1_000)}k`;
  }
  return String(tokens);
}
