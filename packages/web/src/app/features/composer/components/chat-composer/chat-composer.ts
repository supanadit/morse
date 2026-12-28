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
  PromptTemplate,
  QueuePauseReason,
  QueuedPromptItem,
  SessionBackgroundTask,
  SessionUsage,
  SlashCommandOption,
} from '@morse/protocol';
import { ComposerStateService } from '@features/composer/services/composer-state.service';
import { MentionIndexService } from '@features/composer/services/mention-index.service';
import {
  computeThroughputSample,
  formatSpeedSummary,
  formatWorkingElapsed,
  type ThroughputSample,
} from '@features/composer/utils/composer-metrics';
import {
  buildEngineDropdownOptions,
  buildModelDropdownOptions,
  computeAttachmentWarnings,
  filterPaletteCommands,
  mergePaletteCommands,
} from '@features/composer/utils/composer-options';
import {
  highlightSlashMatch,
  parseSlashSubmit,
  resolveBuiltinSlashCommand,
  type PaletteCommand,
} from '@features/composer/utils/composer-slash';
import { cycleIndex } from '@features/composer/utils/composer-keyboard';
import { readPromptAttachments } from '@features/composer/utils/file-attachments';
import { relativePathWithinWorkspace } from '@shared/domain/workspace-paths';
import {
  applyMentionSelection,
  detectMentionTrigger,
  rankMentionCandidates,
  type MentionEntry,
  type MentionTrigger,
} from '@features/composer/utils/mention-picker';
import {
  isCodeRangePin,
  planPinMerge,
  selectionToPinRequest,
  type CodePin,
  type CodeRangePin,
} from '@shared/domain/pin';
import {
  formatWorkspaceMention,
  hasWorkspaceDragItem,
  readWorkspaceDragData,
  type WorkspaceDragItem,
} from '@shared/domain/workspace-drag';
import { ContextUsage } from '@features/composer/components/context-usage/context-usage';
import { MarkdownEditor } from '@features/editor/components/markdown-editor/markdown-editor';
import { MentionPicker } from '@features/composer/components/mention-picker/mention-picker';
import { ComposerAttachmentsBar } from './composer-attachments-bar';
import { ComposerControlsSheet } from './composer-controls-sheet';
import { QueuedPromptsPanel } from './queued-prompts-panel';
import { UiDropdown } from '@shared/ui/ui-dropdown/ui-dropdown';
import type { DropdownOption } from '@shared/ui/ui-dropdown/ui-dropdown.models';
import {
  PaneResizeDirective,
  type PaneResizeDelta,
} from '@shared/directives/pane-resize.directive';
import type { ModelOption } from '@shared/domain/model-option';
import type {
  ComposerSubmitEvent,
  PinNoteEditRequest,
  PromptTemplateInvokeEvent,
} from '../../models/composer.models';

const MIN_EDITOR_HEIGHT = 48;
const MAX_AUTO_HEIGHT = 220;
const COMPACT_MIN_EDITOR_HEIGHT = 36;
const COMPACT_MAX_AUTO_HEIGHT = 120;
const COMPACT_CONTAINER_WIDTH = 560;

@Component({
  selector: 'app-chat-composer',
  imports: [
    FormsModule,
    UiDropdown,
    ContextUsage,
    MarkdownEditor,
    MentionPicker,
    ComposerAttachmentsBar,
    ComposerControlsSheet,
    QueuedPromptsPanel,
    PaneResizeDirective,
  ],
  templateUrl: './chat-composer.html',
  styleUrl: './chat-composer.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: {
    '[class.folded]': 'folded()',
    '[class.maximized]': 'maximized()',
    '[class.sheet-open]': 'controlsSheetOpen()',
    '(window:dragend)': 'onWindowDragEnd()',
  },
})
export class ChatComposer {
  private readonly mentionIndex = inject(MentionIndexService);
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
  readonly promptTemplates = input<PromptTemplate[]>([]);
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
  readonly showQuota = input<boolean>(false);
  readonly quota = input<EngineQuota | null>(null);
  readonly quotaLoading = input<boolean>(false);
  readonly quotaError = input<string | null>(null);
  readonly workingStartedAt = input<number | undefined>(undefined);
  readonly outputChars = input<number>(0);
  readonly baselineChars = input<number>(0);
  readonly disabled = input<boolean>(false);
  readonly streaming = input<boolean>(false);
  readonly backgroundActive = input<boolean>(false);
  readonly activeSubagents = input<number>(0);
  readonly backgroundTasks = input<readonly SessionBackgroundTask[]>([]);
  readonly queue = input<QueuedPromptItem[]>([]);
  readonly queuePaused = input<QueuePauseReason | null>(null);
  readonly liveSelection = input<EditorSelectionPayload | null>(null);
  readonly pinnedCodes = input<readonly CodePin[]>([]);

