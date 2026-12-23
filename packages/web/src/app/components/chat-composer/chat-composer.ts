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
  EditorSelectionPayload,
  EngineCapabilitiesDto,
  EngineInfo,
  EngineQuota,
  EngineTuiAction,
  PromptAttachment,
  QueuePauseReason,
  QueuedPromptItem,
  SessionUsage,
  SlashCommandOption,
} from '@morse/protocol';
import { ComposerStateService } from '../../services/composer-state.service';
import {
  fenceLanguageLabel,
  virtualPathForFence,
} from '../../utils/code-block-languages';
import {
  findCodeBlockAtOffset,
  parseComposerCodeBlocks,
  replaceComposerCodeBlock,
  type ComposerCodeBlock,
} from '../../utils/composer-code-blocks';
import { highlightComposerMarkdown } from '../../utils/composer-markdown';
import {
  fileBaseName,
  fileIconKind,
  type FileIconKind,
} from '../../utils/file-tree';
import { pinRangeLabel, type CodePin } from '../../utils/pin';
import { ContextUsage } from '../context-usage/context-usage';
import { FileIcon } from '../file-icon/file-icon';
import { NoteHoverDirective } from '../pin-annotation/note-hover.directive';
import {
  UiDropdown,
  type DropdownOption,
} from '../ui-dropdown/ui-dropdown';

export interface CodeBlockEditRequest {
  readonly block: ComposerCodeBlock;
  readonly totalBlocks: number;
}

interface CodeBlockLens {
  readonly block: ComposerCodeBlock;
  readonly blockTop: number;
  readonly blockBottom: number;
  readonly chipTop: number;
  readonly chipHeight: number;
  readonly visible: boolean;
  readonly langLabel: string;
  readonly iconKind: FileIconKind;
}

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

interface PaletteCommand extends SlashCommandOption {
  builtin?: boolean;
  tuiAction?: EngineTuiAction;
}

const BUILTIN_SLASH_COMMANDS: readonly PaletteCommand[] = [
  { name: 'new', description: 'Start a new session', builtin: true },
  {
    name: 'model',
    description: 'Select or switch model',
    inputHint: '[name]',
    builtin: true,
  },
  {
    name: 'thinking',
    description: 'Set thinking level',
    inputHint: '[level]',
    builtin: true,
  },
  {
    name: 'compact',
    description: 'Compact the current context (asks first)',
    inputHint: '[instructions]',
    builtin: true,
  },
  { name: 'keys', description: 'Keyboard shortcuts', builtin: true },
];

