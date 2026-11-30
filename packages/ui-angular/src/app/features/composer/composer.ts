import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  EventEmitter,
  Input,
  Output,
  computed,
  effect,
  ElementRef,
  HostListener,
  inject,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import type {
  BotFileInput,
  BotUsage,
  BotWaitingAsk,
  CommandOption,
  ContextUsage,
  DraftCard,
  ModelOption,
  PromptImage,
  PromptMode,
  SessionCounts,
  SessionSpeed,
  SessionViewState,
  ThinkingLevel,
  TokenUsage,
} from '@morse/protocol';
import { CdkDrag, CdkDragDrop, CdkDragHandle, CdkDropList } from '@angular/cdk/drag-drop';
import {
  parseCommandArgs,
  pinNoteHint,
  pinRangeLabel,
  promptTemplateForm,
  readPromptTemplate,
  substituteArgs,
} from '@morse/ui-runtime';
import { AttachmentStore, modalityForMime, type PendingImage, type PendingPin } from '../../state/attachments';
import {
  BUILTIN_COMMANDS,
  builtinName,
  compactInstructions,
  formatDuration,
  outputChars,
} from './composer-format';

export { builtinName, compactInstructions, outputChars };

/** The narrow sheet's pages: the index of choices, then one list per choice. */
type SettingsPage = 'root' | 'engine' | 'mode' | 'model' | 'thinking';
import { ComposerDrafts } from '../../state/composer-drafts';
import { MorseService } from '../../host/morse.service';
import { QueuedPrompts, type QueuedPrompt } from '../../state/queued-prompts';
import { RestoreState } from '../../state/restore-state';
import { RunClock } from '../../services/run-clock';
import { ComposerSync } from '../../services/composer-sync';
import { ShellState } from '../../state/shell-state';
import { ShortcutService } from '../../services/shortcut.service';
import { Uploader } from '../../services/uploads';
import { WorkspaceFiles } from '../../services/workspace-files.service';
import { WorkspaceFilesStore } from '../../state/workspace-files.store';
import { WorkspaceTabs, type FileTab } from '../../state/workspace-tabs';
import { noteLivesInFile } from '../../ui/code-editor/pins';
import { botUsageInputs } from './bot-usage';

/** What `getEditorContext` answers: the editor in front, as the composer pins it. */
interface EditorSnapshot {
  path?: string;
  languageId?: string;
  selection?: {
    startLine: number;
    endLine: number;
    startColumn?: number;
    endColumn?: number;
    characters?: number;
    text?: string;
  };
  openEditors: string[];
}

/** What `reloadAgentConfig` answers: landed, or refused with the running count. */
interface ReloadAgentConfigAnswer {
  reloaded: boolean;
  requiresConfirmation?: boolean;
  running: number;
}
import { PopoverFit } from '../../ui/popover-fit.directive';
import { startResize } from '../../ui/resize-drag';
import { EnterDirective } from '../../ui/enter.directive';
import { FilePicker, rankFiles } from '../file-picker/file-picker';
import { MentionPicker, type MentionCandidate } from '../mention-picker/mention-picker';
import { CommandPicker, rankPalette, type PaletteItem } from '../command-picker/command-picker';
import {
  PromptTemplateDialog,
  type PromptTemplateRequest,
} from '../prompt-template-dialog/prompt-template-dialog';
import { ModelPicker } from '../model-picker/model-picker';
import { ModelInputs } from '../model-picker/model-inputs';
import { OptionPicker, type PickerOption } from '../option-picker/option-picker';
import { NoteHoverDirective } from '../../ui/pin-annotation/note-hover.directive';
import { MarkdownView } from '../../ui/markdown-view/markdown-view';
import { PinAnnotation, type AnnotationTarget } from '../../ui/pin-annotation/pin-annotation';
import type { PopoverAnchor } from '@morse/ui-runtime';
import { ThinkingPicker } from '../thinking-picker/thinking-picker';
import { UsageIndicator } from '../usage/usage-indicator';

/** What a bot line carries: the words, the images, and any other files. */
export interface BotComposerSend {
  text: string;
  images: PromptImage[];
  files: BotFileInput[];
}

@Component({
  selector: 'morse-chat-composer',
  templateUrl: './composer.html',
  imports: [
    EnterDirective,
    FilePicker,
    MentionPicker,
    UsageIndicator,
    CommandPicker,
    ModelPicker,
    ModelInputs,
    OptionPicker,
    ThinkingPicker,
    PromptTemplateDialog,
    PinAnnotation,
    NoteHoverDirective,
    MarkdownView,
    PopoverFit,
    CdkDropList,
    CdkDrag,
    CdkDragHandle,
  ],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: {
    '[class.folded]': 'folded()',
    '[class.maximized]': 'maximized()',
    '[class.bot]': "variant === 'bot'",
  },
  styleUrls: ['./composer.css', './composer.settings-sheet.css'],
})
export class ChatComposer {
  private readonly morse = inject(MorseService);
  private readonly restore = inject(RestoreState);
  private readonly shell = inject(ShellState);
  private readonly shortcuts = inject(ShortcutService);
  private readonly clock = inject(RunClock);
  private readonly sync = inject(ComposerSync);
  private readonly destroyRef = inject(DestroyRef);
  private readonly attachments = inject(AttachmentStore);
  private readonly drafts = inject(ComposerDrafts);
  private readonly queue = inject(QueuedPrompts);
  /**
   * The pick a running turn is holding for the next one: a model or thinking
   * level chosen while the session works applies to the next turn, never the
   * live one. The host owns it, so every device shows the same "next".
   */
  protected readonly pendingPick = computed(() => this.queue.pendingPick(this.tabs.composerKey()));
  private readonly workspace = inject(WorkspaceFiles);
  private readonly workspaceStore = inject(WorkspaceFilesStore);
  private readonly tabs = inject(WorkspaceTabs);
  private readonly uploads = inject(Uploader);
  private readonly promptInput = viewChild<ElementRef<HTMLTextAreaElement>>('promptInput');
  private readonly fileInput = viewChild<ElementRef<HTMLInputElement>>('fileInput');
  private readonly thinkingPicker = viewChild(ThinkingPicker);
  private readonly enginePicker = viewChild<OptionPicker>('enginePicker');
  private readonly modePicker = viewChild<OptionPicker>('modePicker');

  protected readonly text = this.drafts.text;
  /**
   * Which conversation this box is typing into. `'session'` is the code-mode
   * composer as it has always been. `'bot'` reuses the same editor for a bot
   * conversation, where the model/engine/thinking pickers, the attach row and
   * the `/` and `@` affordances describe a session that does not exist; its
   * line leaves through `botSend` instead of the session prompt path. Defaults
   * to `'session'`, so every existing mount keeps its behaviour.
   */
  @Input() variant: 'session' | 'bot' = 'session';
  /** The placeholder in the bot variant; a session keeps its own contextual hint. */
  @Input() placeholder?: string;
  /**
   * Who a bot message can address: the members of the conversation in front.
   * Typing `@` lists them the way a chat client does, and choosing one writes its
   * handle into the line — the host routes a round from those handles, so this
   * list is the only place the reader can learn them.
   */
  @Input() botMembers: readonly MentionCandidate[] = [];
  /** Whether `@all` / `@everyone` belong in the list (a room with several bots). */
  @Input() botBroadcast = false;
  /**
   * The open bot conversation is being compacted: hold its composer so the
   * next line cannot be sent while the host rewrites that conversation's
   * engine context. Only the bot variant reads this.
   */
  @Input() botCompacting = false;
  /**
   * What the open bot conversation's last answer cost, for the context ring.
   *
   * Bot mode has no session view of its own: its counters belong to a bot's
   * engine session on the host, not to this frontend, so they arrive as an input
   * and feed the same ring code mode draws. `undefined` means no bot has answered
   * in this conversation yet, and the ring stays away.
   *
   * Held as a signal behind the setter because everything the ring draws is a
   * `computed`: a plain input field is invisible to change detection's memoisation,
   * and the ring would keep the emptiness it saw on the first render.
   */
  @Input() set botUsage(value: BotUsage | undefined) {
    this.botUsageState.set(value);
  }
  private readonly botUsageState = signal<BotUsage | undefined>(undefined);
  /**
   * The reader's line for a bot conversation, trimmed and never empty, with what
   * they attached to it: a bot takes images as prompt content and any other file
   * as bytes the host writes into its own workspace.
   */
  @Output() readonly botSend = new EventEmitter<BotComposerSend>();
  protected readonly connected = computed(() => this.morse.connection() === 'ready');
  protected readonly agentReady = this.morse.agentReady;
  protected readonly agentStarting = this.morse.agentStarting;
  protected readonly agentError = this.morse.agentError;
  protected readonly streaming = computed(() => this.morse.state().streaming);
  /**
   * Sending works as soon as the handshake is done. Without a session
   * (`autoOpen: false`) the host lazily opens one on the first prompt, so
   * "agent not ready yet" must not block the composer. A spawn failure does not
   * lock it either: the failure bar explains the state and offers Retry, while
   * the reader can still fold or reach the composer and try again.
   *
   * Where the host has a tab strip (the browser host), `App` does not mount the
   * composer at all until a session tab is in front, so this only decides the
   * lazy start on a host with no tabs (VS Code).
   */
  protected readonly canSend = computed(() => this.connected() && !this.agentStarting());
  /**
   * Whether a line can be typed here. A bot conversation has no session behind
   * it — its agent belongs to the host, not to this draft — so a code-mode
   * spawn failure must not lock the bot composer.
   */
  protected canType(): boolean {
    return this.variant === 'bot' ? this.connected() && !this.botCompacting : this.canSend();
  }
  /**
   * Whether a line can leave. The bot variant waits only for the handshake; the
   * session variant also waits for a model pick's thinking levels to settle.
   */
  protected canSubmit(): boolean {
    return this.variant === 'bot' ? this.connected() && !this.botCompacting : this.canSend() && this.settingsSettled();
  }
  /**
   * A send must wait for a model pick's thinking levels to land. The host orders
   * a prompt behind the switch, but letting Enter through here reads as "sent with
   * Max" while the picker is still re-reading — so the button is disabled and
   * Enter is a no-op until the pick settles. Typing stays enabled: only the send
   * is held.
   */
  protected readonly settingsSettled = computed(
    () => !this.loadingThinkingLevels() && !this.morse.loadingEngine(),
  );
  protected readonly canAttachSelection = computed(
    () => this.morse.capabilities()?.editorContext === true,
  );
  /**
   * What a bot conversation in front can take inline.
   *
   * The set of modalities every member's model advertises: a modality is
   * allowed when some member declares it, refused only when every member
   * declared modalities and none of them includes it, and unknown otherwise.
   * Unknown gets the benefit of the doubt, exactly like the model picker
   * showing no badge rather than claiming text-only.
   */
  private readonly botMedia = computed<Record<'image' | 'video' | 'audio' | 'pdf', boolean | undefined>>(() => {
    const empty = { image: undefined, video: undefined, audio: undefined, pdf: undefined } as Record<
      'image' | 'video' | 'audio' | 'pdf',
      boolean | undefined
    >;
    const roster = this.morse.bot.roster();
    const conversationId = this.morse.bot.activeId();
    if (roster === null || conversationId === null) {
      return empty;
    }
    const conversation = roster.conversations.find((one) => one.id === conversationId);
    if (conversation === undefined) {
      return empty;
    }
    const members = roster.bots.filter((bot) => conversation.members.includes(bot.username));
    if (members.length === 0) {
      return empty;
    }
    const result = { ...empty };
    for (const modality of ['image', 'video', 'audio', 'pdf'] as const) {
      let declared = 0;
      let allowed = false;
      for (const member of members) {
        const input = member.model?.input;
        if (input === undefined) {
          continue;
        }
        declared += 1;
        if (input.includes(modality)) {
          allowed = true;
          break;
        }
      }
      result[modality] = allowed ? true : declared === members.length ? false : undefined;
    }
    return result;
  });
  /**
   * What a bot conversation in front can take as an image.
   *
   * `'yes'` when a member's model advertises the `image` modality, `'no'` when
   * every member's model declares its modalities and none of them includes it,
   * and `'unknown'` when the engines did not say — a model whose modalities are
   * not reported is given the benefit of the doubt, exactly like the model
   * picker showing no badge rather than claiming text-only. Only a definite `no`
   * refuses a paste, and it says why.
   */
  protected readonly botImages = computed<'yes' | 'no' | 'unknown'>(() => {
    const media = this.botMedia();
    if (media['image'] === true) {
      return 'yes';
    }
    return media['image'] === false ? 'no' : 'unknown';
  });
  /**
   * Whether media of one kind may join a bot line: allowed unless every
   * member's model said, in its own words, that it takes no such modality.
   * Refusing here — with the reason — beats letting the engine fail the turn.
   * A refused modality still attaches as workspace bytes (warn but allow), so
   * the bot can open it with its tools instead of failing the whole turn.
   */
  private botInlineRefused(modality: 'image' | 'video' | 'audio' | 'pdf'): boolean {
    return this.botMedia()[modality] === false;
  }
  private botAcceptsMedia(modality: 'image' | 'video' | 'audio' | 'pdf'): boolean {
    if (this.botMedia()[modality] !== false) {
      return true;
    }
    const label = modality === 'image' ? 'image' : modality === 'pdf' ? 'PDF' : modality;
    this.attachments.say(
      'warn',
      `This bot’s model takes text only, so the ${label} was attached as a file instead.`,
    );
    return false;
  }
  private botAcceptsImages(): boolean {
    return this.botAcceptsMedia('image');
  }

