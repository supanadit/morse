import {
  ChangeDetectionStrategy,
  Component,
  ElementRef,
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
import { MorseApiService } from '../../services/morse-api.service';
import {
  fileBaseName,
  fileIconKind,
  type FileIconKind,
} from '../../utils/file-tree';
import {
  applyMentionSelection,
  buildMentionEntries,
  detectMentionTrigger,
  rankMentionCandidates,
  type MentionEntry,
  type MentionTrigger,
} from '../../utils/mention-picker';
import { isPathPin, pinRangeLabel, type CodePin } from '../../utils/pin';
import type { PopoverAnchor } from '../../utils/popover-placement';
import {
  formatWorkspaceMention,
  hasWorkspaceDragItem,
  readWorkspaceDragData,
  type WorkspaceDragItem,
} from '../../utils/workspace-drag';
import { ContextUsage } from '../context-usage/context-usage';
import { FileIcon } from '../file-icon/file-icon';
import { MarkdownEditor } from '../markdown-editor/markdown-editor';
import { MentionPicker } from '../mention-picker/mention-picker';
import { NoteHoverDirective } from '../pin-annotation/note-hover.directive';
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

export interface PinNoteEditRequest {
  readonly pin: CodePin;
  readonly anchor: PopoverAnchor;
}

const MIN_EDITOR_HEIGHT = 48;
const MAX_AUTO_HEIGHT = 220;
const COMPACT_MIN_EDITOR_HEIGHT = 36;
const COMPACT_MAX_AUTO_HEIGHT = 120;
const COMPACT_CONTAINER_WIDTH = 560;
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
  {
    name: 'switch',
    description: 'Switch engine mid-session with compact handoff',
    inputHint: '[engine]',
    builtin: true,
  },
  { name: 'keys', description: 'Keyboard shortcuts', builtin: true },
];

@Component({
  selector: 'app-chat-composer',
  standalone: true,
  imports: [
    FormsModule,
    UiDropdown,
    ContextUsage,
    FileIcon,
    NoteHoverDirective,
    MarkdownEditor,
    MentionPicker,
  ],
  templateUrl: './chat-composer.html',
  styleUrl: './chat-composer.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: {
    '[class.folded]': 'folded()',
    '[class.maximized]': 'maximized()',
    '[class.sheet-open]': 'controlsSheetOpen()',
  },
})
export class ChatComposer {
  private readonly api = inject(MorseApiService);
  private readonly composerState = inject(ComposerStateService);
  private readonly hostRef = inject(ElementRef<HTMLElement>);

  private readonly editorRef = viewChild(MarkdownEditor);
  private readonly fileInputRef =
    viewChild<ElementRef<HTMLInputElement>>('fileInput');
  private readonly engineDropdownRef = viewChild<UiDropdown>('engineDropdown');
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
  readonly workspaceCwd = input<string | undefined>(undefined);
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
  readonly editPinNote = output<PinNoteEditRequest>();
  readonly workspaceItemDropped = output<WorkspaceDragItem>();
  readonly requestQuota = output<boolean>();
  readonly tuiActionRequest = output<EngineTuiAction>();
  readonly switchEngineRequest = output<string | undefined>();

  protected readonly draft = signal('');
  protected readonly attachments = signal<PromptAttachment[]>([]);
  private readonly activeScopeKey = computed(() =>
    this.composerState.scopeKey(this.scopeId()),
  );
  protected readonly queueOpen = signal(true);
  protected readonly draggingQueueId = signal<string | null>(null);
  protected readonly dragOverQueueId = signal<string | null>(null);
  protected readonly folded = signal(false);
  protected readonly maximized = signal(false);
  protected readonly controlsSheetOpen = signal(false);
  protected readonly sheetModelFilter = signal('');
  protected readonly sheetHeight = signal<number | null>(null);
  protected readonly sheetTranslateY = signal(0);
  protected readonly sheetDragging = signal(false);
  protected readonly composing = signal(false);
  protected readonly draggingOver = signal(false);
  protected readonly dragMode = signal<'none' | 'files' | 'pin' | 'mention'>(
    'none',
  );
  protected readonly resizing = signal(false);
  protected readonly manualHeight = signal<number | null>(null);
  protected readonly isCompact = signal(
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia('(max-width: 680px)').matches
      : false,
  );
  protected readonly minEditorHeight = computed(() =>
    this.isCompact() ? COMPACT_MIN_EDITOR_HEIGHT : MIN_EDITOR_HEIGHT,
  );
  protected readonly maxAutoHeight = computed(() =>
    this.isCompact() ? COMPACT_MAX_AUTO_HEIGHT : MAX_AUTO_HEIGHT,
  );
  protected readonly composerPlaceholder = computed(() => {
    if (this.maximized()) {
      return 'Write your prompt in Markdown... (Ctrl+Enter to send, Esc to restore)';
    }
    if (this.isCompact()) {
      return 'Ask Morse…';
    }
    return 'Ask Morse... (Enter to send, Shift+Enter for a new line)';
  });