@Component({
  selector: 'app-chat-composer',
  standalone: true,
  imports: [FormsModule, UiDropdown, ContextUsage, NoteHoverDirective, FileIcon],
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
  private readonly composerState = inject(ComposerStateService);

  private readonly textareaRef =
    viewChild<ElementRef<HTMLTextAreaElement>>('promptEl');
  private readonly mirrorRef =
    viewChild<ElementRef<HTMLDivElement>>('mirrorEl');
  private readonly surfaceRef =
    viewChild<ElementRef<HTMLDivElement>>('editorSurfaceEl');
  private readonly fileInputRef =
    viewChild<ElementRef<HTMLInputElement>>('fileInput');
  private readonly modelDropdownRef = viewChild<UiDropdown>('modelDropdown');
  private readonly thinkingDropdownRef =
    viewChild<UiDropdown>('thinkingDropdown');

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
  readonly commands = input<SlashCommandOption[]>([]);
  readonly tuiActions = input<EngineTuiAction[]>([]);

  readonly engineLabel = input<string | undefined>(undefined);
  readonly engineCapabilities = input<EngineCapabilitiesDto | undefined>(
    undefined,
  );
  readonly workspaceLabel = input<string | undefined>(undefined);
  readonly scopeId = input<string | undefined>(undefined);
  readonly sessionId = input<string | undefined>(undefined);
  readonly sessionTitle = input<string | undefined>(undefined);
  readonly usage = input<SessionUsage | undefined>(undefined);
  readonly quota = input<EngineQuota | null>(null);
  readonly quotaLoading = input<boolean>(false);
  readonly quotaError = input<string | null>(null);
  readonly workingStartedAt = input<number | undefined>(undefined);
  readonly outputChars = input<number>(0);
  readonly baselineChars = input<number>(0);
  readonly disabled = input<boolean>(false);
  readonly streaming = input<boolean>(false);
  readonly queue = input<QueuedPromptItem[]>([]);
  readonly queuePaused = input<QueuePauseReason | null>(null);
  readonly liveSelection = input<EditorSelectionPayload | null>(null);
  readonly pinnedCodes = input<readonly CodePin[]>([]);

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
  readonly queuePrompt = output<ComposerSubmitEvent>();
  readonly queueRemove = output<string>();
  readonly queueReorder = output<{ itemId: string; targetId: string }>();
  readonly queueSendNow = output<string>();
  readonly queueContinue = output<void>();
  readonly queueContinueAnswer = output<void>();
  readonly abortTurn = output<void>();
  readonly previewImage = output<{ src: string; name: string }>();
  readonly newSessionRequest = output<void>();
  readonly compactRequest = output<string | undefined>();
  readonly keysRequest = output<void>();
  readonly dismissLiveSelection = output<void>();
  readonly removePin = output<string>();
  readonly openPinFile = output<CodePin>();
  readonly requestQuota = output<boolean>();
  readonly tuiActionRequest = output<EngineTuiAction>();
  readonly openCodeBlockEditor = output<CodeBlockEditRequest>();

  protected readonly draft = signal('');
  protected readonly attachments = signal<PromptAttachment[]>([]);
  private readonly activeScopeKey = computed(() =>
    this.composerState.scopeKey(this.scopeId()),
  );
  protected readonly codeBlocks = computed<readonly ComposerCodeBlock[]>(() =>
    parseComposerCodeBlocks(this.draft()),
  );
  protected readonly codeBlockLenses = signal<readonly CodeBlockLens[]>([]);
  protected readonly editorScrollTop = signal(0);
  protected readonly queueOpen = signal(true);
  protected readonly draggingQueueId = signal<string | null>(null);
  protected readonly dragOverQueueId = signal<string | null>(null);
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
      (this.draft().trim().length > 0 ||
        this.attachments().length > 0 ||
        this.pinnedCodes().length > 0),
  );

  protected readonly canQueue = computed(
    () =>
      !this.disabled() &&
      !this.loadingEngines() &&
      !this.loadingModels() &&
      this.streaming() &&
      this.attachmentWarnings().length === 0 &&
      (this.draft().trim().length > 0 ||
        this.attachments().length > 0 ||
        this.pinnedCodes().length > 0),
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
    effect(() => {
      const key = this.activeScopeKey();
      untracked(() => {
        const saved = this.composerState.getDraft(key);
        this.draft.set(saved.text);
        this.attachments.set(saved.attachments);
        this.slashDismissed.set(true);
        this.slashActiveIndex.set(0);
        this.composerNotice.set(null);
        queueMicrotask(() => {
          this.recomputeAutoHeight();
          this.syncMirrorScroll();
        });
      });
    });

    effect((onCleanup) => {
      const surface = this.surfaceRef()?.nativeElement;
      if (!surface || typeof ResizeObserver === 'undefined') return;
      const observer = new ResizeObserver(() => this.measureCodeBlockLenses());
      observer.observe(surface);
      onCleanup(() => observer.disconnect());
    });

    effect(() => {
      this.codeBlocks();
      this.maximized();
      this.folded();
      untracked(() => {
        this.measureCodeBlockLenses();
        queueMicrotask(() => this.measureCodeBlockLenses());
        if (typeof requestAnimationFrame === 'function') {
          requestAnimationFrame(() => this.measureCodeBlockLenses());
        }
      });
    });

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

  protected readonly slashDismissed = signal(false);
  protected readonly slashActiveIndex = signal(0);
  protected readonly composerNotice = signal<string | null>(null);

  protected readonly allCommands = computed<PaletteCommand[]>(() => {
    const merged = new Map<string, PaletteCommand>();
    for (const cmd of BUILTIN_SLASH_COMMANDS) {
      merged.set(cmd.name, cmd);
    }
    for (const action of this.tuiActions()) {
      const slash = action.slashCommand?.trim();
      if (!slash || merged.has(slash)) {
        continue;
      }
      merged.set(slash, {
        name: slash,
        description: action.description ?? action.label,
        tuiAction: action,
      });
    }
    for (const cmd of this.commands()) {
      if (!merged.has(cmd.name)) {
        merged.set(cmd.name, cmd);
      }
    }
    return [...merged.values()];
  });

  protected readonly slashQuery = computed<string | null>(() => {
    if (this.slashDismissed() || this.allCommands().length === 0) {
      return null;
    }
    const match = /^\/([^\s\n]*)$/.exec(this.draft());
    return match ? (match[1] ?? '') : null;
  });

  protected readonly filteredCommands = computed<PaletteCommand[]>(() => {
    const query = this.slashQuery();
    if (query === null) {
      return [];
    }
    const all = this.allCommands();
    if (!query) {
      return all;
    }
    const q = query.toLowerCase();
    const prefix: PaletteCommand[] = [];
    const nameMatch: PaletteCommand[] = [];
    const descMatch: PaletteCommand[] = [];
    for (const cmd of all) {
      const nameLower = cmd.name.toLowerCase();
      if (nameLower.startsWith(q)) {
        prefix.push(cmd);
      } else if (nameLower.includes(q)) {
        nameMatch.push(cmd);
      } else if (cmd.description?.toLowerCase().includes(q)) {
        descMatch.push(cmd);
      }
    }
    return [...prefix, ...nameMatch, ...descMatch];
  });

  protected readonly slashMenuOpen = computed(
    () => this.slashQuery() !== null && this.filteredCommands().length > 0,
  );

  protected onDraftInput(value: string): void {
    this.draft.set(value);
    this.persistDraftState();
    this.slashDismissed.set(false);
    this.slashActiveIndex.set(0);
    this.composerNotice.set(null);
    this.recomputeAutoHeight();
    queueMicrotask(() => this.syncMirrorScroll());
  }

  protected selectSlashCommand(cmd: PaletteCommand): void {
    if (cmd.tuiAction) {
      this.draft.set('');
      this.persistDraftState();
      this.slashDismissed.set(true);
      this.slashActiveIndex.set(0);
      this.autoHeight.set(MIN_EDITOR_HEIGHT);
      this.tuiActionRequest.emit(cmd.tuiAction);
      return;
    }
    if (cmd.builtin && !cmd.inputHint) {
      this.draft.set('');
      this.persistDraftState();
      this.slashDismissed.set(true);
      this.slashActiveIndex.set(0);
      this.autoHeight.set(MIN_EDITOR_HEIGHT);
      this.executeBuiltinCommand(cmd.name, undefined);
      return;
    }
    if (cmd.builtin && cmd.name === 'model') {
      this.draft.set('');
      this.persistDraftState();
      this.slashDismissed.set(true);
      this.slashActiveIndex.set(0);
      this.autoHeight.set(MIN_EDITOR_HEIGHT);
      this.executeBuiltinCommand('model', undefined);
      return;
    }
    this.draft.set(`/${cmd.name} `);
    this.persistDraftState();
    this.slashDismissed.set(true);
    this.slashActiveIndex.set(0);
    this.recomputeAutoHeight();
    queueMicrotask(() => {
      const ta = this.textareaRef()?.nativeElement;
      if (ta) {
        ta.focus();
        const len = ta.value.length;
        ta.setSelectionRange(len, len);
      }
      this.syncMirrorScroll();
    });
  }

  protected dismissNotice(): void {
    this.composerNotice.set(null);
  }

  private tryHandleBuiltinSubmit(rawText: string): boolean {
    const match = /^\/([\w-]+)(?:[ \t]+([\s\S]+))?$/.exec(rawText);
    if (!match) return false;
    const name = match[1] ?? '';
    const arg = match[2]?.trim() || undefined;
    const tuiMatch = this.tuiActions().find((a) => a.slashCommand === name);
    if (tuiMatch) {
      this.draft.set('');
      this.persistDraftState();
      this.slashDismissed.set(true);
      this.autoHeight.set(MIN_EDITOR_HEIGHT);
      this.tuiActionRequest.emit(tuiMatch);
      return true;
    }
    if (!BUILTIN_SLASH_COMMANDS.some((c) => c.name === name)) {
      return false;
    }
    this.draft.set('');
    this.persistDraftState();
    this.slashDismissed.set(true);
    this.autoHeight.set(MIN_EDITOR_HEIGHT);
    this.executeBuiltinCommand(name, arg);
    return true;
  }

  private executeBuiltinCommand(name: string, arg?: string): void {
    switch (name) {
      case 'new':
        this.newSessionRequest.emit();
        return;
      case 'keys':
        this.keysRequest.emit();
        return;
      case 'compact':
        this.compactRequest.emit(arg);
        return;
      case 'model': {
        if (!arg) {
          this.openModelPicker();
          return;
        }
        const q = arg.toLowerCase();
        const exact = this.models().find(
          (m) => m.id.toLowerCase() === q || m.label.toLowerCase() === q,
        );
        const partial =
          exact ??
          this.models().find(
            (m) =>
              m.id.toLowerCase().includes(q) ||
              m.label.toLowerCase().includes(q),
          );
        if (!partial) {
          this.composerNotice.set(`Model "${arg}" not found for this engine.`);
          return;
        }
        this.modelChange.emit(partial.id);
        this.composerNotice.set(`Switched model to ${partial.label}.`);
        return;
      }
      case 'thinking': {
        const levels = this.thinkingLevels();
        if (levels.length === 0) {
          this.composerNotice.set(
            'This model does not expose configurable thinking levels.',
          );
          return;
        }
        if (!arg) {
          this.openThinkingPicker();
          this.composerNotice.set(
            `Available thinking levels: ${levels.map((l) => l.label).join(', ')}. Use /thinking <level>.`,
          );
          return;
        }
        const q = arg.toLowerCase();
        const found = levels.find(
          (l) => l.id.toLowerCase() === q || l.label.toLowerCase() === q,
        );
        if (!found) {
          this.composerNotice.set(
            `"${arg}" is not valid. Available: ${levels.map((l) => l.label).join(', ')}.`,
          );
          return;
        }
        this.thinkingChange.emit(found.id);
        this.composerNotice.set(`Thinking level set to ${found.label}.`);
        return;
      }
    }
  }

  protected highlightMatch(
    text: string,
  ): Array<{ text: string; match: boolean }> {
    const q = this.slashQuery()?.toLowerCase() ?? '';
    if (!q) {
      return [{ text, match: false }];
    }
    const idx = text.toLowerCase().indexOf(q);
    if (idx === -1) {
      return [{ text, match: false }];
    }
    const parts: Array<{ text: string; match: boolean }> = [];
    if (idx > 0) {
      parts.push({ text: text.slice(0, idx), match: false });
    }
    parts.push({ text: text.slice(idx, idx + q.length), match: true });
    if (idx + q.length < text.length) {
      parts.push({ text: text.slice(idx + q.length), match: false });
    }
    return parts;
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
    if (this.editorScrollTop() !== ta.scrollTop) {
      this.editorScrollTop.set(ta.scrollTop);
    }
    this.updateLensPositions();
  }

  protected openCodeBlock(block: ComposerCodeBlock): void {
    this.openCodeBlockEditor.emit({
      block,
      totalBlocks: this.codeBlocks().length,
    });
  }

  applyCodeBlockEdit(
    block: ComposerCodeBlock,
    nextCode: string,
    nextLanguage?: string,
  ): void {
    const current = this.draft();
    const updated = replaceComposerCodeBlock(
      current,
      block,
      nextCode,
      nextLanguage,
    );
    const caretOffset =
      block.startOffset +
      (updated.length - current.length) +
      (block.endOffset - block.startOffset);
    this.draft.set(updated);
    this.persistDraftState();
    this.composerNotice.set(null);
    const settle = () => {
      const ta = this.textareaRef()?.nativeElement;
      if (ta && ta.value !== updated) {
        ta.value = updated;
      }
      this.recomputeAutoHeight();
      if (ta) {
        ta.focus();
        const pos = Math.max(0, Math.min(updated.length, caretOffset));
        ta.setSelectionRange(pos, pos);
      }
      this.syncMirrorScroll();
      this.measureCodeBlockLenses();
    };
    queueMicrotask(settle);
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(settle);
    }
  }

  focusInput(): void {
    queueMicrotask(() => {
      this.textareaRef()?.nativeElement.focus();
    });
  }

  private measureCodeBlockLenses(): void {
    const blocks = this.codeBlocks();
    if (blocks.length === 0 || this.folded()) {
      if (this.codeBlockLenses().length > 0) {
        this.codeBlockLenses.set([]);
      }
      return;
    }
    const mirror = this.mirrorRef()?.nativeElement;
    const ta = this.textareaRef()?.nativeElement;
    const scrollTop = ta?.scrollTop ?? this.editorScrollTop();
    const viewportHeight =
      ta?.clientHeight || this.editorHeightPx() || MIN_EDITOR_HEIGHT;

    const openNodes = new Map<number, HTMLElement>();
    const closeNodes = new Map<number, HTMLElement>();
    if (mirror) {
      for (const el of mirror.querySelectorAll<HTMLElement>(
        '[data-code-block-index]',
      )) {
        const idx = Number.parseInt(el.dataset['codeBlockIndex'] ?? '', 10);
        if (Number.isFinite(idx)) {
          openNodes.set(idx, el);
        }
      }
      for (const el of mirror.querySelectorAll<HTMLElement>(
        '[data-code-block-close]',
      )) {
        const idx = Number.parseInt(el.dataset['codeBlockClose'] ?? '', 10);
        if (Number.isFinite(idx)) {
          closeNodes.set(idx, el);
        }
      }
    }

    const fallbackLineHeight = 20;
    const lenses: CodeBlockLens[] = blocks.map((block) => {
      const openEl = openNodes.get(block.index);
      const closeEl = closeNodes.get(block.index);
      const measuredOpenH = openEl?.offsetHeight ?? 0;
      const measuredCloseH = closeEl?.offsetHeight ?? 0;
      const lineHeight =
        measuredOpenH > 0 ? measuredOpenH : fallbackLineHeight;
      const blockTop =
        openEl && measuredOpenH > 0
          ? Math.max(0, openEl.offsetTop - 2)
          : 4 + block.openLineIndex * fallbackLineHeight;
      const blockBottom =
        closeEl && measuredCloseH > 0
          ? closeEl.offsetTop + measuredCloseH + 2
          : 4 + (block.closeLineIndex + 1) * fallbackLineHeight;
      const chipHeight = Math.max(18, Math.min(22, lineHeight + 2));
      const { chipTop, visible } = computeStickyChipPosition(
        blockTop,
        blockBottom,
        chipHeight,
        scrollTop,
        viewportHeight,
      );
      return {
        block,
        blockTop,
        blockBottom,
        chipTop,
        chipHeight,
        visible,
        langLabel: fenceLanguageLabel(block.language),
        iconKind: fileIconKind(virtualPathForFence(block.language), false),
      };
    });
    this.codeBlockLenses.set(lenses);
  }

  private updateLensPositions(): void {
    const current = this.codeBlockLenses();
    if (current.length === 0) return;
    const ta = this.textareaRef()?.nativeElement;
    const scrollTop = ta?.scrollTop ?? this.editorScrollTop();
    const viewportHeight =
      ta?.clientHeight || this.editorHeightPx() || MIN_EDITOR_HEIGHT;
    let changed = false;
    const next = current.map((lens) => {
      const pos = computeStickyChipPosition(
        lens.blockTop,
        lens.blockBottom,
        lens.chipHeight,
        scrollTop,
        viewportHeight,
      );
      if (pos.chipTop === lens.chipTop && pos.visible === lens.visible) {
        return lens;
      }
      changed = true;
      return { ...lens, chipTop: pos.chipTop, visible: pos.visible };
    });
    if (changed) {
      this.codeBlockLenses.set(next);
    }
  }

  protected onKeydown(event: KeyboardEvent): void {
    if (this.composing()) return;
    if (
      (event.ctrlKey || event.metaKey) &&
      event.shiftKey &&
      event.key.toLowerCase() === 'e'
    ) {
      const blocks = this.codeBlocks();
      if (blocks.length > 0) {
        const ta = this.textareaRef()?.nativeElement;
        const caret = ta?.selectionStart ?? 0;
        const target = findCodeBlockAtOffset(blocks, caret) ?? blocks[0];
        if (target) {
          event.preventDefault();
          this.openCodeBlock(target);
          return;
        }
      }
    }
    if (this.slashMenuOpen()) {
      const items = this.filteredCommands();
      if (event.key === 'ArrowDown') {
        event.preventDefault();
        this.slashActiveIndex.update((i) => (i + 1) % items.length);
        return;
      }
      if (event.key === 'ArrowUp') {
        event.preventDefault();
        this.slashActiveIndex.update(
          (i) => (i - 1 + items.length) % items.length,
        );
        return;
      }
      if (event.key === 'Escape') {
        event.preventDefault();
        this.slashDismissed.set(true);
        return;
      }
      if (
        event.key === 'Tab' ||
        (event.key === 'Enter' && !event.shiftKey && !this.maximized())
      ) {
        const chosen = items[this.slashActiveIndex()] ?? items[0];
        if (chosen) {
          event.preventDefault();
          this.selectSlashCommand(chosen);
          return;
        }
      }
    }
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

  /** Keyboard/shortcut entry: open (or close, if open) the model chooser. */
  openModelPicker(): void {
    this.modelDropdownRef()?.openMenu();
  }

  /** Keyboard/shortcut entry: open (or close, if open) the thinking chooser. */
  openThinkingPicker(): void {
    this.thinkingDropdownRef()?.openMenu();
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
    this.persistDraftState();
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
    const isStreaming = this.streaming();
    if (isStreaming ? !this.canQueue() : !this.canSend()) return;
    const text = this.draft().trim();
    const live = this.liveSelection();
    const files = live
      ? [selectionToAttachment(live), ...this.attachments()]
      : this.attachments();
    if (files.length === 0 && this.tryHandleBuiltinSubmit(text)) {
      return;
    }
    this.draft.set('');
    this.attachments.set([]);
    this.composerState.clearDraft(this.activeScopeKey());
    if (live) {
      this.dismissLiveSelection.emit();
    }
    this.composerNotice.set(null);
    this.autoHeight.set(MIN_EDITOR_HEIGHT);
    if (this.maximized()) {
      this.maximized.set(false);
    }
    if (isStreaming) {
      this.queuePrompt.emit({ text, attachments: files });
    } else {
      this.submitPrompt.emit({ text, attachments: files });
    }
  }

  protected pinLiveSelection(): void {
    const live = this.liveSelection();
    if (!live) return;
    this.appendAttachment(selectionToAttachment(live));
    this.dismissLiveSelection.emit();
  }

  protected formatSelectionPath(selection: EditorSelectionPayload): string {
    const raw = selection.relativePath || selection.filePath;
    if (raw.length <= 28) return raw;
    const parts = raw.split(/[\\/]/);
    const tail = parts.at(-1) ?? raw;
    return tail.length <= 26 ? `…/${tail}` : `…${tail.slice(-24)}`;
  }

  protected formatSelectionSpan(selection: EditorSelectionPayload): string {
    return formatEditorSelectionSpan(selection);
  }

  protected formatPinName(pin: CodePin): string {
    return fileBaseName(pin.path);
  }

  protected formatPinSpan(pin: CodePin): string {
    return pinRangeLabel(pin);
  }

  protected toggleQueue(): void {
    this.queueOpen.update((v) => !v);
  }

  protected queuedModelLabel(item: QueuedPromptItem): string | undefined {
    if (!item.model) return undefined;
    return this.models().find((m) => m.id === item.model)?.label ?? item.model;
  }

  seedDraft(
    text: string,
    attachments?: PromptAttachment[],
    targetScopeId?: string,
  ): void {
    const nextAttachments = attachments ? [...attachments] : [];
    const key = this.composerState.scopeKey(targetScopeId ?? this.scopeId());
    this.composerState.setDraft(key, text, nextAttachments);
    this.draft.set(text);
    this.attachments.set(nextAttachments);
    this.slashDismissed.set(true);
    this.composerNotice.set(null);
    queueMicrotask(() => {
      this.recomputeAutoHeight();
      const ta = this.textareaRef()?.nativeElement;
      if (ta) {
        ta.focus();
        const end = ta.value.length;
        ta.setSelectionRange(end, end);
      }
    });
  }

  appendAttachment(attachment: PromptAttachment): void {
    this.attachments.update((prev) => [...prev, attachment]);
    this.persistDraftState();
    this.composerNotice.set(null);
    queueMicrotask(() => {
      this.recomputeAutoHeight();
      this.textareaRef()?.nativeElement.focus();
    });
  }

  protected editQueued(item: QueuedPromptItem): void {
    this.queueRemove.emit(item.id);
    this.draft.set(item.text);
    this.attachments.set(item.attachments ? [...item.attachments] : []);
    this.persistDraftState();
    this.slashDismissed.set(true);
    this.composerNotice.set(null);
    if (item.model && item.model !== this.selectedModel()) {
      this.modelChange.emit(item.model);
    }
    if (item.mode && item.mode !== this.selectedMode()) {
      this.modeChange.emit(item.mode);
    }
    if (item.thinkingLevel && item.thinkingLevel !== this.selectedThinking()) {
      this.thinkingChange.emit(item.thinkingLevel);
    }
    queueMicrotask(() => {
      this.recomputeAutoHeight();
      this.textareaRef()?.nativeElement.focus();
    });
  }

  protected onQueueDragStart(event: DragEvent, item: QueuedPromptItem): void {
    this.draggingQueueId.set(item.id);
    if (event.dataTransfer) {
      event.dataTransfer.effectAllowed = 'move';
      event.dataTransfer.setData('text/plain', item.id);
    }
  }

  protected onQueueDragOver(event: DragEvent, target: QueuedPromptItem): void {
    const sourceId = this.draggingQueueId();
    if (!sourceId || sourceId === target.id) return;
    event.preventDefault();
    if (event.dataTransfer) {
      event.dataTransfer.dropEffect = 'move';
    }
    this.dragOverQueueId.set(target.id);
  }

  protected onQueueDrop(event: DragEvent, target: QueuedPromptItem): void {
    event.preventDefault();
    const sourceId = this.draggingQueueId();
    this.draggingQueueId.set(null);
    this.dragOverQueueId.set(null);
    if (!sourceId || sourceId === target.id) return;
    this.queueReorder.emit({ itemId: sourceId, targetId: target.id });
  }

  protected onQueueDragEnd(): void {
    this.draggingQueueId.set(null);
    this.dragOverQueueId.set(null);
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
    const prevScrollTop = ta.scrollTop;
    ta.style.height = '0px';
    const measured = ta.scrollHeight;
    ta.style.height = '';
    const next = Math.min(
      MAX_AUTO_HEIGHT,
      Math.max(MIN_EDITOR_HEIGHT, measured),
    );
    this.autoHeight.set(next);
    ta.scrollTop = prevScrollTop;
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
      this.persistDraftState();
    }
  }

  private persistDraftState(): void {
    this.composerState.setDraft(
      this.activeScopeKey(),
      this.draft(),
      this.attachments(),
    );
  }
}