  /**
   * The thinking level the picker marks: a pick waiting for the running turn
   * to end reads as selected, so choosing one mid-run visibly takes even though
   * the live turn keeps its level.
   */
  protected readonly thinkingLevel = computed(
    () => this.pendingPick()?.thinking ?? this.morse.state().thinkingLevel,
  );
  protected readonly models = this.morse.availableModels;
  protected readonly levels = this.morse.availableThinkingLevels;
  /** True while the host re-reads the picked model's levels (see the picker). */
  protected readonly loadingThinkingLevels = this.morse.loadingThinkingLevels;
  /** Installed engines and the draft's choice; the engine can only change on a draft. */
  protected readonly engines = this.morse.engines;
  protected readonly draft = this.morse.draft;
  protected readonly currentEngine = computed(
    () =>
      this.morse.state().engine ??
      this.engines().find((engine) => engine.default === true)?.kind ??
      '',
  );
  protected readonly engineOptions = computed<PickerOption[]>(() =>
    this.engines().map((engine) => ({
      id: engine.kind,
      label: engine.label,
      ...(engine.default === true ? { badge: 'default' } : {}),
    })),
  );
  /**
   * The engine pill: a draft choice, and only when there is one to make. The
   * host reports just the engines it can run, so a single entry means no pill —
   * the facts line names the engine those sessions start in.
   */
  protected readonly showEnginePicker = computed(() => this.draft() && this.engines().length > 1);
  /**
   * The manual config reload is offered only where the engine can land it:
   * OpenCode re-reads its own files, pi needs the host restarted instead. The
   * control sits with the thinking picker because both describe the session's
   * engine, not the draft's engine choice.
   */
  protected readonly canReloadConfig = computed(
    () =>
      this.engines().find((engine) => engine.kind === this.currentEngine())?.reloadConfig === true,
  );
  /** The running count a refused reload reports, while the user decides. */
  protected readonly reloadWarning = signal<{ running: number } | undefined>(undefined);
  /** A reload the host could not complete (a timeout, or the engine threw). */
  protected readonly reloadError = signal(false);
  protected readonly reloadingConfig = signal(false);
  /** The modes the selected engine offers; absent for pi, so the pill is absent. */
  protected readonly availableModes = this.morse.availableModes;
  protected readonly currentMode = computed(
    () =>
      this.morse.state().mode ??
      this.availableModes().find((mode) => mode.default === true)?.id ??
      this.availableModes()[0]?.id ??
      '',
  );
  protected readonly modeOptions = computed<PickerOption[]>(() =>
    this.availableModes().map((mode) => ({
      id: mode.id,
      label: mode.name,
      ...(mode.description === undefined ? {} : { description: mode.description }),
      ...(mode.default === true ? { badge: 'default' } : {}),
    })),
  );
  protected readonly showModePicker = computed(() => this.availableModes().length > 0);
  protected readonly loadingEngine = this.morse.loadingEngine;
  /** The model the picker marks: a pending pick over the live one (see `thinkingLevel`). */
  protected readonly modelKey = computed(() => {
    const model = this.pendingPick()?.model ?? this.morse.state().model;
    return model ? `${model.provider}/${model.id}` : '';
  });
  protected readonly usageState = computed<{
    usage?: TokenUsage;
    lastUsage?: TokenUsage;
    costUsd?: number;
    contextUsage?: ContextUsage;
    counts?: SessionCounts;
    speed?: SessionSpeed;
    model?: ModelOption;
    sessionTitle?: string;
  }>(() => {
    if (this.variant === 'bot') {
      // One mapping for both rings: the composer's and a presence row's read the
      // same `BotUsage`, so neither can show a field the other drops.
      return botUsageInputs(this.botUsageState());
    }
    const state = this.morse.state();
    return {
      ...(state.usage === undefined ? {} : { usage: state.usage }),
      ...(state.lastUsage === undefined ? {} : { lastUsage: state.lastUsage }),
      ...(state.costUsd === undefined ? {} : { costUsd: state.costUsd }),
      ...(state.contextUsage === undefined ? {} : { contextUsage: state.contextUsage }),
      ...(state.counts === undefined ? {} : { counts: state.counts }),
      ...(state.speed === undefined ? {} : { speed: state.speed }),
      ...(state.model === undefined ? {} : { model: state.model }),
      ...(state.sessionTitle === undefined ? {} : { sessionTitle: state.sessionTitle }),
    };
  });
  protected readonly showUsage = computed(() => {
    const state = this.usageState();
    return state.usage !== undefined || state.contextUsage !== undefined;
  });
  /**
   * The composer's status strip, above the dropdowns. It only takes a row when
   * it has something to say: live throughput / run progress while working, the
   * context indicator once usage is known, or the session facts.
   */
  protected readonly showStatusRow = computed(
    () => this.running() || this.showUsage() || this.sessionFacts().length > 0,
  );
  /**
   * Estimated output tokens generated so far in the current run: assistant prose
   * plus the thinking it streamed. Counting only the visible answer is what made
   * the rate look far too slow on a reasoning model.
   */
  protected readonly streamedTokens = computed(() =>
    Math.round(Math.max(0, outputChars(this.morse.items()) - this.baseline()) / 4),
  );
  /** Live streaming throughput, sampled over a short rolling window. */
  protected readonly tokensPerSecond = signal<number | undefined>(undefined);
  /** Output characters already present when the run started. */
  private readonly baseline = signal(0);
  private readonly throughput: { at: number; chars: number }[] = [];

  /** Live run indicator: "Working * 3s". */
  /** Files waiting to ride with the next prompt. */
  protected readonly images = this.attachments.images;
  /** Non-image files waiting to be sent to a bot (a session uploads them instead). */
  protected readonly files = this.attachments.files;
  /** Selections/files pinned to the next prompt; they are already locked. */
  protected readonly pins = this.attachments.pins;
  /**
   * Follow-ups waiting their turn for the tab in front. The store keeps every
   * session's queue; this is only the one the composer is editing, so a tab
   * never shows another session's messages.
   */
  protected readonly queuedMessages = computed(() => this.queue.forOwner(this.tabs.composerKey()));
  /** The model the footer should name as coming next, when one is pending. */
  protected readonly nextModelName = computed(() => {
    const model = this.pendingPick()?.model;
    return model === undefined ? '' : this.pickLabel(model);
  });
  /** A queued row's model: its own stamped pick, else — for the head — the pending one. */
  protected queuedModel(item: QueuedPrompt): string {
    const model =
      item.pick?.model ??
      (this.queuedMessages()[0]?.id === item.id ? this.pendingPick()?.model : undefined);
    return model === undefined ? '' : this.pickLabel(model);
  }

  private pickLabel(model: { provider: string; id: string; name?: string }): string {
    const known = this.morse.availableModels().find(
      (option) => option.provider === model.provider && option.id === model.id,
    );
    return model.name ?? known?.name ?? model.id;
  }
  /** Whether the queued follow-ups are unfolded; the header is the toggle. */
  protected readonly queueOpen = signal(true);

  protected toggleQueue(): void {
    this.queueOpen.update((open) => !open);
  }

  /** Why the queue in front stopped draining; absent while it runs normally. */
  protected readonly queuePaused = computed(() =>
    this.queue.pausedReason(this.tabs.composerKey()),
  );

  /**
   * The asks this bot room's bots have handed to peers elsewhere, for the block
   * above the composer. A peer works in its own thread, so this room has nothing
   * to show for it until it answers.
   */
  protected readonly waitingAsks = computed<BotWaitingAsk[]>(() => {
    if (this.variant !== 'bot') {
      return [];
    }
    const id = this.morse.bot.activeId();
    return id === null ? [] : (this.morse.bot.routingFor(id)?.waiting ?? []);
  });

  /** Opens the thread a peer is working in, so a waiting row leads somewhere. */
  protected openWaitingAsk(ask: BotWaitingAsk): void {
    this.morse.openBotConversation(ask.conversationId);
  }

  /**
   * Clicking a pinned chip re-opens its file in the browser preview, where the
   * highlighted range can be dragged to edit it. VS Code has no preview — its
   * own editor is already where a selection came from.
   */
  protected openPinPreview(pin: PendingPin): void {
    // A directory has no file to preview: bring its row up in the Explorer,
    // where the tree opens its ancestors and marks the folder.
    if (pin.path.endsWith('/')) {
      if (this.morse.capabilities()?.filePreview) {
        this.shell.setLeftPane('files');
        this.tabs.revealDirectory(pin.path);
      }
      return;
    }
    if (this.morse.capabilities()?.filePreview) {
      this.tabs.openMentionFile(pin.path, pin.startLine);
    }
  }

  /**
   * The pin whose annotation the popover editor is open for, and where its ✎ sits
   * on screen — the card is anchored there rather than in a fixed spot.
   */
  protected readonly annotationPin = signal<PendingPin | undefined>(undefined);
  protected readonly annotationAnchor = signal<PopoverAnchor | undefined>(undefined);

  /** What the editor's header names, derived from the pin being edited. */
  protected readonly annotationTarget = computed<AnnotationTarget | undefined>(() => {
    const pin = this.annotationPin();
    return pin === undefined
      ? undefined
      : { path: pin.path, range: this.pinRange(pin) || undefined };
  });

  /** The markdown the editor opens with (the pin's own note, if it has one). */
  protected readonly annotationNote = computed(() => this.annotationPin()?.note ?? '');

  /** Feature flag: composer.markdown.viewMode (default off). */
  readonly markdownViewMode = signal(false);

  /** The ✎ was pressed: open the editor anchored to it. */
  protected openAnnotation(pin: PendingPin, event: Event): void {
    const element = event.currentTarget;
    if (!(element instanceof HTMLElement)) {
      return;
    }
    const rect = element.getBoundingClientRect();
    this.annotationAnchor.set({
      top: rect.top,
      left: rect.left,
      width: rect.width,
      height: rect.height,
    });
    this.annotationPin.set(pin);
  }