  private resizeStartY = 0;
  private resizeStartHeight = MIN_EDITOR_HEIGHT;
  private sheetDragPointerId: number | null = null;
  private sheetDragStartY = 0;
  private sheetDragStartHeight = 0;
  private sheetDragLastY = 0;
  private sheetDragLastTime = 0;
  private sheetDragVelocityY = 0;

  protected readonly editorHeightPx = computed<number | null>(() => {
    if (this.maximized()) return null;
    return this.manualHeight();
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
    effect((onCleanup) => {
      const hostEl = this.hostRef.nativeElement;
      if (typeof ResizeObserver === 'undefined') return;
      const syncCompact = () => {
        const width = hostEl.getBoundingClientRect().width;
        if (width > 0) {
          this.isCompact.set(width <= COMPACT_CONTAINER_WIDTH);
        }
      };
      syncCompact();
      const observer = new ResizeObserver(() => syncCompact());
      observer.observe(hostEl);
      onCleanup(() => observer.disconnect());
    });

    effect(() => {
      const key = this.activeScopeKey();
      untracked(() => {
        const saved = this.composerState.getDraft(key);
        this.draft.set(saved.text);
        this.caretOffset.set(saved.text.length);
        this.attachments.set(saved.attachments);
        this.slashDismissed.set(true);
        this.slashActiveIndex.set(0);
        this.mentionDismissed.set(true);
        this.mentionActiveIndex.set(0);
        this.composerNotice.set(null);
        queueMicrotask(() => this.editorRef()?.syncLayout());
      });
    });

    effect(() => {
      const cwd = this.workspaceCwd();
      const open = this.mentionMenuOpen();
      untracked(() => {
        if (!cwd) {
          this.mentionLoadedCwd = '';
          this.mentionEntries.set([]);
          this.mentionTruncated.set(false);
          return;
        }
        if (cwd !== this.mentionLoadedCwd) {
          this.mentionEntries.set([]);
          this.mentionTruncated.set(false);
          if (open) {
            void this.loadMentionIndex(cwd, false);
          }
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

  /** Engines for the mobile sheet: available first, unavailable last. */
  protected readonly sheetEngineOptions = computed<DropdownOption[]>(() => {
    const list = this.engineOptions();
    return [
      ...list.filter((e) => !e.disabled),
      ...list.filter((e) => e.disabled),
    ];
  });

  protected readonly selectedEngineLabel = computed(() => {
    const id = this.selectedEngineId();
    if (!id) return this.engineLabel() ?? null;
    return (
      this.engines().find((e) => e.id === id)?.name ??
      this.engineLabel() ??
      null
    );
  });

  protected readonly compactModelLabel = computed(() => {
    if (this.loadingEngines()) return 'Finding engines...';
    if (this.loadingModels()) return 'Loading models...';
    const current = this.selectedModel();
    return (
      this.modelOptions().find((m) => m.id === current)?.label ??
      (current || 'Model')
    );
  });

  protected readonly compactThinkingLabel = computed(() => {
    const current = this.selectedThinking();
    if (!current || this.thinkingOptions().length === 0) return null;
    return (
      this.thinkingOptions().find((t) => t.id === current)?.label ?? current
    );
  });

  protected readonly filteredSheetModels = computed<DropdownOption[]>(() => {
    const q = this.sheetModelFilter().trim().toLowerCase();
    const list = this.modelOptions();
    if (!q) return list;
    return list.filter(
      (o) =>
        o.label.toLowerCase().includes(q) ||
        o.id.toLowerCase().includes(q) ||
        (o.group?.toLowerCase().includes(q) ?? false),
    );
  });

  protected readonly groupedSheetModels = computed(() => {
    const items = this.filteredSheetModels();
    const hasGroups = items.some((o) => Boolean(o.group));
    if (!hasGroups) {
      return items.length > 0 ? [{ label: null as string | null, items }] : [];
    }
    const order: string[] = [];
    const buckets = new Map<string, DropdownOption[]>();
    for (const item of items) {
      const key = item.group ?? '';
      let bucket = buckets.get(key);
      if (!bucket) {
        bucket = [];
        buckets.set(key, bucket);
        order.push(key);
      }
      bucket.push(item);
    }
    return order.map((key) => ({
      label: (key || null) as string | null,
      items: buckets.get(key)!,
    }));
  });

  protected readonly slashDismissed = signal(false);
  protected readonly slashActiveIndex = signal(0);
  protected readonly caretOffset = signal(0);
  protected readonly mentionDismissed = signal(false);
  protected readonly mentionActiveIndex = signal(0);
  protected readonly mentionEntries = signal<readonly MentionEntry[]>([]);
  protected readonly mentionLoading = signal(false);
  protected readonly mentionTruncated = signal(false);
  private mentionLoadedCwd = '';
  private mentionRequestSeq = 0;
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

  protected readonly mentionTrigger = computed<MentionTrigger | null>(() => {
    if (
      this.mentionDismissed() ||
      this.slashMenuOpen() ||
      !this.workspaceCwd()
    ) {
      return null;
    }
    return detectMentionTrigger(this.draft(), this.caretOffset());
  });

  protected readonly mentionCandidates = computed<MentionEntry[]>(() => {
    const trigger = this.mentionTrigger();
    if (!trigger) return [];
    return rankMentionCandidates(this.mentionEntries(), trigger.query, 40);
  });

  protected readonly mentionMenuOpen = computed(
    () => this.mentionTrigger() !== null,
  );

  protected onDraftInput(value: string): void {
    this.draft.set(value);
    const caret = this.editorRef()?.caretOffset() ?? value.length;
    this.caretOffset.set(caret);
    this.persistDraftState();
    this.slashDismissed.set(false);
    this.slashActiveIndex.set(0);
    this.mentionDismissed.set(false);
    this.mentionActiveIndex.set(0);
    this.composerNotice.set(null);
  }

  protected onCaretChange(offset: number): void {
    if (this.caretOffset() !== offset) {
      this.caretOffset.set(offset);
      this.mentionActiveIndex.set(0);
    }
  }

  protected reloadMentionIndex(): void {
    const cwd = this.workspaceCwd();
    if (!cwd) return;
    void this.loadMentionIndex(cwd, true);
  }

  protected selectMention(
    entry: MentionEntry,
    options?: { drill?: boolean; quote?: boolean },
  ): void {
    const trigger = this.mentionTrigger();
    if (!trigger) return;
    const drill = Boolean(options?.drill && entry.kind === 'dir');
    const result = applyMentionSelection(this.draft(), trigger, entry, {
      drill,
    });
    const inserted = result.text.slice(
      trigger.start,
      result.caret,
    );
    const editor = this.editorRef();
    if (editor) {
      editor.replaceRange(trigger.start, trigger.end, inserted);
    } else {
      this.draft.set(result.text);
      this.caretOffset.set(result.caret);
    }
    this.persistDraftState();
    this.mentionActiveIndex.set(0);
    this.mentionDismissed.set(!drill);
    this.slashDismissed.set(true);
    this.composerNotice.set(null);

    if (options?.quote && entry.kind === 'file') {
      this.workspaceItemDropped.emit({
        path: entry.path,
        kind: 'file',
        ...(this.workspaceCwd() ? { cwd: this.workspaceCwd() } : {}),
      });
    }
  }

  private async loadMentionIndex(cwd: string, fresh: boolean): Promise<void> {
    const seq = ++this.mentionRequestSeq;
    this.mentionLoading.set(true);
    try {
      const listing = await this.api.listWorkspaceFiles(cwd, fresh);
      if (seq !== this.mentionRequestSeq || this.workspaceCwd() !== cwd) {
        return;
      }
      this.mentionLoadedCwd = cwd;
      this.mentionEntries.set(buildMentionEntries(listing));
      this.mentionTruncated.set(Boolean(listing.truncated));
    } catch {
      if (seq !== this.mentionRequestSeq) return;
      this.mentionEntries.set([]);
      this.mentionTruncated.set(false);
    } finally {
      if (seq === this.mentionRequestSeq) {
        this.mentionLoading.set(false);
      }
    }
  }

  protected selectSlashCommand(cmd: PaletteCommand): void {
    if (cmd.tuiAction) {
      this.draft.set('');
      this.persistDraftState();
      this.slashDismissed.set(true);
      this.slashActiveIndex.set(0);
      this.editorRef()?.resetAutoHeight();
      this.tuiActionRequest.emit(cmd.tuiAction);
      return;
    }
    if (cmd.builtin && !cmd.inputHint) {
      this.draft.set('');
      this.persistDraftState();
      this.slashDismissed.set(true);
      this.slashActiveIndex.set(0);
      this.editorRef()?.resetAutoHeight();
      this.executeBuiltinCommand(cmd.name, undefined);
      return;
    }
    if (cmd.builtin && (cmd.name === 'model' || cmd.name === 'switch')) {
      this.draft.set('');
      this.persistDraftState();
      this.slashDismissed.set(true);
      this.slashActiveIndex.set(0);
      this.editorRef()?.resetAutoHeight();
      this.executeBuiltinCommand(cmd.name, undefined);
      return;
    }
    this.draft.set(`/${cmd.name} `);
    this.persistDraftState();
    this.slashDismissed.set(true);
    this.slashActiveIndex.set(0);
    this.editorRef()?.focusEnd();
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
      this.editorRef()?.resetAutoHeight();
      this.tuiActionRequest.emit(tuiMatch);
      return true;
    }
    if (!BUILTIN_SLASH_COMMANDS.some((c) => c.name === name)) {
      return false;
    }
    this.draft.set('');
    this.persistDraftState();
    this.slashDismissed.set(true);
    this.editorRef()?.resetAutoHeight();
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
      case 'switch': {
        if (!arg) {
          this.openEnginePicker();
          return;
        }
        const q = arg.toLowerCase();
        const available = this.engines().filter((e) => e.available);
        const match =
          available.find(
            (e) => e.id.toLowerCase() === q || e.name.toLowerCase() === q,
          ) ??
          available.find(
            (e) =>
              e.id.toLowerCase().includes(q) ||
              e.name.toLowerCase().includes(q),
          );
        if (!match) {
          this.composerNotice.set(`Engine "${arg}" is not available.`);
          return;
        }
        this.switchEngineRequest.emit(match.id);
        return;
      }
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

  focusInput(): void {
    this.editorRef()?.focus();
  }

  protected onKeydown(event: KeyboardEvent): void {
    if (this.composing()) return;
    if (this.mentionMenuOpen()) {
      const items = this.mentionCandidates();
      if (event.key === 'ArrowDown' && items.length > 0) {
        event.preventDefault();
        this.mentionActiveIndex.update((i) => (i + 1) % items.length);
        return;
      }
      if (event.key === 'ArrowUp' && items.length > 0) {
        event.preventDefault();
        this.mentionActiveIndex.update(
          (i) => (i - 1 + items.length) % items.length,
        );
        return;
      }
      if (event.key === 'Escape') {
        event.preventDefault();
        this.mentionDismissed.set(true);
        return;
      }
      if (event.key === 'Tab' && items.length > 0) {
        const chosen = items[this.mentionActiveIndex()] ?? items[0];
        if (chosen) {
          event.preventDefault();
          this.selectMention(chosen, { drill: chosen.kind === 'dir' });
          return;
        }
      }
      if (event.key === 'Enter' && !this.maximized() && items.length > 0) {
        const chosen = items[this.mentionActiveIndex()] ?? items[0];
        if (chosen) {
          event.preventDefault();
          this.selectMention(chosen, {
            quote: event.shiftKey && chosen.kind === 'file',
          });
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

  /** Open the engine chooser dropdown. */
  openEnginePicker(): void {
    this.engineDropdownRef()?.openMenu();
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
      this.controlsSheetOpen.set(false);
    }
  }

  protected openControlsSheet(): void {
    this.sheetModelFilter.set('');
    this.resetSheetDrag();
    this.controlsSheetOpen.set(true);
  }

  protected closeControlsSheet(): void {
    this.resetSheetDrag();
    this.controlsSheetOpen.set(false);
  }

  private resetSheetDrag(): void {
    this.sheetHeight.set(null);
    this.sheetTranslateY.set(0);
    this.sheetDragging.set(false);
    this.sheetDragPointerId = null;
    this.sheetDragVelocityY = 0;
  }

  protected onSheetDragStart(event: PointerEvent): void {
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    const target = event.target as HTMLElement | null;
    if (target?.closest('button')) return;

    const currentTarget = event.currentTarget as HTMLElement | null;
    const sheetEl = currentTarget?.closest('.controls-sheet') as HTMLElement | null;
    const vh = typeof window !== 'undefined' ? window.innerHeight || 800 : 800;
    const measured = sheetEl?.getBoundingClientRect().height ?? 0;
    const startHeight =
      measured > 0 ? measured : (this.sheetHeight() ?? Math.min(Math.round(vh * 0.72), 600));

    event.preventDefault();
    const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
    this.sheetDragging.set(true);
    this.sheetDragPointerId = event.pointerId;
    this.sheetDragStartY = event.clientY;
    this.sheetDragStartHeight = startHeight;
    this.sheetDragLastY = event.clientY;
    this.sheetDragLastTime = now;
    this.sheetDragVelocityY = 0;

    if (currentTarget && typeof currentTarget.setPointerCapture === 'function') {
      try {
        currentTarget.setPointerCapture(event.pointerId);
      } catch {
        // Ignore browsers/tests that reject synthetic pointer IDs
      }
    }
  }

  protected onSheetDragMove(event: PointerEvent): void {
    if (!this.sheetDragging()) return;
    if (this.sheetDragPointerId !== null && event.pointerId !== this.sheetDragPointerId) return;

    const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
    const dt = now - this.sheetDragLastTime;
    if (dt > 0) {
      this.sheetDragVelocityY = (event.clientY - this.sheetDragLastY) / dt;
    }
    this.sheetDragLastY = event.clientY;
    this.sheetDragLastTime = now;

    const deltaY = event.clientY - this.sheetDragStartY;
    const vh = typeof window !== 'undefined' ? window.innerHeight || 800 : 800;
    const minHeight = Math.round(Math.min(300, vh * 0.42));
    const maxHeight = Math.round(vh * 0.94);
    const rawHeight = this.sheetDragStartHeight - deltaY;

    if (rawHeight >= minHeight) {
      this.sheetHeight.set(Math.min(maxHeight, Math.round(rawHeight)));
      this.sheetTranslateY.set(0);
    } else {
      this.sheetHeight.set(minHeight);
      this.sheetTranslateY.set(Math.round(minHeight - rawHeight));
    }
  }

  protected onSheetDragEnd(event: PointerEvent): void {
    if (!this.sheetDragging()) return;
    if (this.sheetDragPointerId !== null && event.pointerId !== this.sheetDragPointerId) return;

    const deltaY = event.clientY - this.sheetDragStartY;
    const vh = typeof window !== 'undefined' ? window.innerHeight || 800 : 800;
    const minHeight = Math.round(Math.min(300, vh * 0.42));
    const fastFlickDown = this.sheetDragVelocityY > 0.6 && deltaY > 40;
    const draggedPastClose =
      this.sheetTranslateY() > Math.min(100, minHeight * 0.35) ||
      deltaY > Math.min(200, this.sheetDragStartHeight * 0.4);

    this.sheetDragging.set(false);
    this.sheetDragPointerId = null;

    if (fastFlickDown || draggedPastClose) {
      this.closeControlsSheet();
    } else {
      this.sheetTranslateY.set(0);
    }
  }

  @HostListener('window:pointercancel', ['$event'])
  protected onSheetDragCancel(event: PointerEvent): void {
    if (!this.sheetDragging()) return;
    if (this.sheetDragPointerId !== null && event.pointerId !== this.sheetDragPointerId) return;
    this.sheetDragging.set(false);
    this.sheetDragPointerId = null;
    this.sheetTranslateY.set(0);
  }

  protected onSheetModelFilterInput(event: Event): void {
    const target = event.target as HTMLInputElement | null;
    this.sheetModelFilter.set(target?.value ?? '');
  }

  protected selectSheetModel(option: DropdownOption): void {
    if (option.disabled) return;
    this.modelChange.emit(option.id);
    this.closeControlsSheet();
  }

  @HostListener('document:keydown.escape', ['$event'])
  protected onSheetEscape(event: Event): void {
    if (!this.controlsSheetOpen()) return;
    event.stopPropagation();
    this.closeControlsSheet();
  }

  protected toggleMaximized(): void {
    this.maximized.update((v) => !v);
    if (this.maximized()) {
      this.folded.set(false);
      setTimeout(() => this.editorRef()?.focus(), 0);
    }
  }

  protected openFileDialog(): void {
    this.fileInputRef()?.nativeElement.click();
  }

  protected onFilesSelected(event: Event): void {
    const input = event.target as HTMLInputElement | null;
    const files = input?.files ? Array.from(input.files) : [];
    if (files.length === 0) {
      if (input) input.value = '';
      return;
    }
    // Clear the input only after all selected File handles finish reading;
    // Android Chrome can revoke content:// URIs with NotReadableError if
    // input.value is reset synchronously while FileReader is still pending.
    void this.addFiles(files).finally(() => {
      if (input) input.value = '';
    });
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
    if (hasWorkspaceDragItem(event.dataTransfer)) {
      event.preventDefault();
      if (event.dataTransfer) {
        event.dataTransfer.dropEffect = 'copy';
      }
      this.draggingOver.set(true);
      this.dragMode.set(event.shiftKey ? 'mention' : 'pin');
      return;
    }
    if (event.dataTransfer?.types.includes('Files')) {
      event.preventDefault();
      this.draggingOver.set(true);
      this.dragMode.set('files');
    }
  }

  protected onDragLeave(event: DragEvent): void {
    const related = event.relatedTarget as Node | null;
    const current = event.currentTarget as HTMLElement | null;
    if (!current || !related || !current.contains(related)) {
      this.draggingOver.set(false);
      this.dragMode.set('none');
    }
  }

  protected onDrop(event: DragEvent): void {
    const workspaceItem = readWorkspaceDragData(event.dataTransfer);
    if (workspaceItem) {
      event.preventDefault();
      this.draggingOver.set(false);
      this.dragMode.set('none');
      const wasFolded = this.folded();
      if (wasFolded) {
        this.folded.set(false);
      }
      if (event.shiftKey) {
        const mention = formatWorkspaceMention(
          workspaceItem,
          this.workspaceCwd(),
        );
        if (mention) {
          this.insertMention(mention);
        }
      } else {
        this.workspaceItemDropped.emit(workspaceItem);
        if (!wasFolded) {
          this.editorRef()?.focus();
        }
      }
      return;
    }
    event.preventDefault();
    this.draggingOver.set(false);
    this.dragMode.set('none');
    const files = event.dataTransfer?.files;
    if (files && files.length > 0) {
      if (this.folded()) {
        this.folded.set(false);
      }
      void this.addFiles(Array.from(files));
    }
  }

  private insertMention(mention: string): void {
    const editor = this.editorRef();
    if (editor) {
      editor.insertTextAtCursor(mention);
      return;
    }
    const raw = this.draft();
    const needsLeadingSpace = raw.length > 0 && !/\s$/.test(raw);
    const next = `${raw}${needsLeadingSpace ? ' ' : ''}${mention} `;
    this.draft.set(next);
    this.persistDraftState();
    this.slashDismissed.set(true);
    this.composerNotice.set(null);
    queueMicrotask(() => this.editorRef()?.focusEnd());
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
    this.resizeStartHeight =
      this.manualHeight() ??
      this.editorRef()?.currentHeight() ??
      this.minEditorHeight();
  }

  protected resetResize(): void {
    this.manualHeight.set(null);
    queueMicrotask(() => this.editorRef()?.recomputeAutoHeight());
  }

  @HostListener('window:pointermove', ['$event'])
  protected onResizeMove(event: PointerEvent): void {
    this.onSheetDragMove(event);
    if (!this.resizing()) return;
    const deltaY = this.resizeStartY - event.clientY;
    const maxHeight = Math.max(240, Math.round(window.innerHeight * 0.65));
    const next = Math.min(
      maxHeight,
      Math.max(
        this.minEditorHeight(),
        Math.round(this.resizeStartHeight + deltaY),
      ),
    );
    this.manualHeight.set(next);
  }

  @HostListener('window:dragend')
  protected onWindowDragEnd(): void {
    if (this.draggingOver() || this.dragMode() !== 'none') {
      this.draggingOver.set(false);
      this.dragMode.set('none');
    }
  }

  @HostListener('window:pointerup', ['$event'])
  protected onResizeEnd(event: PointerEvent): void {
    this.onSheetDragEnd(event);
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
    this.editorRef()?.resetAutoHeight();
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
    return pinRangeLabel(selection);
  }

  protected formatPinName(pin: CodePin): string {
    const base = fileBaseName(pin.path);
    return pin.kind === 'dir' ? `${base}/` : base;
  }

  protected formatPinSpan(pin: CodePin): string {
    return pinRangeLabel(pin);
  }

  protected isPathPinItem(pin: CodePin): boolean {
    return isPathPin(pin);
  }

  protected pinIconKind(pin: CodePin): FileIconKind {
    return fileIconKind(pin.path, pin.kind === 'dir');
  }

  protected pinTooltip(pin: CodePin): string {
    if (pin.kind === 'dir') {
      return `${pin.path}/ — Click to annotate directory`;
    }
    const span = this.formatPinSpan(pin);
    if (span) {
      return `${pin.path} (${span}) — Click to jump to file`;
    }
    return `${pin.path} — Click to open file`;
  }

  protected onPinChipClick(pin: CodePin, event: MouseEvent): void {
    if (pin.kind === 'dir') {
      this.onEditPinNote(pin, event);
      return;
    }
    this.openPinFile.emit(pin);
  }

  protected onEditPinNote(pin: CodePin, event: MouseEvent): void {
    event.stopPropagation();
    const target = event.currentTarget as HTMLElement | null;
    const rect = target?.getBoundingClientRect();
    this.editPinNote.emit({
      pin,
      anchor: rect
        ? {
            top: rect.top,
            left: rect.left,
            width: rect.width,
            height: rect.height,
          }
        : { top: event.clientY, left: event.clientX, width: 0, height: 0 },
    });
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
    this.editorRef()?.focusEnd();
  }

  appendAttachment(attachment: PromptAttachment): void {
    this.attachments.update((prev) => [...prev, attachment]);
    this.persistDraftState();
    this.composerNotice.set(null);
    this.editorRef()?.focus();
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
    this.editorRef()?.focus();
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

  private async addFiles(files: File[]): Promise<void> {
    const results = await Promise.all(
      files.map(
        async (file): Promise<{ att?: PromptAttachment; notice?: string }> => {
          const mimeType = resolveAttachmentMimeType(file);
          const att: PromptAttachment = {
            id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
            name: file.name || 'attachment',
            mimeType,
            size: file.size,
          };
          try {
            if (mimeType.startsWith('image/')) {
              if (file.size <= MAX_IMAGE_FILE_BYTES) {
                const rawDataUrl = await readDataUrlWithFallback(file, mimeType);
                att.dataUrl = normalizeDataUrlMimeType(rawDataUrl, mimeType);
              } else {
                return {
                  notice: `${att.name} (${this.formatSize(file.size)}) exceeds the ${this.formatSize(MAX_IMAGE_FILE_BYTES)} image limit and was not attached.`,
                };
              }
            } else if (
              mimeType.startsWith('audio/') ||
              mimeType.startsWith('video/')
            ) {
              if (file.size <= MAX_MEDIA_FILE_BYTES) {
                const rawDataUrl = await readDataUrlWithFallback(file, mimeType);
                att.dataUrl = normalizeDataUrlMimeType(rawDataUrl, mimeType);
              } else {
                return {
                  notice: `${att.name} (${this.formatSize(file.size)}) exceeds the ${this.formatSize(MAX_MEDIA_FILE_BYTES)} media limit and was not attached.`,
                };
              }
            } else if (
              isLikelyTextFile(file) &&
              file.size <= MAX_TEXT_FILE_BYTES
            ) {
              att.textContent = await readAsText(file);
            }
          } catch (error) {
            return {
              notice: formatReadFailureNotice(att.name, error),
            };
          }
          return { att };
        },
      ),
    );

    const added = results
      .map((r) => r.att)
      .filter((att): att is PromptAttachment => Boolean(att));
    const notices = results
      .map((r) => r.notice)
      .filter((n): n is string => Boolean(n));

    if (notices.length > 0) {
      this.composerNotice.set(notices.join(' '));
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

const IMAGE_EXTENSION_MIME_TYPES: Record<string, string> = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  jpe: 'image/jpeg',
  jfif: 'image/jpeg',
  png: 'image/png',
  gif: 'image/gif',
  webp: 'image/webp',
  bmp: 'image/bmp',
  svg: 'image/svg+xml',
  avif: 'image/avif',
  heic: 'image/heic',
  heif: 'image/heif',
  tif: 'image/tiff',
  tiff: 'image/tiff',
  ico: 'image/x-icon',
};

function resolveAttachmentMimeType(file: File): string {
  const raw = file.type.trim().toLowerCase();
  if (raw === 'image/jpg' || raw === 'image/pjpeg') {
    return 'image/jpeg';
  }
  if (raw && raw !== 'application/octet-stream') {
    return raw;
  }
  const match = /\.([a-z0-9]+)$/i.exec(file.name);
  const ext = match?.[1]?.toLowerCase();
  if (ext && ext in IMAGE_EXTENSION_MIME_TYPES) {
    return IMAGE_EXTENSION_MIME_TYPES[ext]!;
  }
  return raw || 'application/octet-stream';
}

function normalizeDataUrlMimeType(dataUrl: string, mimeType: string): string {
  const commaIdx = dataUrl.indexOf(',');
  if (commaIdx === -1) return dataUrl;
  const header = dataUrl.slice(0, commaIdx);
  if (!header.startsWith('data:') || !header.endsWith(';base64')) {
    return dataUrl;
  }
  const currentMime = header.slice(5, -7);
  if (currentMime === mimeType) return dataUrl;
  return `data:${mimeType};base64${dataUrl.slice(commaIdx)}`;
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

async function readDataUrlWithFallback(
  file: File,
  mimeType: string,
): Promise<string> {
  try {
    return await readAsDataUrl(file);
  } catch {
    const buffer = await file.arrayBuffer();
    const bytes = new Uint8Array(buffer);
    const chunkSize = 0x8000;
    let binary = '';
    for (let i = 0; i < bytes.length; i += chunkSize) {
      binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
    }
    return `data:${mimeType};base64,${btoa(binary)}`;
  }
}

function formatReadFailureNotice(name: string, error: unknown): string {
  const errName = error instanceof Error ? error.name : '';
  const message = error instanceof Error ? error.message : String(error);
  if (
    errName === 'NotReadableError' ||
    /NotReadableError|could not be read|ERR_UPLOAD_FILE_CHANGED/i.test(message)
  ) {
    return `Could not read ${name}. On Android, this often happens with cloud-synced/recent screenshots. Try picking it from "Device storage" or "Downloads" instead.`;
  }
  return `Failed to read ${name}: ${message}`;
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

function selectionToAttachment(
  selection: EditorSelectionPayload,
): PromptAttachment {
  const span = pinRangeLabel(selection);
  const name = `${selection.relativePath}:${span}`;
  return {
    id: `sel-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
    name,
    mimeType: 'text/plain',
    size: 0,
  };
}