function computeStickyChipPosition(
  blockTop: number,
  blockBottom: number,
  chipHeight: number,
  scrollTop: number,
  viewportHeight: number,
): { chipTop: number; visible: boolean } {
  const minTop = blockTop - scrollTop;
  const maxTop = Math.max(minTop, blockBottom - scrollTop - chipHeight);
  const visible =
    blockBottom - scrollTop > 4 && minTop < viewportHeight - 4;
  const chipTop = Math.max(minTop, Math.min(maxTop, 4));
  return { chipTop, visible };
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

function formatEditorSelectionSpan(selection: EditorSelectionPayload): string {
  const sc = selection.startColumn;
  const ec = selection.endColumn;
  if (selection.startLine === selection.endLine) {
    if (sc !== undefined && ec !== undefined) {
      return `L${selection.startLine}:${sc}-${ec}`;
    }
    return `L${selection.startLine}`;
  }
  if (sc !== undefined && ec !== undefined) {
    return `L${selection.startLine}:${sc}-L${selection.endLine}:${ec}`;
  }
  return `L${selection.startLine}-L${selection.endLine}`;
}

function selectionToAttachment(
  selection: EditorSelectionPayload,
): PromptAttachment {
  const span = formatEditorSelectionSpan(selection);
  const name = `${selection.relativePath}:${span}`;
  return {
    id: `sel-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
    name,
    mimeType: 'text/plain',
    size: 0,
  };
}