  /** The editor saved: the markdown (an empty one clears) goes onto the pin. */
  protected onAnnotationSave(note: string): void {
    const pin = this.annotationPin();
    if (pin !== undefined) {
      this.attachments.setPinNote(pin.id, note);
    }
    this.closeAnnotation();
  }

  protected closeAnnotation(): void {
    this.annotationPin.set(undefined);
    this.annotationAnchor.set(undefined);
  }

  /** The annotation hint on a chip: the first line, kept short. */
  protected readonly noteHint = pinNoteHint;

  /**
   * Whether this pin's note is written on the range's own chip in the code. The
   * composer's chip keeps the editor where there is no band to reach — VS Code (no
   * file tab), a binary file, or one that failed to read — so a note is never
   * stranded.
   */
  protected notesInFile(pin: PendingPin): boolean {
    // A whole file (or a folder) has no line card in the editor, so its note
    // must stay editable on the chip itself.
    if (pin.startLine === undefined) {
      return false;
    }
    const tab = this.tabs
      .tabs()
      .find((candidate): candidate is FileTab => candidate.kind === 'file' && candidate.path === pin.path);
    return noteLivesInFile({
      filePreview: this.morse.capabilities()?.filePreview === true,
      binary: tab?.binary,
      error: tab?.error,
      loading: tab?.loading,
    });
  }

  /**
   * The editor selection the host reports live: it is unlocked until the user
   * clicks it, which pins it. A payload without lines means the selection is
   * gone, and the chip goes with it.
   */
  protected readonly livePreview = this.attachments.livePreview;
  /** Entry animation offset for the locked chips that come after the live one. */
  protected readonly chipOffset = computed(() => (this.livePreview() ? 1 : 0));
  /** What clicking the live chip does, spelled out in its tooltip. */
  protected readonly lockLiveLabel = computed(() => {
    const live = this.livePreview();
    if (!live) {
      return '';
    }
    return live.startLine === undefined
      ? `Add ${live.path} to this message — it is the file in front of the editor.`
      : `Lock this selection — it stops following the editor; a new selection makes a new chip.`;
  });
  /** The file picker: the way to attach files in a host without drag and drop. */
  protected readonly pickerOpen = signal(false);
  protected readonly workspaceFiles = this.workspaceStore.files;
  protected readonly loadingFiles = this.workspaceStore.busy;
  /** Set when the picker was opened by typing `@`, so the pick lands inline. */
  private readonly mentionMode = signal(false);
  protected readonly pickerFilter = signal('');
  /** Ranked rows for the open mention picker; the composer owns the keyboard. */
  protected readonly pickerMatches = computed(() =>
    rankFiles(this.workspaceFiles(), this.pickerFilter()),
  );
  protected readonly mentionActive = signal(0);
  /**
   * The members a `@` lists, ranked the way a chat ranks them: a handle that
   * starts with what was typed comes first, then one that merely contains it, and
   * a display name is searchable too — a reader knows "Job Hunter" long before
   * they know `@job-hunter`.
   */
  protected readonly mentionMatches = computed<MentionCandidate[]>(() => {
    const needle = this.pickerFilter().trim().toLowerCase();
    if (needle.length === 0) {
      return [...this.botMembers];
    }
    const scored: { member: MentionCandidate; score: number }[] = [];
    for (const member of this.botMembers) {
      const handle = member.username.toLowerCase();
      const name = member.name.toLowerCase();
      const score = handle.startsWith(needle)
        ? 0
        : name.startsWith(needle)
          ? 1
          : handle.includes(needle) || name.includes(needle)
            ? 2
            : Number.POSITIVE_INFINITY;
      if (score !== Number.POSITIVE_INFINITY) {
        scored.push({ member, score });
      }
    }
    return scored
      .sort((left, right) => left.score - right.score || left.member.name.localeCompare(right.member.name))
      .map((entry) => entry.member);
  });
  /** How many rows the open `@` list has, members plus the broadcast words. */
  protected readonly mentionRowCount = computed(
    () => this.mentionMatches().length + (this.botBroadcast ? 2 : 0),
  );
  protected readonly canPickFiles = this.workspace.available;
  /** The host can take a file the browser read and store it on its own disk. */
  protected readonly canUpload = this.uploads.available;
  /**
   * The slash palette: Morse built-ins merged with pi's `get_commands` list.
   * `paletteFilter` mirrors the text typed after `/`.
   */
  protected readonly paletteOpen = signal(false);
  protected readonly paletteFilter = signal('');
  protected readonly paletteActive = signal(0);
  /**
   * The argument form for a prompt template, when the palette picked one that
   * declares arguments. Undefined means no form is open.
   */
  protected readonly templateRequest = signal<PromptTemplateRequest | undefined>(undefined);
  protected readonly availableCommands = this.morse.availableCommands;
  /** Rows for the open palette, already ranked; the composer owns the keyboard. */
  protected readonly paletteItems = computed<PaletteItem[]>(() => {
    // Morse's own rows are registered first and win on a name collision:
    // `/settings`, `/model`, `/new`, `/compact` route to Morse's UI and pi now
    // lists same-name builtins in its catalog (sourced from the installed pi),
    // so one palette row per name keeps the picker honest.
    const items = new Map<string, PaletteItem>();
    for (const command of BUILTIN_COMMANDS) {
      items.set(command.name, {
        id: `builtin:${command.name}`,
        label: `/${command.name}`,
        description: command.description,
        badge: 'built-in',
        icon: '›',
      });
    }
    for (const command of this.availableCommands()) {
      if (items.has(command.name)) {
        continue;
      }
      items.set(command.name, {
        id: `command:${command.name}`,
        label: `/${command.name}`,
        description: command.description,
        badge: command.source === 'builtin' ? 'pi built-in' : command.source,
        icon: '⁄',
      });
    }
    return rankPalette([...items.values()], this.paletteFilter());
  });

  /** The model chooser popover; `/model` and the footer trigger share it. */
  protected readonly modelPickerOpen = signal(false);
  /** The phone's single picker button, and the bottom sheet it opens. */
  protected readonly settingsOpen = signal(false);
  /**
   * The sheet is a settings stack: the root names the four choices, and each
   * page holds one list. A page change is a horizontal slide, not a new dialog.
   */
  protected readonly settingsPage = signal<SettingsPage>('root');
  protected readonly settingsSlide = signal<'forward' | 'back'>('forward');
  protected readonly settingsTitle = computed(() => {
    switch (this.settingsPage()) {
      case 'engine':
        return 'Agent engine';
      case 'mode':
        return 'Mode';
      case 'model':
        return 'Model';
      case 'thinking':
        return 'Thinking level';
      default:
        return 'Session options';
    }
  });
  protected readonly engineCurrentLabel = computed(
    () => this.engineOptions().find((option) => option.id === this.currentEngine())?.label ?? this.currentEngine(),
  );
  protected readonly modeCurrentLabel = computed(
    () => this.modeOptions().find((option) => option.id === this.currentMode())?.label ?? this.currentMode(),
  );
  /** Model lists can be hundreds long; the sheet keeps a filter of its own. */
  protected readonly sheetModelQuery = signal('');
  protected readonly sheetModels = computed(() => {
    const needle = this.sheetModelQuery().trim().toLowerCase();
    return needle.length === 0
      ? this.models()
      : this.models().filter((model) =>
          `${model.name} ${model.provider} ${model.id}`.toLowerCase().includes(needle),
        );
  });
  protected readonly currentModel = this.morse.model;
  /**
   * The provider of the active model. Two providers can expose a model with the
   * same display name, so the session facts bar names where the model came
   * from — never inside the trigger, whose width belongs to the model name —
   * otherwise the user has no way to tell which provider a pick landed on.
   */
  protected readonly currentProvider = computed(() => this.morse.model()?.provider ?? '');
  /** Full `provider · name` label for the trigger's tooltip. */
  protected readonly modelLabel = computed(() => {
    const model = this.morse.model();
    return model ? `${model.provider} · ${model.name}` : 'no model';
  });
  /**
   * The composer's bottom bar: one muted line of session facts — the engine
   * this session runs (fixed once the draft is sent), where its model comes
   * from, and which session it is (pi and opencode alike). Plain text on
   * purpose: anything session-scoped can join the line.
   */
  protected readonly sessionFacts = computed(() => {
    const facts: { text: string; title: string }[] = [];
    const kind = this.currentEngine();
    const engine = this.engines().find((entry) => entry.kind === kind);
    if (engine) {
      facts.push({ text: engine.label, title: `Session engine: ${engine.label}` });
    }
    const provider = this.currentProvider();
    if (provider) {
      facts.push({ text: provider, title: `Model provider: ${provider}` });
    }
    // The engine's own id when the host reports one — Morse's derived id is
    // internal bookkeeping; routerless hosts name the session by the engine's.
    const state = this.morse.state();
    const id = state.engineSessionId ?? state.sessionId;
    if (id) {
      facts.push({ text: id, title: `Session id: ${id}` });
    }
    return facts;
  });
  protected readonly canAddFiles = computed(
    () => this.canPickFiles() || this.canUpload() || this.canAttachSelection(),
  );

  /** What the `+` button will do, so its tooltip tells the truth. */
  protected readonly addFilesLabel = computed(() =>
    this.canPickFiles()
      ? 'Add files to the prompt'
      : this.canUpload()
        ? 'Upload files to the prompt'
        : 'Attach the active editor selection',
  );

  protected readonly running = computed(
    () => this.morse.state().streaming || this.morse.state().busy,
  );
  /**
   * The session this composer edits is waiting on a compaction (or a switch).
   * A prompt sent then would race the context rewrite, so it goes to this
   * session's queue. Read from per-session activity, not the host's active
   * state: another tab's compaction must not gate this composer.
   */
  protected readonly sessionBusy = computed(() => {
    const key = this.tabs.composerKey();
    return key !== undefined && this.morse.sessionActivity().get(key)?.busy === true;
  });
  /**
   * The composer folded to a single line. On a narrow window the box is a large
   * block sitting under the conversation; folding it gives the transcript the
   * room instead of covering it.
   */
  protected readonly folded = signal(false);

  protected toggleFolded(): void {
    // Folding hides the button that opened the sheet; leaving it up would strand
    // a dialog over a composer the reader just put away.
    this.closeSettings();
    this.folded.update((folded) => !folded);
  }
  /**
   * The prompt expanded to fill the window: long prompts deserve a page, not a
   * two-line slot. Same box, same draft — only its room changes.
   */
  protected readonly maximized = signal(false);

  protected toggleMaximized(): void {
    this.maximized.update((maximized) => !maximized);
    if (this.maximized()) this.folded.set(false);
    this.promptInput()?.nativeElement.focus();
  }

  /** The send shortcut the placeholder advertises, per mode. */
  protected readonly sendHint = computed(() =>
    this.maximized()
      ? 'Enter for a new line, Shift+Enter to send'
      : 'Enter to send, Shift+Enter for a new line',
  );
  /** The session variant's placeholder: what the box is waiting for, per state. */
  protected sessionPlaceholder(): string {
    if (!this.connected()) {
      return 'Waiting for a Morse host…';
    }
    if (this.agentStarting()) {
      return 'Starting the agent…';
    }
    if (this.agentError()) {
      return `Type to retry the agent… (${this.sendHint()})`;
    }
    return this.agentReady()
      ? `Ask Morse… (${this.sendHint()})`
      : `Type to start a session… (${this.sendHint()})`;
  }
  /**
   * Height the user dragged the prompt to, in px. Null keeps the stylesheet's
   * small default; a drag pins the box and the text scrolls inside it.
   */
  protected readonly dragHeight = signal<number | null>(null);