  private readonly tick = signal(0);
  private readonly bgTick = signal(0);
  protected readonly tokensPerSecond = signal<number | undefined>(undefined);
  private readonly throughputSamples: ThroughputSample[] = [];

  protected readonly streamedTokens = computed(() =>
    Math.round(Math.max(0, this.outputChars() - this.baselineChars()) / 4),
  );

  protected readonly workingElapsedLabel = computed(() => {
    this.tick();
    return formatWorkingElapsed(this.workingStartedAt());
  });

  protected readonly runningBackgroundTasks = computed(() =>
    this.backgroundTasks().filter((task) => task.status === 'running'),
  );

  protected readonly runningBackgroundCount = computed(() => {
    const fromTasks = this.runningBackgroundTasks().length;
    if (fromTasks > 0) return fromTasks;
    const fromProp = this.activeSubagents();
    if (fromProp > 0) return fromProp;
    return this.backgroundActive() ? 1 : 0;
  });

  protected readonly isBackgroundWaiting = computed(
    () => !this.streaming() && this.runningBackgroundCount() > 0,
  );

  protected readonly showBackgroundStrip = computed(
    () => this.runningBackgroundCount() > 0,
  );

  protected readonly backgroundStripSummary = computed(() => {
    this.bgTick();
    const running = this.runningBackgroundTasks();
    if (running.length === 0) {
      const count = this.runningBackgroundCount();
      return count > 1
        ? `${count} background tasks running`
        : 'Background task running';
    }
    const labels = running.slice(0, 2).map((task) => {
      const startedMs = task.startedAt ? Date.parse(task.startedAt) : NaN;
      const elapsed = Number.isFinite(startedMs)
        ? formatWorkingElapsed(startedMs)
        : '';
      return elapsed ? `${task.title} (${elapsed})` : task.title;
    });
    const extra = running.length > 2 ? ` +${running.length - 2} more` : '';
    return `${labels.join(' · ')}${extra}`;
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
  readonly promptsManagerRequest = output<void>();
  readonly promptTemplateInvoke = output<PromptTemplateInvokeEvent>();
  readonly pinLiveSelection = output<EditorSelectionPayload>();
  readonly dismissLiveSelection = output<void>();
  readonly removePin = output<string>();
  readonly openPinFile = output<CodePin>();
  readonly editPinNote = output<PinNoteEditRequest>();
  readonly workspaceItemDropped = output<WorkspaceDragItem>();
  readonly requestQuota = output<boolean>();
  readonly tuiActionRequest = output<EngineTuiAction>();
  readonly switchEngineRequest = output<string | undefined>();
  readonly openActivityPanel = output<void>();

  protected readonly draft = signal('');
  protected readonly attachments = signal<PromptAttachment[]>([]);
  private readonly activeScopeKey = computed(() =>
    this.composerState.scopeKey(this.scopeId()),
  );
  protected readonly folded = signal(false);
  protected readonly maximized = signal(false);
  protected readonly controlsSheetOpen = signal(false);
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

  private resizeStartHeight = MIN_EDITOR_HEIGHT;

  protected readonly editorHeightPx = computed<number | null>(() => {
    if (this.maximized()) return null;
    return this.manualHeight();
  });

  protected readonly attachmentWarnings = computed<string[]>(() =>
    computeAttachmentWarnings(
      this.attachments(),
      this.selectedModelOption(),
      this.engineCapabilities(),
      this.engineLabel(),
    ),
  );

  protected readonly liveSelectionPlan = computed(() => {
    const sel = this.liveSelection();
    if (!sel) return null;
    const workspaceCwd = this.workspaceCwd();
    const targetPath = (
      relativePathWithinWorkspace(sel.filePath, workspaceCwd) ??
      (sel.relativePath || sel.filePath)
    ).replace(/\\/g, '/');
    const matching = this.pinnedCodes().filter(
      (pin): pin is CodeRangePin =>
        isCodeRangePin(pin) &&
        pin.path.replace(/\\/g, '/') === targetPath &&
        (!workspaceCwd || !pin.cwd || pin.cwd === workspaceCwd),
    );
    return planPinMerge(matching, selectionToPinRequest(sel));
  });

  protected readonly visibleLiveSelection = computed(() => {
    const plan = this.liveSelectionPlan();
    if (!plan || plan.kind === 'covered') return null;
    return this.liveSelection();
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
          this.mentionIndex.clear(true);
          return;
        }
        if (!this.mentionIndex.isLoadedFor(cwd)) {
          this.mentionIndex.clear(false);
          if (open) {
            void this.loadMentionIndex(cwd, false);
          }
        }
      });
    });

    effect((onCleanup) => {
      if (!this.showBackgroundStrip()) {
        return;
      }
      const handle = setInterval(() => {
        this.bgTick.update((v) => v + 1);
      }, 1_000);
      onCleanup(() => {
        clearInterval(handle);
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
    const rate = computeThroughputSample(
      this.throughputSamples,
      Date.now(),
      untracked(() => this.outputChars()),
    );
    if (rate !== undefined) {
      this.tokensPerSecond.set(rate);
    }
  }

  protected readonly speedSummary = computed<string | null>(() =>
    formatSpeedSummary(this.usage()),
  );

  protected readonly engineOptions = computed<DropdownOption[]>(() =>
    buildEngineDropdownOptions(this.engines()),
  );

  protected readonly modelOptions = computed<DropdownOption[]>(() =>
    buildModelDropdownOptions(this.models()),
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

  protected readonly slashDismissed = signal(false);
  protected readonly slashActiveIndex = signal(0);
  protected readonly caretOffset = signal(0);
  protected readonly mentionDismissed = signal(false);
  protected readonly mentionActiveIndex = signal(0);
  protected readonly mentionEntries = this.mentionIndex.entries;
  protected readonly mentionLoading = this.mentionIndex.loading;
  protected readonly mentionTruncated = this.mentionIndex.truncated;
  protected readonly composerNotice = signal<string | null>(null);

  protected readonly allCommands = computed<PaletteCommand[]>(() =>
    mergePaletteCommands(
      this.tuiActions(),
      this.commands(),
      this.promptTemplates(),
    ),
  );

  protected readonly slashQuery = computed<string | null>(() => {
    if (this.slashDismissed() || this.allCommands().length === 0) {
      return null;
    }
    const match = /^\/([^\s\n]*)$/.exec(this.draft());
    return match ? (match[1] ?? '') : null;
  });

  protected readonly filteredCommands = computed<PaletteCommand[]>(() =>
    filterPaletteCommands(this.allCommands(), this.slashQuery()),
  );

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

  private loadMentionIndex(cwd: string, fresh: boolean): Promise<void> {
    return this.mentionIndex.load(cwd, fresh, () => this.workspaceCwd() === cwd);
  }

  protected selectSlashCommand(cmd: PaletteCommand): void {
    if (cmd.template) {
      if (cmd.template.args.length === 0) {
        this.draft.set(`/${cmd.name}`);
      } else {
        this.draft.set(`/${cmd.name} `);
      }
      this.persistDraftState();
      this.slashDismissed.set(true);
      this.slashActiveIndex.set(0);
      this.editorRef()?.focusEnd();
      return;
    }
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

  private tryHandleBuiltinSubmit(
    rawText: string,
    attachments: PromptAttachment[],
    isStreaming: boolean,
  ): boolean {
    const parsed = parseSlashSubmit(
      rawText,
      this.tuiActions(),
      this.promptTemplates(),
    );
    if (!parsed) return false;
    if (parsed.template) {
      if (parsed.template.args.length === 0) {
        const expanded = parsed.arg
          ? `${parsed.template.body}\n\n${parsed.arg}`
          : parsed.template.body;
        this.clearDraftAndEmitPrompt(expanded, attachments, isStreaming);
        return true;
      }
      this.slashDismissed.set(true);
      this.composerNotice.set(null);
      this.promptTemplateInvoke.emit({
        template: parsed.template,
        rawArgs: parsed.arg,
        attachments,
        draftText: rawText,
        isStreaming,
      });
      return true;
    }
    if (attachments.length > 0) {
      return false;
    }
    this.draft.set('');
    this.persistDraftState();
    this.slashDismissed.set(true);
    this.editorRef()?.resetAutoHeight();
    if (parsed.tuiAction) {
      this.tuiActionRequest.emit(parsed.tuiAction);
      return true;
    }
    this.executeBuiltinCommand(parsed.name, parsed.arg);
    return true;
  }

  private clearDraftAndEmitPrompt(
    text: string,
    files: PromptAttachment[],
    isStreaming: boolean,
  ): void {
    const live = this.visibleLiveSelection();
    this.draft.set('');
    this.attachments.set([]);
    this.composerState.clearDraft(this.activeScopeKey());
    if (live) {
      this.pinLiveSelection.emit(live);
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

  private executeBuiltinCommand(name: string, arg?: string): void {
    const result = resolveBuiltinSlashCommand(name, arg, {
      engines: this.engines(),
      models: this.models(),
      thinkingLevels: this.thinkingLevels(),
    });
    if (!result) return;
    switch (result.type) {
      case 'newSession':
        this.newSessionRequest.emit();
        return;
      case 'openKeys':
        this.keysRequest.emit();
        return;
      case 'openPrompts':
        this.promptsManagerRequest.emit();
        return;
      case 'compact':
        this.compactRequest.emit(result.instructions);
        return;
      case 'openEnginePicker':
        this.openEnginePicker();
        return;
      case 'switchEngine':
        this.switchEngineRequest.emit(result.engineId);
        return;
      case 'openModelPicker':
        this.openModelPicker();
        return;
      case 'setModel':
        this.modelChange.emit(result.modelId);
        this.composerNotice.set(result.notice);
        return;
      case 'openThinkingPicker':
        this.openThinkingPicker();
        this.composerNotice.set(result.notice);
        return;
      case 'setThinking':
        this.thinkingChange.emit(result.levelId);
        this.composerNotice.set(result.notice);
        return;
      case 'notice':
        this.composerNotice.set(result.notice);
        return;
    }
  }

  protected highlightMatch(
    text: string,
  ): Array<{ text: string; match: boolean }> {
    return highlightSlashMatch(text, this.slashQuery());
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
        this.mentionActiveIndex.update((i) => cycleIndex(i, items.length, 1));
        return;
      }
      if (event.key === 'ArrowUp' && items.length > 0) {
        event.preventDefault();
        this.mentionActiveIndex.update((i) => cycleIndex(i, items.length, -1));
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
        this.slashActiveIndex.update((i) => cycleIndex(i, items.length, 1));
        return;
      }
      if (event.key === 'ArrowUp') {
        event.preventDefault();
        this.slashActiveIndex.update((i) => cycleIndex(i, items.length, -1));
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
    this.controlsSheetOpen.set(true);
  }

  protected closeControlsSheet(): void {
    this.controlsSheetOpen.set(false);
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

  protected onResizeStart(): void {
    if (this.maximized()) return;
    this.resizing.set(true);
    this.resizeStartHeight =
      this.manualHeight() ??
      this.editorRef()?.currentHeight() ??
      this.minEditorHeight();
  }

  protected resetResize(): void {
    this.manualHeight.set(null);
    queueMicrotask(() => this.editorRef()?.recomputeAutoHeight());
  }

  protected onResizeMove(delta: PaneResizeDelta): void {
    if (!this.resizing()) return;
    const maxHeight = Math.max(240, Math.round(window.innerHeight * 0.65));
    const next = Math.min(
      maxHeight,
      Math.max(
        this.minEditorHeight(),
        Math.round(this.resizeStartHeight - delta.deltaY),
      ),
    );
    this.manualHeight.set(next);
  }

  protected onWindowDragEnd(): void {
    if (this.draggingOver() || this.dragMode() !== 'none') {
      this.draggingOver.set(false);
      this.dragMode.set('none');
    }
  }

  protected onResizeEnd(): void {
    if (this.resizing()) {
      this.resizing.set(false);
    }
  }

  protected send(): void {
    const isStreaming = this.streaming();
    if (isStreaming ? !this.canQueue() : !this.canSend()) return;
    const text = this.draft().trim();
    const files = this.attachments();
    if (this.tryHandleBuiltinSubmit(text, files, isStreaming)) {
      return;
    }
    this.clearDraftAndEmitPrompt(text, files, isStreaming);
  }

  /** Clears the draft and attachments after a prompt template modal confirms submission. */
  consumeTemplateDraft(): void {
    const live = this.visibleLiveSelection();
    this.draft.set('');
    this.attachments.set([]);
    this.composerState.clearDraft(this.activeScopeKey());
    if (live) {
      this.pinLiveSelection.emit(live);
    }
    this.composerNotice.set(null);
    this.editorRef()?.resetAutoHeight();
    if (this.maximized()) {
      this.maximized.set(false);
    }
  }

  protected onPinLiveSelection(): void {
    const live = this.visibleLiveSelection();
    if (!live) return;
    this.pinLiveSelection.emit(live);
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

  private async addFiles(files: File[]): Promise<void> {
    const { added, notices } = await readPromptAttachments(files);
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