  protected onResizeStart(event: PointerEvent): void {
    const startY = event.clientY;
    const measured = this.promptInput()?.nativeElement.getBoundingClientRect().height ?? 0;
    const startHeight = this.dragHeight() ?? (measured > 0 ? measured : 60);
    startResize(event, {
      value: (pointer) =>
        Math.min(Math.max(startHeight + (startY - pointer.clientY), 60), window.innerHeight - 200),
      preview: (height) => this.dragHeight.set(Math.round(height)),
      commit: (height) => this.dragHeight.set(Math.round(height)),
    });
  }
  /**
   * The run clock is the shell's, not this component's: the composer is torn
   * down by a file tab, the bot column or a closed session tab, and the count
   * has to continue where it was. Keyed by the tab in front (`composerKey`): a
   * session id, or a draft tab's id before the first prompt names the session.
   * A file tab resolves to the session that owns it, so its clock is that
   * session's.
   */
  protected readonly elapsed = computed(() => {
    this.tick();
    const ms = this.clock.elapsed(this.tabs.composerKey(), Date.now());
    // Stay quiet for the first second; "0ms" would only flicker.
    return ms < 1000 ? '' : formatDuration(ms);
  });

  private readonly tick = signal(0);

  constructor() {
    // The model chooser is this component's state, so this is where its shortcut
    // is bound. Nothing to choose means nothing to open, and the help dialog
    // says so instead of offering a key that does nothing.
    const unbind = this.shortcuts.bind(
      'model.pick',
      () => this.toggleModelPicker(),
      () => this.models().length > 0,
    );
    this.destroyRef.onDestroy(unbind);

    // The reload warning and error name the session and engine that produced
    // them, and the shell keeps one composer across sessions. A switch makes both
    // stale: a count from the old session must never authorize a forced reload
    // for the new one. The first run only records the baseline — nothing has
    // changed yet, so it must not clear a notice already on screen.
    let reloadKey: string | undefined;
    effect(() => {
      const key = `${this.morse.state().sessionId ?? ''}\u0000${this.currentEngine()}`;
      untracked(() => {
        if (reloadKey === undefined) {
          reloadKey = key;
          return;
        }
        if (key === reloadKey) {
          return;
        }
        reloadKey = key;
        this.reloadWarning.set(undefined);
        this.reloadError.set(false);
      });
    });

    // A draft tab restores its persisted composition when it comes to the
    // front: the host saved the picks under this tab's key, and the host's
    // draft memory follows the tab in front, so replaying here is what makes
    // the pickers show the last choice on reload, reconnect or device change.
    // The replay sends one half per pass and stops when the host matches, so
    // an engine switch lands before the mode and model picked under it.
    effect(() => {
      const key = this.draftKey();
      const card = key === undefined ? undefined : this.morse.draftCards()[key];
      const state = this.morse.state();
      untracked(() => {
        if (key !== undefined && card !== undefined) {
          this.replayDraftCard(key, card, state);
        }
      });
    });

    // A dropped file becomes an `@mention` in the text, so the user can still
    // edit what is about to be sent instead of it being sent behind their back.
    effect(() => {
      const mentions = this.attachments.mentions();
      if (mentions.length === 0) {
        return;
      }
      const added = this.attachments.takeMentions();
      const block = added.map((path) => (path.startsWith('@') ? path : `@${path}`)).join('\n');
      this.drafts.updateText((value) =>
        value.trim().length === 0 ? block : `${value.trimEnd()}\n${block}`,
      );
      const input = this.promptInput()?.nativeElement;
      input?.focus();
    });

    // Selections the host pinned itself (the title-bar attach command) land in
    // the same strip an in-composer pin would, so there is one flow, not two.
    this.morse.onContextSelection((pin) => {
      this.attachments.pin(pin);
      this.attachments.say('info', 'Selection pinned to this message.');
    });

    // Live selection previews arrive continuously while the user drags; the
    // store deduplicates field-by-field, so identical updates never re-render.
    this.morse.onContextSelectionLive((preview) => this.attachments.setLivePreview(preview));

    // A fork hands the forked prompt back: the text lands in the editor and its
    // attachments in the strip, so the user continues the new branch without
    // retyping what they branched from.
    this.morse.onComposerSeed((seed) => {
      this.drafts.setText(seed.text);
      this.syncInputValue();
      this.relayDraft(seed.text);
      this.attachments.seed(seed.images ?? [], seed.pins ?? []);
    });

    // The run's start belongs to the shell (`RunClock`): it anchors every live
    // session the moment the host reports it, so leaving this tab — or closing
    // it — never restarts the count. This effect seeds a draft the activity map
    // cannot name yet and releases the clock when the run in front is over.
    effect((onCleanup) => {
      const key = this.tabs.composerKey();
      // Tracking `key` re-runs this on a tab switch even while `running` stays
      // true, so the timer and baseline always describe the tab in front.
      if (!this.running() || key === undefined) {
        this.tokensPerSecond.set(undefined);
        this.throughput.length = 0;
        return;
      }
      // Untracked: the clock's own signal is read by the elapsed computed, and
      // tracking it here would make starting a run re-run this effect, whose
      // cleanup releases that start — a loop on a host that sends no activity.
      untracked(() => this.clock.start(key));
      this.baseline.set(untracked(() => outputChars(this.morse.items())));
      this.tokensPerSecond.set(undefined);
      this.throughput.length = 0;
      const handle = setInterval(() => {
        this.tick.update((value) => value + 1);
        this.sampleThroughput();
      }, 500);
      onCleanup(() => {
        clearInterval(handle);
        // Release this tab's start once its run is over, so a later run starts
        // fresh. A `sessionActivity` entry for a still-running background tab
        // says "not over", which is what keeps a switch from clearing it; a host
        // that never emits activity has no entry, and its run has stopped (the
        // effect re-ran), so clearing is right either way.
        untracked(() => this.clock.release(key));
      });
    });
  }

  protected onInput(event: Event): void {
    const target = event.target as HTMLTextAreaElement;
    this.drafts.setText(target.value);
    // The words, relayed to the other devices viewing this session. Only real
    // input is sent; restoring a draft at boot never pushes it back.
    this.relayDraft(target.value);
    this.refreshMentionQuery(target.value, target.selectionStart);
    this.refreshPaletteQuery(target.value, target.selectionStart);
  }

  /**
   * Relays the composer’s text for the tab in front; a no-op without a shared
   * host. A pinned bot room relays under its own key — the strip’s key names
   * the code session behind the bot view, and relaying under it would write
   * the bot’s words into that session’s draft on the other device.
   */
  private relayDraft(text: string): void {
    this.sync.draft(this.drafts.pinnedKey() ?? this.tabs.composerKey(), text);
  }

  /**
   * Empties the box and tells the other devices at once. Every path that sends
   * or consumes the words goes through here: a sent line that the host still
   * holds as a draft would otherwise come back on the next device, staler than
   * the conversation it was sent to.
   */
  private clearDraft(): void {
    this.drafts.setText('');
    this.relayDraft('');
  }

  protected onKeydown(event: KeyboardEvent): void {
    // While the slash palette is open it owns the navigation keys. Enter runs the
    // highlighted row, Tab inserts it, and Escape puts the token back the way it
    // was — the caret itself never leaves the prompt.
    if (this.paletteOpen()) {
      const items = this.paletteItems();
      switch (event.key) {
        case 'Escape':
          event.preventDefault();
          this.onPaletteClose();
          return;
        case 'ArrowDown':
          event.preventDefault();
          this.paletteActive.update((index) => Math.min(index + 1, Math.max(0, items.length - 1)));
          return;
        case 'ArrowUp':
          event.preventDefault();
          this.paletteActive.update((index) => Math.max(0, index - 1));
          return;
        case 'Tab': {
          const chosen = items[this.paletteActive()];
          event.preventDefault();
          if (chosen) {
            this.activatePalette(chosen.id, 'insert');
          }
          return;
        }
        case 'Enter': {
          if (event.isComposing) {
            return;
          }
          const chosen = items[this.paletteActive()];
          if (chosen) {
            event.preventDefault();
            this.activatePalette(chosen.id, event.shiftKey ? 'insert' : 'run');
            return;
          }
          // No match: fall through so Enter still sends whatever was typed.
          break;
        }
        default:
          return;
      }
    }
    // While the mention picker is open it consumes the navigation keys, but the
    // caret stays in the prompt — so `@query` is typed here, not in the popup.
    // The `@` list is open: it owns the navigation keys in both modes, and the
    // caret stays in the prompt, so the query is typed there rather than here.
    if (this.pickerOpen() && this.variant === 'bot') {
      const count = this.mentionRowCount();
      switch (event.key) {
        case 'Escape':
          event.preventDefault();
          this.onPickerClose();
          return;
        case 'ArrowDown':
          event.preventDefault();
          this.mentionActive.update((index) => Math.min(index + 1, Math.max(0, count - 1)));
          return;
        case 'ArrowUp':
          event.preventDefault();
          this.mentionActive.update((index) => Math.max(0, index - 1));
          return;
        case 'Tab':
        case 'Enter': {
          const handle = this.mentionHandleAt(this.mentionActive());
          if (handle !== undefined) {
            event.preventDefault();
            this.onPickMention(handle);
            return;
          }
          // Nothing to choose: Enter still sends, Tab stays inert.
          if (event.key === 'Tab') {
            event.preventDefault();
          }
          return;
        }
        default:
          return;
      }
    }
    if (this.pickerOpen()) {
      const items = this.pickerMatches();
      switch (event.key) {
        case 'Escape':
          event.preventDefault();
          this.onPickerClose();
          return;
        case 'ArrowDown':
          event.preventDefault();
          this.mentionActive.update((index) => Math.min(index + 1, Math.max(0, items.length - 1)));
          return;
        case 'ArrowUp':
          event.preventDefault();
          this.mentionActive.update((index) => Math.max(0, index - 1));
          return;
        case 'Tab':
        case 'Enter': {
          const chosen = items[this.mentionActive()];
          if (chosen) {
            event.preventDefault();
            this.onPickFile(chosen, event.shiftKey);
            return;
          }
          // No match: Enter still sends, Tab stays inert.
          if (event.key === 'Tab') {
            event.preventDefault();
          }
          return;
        }
        default:
          return;
      }
    }
    // Escape shrinks a maximized prompt back to the dock. Pickers above
    // consumed their own Escape first, so this only fires with none open.
    if (event.key === 'Escape' && this.maximized()) {
      event.preventDefault();
      this.maximized.set(false);
      return;
    }
    // Maximized, the prompt behaves like a page: Enter writes a line and
    // sending takes Shift+Enter (or the Send button). Docked, Enter sends.
    const enterSends = this.maximized()
      ? event.shiftKey || event.ctrlKey || event.metaKey
      : !event.shiftKey;
    if (event.key === 'Enter' && enterSends && !event.isComposing) {
      event.preventDefault();
      // A model pick's thinking levels are still being read: the send would be
      // held by the host anyway, and looking like it left with the previous
      // model's level is the confusion. Do nothing until the pick settles. The
      // bot variant has no such pick.
      if (this.variant !== 'bot' && !this.settingsSettled()) {
        return;
      }
      this.sendWith(this.streaming() ? 'steer' : 'new');
    }
  }

  /** The Send button: the same hold Enter takes while a model pick settles. */
  protected onSendClick(): void {
    // The bot variant has no model pick of its own to settle.
    if (this.variant !== 'bot' && !this.settingsSettled()) {
      return;
    }
    this.sendWith('new');
  }

  /** A bot line: trimmed, emitted once, and the box emptied. Blank is a no-op. */
  private sendBotLine(): void {
    const text = this.drafts.text().trim();
    const images = this.attachments.takeImages();
    const files = this.attachments.takeFiles();
    if (text.length === 0 && images.length === 0 && files.length === 0) {
      this.promptInput()?.nativeElement.focus();
      return;
    }
    this.clearDraft();
    this.syncInputValue();
    // The line left: an `@` list still open would be filtering text that is gone.
    this.pickerOpen.set(false);
    this.mentionMode.set(false);
    this.pickerFilter.set('');
    this.mentionActive.set(0);
    this.botSend.emit({ text, images, files });
  }

  protected sendWith(mode: PromptMode): void {
    // A compaction in this conversation holds its line; Enter and the button
    // both come through here, so neither can slip past the disabled controls.
    if (this.variant === 'bot' && this.botCompacting) {
      return;
    }
    // The bot variant's line is the whole prompt: no slash commands, no
    // attachments, nothing for a session to expand. A blank line sends nothing.
    if (this.variant === 'bot') {
      this.sendBotLine();
      return;
    }
    // The restore's safety net: while the previous session is still travelling
    // back, a prompt must not open a throwaway conversation in front of it. The
    // composer is unmounted behind the restoring screen, so this guards the race
    // at the edges of the state flip rather than a click the user can make.
    if (this.restore.isRestoring()) {
      return;
    }
    let value = this.drafts.text().trim();
    this.unroutedPiBuiltin.set(undefined);
    // `/compact <instructions>` is the same destructive action as the bare built-in,
    // only with the user's words attached — it must not slip past the confirmation by
    // riding along as a prompt.
    const instructions = compactInstructions(value);
    if (instructions !== undefined) {
      this.clearDraft();
      this.shell.requestCompact(instructions, this.tabs.composerKey());
      return;
    }
    // A bare built-in (`/new`, `/compact`, `/settings`, `/model`) is an action,
    // not a prompt pi can run — the TUI keeps those commands out of the wire.
    const builtin = builtinName(value);
    if (builtin) {
      this.clearDraft();
      this.runBuiltin(builtin);
      return;
    }
    // A `/name` (or `/name <arg>`) naming a pi builtin: routed — model and
    // thinking through the same services the footer uses — or, for ones Morse
    // does not route yet, the notice chip. pi's RPC would run a bare `/name` as
    // literal prompt text, so none of it reaches the wire.
    const typedSlash = /^\/([\w:-]+)(?:[ \t]+(.*))?$/.exec(value);
    if (typedSlash !== null) {
      const [typedName, typedArgument] = [typedSlash[1] ?? '', typedSlash[2]?.trim() || undefined];
      const piBuiltin = this.availableCommands().find(
        (candidate) => candidate.source === 'builtin' && candidate.name === typedName,
      );
      if (piBuiltin) {
        this.clearDraft();
        this.runPiBuiltin(piBuiltin, typedArgument);
        return;
      }
    }
    // A `/template` draft is expanded before it leaves the composer, so the agent
    // and the transcript get the body, never the bare token. The palette already
    // does this for its rows; Enter has to do it too when the palette was not open
    // (a stale command list, a restored draft, a pasted command).
    const expanded = this.expandTemplateDraft(value);
    if (expanded === 'form') {
      return;
    }
    if (expanded !== undefined) {
      value = expanded;
    }
    const images = this.attachments.takeImages();
    const pins = this.attachments.takePins();
    if (value.length === 0 && images.length === 0 && pins.length === 0) {
      this.promptInput()?.nativeElement.focus();
      return;
    }
    // The prompt carries the user's words; images and pins go as attachments —
    // the agent gets an `@path` mention for a pin, never a copied blob. The
    // live preview is a preview only: unlocking it was never done, so a
    // selection that was shown but not locked does not ride along.
    // Compaction owns the conversation until it finishes: a prompt typed now
    // waits in this session's queue instead of racing the context rewrite.
    // The key is this tab's conversation, never the host's active one, so a
    // prompt cannot leak into another tab's session. A draft tab has no session
    // to name, though: the wire spells "the session in front" as no key at all,
    // and the host lazily opens the draft — an addressed `draft-N` names no
    // live session, so the host would drop the prompt (the first send of every
    // new session silently died that way).
    const front = this.tabs.activeTab();
    const owner =
      front?.kind === 'session' && front.draft === true ? undefined : this.tabs.composerKey();
    if (this.sessionBusy()) {
      this.sync.enqueue({ text: value, images, pins }, owner);
    } else if (mode === 'followUp' && this.running()) {
      // A follow-up is queued, not sent: the reader gets to see, edit or drop it
      // before it runs, instead of it disappearing into pi's invisible queue.
      this.sync.enqueue({ text: value, images, pins }, this.tabs.composerKey());
    } else {
      // While idle (`followUp` won the race with the run ending) a queued kind
      // makes no sense: pi should start a fresh turn.
      this.morse.prompt(value, mode === 'followUp' ? 'new' : mode, images, pins, owner);
    }
    this.attachments.setLivePreview(null);
    this.clearDraft();
  }

  /** Puts a queued follow-up back in the composer, attachments and all. */
  protected editQueued(item: QueuedPrompt): void {
    this.sync.remove(this.tabs.composerKey(), item);
    this.drafts.setText(item.text);
    this.relayDraft(item.text);
    this.syncInputValue();
    this.attachments.seed(item.images, item.pins);
    this.promptInput()?.nativeElement.focus();
  }

  /** Runs a queued follow-up now: steering it when a run is in flight. */
  protected sendQueued(item: QueuedPrompt): void {
    // The queue's Send is hidden while compaction runs; keep the guard here too
    // so a click racing the state update cannot send into the rewrite.
    if (this.sessionBusy()) {
      return;
    }
    this.sync.sendNow(
      this.tabs.composerKey(),
      item,
      this.running() ? 'steer' : 'new',
    );
  }

  protected removeQueued(item: QueuedPrompt): void {
    this.sync.remove(this.tabs.composerKey(), item);
  }

  /**
   * The paused banner's first choice: continue the answer the reader stopped.
   * The prompt goes through the normal path (which can reopen a cold session);
   * clearing the pause lets the queue drain when that run finishes naturally.
   */
  protected continueAnswer(): void {
    const owner = this.tabs.composerKey();
    const text = 'Continue from where you stopped.';
    if (this.sessionBusy()) {
      // The same rule as the composer's Send: a compaction owns the session,
      // so this prompt waits in the queue instead of steering the rewrite.
      this.sync.enqueue({ text, images: [], pins: [] }, owner);
    } else {
      this.morse.prompt(text, 'new', undefined, undefined, owner);
    }
    this.sync.resume(owner);
  }

  /** The paused banner's second choice: run the queue head now. */
  protected continueQueue(): void {
    this.sync.continueQueue(this.tabs.composerKey());
  }

  /**
   * A CDK drop on the queue: the dragged follow-up takes the slot the placeholder
   * is on. CDK never mutates the data, so `currentIndex` still indexes the list as
   * it was when the drag started — the row sitting there is where it landed.
   */
  protected onQueueDrop(event: CdkDragDrop<readonly QueuedPrompt[]>): void {
    const dragged = event.item.data as QueuedPrompt | undefined;
    const target = event.container.data[event.currentIndex];
    if (dragged !== undefined && target !== undefined) {
      this.sync.move(this.tabs.composerKey(), dragged.id, target.id);
    }
  }

  /** The live chip is a preview until clicked: locking pins its final numbers. */
  protected lockLive(): void {
    const live = this.livePreview();
    this.attachments.lockLivePreview();
    this.attachments.say(
      'info',
      live?.startLine === undefined
        ? 'File added to this message.'
        : 'Selection locked to this message.',
    );
  }

  /** Dismisses the unlocked preview; the next selection brings a new chip. */
  protected dismissLive(): void {
    this.attachments.setLivePreview(null);
  }

  /** Pasted media is the fastest way in, so treat it like a drop. */
  protected onPaste(event: ClipboardEvent): void {
    const files = Array.from(event.clipboardData?.files ?? []).filter(
      (file) => modalityForMime(file.type) !== undefined,
    );
    if (files.length === 0) {
      return;
    }
    // A bot's model is the gate, not the variant: a vision model takes a pasted
    // screenshot the same way a code session does; warn-but-allow routes the
    // refused kinds to workspace bytes instead of failing later in the engine.
    if (this.variant === 'bot') {
      for (const file of files) {
        const modality = modalityForMime(file.type);
        if (modality !== undefined) {
          this.botAcceptsMedia(modality);
        }
      }
    }
    event.preventDefault();
    if (this.variant === 'bot') {
      void this.importBotFiles(files);
      return;
    }
    void this.importSessionPaste(files).then((report) => {
      if (report.attached > 0) {
        const noun = files.some((file) => !file.type.startsWith('image/'))
          ? `pasted file${report.attached === 1 ? '' : 's'}`
          : `pasted image${report.attached === 1 ? '' : 's'}`;
        const note = files.some((file) => this.engineUnsupportedMedia(file.type))
          ? ' · note: the engines don’t take video/audio natively yet — it rides as a file the model can open'
          : '';
        this.attachments.say('info', `${report.attached} ${noun} attached${note}`);
      }
      if (report.skipped.length > 0) {
        this.attachments.say('warn', `could not attach ${report.skipped.join(', ')}`);
      }
    });
  }

  /** A session paste: inline media the model takes, uploads for the rest. */
  private async importSessionPaste(files: readonly File[]): Promise<{ attached: number; skipped: string[] }> {
    const inline = files.filter((file) => this.sessionAcceptsMedia(file.type));
    const rest = files.filter((file) => !this.sessionAcceptsMedia(file.type));
    const report = await this.attachments.accept(inline);
    const uploaded = rest.length > 0 ? await this.uploads.upload([...rest]) : { added: [], failed: [] };
    this.attachments.addMentions(uploaded.added.map((file) => file.path));
    return { attached: report.attached + uploaded.added.length, skipped: [...report.skipped, ...uploaded.failed] };
  }

  /** Whether the session's current model takes this mime inline (unknown allows). */
  private sessionAcceptsMedia(mimeType: string): boolean {
    const modality = modalityForMime(mimeType);
    if (modality === undefined) {
      return false;
    }
    const input = this.currentModel()?.input;
    if (input === undefined) {
      return true;
    }
    return input.includes(modality);
  }

  /** The attachment chip's kind, so video/audio paints a player instead of `<img>`. */
  protected mediaKind(mimeType: string): 'image' | 'video' | 'audio' | 'file' {
    const modality = modalityForMime(mimeType);
    return modality === 'image' || modality === 'video' || modality === 'audio' ? modality : 'file';
  }

  /** The file dialog's accept hint: what the current model can take inline. */
  protected fileAccept(): string {
    const input =
      this.variant === 'bot' ? this.botInlineModalities() : this.currentModel()?.input;
    if (input === undefined) {
      return 'image/*,video/*,audio/*,application/pdf';
    }
    const parts: string[] = [];
    if (input.includes('image')) {
      parts.push('image/*');
    }
    if (input.includes('video')) {
      parts.push('video/*');
    }
    if (input.includes('audio')) {
      parts.push('audio/*');
    }
    if (input.includes('pdf')) {
      parts.push('application/pdf');
    }
    return parts.length > 0 ? parts.join(',') : 'image/*,video/*,audio/*,application/pdf';
  }

  /** Modalities some bot member takes inline; unknown members allow everything. */
  private botInlineModalities(): ModelOption['input'] | undefined {
    const media = this.botMedia();
    const allowed = (['image', 'video', 'audio', 'pdf'] as const).filter(
      (modality) => media[modality] !== false,
    );
    return allowed as ModelOption['input'];
  }

  protected removeImage(id: string): void {
    this.attachments.remove(id);
  }

  protected removePin(id: string): void {
    // A removed chip must not leave its annotation editor behind pointing at a
    // pin that no longer exists.
    if (this.annotationPin()?.id === id) {
      this.closeAnnotation();
    }
    this.attachments.removePin(id);
  }

  protected preview(image: PendingImage): string {
    return `data:${image.mimeType};base64,${image.data}`;
  }

  /**
   * Stop is destructive — it drops the turn in flight — so it asks first. The button
   * sits beside Steer and Follow up, and a stray press used to end the run outright;
   * the dialog puts Cancel under the cursor instead. Steering and follow-ups stay
   * ungated: they queue, and a queued message can be cancelled.
   */
  protected abort(): void {
    this.shell.requestStop();
  }

  /**
   * Pins the active editor selection as an attachment chip. The host only
   * reports; the chip rides with the next message as a `@path:start-end` or
   * `@path:start:col-end:col` mention, exactly like a picked file would.
   *
   * The ⧉ shortcut and the live chip do the same thing — lock the current
   * selection — so when the host already streams the live preview there is no
   * round trip: locking what is on screen is instant. Only hosts without live
   * selection take the snapshot path.
   */
  protected attachSelection(): void {
    if (this.livePreview()) {
      this.lockLive();
      return;
    }
    void this.requestSelectionSnapshot().then((snapshot) => {
      if (!snapshot || snapshot.selection === undefined) {
        this.attachments.say('warn', 'Select some text in the editor first.');
        return;
      }
      const selection = snapshot.selection;
      this.attachments.pin({
        path: snapshot.path ?? '',
        startLine: selection.startLine,
        endLine: selection.endLine,
        startColumn: selection.startColumn,
        endColumn: selection.endColumn,
        characters: selection.characters,
        text: selection.text,
      });
      this.attachments.say('info', 'Selection pinned to this message.');
    });
  }

  /**
   * `+` does the host-appropriate thing: a workspace host opens the `@mention`
   * picker inline, a browser host opens the OS file dialog (a browser cannot hand
   * out a path, so the host stores the file and answers with a mention), and a
   * host with neither falls back to pinning the editor selection.
   */
  protected onAddFiles(): void {
    // A bot conversation has no workspace to name files from, so `+` is the file
    // dialog itself: images become prompt content, the rest becomes bytes the
    // host writes into the bot's own workspace.
    if (this.variant === 'bot') {
      this.openFileDialog();
      return;
    }
    if (this.canPickFiles()) {
      this.openMentionPicker();
      return;
    }
    if (this.canUpload()) {
      this.openFileDialog();
      return;
    }
    this.attachSelection();
  }

  /**
   * The OS file dialog, shared by bot `+` and the code session's upload button —
   * the one way to attach a file where the browser cannot paste or drop one.
   */
  protected openFileDialog(): void {
    this.fileInput()?.nativeElement.click();
  }

  /**
   * Appends `@` and opens the picker, so filtering happens in the same box the
   * message is typed in.
   */
  private openMentionPicker(): void {
    if (this.pickerOpen()) {
      this.onPickerClose();
      return;
    }
    const value = this.drafts.text();
    const separator = value.length > 0 && !/\s$/.test(value) ? ' ' : '';
    this.drafts.setText(`${value}${separator}@`);
    const input = this.promptInput()?.nativeElement;
    if (input) {
      // Angular updates `[value]` on the next change detection; the caret has to
      // move now, so the DOM value is set here too.
      const next = this.drafts.text();
      input.value = next;
      input.focus();
      input.setSelectionRange(next.length, next.length);
    }
    this.mentionMode.set(true);
    this.pickerFilter.set('');
    this.mentionActive.set(0);
    this.pickerOpen.set(true);
    this.workspace.ensureLoaded();
  }

  /** Native file dialog result: media rides as attachments, the rest is uploaded. */
  protected onFilesChosen(event: Event): void {
    const input = event.target as HTMLInputElement | null;
    const files = Array.from(input?.files ?? []);
    if (input) {
      // Clear it so choosing the same file twice fires `change` again.
      input.value = '';
    }
    if (files.length === 0) {
      return;
    }
    if (this.variant === 'bot') {
      void this.importBotFiles(files);
      return;
    }
    void this.importFiles(
      files.filter((file) => this.sessionAcceptsMedia(file.type)),
      files.filter((file) => !this.sessionAcceptsMedia(file.type)),
    );
  }

  /** Media the engines cannot deliver natively yet: pi's RPC is image-only and
   * OpenCode's server rejects video/audio (anomalyco/opencode#21273). It still
   * rides along as a file the model can open — this note says so, so the engine
   * limit is not read as a Morse limit. */
  private engineUnsupportedMedia(mimeType: string): boolean {
    const modality = modalityForMime(mimeType);
    return modality === 'video' || modality === 'audio';
  }

  /**
   * Attaches what the reader chose for a bot: media the model takes goes inline,
   * media it does not take waits as workspace bytes instead (warn but allow),
   * and everything else waits as bytes too — so the bot can open any file once
   * the host has put it on its disk.
   */
  private async importBotFiles(files: readonly File[]): Promise<void> {
    const refused = files.filter((file) => {
      const modality = modalityForMime(file.type);
      return modality !== undefined && this.botInlineRefused(modality);
    });
    const inline = files.filter(
      (file) => !refused.includes(file) && modalityForMime(file.type) !== undefined,
    );
    const report = await this.attachments.acceptFiles(files, inline);
    const parts: string[] = [];
    if (refused.length > 0) {
      parts.push(`this bot’s model takes text only, so ${refused.length} media file${refused.length === 1 ? '' : 's'} attached as a file instead`);
    }
    if (inline.length > 0) {
      parts.push(`${inline.length} media file${inline.length === 1 ? '' : 's'} attached`);
    }
    const fallbackAttached = report.attached - inline.length - refused.length;
    if (fallbackAttached > 0) {
      parts.push(`${fallbackAttached} file${fallbackAttached === 1 ? '' : 's'} attached`);
    }
    if (report.skipped.length > 0) {
      parts.push(`could not attach ${report.skipped.join(', ')}`);
    }
    if (files.some((file) => this.engineUnsupportedMedia(file.type))) {
      parts.push('note: the engines don’t take video/audio natively yet — it rides as a file the model can open');
    }
    if (parts.length > 0) {
      this.attachments.say(refused.length > 0 || report.skipped.length > 0 ? 'warn' : 'info', parts.join(' · '));
    }
  }

  /** Drops a pending file chip. */
  protected removeFile(id: string): void {
    this.attachments.removeFile(id);
  }

  private async importFiles(images: File[], others: File[]): Promise<void> {
    const report = await this.attachments.accept(images);
    const uploaded =
      others.length > 0 ? await this.uploads.upload(others) : { added: [], failed: [] };
    this.attachments.addMentions(uploaded.added.map((file) => file.path));

    const parts: string[] = [];
    if (report.attached > 0) {
      parts.push(`${report.attached} media file${report.attached === 1 ? '' : 's'} attached`);
    }
    if (uploaded.added.length > 0) {
      parts.push(`${uploaded.added.length} file${uploaded.added.length === 1 ? '' : 's'} uploaded`);
    }
    const failed = [...report.skipped, ...uploaded.failed];
    if (failed.length > 0) {
      parts.push(`could not attach ${failed.join(', ')}`);
    }
    if ([...images, ...others].some((file) => this.engineUnsupportedMedia(file.type))) {
      parts.push('note: the engines don’t take video/audio natively yet — it rides as a file the model can open');
    }
    if (parts.length > 0) {
      const nothingWorked = report.attached === 0 && uploaded.added.length === 0;
      this.attachments.say(nothingWorked ? 'warn' : 'info', parts.join(' · '));
    }
  }

  /**
   * Typing `@` opens the same picker, filtered by what follows it — the hint in
   * the toolbar promises this, so it has to work.
   */
  private refreshMentionQuery(value: string, caret: number | null): void {
    if (this.variant === 'bot') {
      this.refreshBotMentionQuery(value, caret);
      return;
    }
    if (!this.canPickFiles()) {
      return;
    }
    const before = value.slice(0, caret ?? value.length);
    const match = /(?:^|\s)@([\w./-]*)$/.exec(before);
    if (!match) {
      if (this.mentionMode()) {
        this.pickerOpen.set(false);
        this.mentionMode.set(false);
      }
      return;
    }
    // The query changed, so the highlight starts over at the top hit.
    if (match[1] !== this.pickerFilter()) {
      this.mentionActive.set(0);
    }
    this.mentionMode.set(true);
    this.pickerFilter.set(match[1] ?? '');
    this.pickerOpen.set(true);
    this.workspace.ensureLoaded();
  }

  /**
   * The bot conversation's `@`: a handle being typed at a word boundary opens the
   * member list, filtered by what follows it, and a space (or a backspace past the
   * `@`) closes it instead of leaving a dead popup behind.
   *
   * The token allows `-` and `_` because a handle may contain them — the wizard
   * enforces `[a-z0-9][a-z0-9_-]{0,31}` — so `@job-h` keeps matching `job-hunter`
   * rather than splitting at the dash.
   */
  private refreshBotMentionQuery(value: string, caret: number | null): void {
    if (this.botMembers.length === 0) {
      return;
    }
    const before = value.slice(0, caret ?? value.length);
    const match = /(?:^|\s)@([\w-]*)$/.exec(before);
    if (!match) {
      if (this.mentionMode()) {
        this.pickerOpen.set(false);
        this.mentionMode.set(false);
      }
      return;
    }
    if (match[1] !== this.pickerFilter()) {
      this.mentionActive.set(0);
    }
    this.mentionMode.set(true);
    this.pickerFilter.set(match[1] ?? '');
    this.pickerOpen.set(true);
  }

  /**
   * Writes the chosen handle over the `@token` being typed, leaving the caret after
   * a space so the next word is a new word — exactly what typing it by hand would
   * leave behind.
   */
  protected onPickMention(handle: string): void {
    const value = this.drafts.text();
    const caret = this.promptInput()?.nativeElement.selectionStart ?? value.length;
    const before = value.slice(0, caret);
    const after = value.slice(caret);
    const replaced = before.replace(/(^|\s)@([\w-]*)$/, `$1@${handle} `);
    this.drafts.setText(`${replaced}${after}`);
    this.pickerOpen.set(false);
    this.mentionMode.set(false);
    this.pickerFilter.set('');
    this.mentionActive.set(0);
    this.syncInputValue();
    const input = this.promptInput()?.nativeElement;
    if (input) {
      input.focus();
      input.setSelectionRange(replaced.length, replaced.length);
    }
  }

  /**
   * Typing `/` at the start of a line opens the command palette, filtered by the
   * token that follows — the toolbar hint promises it. Built-ins and pi's own
   * commands share one list; Enter runs, Tab inserts.
   */
  private refreshPaletteQuery(value: string, caret: number | null): void {
    // The palette (and its `/` affordance) belongs to a code session.
    if (this.variant === 'bot') {
      return;
    }
    const before = value.slice(0, caret ?? value.length);
    const match = /(?:^|\n)\s*\/([\w:-]*)$/.exec(before);
    if (!match) {
      if (this.paletteOpen()) {
        this.paletteOpen.set(false);
      }
      return;
    }
    if (match[1] !== this.paletteFilter()) {
      this.paletteActive.set(0);
    }
    this.paletteFilter.set(match[1] ?? '');
    if (!this.paletteOpen()) {
      // pi caches prompt templates at spawn, so ask the host to re-read them the
      // moment the palette opens: a template added or edited since then is there
      // by the time the reader finishes typing.
      this.morse.refreshCommands();
    }
    this.paletteOpen.set(true);
    // A stale notice for an earlier pick should not outlive the reader going
    // back to the palette.
    this.unroutedPiBuiltin.set(undefined);
  }

  /** Runs (`run`) or inserts (`insert`) the highlighted palette row. */
  protected activatePalette(id: string, intent: 'run' | 'insert'): void {
    if (id.startsWith('builtin:')) {
      const name = id.slice('builtin:'.length);
      if (name === 'model') {
        this.stripSlashToken();
        this.closePalette();
        this.openModelPicker();
        return;
      }
      this.stripSlashToken();
      this.closePalette();
      this.runBuiltin(name);
      return;
    }
    if (id.startsWith('command:')) {
      const name = id.slice('command:'.length);
      if (intent === 'run') {
        const command = this.availableCommands().find((candidate) => candidate.name === name);
        if (command?.source === 'builtin') {
          this.stripSlashToken();
          this.closePalette();
          this.runPiBuiltin(command);
          return;
        }
        if (command?.template !== undefined) {
          const form = promptTemplateForm(command.template);
          if (form !== undefined) {
            // The template declares arguments: a bare `/name` would leave them
            // empty, so collect them — and any extra — in the form first.
            this.stripSlashToken();
            this.clearDraft();
            this.closePalette();
            this.openTemplate({ name, description: command.description, form });
            return;
          }
          // No arguments to collect. Expand here as well instead of handing pi
          // `/name`: a template added after spawn is not in pi's cache, and an
          // edited body must reach the agent without a pi reload.
          this.stripSlashToken();
          this.clearDraft();
          this.closePalette();
          this.sendTemplate(readPromptTemplate(command.template).body);
          return;
        }
        // No body to expand (the file could not be read): pi expands skills and
        // templates server-side, so the bare `/name` is the whole prompt; pending
        // attachments belong to the user's next one.
        this.stripSlashToken();
        this.clearDraft();
        this.closePalette();
        this.morse.prompt(`/${name}`, this.streaming() ? 'steer' : 'new');
        return;
      }
      this.replaceSlashToken(`/${name} `);
      this.closePalette();
    }
  }

  /**
   * The expanded body of a `/command` draft that names a prompt template, or
   * `'form'` when the template declares arguments and none were typed (the form
   * opens instead), or `undefined` when the draft is not a template invocation.
   *
   * Built-ins are handled before this; a skill or extension command has no body
   * Morse can read, so it stays a bare `/name` — pi expands those itself.
   */
  private expandTemplateDraft(value: string): string | 'form' | undefined {
    const match = /^\/([\w:-]+)(?:[ \t]+(.*))?$/.exec(value);
    if (match === null) {
      return undefined;
    }
    const name = match[1] ?? '';
    const args = (match[2] ?? '').trim();
    const command = this.availableCommands().find(
      (candidate) => candidate.name === name && candidate.source === 'prompt',
    );
    if (command?.template === undefined) {
      return undefined;
    }
    const form = promptTemplateForm(command.template);
    if (form !== undefined && args.length === 0) {
      // The template declares arguments and a bare `/name` would leave them
      // empty, so collect them — and any extra — in the form first.
      this.clearDraft();
      this.syncInputValue();
      this.openTemplate({ name, description: command.description, form });
      return 'form';
    }
    const body = readPromptTemplate(command.template).body;
    return args.length > 0 ? substituteArgs(body, parseCommandArgs(args)) : body;
  }

  /** Opens the argument form for a prompt template; the dialog owns the fields. */
  private openTemplate(request: PromptTemplateRequest): void {
    this.templateRequest.set(request);
    this.shell.setPromptTemplateOpen(true);
  }

  /** Template-bound (`(cancelled)` on the template dialog); protected for that. */
  protected closeTemplate(): void {
    this.templateRequest.set(undefined);
    this.shell.setPromptTemplateOpen(false);
    this.promptInput()?.nativeElement.focus();
  }

  /**
   * Sends a prompt template's expanded text with whatever was already attached.
   * Unlike `sendWith`, a body that starts with `/compact` is not mistaken for a
   * built-in — the text is the whole prompt, whatever it begins with.
   */
  private sendTemplate(text: string): void {
    this.morse.prompt(
      text,
      this.streaming() ? 'steer' : 'new',
      this.attachments.takeImages(),
      this.attachments.takePins(),
    );
    this.attachments.setLivePreview(null);
  }

  protected onTemplateSubmit(text: string): void {
    this.templateRequest.set(undefined);
    this.shell.setPromptTemplateOpen(false);
    this.sendTemplate(text);
  }

  /** Closing returns the keyboard to the prompt. */
  protected onPaletteClose(): void {
    this.closePalette();
  }

  private closePalette(): void {
    this.paletteOpen.set(false);
    this.paletteFilter.set('');
    this.paletteActive.set(0);
    this.promptInput()?.nativeElement.focus();
  }

  /** Opens the model chooser; `/model` and the footer trigger share it. */
  private openModelPicker(): void {
    // Two dropdowns must never overlap: the chooser opening over the thinking
    // panel dismisses it, whether it was opened by click or by its shortcut.
    this.thinkingPicker()?.close();
    this.enginePicker()?.close();
    this.modePicker()?.close();
    // pi caches its configured models while the session is warm, so opening the
    // picker asks for a fresh catalog: a model added to `models.json` shows up
    // here without restarting the host or the session.
    this.morse.refreshModels();
    this.modelPickerOpen.set(true);
  }

  /**
   * The model trigger's pointerdown is kept from reaching the document so the
   * chooser's own outside-press listener does not close it before the click
   * toggles it. Closing the sibling thinking panel then happens in
   * `openModelPicker`, so the keyboard path gets it too.
   */
  protected onModelTriggerPointerdown(event: Event): void {
    event.stopPropagation();
  }

  protected toggleModelPicker(): void {
    if (this.modelPickerOpen()) {
      this.modelPickerOpen.set(false);
      return;
    }
    this.openModelPicker();
  }

  /**
   * The narrow footer has one button for all four pickers. Close any popover a
   * wider window left open, and refresh modes the way opening that picker does.
   */
  protected openSettings(): void {
    this.modelPickerOpen.set(false);
    this.enginePicker()?.close();
    this.modePicker()?.close();
    this.thinkingPicker()?.close();
    // The mode list arrives with the engine's catalog, which may still be in
    // flight on the first open — refresh unconditionally, not only when a Mode
    // row already exists to tap.
    this.morse.refreshModes();
    this.settingsPage.set('root');
    this.settingsSlide.set('forward');
    this.settingsOpen.set(true);
  }

  protected closeSettings(): void {
    this.settingsOpen.set(false);
    this.sheetModelQuery.set('');
    this.settingsPage.set('root');
  }

  protected openSettingsPage(page: Exclude<SettingsPage, 'root'>): void {
    this.settingsSlide.set('forward');
    this.settingsPage.set(page);
  }

  protected backSettings(): void {
    this.settingsSlide.set('back');
    this.settingsPage.set('root');
  }

  protected onSheetModelQuery(event: Event): void {
    this.sheetModelQuery.set((event.target as HTMLInputElement).value);
  }

  @HostListener('document:keydown.escape')
  protected onSettingsEscape(): void {
    if (this.settingsOpen()) {
      this.closeSettings();
    }
  }

  protected pickEngineFromSheet(id: string): void {
    this.onEnginePick(id);
    // Stay in the sheet: the engine's catalog lands a moment later, and this
    // is where its new Mode and Model rows will appear.
    this.backSettings();
  }

  protected pickModeFromSheet(id: string): void {
    this.onModePick(id);
    this.backSettings();
  }

  protected pickModelFromSheet(model: ModelOption): void {
    // Not `onModelPick`: closing that popover focuses the prompt and would raise
    // the soft keyboard over the sheet we are still showing.
    this.morse.setModel(model.provider, model.id, this.draftKey());
    this.backSettings();
  }

  protected pickThinkingFromSheet(level: ThinkingLevel): void {
    this.onThinkingPick(level);
    this.backSettings();
  }

  protected modelKeyOf(model: ModelOption): string {
    return `${model.provider}/${model.id}`;
  }

  protected onModelPick(model: ModelOption): void {
    this.morse.setModel(model.provider, model.id, this.draftKey());
    this.closeModelPicker();
  }

  /** Closing returns the keyboard to the prompt, like the other popovers. */
  protected closeModelPicker(): void {
    this.modelPickerOpen.set(false);
    this.promptInput()?.nativeElement.focus();
  }

  /** The built-ins pi keeps in its TUI, wired to Morse's native actions. */
  private runBuiltin(name: string): void {
    switch (name) {
      case 'new':
        this.tabs.startDraft(this.morse.workspace().cwd);
        break;
      case 'compact':
        // Asked for, not done: `/compact` opens the same confirmation as the
        // header button, because a typo in the prompt should not summarize a
        // conversation on its own. The key pins it to the conversation in front.
        this.shell.requestCompact(undefined, this.tabs.composerKey());
        break;
      case 'settings':
        this.morse.hostCommand('openSettings');
        break;
      case 'model':
        this.openModelPicker();
        break;
      case 'about':
        this.shell.openAbout();
        break;
      case 'keys':
        this.shell.openShortcuts();
        break;
    }
  }

  /**
   * pi builtins the catalog carries (sourced from the installed pi) but whose
   * execution lives in pi's own TUI process: the RPC protocol exposes no way to
   * run them (`get_commands` deliberately carries only extensions, prompt
   * templates and skills). Morse routes the ones that map to an existing Morse
   * surface — model and thinking go through the same services the footer uses,
   * with pi's argument shapes — and says so out loud for the rest instead of
   * sending a bare `/name` that would reach pi as prompt text.
   */
  private runPiBuiltin(command: CommandOption, argument?: string): void {
    const arg = argument?.trim();
    switch (command.name) {
      case 'model':
        if (arg === undefined) {
          this.openModelPicker();
          return;
        }
        this.setModelArgument(arg);
        return;
      case 'thinking': {
        if (arg === undefined) {
          // The picker is always rendered in this composer, so a bare
          // `/thinking` points at the live control instead of opening nothing.
          this.setNotice(command, undefined, [
            'The thinking picker in the composer footer is always live —',
            'or type the level: `/thinking low`, `/thinking high`, and so on.',
          ]);
          return;
        }
        const level = this.levels().find(
          (candidate: string) => candidate.toLowerCase() === arg.toLowerCase(),
        ) as ThinkingLevel | undefined;
        if (level === undefined) {
          this.setNotice(command, arg, [
            'is not a thinking level this model offers — available here:',
            `${this.levels().join(', ')}.`,
          ]);
          return;
        }
        this.morse.setThinkingLevel(level, this.draftKey());
        return;
      }
      case 'new':
        this.tabs.startDraft(this.morse.workspace().cwd);
        return;
      case 'compact':
        // The same confirmation as the header button: `/compact` must not
        // summarize a conversation on its own.
        this.shell.requestCompact(undefined, this.tabs.composerKey());
        return;
      case 'settings':
        this.morse.hostCommand('openSettings');
        return;
      case 'hotkeys':
        // pi's TUI hotkeys sheet covers the same reader need as Morse's panel;
        // what this app binds is what this reader is actually working with.
        this.shell.openShortcuts();
        return;
      case 'quit':
        // Desktop shells and script-opened windows honor this; a normal
        // browser tab does not, and the notice is the honest fallback.
        window.close();
        if (!window.closed) {
          this.setNotice(command, arg);
        }
        return;
      default:
        this.setNotice(command, arg);
    }
  }

  /** `/model <provider>/<id>` with the same validation the picker applies. */
  private setModelArgument(arg: string): void {
    const sep = arg.indexOf('/');
    const provider = sep === -1 ? undefined : arg.slice(0, sep);
    const id = sep === -1 ? undefined : arg.slice(sep + 1);
    const match =
      provider !== undefined &&
      id !== undefined &&
      this.models().find((model) => model.provider === provider && model.id === id);
    if (!match) {
      this.setNotice({ name: 'model' }, arg, [
        'The model was not set:',
        'expect `/model provider/id` from the available-model list, or run bare `/model` for the picker.',
      ]);
      return;
    }
    this.morse.setModel(match.provider, match.id, this.draftKey());
  }

  /**
   * The pi builtin the reader last picked that needs an explanation, shown as a
   * chip above the input so nothing fails silently: either a command Morse does
   * not route (the default sentence) or an argument that did not validate. Both
   * are one cleared-by-send message, never wire traffic.
   */
  protected readonly unroutedPiBuiltin = signal<
    { name: string; hint?: string; text: string } | undefined
  >(undefined);

  protected dismissUnrouted(): void {
    this.unroutedPiBuiltin.set(undefined);
  }

  /**
   * `parts` composes the message; without it the chip says the command is
   * un-routed here. A hint rides after the command name.
   */
  private setNotice(
    command: { name: string; argumentHint?: string },
    argument: string | undefined,
    parts?: string[],
  ): void {
    const hint = command.argumentHint ? ` ${command.argumentHint}` : undefined;
    this.unroutedPiBuiltin.set({
      name: command.name,
      hint: argument ? ` ${argument}` : hint,
      text:
        parts?.join(' ') ??
        "is one of pi's TUI commands, tracked from the installed pi. Morse does not route it here, so nothing was sent.",
    });
  }

  /** Removes the trailing `/command` token the palette opened on. */
  private stripSlashToken(): void {
    this.drafts.updateText((value) => value.replace(/(?:^|\n)(\s*)\/[\w:-]*$/, '$1'));
    this.syncInputValue();
  }

  private replaceSlashToken(replacement: string): void {
    this.drafts.updateText((value) => value.replace(/(?:^|\n)(\s*)\/[\w:-]*$/, `$1${replacement}`));
    this.syncInputValue();
  }

  private syncInputValue(): void {
    const input = this.promptInput()?.nativeElement;
    if (!input) {
      return;
    }
    const next = this.drafts.text();
    input.value = next;
    input.focus();
    input.setSelectionRange(next.length, next.length);
  }

  /** Forced refresh: the host may have indexed nothing the first time. */
  protected reloadFiles(): void {
    this.workspace.ensureLoaded(true);
  }

  /** Reads the editor snapshot; `undefined` when the host cannot report it. */
  private async requestSelectionSnapshot() {
    return this.morse.requestHostCommand('getEditorContext') as Promise<EditorSnapshot | undefined>;
  }

  /**
   * A pin's range label, shared with the transcript and the preview:
   * `L18:45-79` for part of a line, `L18-20` for whole lines, no label for a
   * whole file.
   */
  protected pinRange(
    pin: Pick<PendingPin, 'startLine' | 'endLine' | 'startColumn' | 'endColumn'>,
  ): string {
    return pinRangeLabel(pin);
  }

  /** A chip's tooltip: its path and range, then the count and excerpt when known. */
  protected pinTitle(pin: PendingPin, prefix: string): string {
    const details: string[] = [];
    if (pin.startLine !== undefined) {
      const endLine = pin.endLine ?? pin.startLine;
      details.push(
        pin.startColumn !== undefined && pin.endColumn !== undefined
          ? endLine === pin.startLine
            ? `line ${pin.startLine}, columns ${pin.startColumn}-${pin.endColumn}`
            : `lines ${pin.startLine}:${pin.startColumn}-${endLine}:${pin.endColumn}`
          : endLine === pin.startLine
            ? `line ${pin.startLine}`
            : `lines ${pin.startLine}-${endLine}`,
      );
    }
    if (pin.characters !== undefined) {
      details.push(`${pin.characters} selected`);
    }
    if (pin.text !== undefined) {
      details.push(pin.text);
    }
    return details.length === 0 ? prefix : `${prefix} · ${details.join(' · ')}`;
  }

  /** Closing the picker returns the keyboard to the prompt. */
  protected onPickerClose(): void {
    this.pickerOpen.set(false);
    this.mentionMode.set(false);
    this.promptInput()?.nativeElement.focus();
  }

  /**
   * A picked file becomes an `@mention`, like a dropped one. A picked directory
   * is pi's own drill-down: `@docs/` stays in the prompt and the picker stays
   * open, now filtered to that folder, so Enter then walks the tree.
   *
   * Opening the file preview is a separate intent (`quote`): a plain mention is
   * just a reference in the text, while quoting opens the file so a line range
   * can be dragged into the prompt. Enter mentions, Shift+Enter (or the row's
   * `⧉`) quotes.
   */
  protected onPickFile(path: string, quote = false): void {
    const directory = path.endsWith('/');
    if (this.mentionMode()) {
      // Replace the `@query` the user typed instead of appending a second mention.
      // A directory keeps its trailing `/` and gets no space, so it stays a prefix.
      this.drafts.updateText((value) =>
        value.replace(/@[\w./-]*$/, `@${path}${directory ? '' : ' '}`),
      );
    } else if (!directory) {
      this.attachments.addMentions([path]);
      this.attachments.say('info', `Pinned ${path} to this message.`);
    }
    // Only a quote pick opens the file: a plain mention must not steal the view
    // from the conversation. On VS Code the preview never exists anyway — the
    // editor is already the user's.
    if (quote && !directory && this.morse.capabilities()?.filePreview) {
      this.tabs.openMentionFile(path);
    }
    if (directory) {
      // Stay open on the folder we just entered; typing keeps narrowing it.
      this.mentionMode.set(true);
      this.pickerFilter.set(path);
      this.mentionActive.set(0);
      this.pickerOpen.set(true);
      this.workspace.ensureLoaded();
    } else {
      this.mentionMode.set(false);
      this.pickerOpen.set(false);
    }
    this.syncInputValue();
  }

  /** The handle a row index means: a member first, then the broadcast words. */
  private mentionHandleAt(index: number): string | undefined {
    const members = this.mentionMatches();
    const member = members[index];
    if (member !== undefined) {
      return member.username;
    }
    if (!this.botBroadcast) {
      return undefined;
    }
    const offset = index - members.length;
    return offset === 0 ? 'all' : offset === 1 ? 'everyone' : undefined;
  }

  /** The picker's second target: mention the file and open it to quote lines. */
  protected onQuoteFile(path: string): void {
    this.onPickFile(path, true);
  }

  protected onThinkingOpen(): void {
    this.modelPickerOpen.set(false);
    this.enginePicker()?.close();
    this.modePicker()?.close();
  }

  protected onThinkingPick(level: ThinkingLevel): void {
    this.morse.setThinkingLevel(level, this.draftKey());
  }

  /** The engine panel is the only other popover that may be open with this one. */
  protected onEngineOpen(): void {
    this.thinkingPicker()?.close();
    this.modelPickerOpen.set(false);
    this.modePicker()?.close();
  }

  protected onEnginePick(kind: string): void {
    // The warning names the engine that refused; a different pick makes it stale.
    this.reloadWarning.set(undefined);
    this.morse.setEngine(kind, this.draftKey());
  }

  /**
   * The mode list lives in the engine's configuration, so opening the panel
   * asks for a fresh read; a mode added while Morse runs appears then.
   */
  protected onModeOpen(): void {
    this.thinkingPicker()?.close();
    this.modelPickerOpen.set(false);
    this.enginePicker()?.close();
    this.morse.refreshModes();
  }

  protected onModePick(mode: string): void {
    this.morse.setMode(mode, this.draftKey());
  }

  /**
   * The draft tab in front, if any: composition picks carry its key so the
   * host persists them under the tab they belong to. A live session needs no
   * key — its engine persists the choice itself.
   */
  private draftKey(): string | undefined {
    const front = this.tabs.activeTab();
    return front?.kind === 'session' && front.draft === true
      ? this.tabs.composerKey()
      : undefined;
  }

  /**
   * Restores a draft tab's persisted composition into the host's draft memory,
   * so the pickers show the last choice instead of the defaults. Each half is
   * only sent while the host holds something else — and only when the saved
   * value is still offered — so the effect settles instead of re-sending, and
   * a stale card (an engine removed since) never warns on every tab switch.
   */
  private replayDraftCard(
    key: string,
    card: DraftCard,
    state: SessionViewState,
  ): void {
    if (
      card.engine !== undefined &&
      card.engine !== state.engine &&
      this.engines().some((engine) => engine.kind === card.engine)
    ) {
      this.morse.setEngine(card.engine, key);
      return;
    }
    if (
      card.mode !== undefined &&
      card.mode !== state.mode &&
      this.availableModes().some((mode) => mode.id === card.mode)
    ) {
      this.morse.setMode(card.mode, key);
      return;
    }
    const model = state.model;
    if (
      card.model !== undefined &&
      (model?.provider !== card.model.provider || model?.id !== card.model.id) &&
      this.models().some(
        (offered) =>
          offered.provider === card.model?.provider && offered.id === card.model?.id,
      )
    ) {
      this.morse.setModel(card.model.provider, card.model.id, key);
      return;
    }
    if (
      card.thinking !== undefined &&
      card.thinking !== state.thinkingLevel &&
      this.levels().includes(card.thinking)
    ) {
      this.morse.setThinkingLevel(card.thinking, key);
    }
  }

  /**
   * Re-reads the engine's own configuration without restarting the host. The
   * host refuses while a turn runs, because the engine rebuilds its catalogs
   * mid-turn, and answers with the running count; the warning below the editor
   * asks before sending the forced request.
   */
  protected onReloadConfig(): void {
    void this.requestReloadConfig(false);
  }

  /** The user accepted the warning: the same reload, forced past running turns. */
  protected confirmReloadConfig(): void {
    void this.requestReloadConfig(true);
  }

  /** Backing out of the warning sends nothing. */
  protected cancelReloadConfig(): void {
    this.reloadWarning.set(undefined);
  }

  /** A failed reload stays until dismissed or the next attempt. */
  protected dismissReloadError(): void {
    this.reloadError.set(false);
  }

  private async requestReloadConfig(force: boolean): Promise<void> {
    if (this.reloadingConfig()) {
      return;
    }
    this.reloadingConfig.set(true);
    this.reloadError.set(false);
    try {
      const answer = (await this.morse.requestHostCommand(
        'reloadAgentConfig',
        force ? { force: true } : {},
      )) as ReloadAgentConfigAnswer | undefined;
      if (answer === undefined) {
        // The host timed out, or answered `ok: false` because the engine threw
        // (an invalid config after an edit is the likely one). Saying nothing
        // here would read as a reload that landed.
        this.reloadWarning.set(undefined);
        this.reloadError.set(true);
        return;
      }
      if (answer.requiresConfirmation === true) {
        // A malformed answer without a count must still read as a number.
        this.reloadWarning.set({ running: answer.running ?? 0 });
      } else {
        // Landed, or an engine that cannot reload answered no. Either way no
        // warning belongs on screen.
        this.reloadWarning.set(undefined);
      }
    } finally {
      this.reloadingConfig.set(false);
    }
  }

  /**
   * Samples total output characters every 500ms and reports the rate over a
   * ~2s window. A monotonic counter (never "characters of the streaming
   * message") means a new assistant message mid-turn cannot make the rate
   * collapse to zero, and thinking counts as output because that is what the
   * provider is actually generating.
   */
  private sampleThroughput(): void {
    const chars = outputChars(this.morse.items());
    const now = Date.now();
    this.throughput.push({ at: now, chars });
    while (this.throughput.length > 2) {
      const oldest = this.throughput[0];
      if (!oldest || now - oldest.at <= 2_000) {
        break;
      }
      this.throughput.shift();
    }
    const first = this.throughput[0];
    if (!first) {
      return;
    }
    const elapsed = now - first.at;
    if (elapsed < 500) {
      return;
    }
    const tokens = (chars - first.chars) / 4;
    // A stalled stream decays to zero instead of freezing the last figure.
    this.tokensPerSecond.set(Math.max(0, Math.round((tokens / elapsed) * 10_000) / 10));
  }
}
