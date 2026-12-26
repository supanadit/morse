import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  HostListener,
  type ElementRef,
  OnDestroy,
  OnInit,
  computed,
  effect,
  inject,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import { DomSanitizer, type SafeHtml } from '@angular/platform-browser';
import type {
  DiffViewMode,
  EditorSelectionPayload,
  EngineInfo,
  EngineQuota,
  EngineTuiAction,
  HostSurface,
  PrepareSwitchEngineResponse,
  PromptAttachment,
  QueuePauseReason,
  QueuedPromptItem,
  SessionActivity,
  SessionDetail,
  SessionHandoffTier,
  SessionMessage,
  SessionMessageSegment,
  SessionQueueState,
  SessionSummary,
  SlashCommandOption,
  SwitchEngineContextMode,
} from '@morse/protocol';
import {
  ChatComposer,
  type ComposerSubmitEvent,
  type ModelOption,
  type PinNoteEditRequest,
} from './components/chat-composer/chat-composer';
import { CodeEditorModal } from './components/code-editor-modal/code-editor-modal';
import { CommandPalette } from './components/command-palette/command-palette';
import {
  FindInFilesModal,
  type OpenSearchMatchEvent,
} from './components/find-in-files-modal/find-in-files-modal';
import { FileExplorer } from './components/file-explorer/file-explorer';
import { FileIcon } from './components/file-icon/file-icon';
import { FilePreview } from './components/file-preview/file-preview';
import {
  GitLog,
  type OpenCommitFileEvent,
} from './components/git-log/git-log';
import { GitPanel } from './components/git-panel/git-panel';
import { GitWorktrees } from './components/git-worktrees/git-worktrees';
import {
  PinAnnotation,
  type AnnotationTarget,
} from './components/pin-annotation/pin-annotation';
import { TuiModal } from './components/tui-modal/tui-modal';
import {
  InteractionCard,
  type InteractionSubmitEvent,
} from './components/interaction-card/interaction-card';
import {
  ProjectPicker,
  type ProjectPickerOption,
} from './components/project-picker/project-picker';
import { SessionSidebar } from './components/session-sidebar/session-sidebar';
import {
  SessionTabs,
  type SessionFileChipItem,
  type SessionTabItem,
  type TabReorderEvent,
} from './components/session-tabs/session-tabs';
import {
  TurnMinimap,
  type TurnMinimapItem,
} from './components/turn-minimap/turn-minimap';
import { TurnTrace } from './components/turn-trace/turn-trace';
import { NotificationToast } from './components/notification-toast/notification-toast';
import type { MorseToast } from './services/notification.service';
import { NotificationService } from './services/notification.service';
import { CodeBlockModalService } from './services/code-block-modal.service';
import { CodePinsService } from './services/code-pins.service';
import { DiagramCanvasService } from './services/diagram-canvas.service';
import {
  ComposerStateService,
  type SessionComposerControls,
} from './services/composer-state.service';
import { GitPanelService } from './services/git-panel.service';
import { GitReposService } from './services/git-repos.service';
import {
  MorseApiService,
  type GlobalSessionEvent,
} from './services/morse-api.service';
import {
  FILE_TAB_PREFIX,
  WorkspaceTabsService,
  duplicateBasenames,
  isFileTabId,
  isMentionTabId,
  relativePathWithinWorkspace,
} from './services/workspace-tabs.service';
import { ShortcutService } from './services/shortcut.service';
import { ShortcutKeys } from './services/shortcut-keys';
import {
  SHORTCUTS,
  bindingLabel,
  isManagedShortcut,
  type ShortcutGroup,
  type ShortcutId,
} from './services/shortcuts.catalog';
import { VsCodeBridgeService } from './services/vscode-bridge.service';
import {
  formatTurnPreview,
  parseUserMessage,
  type ParsedFileChip,
  type ParsedPinChip,
  type ParsedUserMessage,
} from './utils/attached-files';
import {
  formatCompactTokenCount,
  type PaletteItem,
} from './utils/command-palette';
import {
  canonicalCwdKey,
  normalizeDisplayCwd,
  projectBaseName,
} from './utils/cwd';
import {
  fileBaseName,
  fileDirName,
  fileIconKind,
  type FileIconKind,
} from './utils/file-tree';
import { renderMarkdown } from './utils/markdown';
import {
  parseLineRangeFragment,
  pinRangeLabel,
  type CodePin,
} from './utils/pin';
import {
  hasWorkspaceDragItem,
  resolveWorkspaceRelativePath,
  type WorkspaceDragItem,
} from './utils/workspace-drag';
import { NoteHoverDirective } from './components/pin-annotation/note-hover.directive';
import { PinDetailModal } from './components/pin-detail-modal/pin-detail-modal';

const MESSAGE_PAGE_SIZE = 30;
const STORAGE_OPEN_TABS_KEY = 'morse.v2.openTabs';
const STORAGE_ACTIVE_TAB_KEY = 'morse.v2.activeTabId';
const STORAGE_DRAFT_TABS_KEY = 'morse.v2.draftTabs';
const STORAGE_SIDEBAR_WIDTH_KEY = 'morse.v2.sidebarWidth';
const DEFAULT_SIDEBAR_WIDTH = 256;
const MIN_SIDEBAR_WIDTH = 200;
const MAX_SIDEBAR_WIDTH = 480;
const STORAGE_RIGHT_PANEL_KEY = 'morse.v2.rightPanel';
const STORAGE_GIT_PANEL_OPEN_KEY = 'morse.v2.gitPanelOpen';
const STORAGE_GIT_PANEL_WIDTH_KEY = 'morse.v2.gitPanelWidth';
const DEFAULT_RIGHT_PANEL_WIDTH = 300;
const MIN_RIGHT_PANEL_WIDTH = 240;
const MAX_RIGHT_PANEL_WIDTH = 520;
type RightPanelMode = 'files' | 'git' | null;
const STORAGE_GIT_LOG_OPEN_KEY = 'morse.v2.gitLogOpen';
const STORAGE_GIT_LOG_HEIGHT_KEY = 'morse.v2.gitLogHeight';
const STORAGE_GIT_DRAWER_TAB_KEY = 'morse.v2.gitDrawerTab';
type GitDrawerTab = 'log' | 'worktrees';
const DEFAULT_GIT_LOG_HEIGHT = 310;
const MIN_GIT_LOG_HEIGHT = 170;
const MAX_GIT_LOG_HEIGHT = 680;
const COMPACT_VIEWPORT_MEDIA = '(max-width: 900px)';
const DRAFT_TAB_PREFIX = 'draft:';
const PENDING_SESSION_PREFIX = 'pending:';
const OPTIMISTIC_USER_PREFIX = 'optimistic-user-';

interface DraftTabMeta {
  cwd?: string;
  engineId?: string;
}

interface SessionScrollSnapshot {
  scrollTop: number;
  atBottom: boolean;
  activeTurnId: string | null;
  firstMessageIndex: number;
}

export type OpenTab = SessionTabItem;

@Component({
  selector: 'app-root',
  standalone: true,
  imports: [
    SessionSidebar,
    FileExplorer,
    FileIcon,
    FilePreview,
    GitLog,
    GitPanel,
    GitWorktrees,
    SessionTabs,
    ChatComposer,
    CodeEditorModal,
    PinAnnotation,
    PinDetailModal,
    NoteHoverDirective,
    CommandPalette,
    FindInFilesModal,
    TuiModal,
    InteractionCard,
    TurnMinimap,
    TurnTrace,
    ProjectPicker,
    NotificationToast,
  ],
  templateUrl: './app.html',
  styleUrl: './app.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class App implements OnInit, OnDestroy {
  private readonly api = inject(MorseApiService);
  private readonly sanitizer = inject(DomSanitizer);
  private readonly vscode = inject(VsCodeBridgeService);
  private readonly shortcuts = inject(ShortcutService);
  protected readonly notifications = inject(NotificationService);
  protected readonly codeBlockModal = inject(CodeBlockModalService);
  protected readonly workspaceTabs = inject(WorkspaceTabsService);
  protected readonly codePins = inject(CodePinsService);
  private readonly diagramCanvas = inject(DiagramCanvasService);
  protected readonly gitPanel = inject(GitPanelService);
  protected readonly gitRepos = inject(GitReposService);
  private readonly composerState = inject(ComposerStateService);
  private readonly engineCatalogDefaults = new Map<
    string,
    SessionComposerControls
  >();
  private unsubscribeStream?: () => void;
  private unsubscribeGlobalEvents?: () => void;
  private activeStreamSessionId: string | null = null;
  private sessionStreamClosed = false;
  private sessionReconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private lastGlobalEventAt = 0;
  private globalStreamClosed = false;
  private globalReconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private selectSessionSeq = 0;
  private readonly vscodeDisposables: Array<() => void> = [];
  private readonly pendingPromptStarts = new Set<string>();
  private readonly safeHtmlCache = new Map<string, SafeHtml>();
  private readonly sessionScrollPositions = new Map<
    string,
    SessionScrollSnapshot
  >();
  private scrollRafId: number | null = null;
  private userScrolledAway = false;
  private modelLoadSeq = 0;

  private readonly transcriptRef =
    viewChild<ElementRef<HTMLElement>>('transcriptEl');
  private readonly floatingDockRef =
    viewChild<ElementRef<HTMLElement>>('floatingDockEl');
  private readonly sidebarRef = viewChild(SessionSidebar);
  private readonly composerRef = viewChild(ChatComposer);
  protected readonly transcriptBottomPad = signal(216);

  constructor() {
    inject(ShortcutKeys).setModalState({
      modalOpen: () => this.anyModalOpen(),
      shortcutsOpen: () => this.keysModalOpen(),
      paletteOpen: () => this.paletteOpen(),
      findOpen: () => this.findInFilesOpen(),
    });
    const unbind = [
      this.shortcuts.bind('command.palette', () =>
        this.paletteOpen()
          ? this.closeCommandPalette()
          : this.openCommandPalette(),
      ),
      this.shortcuts.bind(
        'find.inFiles',
        () =>
          this.findInFilesOpen()
            ? this.closeFindInFiles()
            : this.openFindInFiles(),
        () => this.showWebChrome() && Boolean(this.activeWorkspaceCwd()),
      ),
      this.shortcuts.bind(
        'session.new',
        () => this.openProjectPicker(),
      ),
      this.shortcuts.bind(
        'session.search',
        () => this.focusSearch(),
      ),
      this.shortcuts.bind(
        'model.pick',
        () => this.composerRef()?.openModelPicker(),
        () =>
          !this.composerDisabled() &&
          !this.loadingEngines() &&
          !this.loadingModels(),
      ),
      this.shortcuts.bind(
        'thinking.pick',
        () => this.composerRef()?.openThinkingPicker(),
        () =>
          !this.composerDisabled() &&
          this.thinkingLevels().length > 0 &&
          !this.loadingModels(),
      ),
      this.shortcuts.bind(
        'context.compact',
        () => this.onCompactRequest(),
        () => this.activeSession() !== null,
      ),
      this.shortcuts.bind('help.shortcuts', () =>
        this.keysModalOpen()
          ? this.closeKeysModal()
          : this.openKeysModal(),
      ),
    ];
    inject(DestroyRef).onDestroy(() => {
      for (const off of unbind) {
        off();
      }
    });

    effect((onCleanup) => {
      const dockEl = this.floatingDockRef()?.nativeElement;
      if (!dockEl) return;
      const syncPad = () => {
        const dockHeight = Math.ceil(dockEl.getBoundingClientRect().height);
        const nextPad = Math.max(216, dockHeight + 24);
        const prevPad = this.transcriptBottomPad();
        if (nextPad !== prevPad) {
          const transcript = this.transcriptRef()?.nativeElement;
          const nearBottom =
            transcript !== undefined &&
            transcript.scrollHeight -
              transcript.scrollTop -
              transcript.clientHeight <
              120;
          this.transcriptBottomPad.set(nextPad);
          if (nearBottom && nextPad > prevPad) {
            this.scrollTranscriptToBottom();
          }
        }
      };
      syncPad();
      if (typeof ResizeObserver === 'undefined') return;
      const observer = new ResizeObserver(() => syncPad());
      observer.observe(dockEl);
      onCleanup(() => observer.disconnect());
    });

    effect((onCleanup) => {
      const transcriptEl = this.transcriptRef()?.nativeElement;
      if (!transcriptEl) return;
      const detach = this.diagramCanvas.attach(transcriptEl);
      onCleanup(detach);
    });

    this.notifications.setTitleResolver((id) =>
      this.sessions().find((s) => s.id === id)?.title,
    );
    this.notifications.onOpenSession = (sessionId) =>
      this.openNotificationSession(sessionId);

    effect(() => {
      const engineId = this.activeSession()?.engineId ?? this.selectedEngineId();
      if (!engineId || this.activeEngineCapabilities()?.tui !== true) {
        return;
      }
      if (this.tuiActionsByEngine().has(engineId)) {
        return;
      }
      void this.loadEngineTuiActions(engineId);
    });

    effect(() => {
      if (!this.showWebChrome()) return;
      const cwd = this.activeWorkspaceCwd();
      untracked(() => {
        void this.gitRepos.setWorkspaceCwd(cwd);
      });
    });

    effect(() => {
      if (!this.vscode.isVsCode) return;
      const active = this.activeSession();
      if (
        !active ||
        active.id.startsWith(DRAFT_TAB_PREFIX) ||
        active.id.startsWith(PENDING_SESSION_PREFIX)
      ) {
        this.vscode.notifyActiveSession(undefined, undefined);
        return;
      }
      this.vscode.notifyActiveSession(active.id, active.title);
    });
  }

  protected readonly isVsCode = this.vscode.isVsCode;
  protected readonly hostSurface = signal<HostSurface>(
    this.vscode.context.surface,
  );
  protected readonly isEmbeddedTab = computed(
    () => this.hostSurface() === 'tab',
  );
  protected readonly showWebChrome = computed(() => !this.isVsCode);
  protected readonly showCompactSidebarBar = computed(
    () => this.isVsCode && this.hostSurface() === 'sidebar',
  );

  protected readonly liveSelection = signal<EditorSelectionPayload | null>(null);
  private dismissedSelectionKey: string | null = null;

  private compactMediaQuery: MediaQueryList | null = null;
  private readonly onCompactMediaChange = (event: MediaQueryListEvent) => {
    const compact = event.matches;
    this.isCompactViewport.set(compact);
    if (compact) {
      this.sidebarOpen.set(false);
      this.rightPanel.set(null);
    }
  };

  protected readonly isCompactViewport = signal(
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia(COMPACT_VIEWPORT_MEDIA).matches
      : false,
  );
  protected readonly useSidebarDrawer = computed(
    () => this.isVsCode || this.isCompactViewport(),
  );
  protected readonly useRightPanelDrawer = computed(() =>
    this.isCompactViewport(),
  );
  protected readonly rightPanelDrawerDragging = signal(false);

  protected readonly sidebarOpen = signal(
    !this.vscode.isVsCode && !this.isCompactViewport(),
  );
  protected readonly sidebarWidth = signal(readStoredSidebarWidth());
  protected readonly rightPanel = signal<RightPanelMode>(
    this.vscode.isVsCode || this.isCompactViewport()
      ? null
      : readStoredRightPanel(),
  );
  protected readonly gitPanelOpen = computed(() => this.rightPanel() === 'git');
  protected readonly filesPanelOpen = computed(
    () => this.rightPanel() === 'files',
  );
  protected readonly rightPanelWidth = signal(readStoredRightPanelWidth());
  protected readonly activeWorkspaceCwd = computed(
    () => this.activeSession()?.cwd || this.selectedCwd() || undefined,
  );
  protected readonly hasWorkspaceContext = computed(
    () =>
      this.openTabs().length > 0 ||
      this.activeFileTab() !== undefined ||
      this.activeSession() !== null,
  );
  protected readonly activeGitCwd = computed(
    () => this.gitRepos.activeRepoCwd() ?? this.activeWorkspaceCwd(),
  );
  protected readonly activeGitChangeCount = computed(() => {
    if (this.gitRepos.isMultiRepo()) {
      return this.gitRepos.totalChangedCount();
    }
    const gitCwd = this.activeGitCwd();
    const fromStatus = this.workspaceTabs.gitStatusFor(gitCwd)?.files.length;
    if (fromStatus !== undefined) return fromStatus;
    return this.gitRepos.totalChangedCount();
  });
  protected readonly activeFileTab = computed(() => {
    const id = this.activeTabId();
    return isFileTabId(id) ? this.workspaceTabs.getTab(id) : undefined;
  });
  protected readonly contextSessionId = computed<string | undefined>(() => {
    const fileTab = this.activeFileTab();
    if (fileTab?.mention && fileTab.sessionId) {
      return fileTab.sessionId;
    }
    const tabId = this.activeTabId();
    if (tabId && !isFileTabId(tabId)) {
      return tabId;
    }
    return this.activeSession()?.id;
  });
  protected readonly activeParentTabId = computed<string | null>(() => {
    const fileTab = this.activeFileTab();
    return fileTab?.mention && fileTab.sessionId ? fileTab.sessionId : null;
  });
  protected readonly activeFileChips = computed<SessionFileChipItem[]>(() => {
    const owner = this.contextSessionId();
    const chips = this.workspaceTabs.chipsForSession(owner);
    if (chips.length === 0) return [];
    const dupes = duplicateBasenames(chips);
    return chips.map((chip) => {
      const badge = this.workspaceTabs.statusMapFor(chip.cwd).get(chip.path);
      return {
        id: chip.id,
        title: chip.title,
        ...(dupes.has(chip.title.toLowerCase())
          ? { dir: this.workspaceTabs.directoryLabel(chip) || undefined }
          : {}),
        path: chip.path,
        ...(badge ? { badge } : {}),
      };
    });
  });
  protected readonly activeSessionPins = computed(() =>
    this.codePins.pinsForSession(this.contextSessionId()),
  );
  protected readonly resizingSidebar = signal(false);
  private sidebarResizeStartX = 0;
  private sidebarResizeStartWidth = DEFAULT_SIDEBAR_WIDTH;
  protected readonly resizingRightPanel = signal(false);
  private rightPanelResizeStartX = 0;
  private rightPanelResizeStartWidth = DEFAULT_RIGHT_PANEL_WIDTH;
  protected readonly gitLogOpen = signal(this.loadGitLogOpen());
  protected readonly gitDrawerTab = signal<GitDrawerTab>(
    this.loadGitDrawerTab(),
  );
  protected readonly gitLogHeight = signal(this.loadGitLogHeight());
  protected readonly gitLogMaximized = signal(false);
  protected readonly resizingGitLog = signal(false);
  private gitLogResizeStartY = 0;
  private gitLogResizeStartHeight = DEFAULT_GIT_LOG_HEIGHT;
  protected readonly engines = signal<EngineInfo[]>([]);
  protected readonly loadingEngines = signal(true);
  protected readonly loadingModels = signal(false);
  protected readonly selectedEngineId = signal<string | null>(null);
  private readonly engineCatalogForId = signal<string | null>(null);
  protected readonly engineModels = signal<ModelOption[]>([]);
  protected readonly engineModes = signal<ModelOption[]>([]);
  protected readonly engineThinkingLevels = signal<ModelOption[]>([]);
  protected readonly engineCommands = signal<SlashCommandOption[]>([]);
  protected readonly engineQuotaById = signal<ReadonlyMap<string, EngineQuota>>(
    new Map(),
  );
  protected readonly quotaLoading = signal(false);
  protected readonly quotaError = signal<string | null>(null);
  protected readonly tuiActionsByEngine = signal<
    ReadonlyMap<string, EngineTuiAction[]>
  >(new Map());
  protected readonly activeTuiModal = signal<{
    engineId: string;
    actionId: string;
    title: string;
    cwd?: string;
  } | null>(null);
  protected readonly editingComposerPin = signal<PinNoteEditRequest | null>(
    null,
  );
  protected readonly editingComposerPinTarget = computed<
    AnnotationTarget | undefined
  >(() => {
    const req = this.editingComposerPin();
    if (!req) return undefined;
    const range = pinRangeLabel(req.pin);
    const path =
      req.pin.kind === 'dir' ? `${req.pin.path}/` : req.pin.path;
    return range ? { path, range } : { path };
  });

  protected readonly sessions = signal<SessionSummary[]>([]);
  protected readonly openTabIds = signal<string[]>([]);
  protected readonly draftTabs = signal<Record<string, DraftTabMeta>>({});
  protected readonly activeTabId = signal<string | null>(null);
  protected readonly activeSession = signal<SessionDetail | null>(null);
  protected readonly selectedCwd = signal<string | undefined>(undefined);
  protected readonly loadingSession = signal(false);
  protected readonly loadingOlderMessages = signal(false);
  protected readonly reconciling = signal(false);
  protected readonly streaming = signal(false);
  protected readonly activity = signal<SessionActivity | null>(null);
  protected readonly queuesBySession = signal<
    ReadonlyMap<string, SessionQueueState>
  >(new Map());
  protected readonly activeQueueState = computed<SessionQueueState | null>(
    () => {
      const active = this.activeSession();
      if (!active) return null;
      const stored = this.queuesBySession().get(active.id);
      if (stored) return stored;
      if (active.queue?.length || active.queuePaused) {
        return {
          sessionId: active.id,
          queue: active.queue ?? [],
          ...(active.queuePaused ? { paused: active.queuePaused } : {}),
        };
      }
      return null;
    },
  );
  protected readonly activeQueue = computed<QueuedPromptItem[]>(
    () => this.activeQueueState()?.queue ?? [],
  );
  protected readonly activeQueuePaused = computed<QueuePauseReason | null>(
    () => this.activeQueueState()?.paused ?? null,
  );
  protected readonly errorMessage = signal<string | null>(null);
  protected readonly activeTurnId = signal<string | null>(null);
  protected readonly copiedMessageId = signal<string | null>(null);
  protected readonly editingMessageId = signal<string | null>(null);
  protected readonly editingMessageText = signal('');
  protected readonly messageActionBusyId = signal<string | null>(null);

  protected readonly userTurns = computed<TurnMinimapItem[]>(() => {
    const session = this.activeSession();
    if (!session) return [];
    if (session.turns && session.turns.length > 0) {
      const msgById = new Map(session.messages.map((m) => [m.id, m]));
      return session.turns.map((t) => {
        const msg = msgById.get(t.id);
        return {
          id: t.id,
          text: msg
            ? formatTurnPreview(msg.text, msg.attachments)
            : formatTurnPreview(t.text),
        };
      });
    }
    return session.messages
      .filter((m) => m.role === 'user')
      .map((m) => ({
        id: m.id,
        text: formatTurnPreview(m.text, m.attachments),
      }));
  });

  protected readonly availableEngineCount = computed(
    () => this.engines().filter((e) => e.available).length,
  );

  protected readonly openTabs = computed<OpenTab[]>(() => {
    const byId = new Map(this.sessions().map((s) => [s.id, s]));
    const active = this.activeSession();
    const drafts = this.draftTabs();
    return this.openTabIds()
      .map((id): OpenTab | null => {
        if (isFileTabId(id)) {
          const fileTab = this.workspaceTabs.getTab(id);
          if (!fileTab) {
            return null;
          }
          return {
            id,
            title: fileTab.title,
            engineId: fileTab.language,
            streaming: false,
            isFile: true,
            tooltip: fileTab.path,
          };
        }
        if (id.startsWith(DRAFT_TAB_PREFIX)) {
          if (active && active.id === id) {
            return {
              id,
              title: active.title,
              engineId: active.engineId,
              streaming: this.streaming(),
            };
          }
          const meta = drafts[id];
          return {
            id,
            title: 'New session',
            engineId: meta?.engineId ?? '',
            streaming: false,
            isDraft: true,
          };
        }
        if (active && active.id === id) {
          return {
            id,
            title: active.title,
            engineId: active.engineId,
            streaming: this.streaming(),
          };
        }
        const summary = byId.get(id);
        if (!summary) {
          return null;
        }
        return {
          id,
          title: summary.title,
          engineId: summary.engineId,
          streaming: Boolean(summary.streaming),
        };
      })
      .filter((tab): tab is OpenTab => tab !== null);
  });

  protected readonly models = computed<ModelOption[]>(() => {
    const active = this.activeSession();
    if (active?.models?.length) {
      return active.models.map((m) => ({
        id: m.id,
        label: m.name,
        provider: m.provider,
        description: m.description,
        contextWindow: m.contextWindow,
        outputLimit: m.outputLimit,
        capabilities: m.capabilities,
      }));
    }
    const targetEngine = active?.engineId ?? this.selectedEngineId();
    if (
      this.engineCatalogForId() === targetEngine &&
      this.engineModels().length
    ) {
      return this.engineModels();
    }
    if (this.loadingModels() || this.loadingEngines()) {
      return [];
    }
    return [{ id: 'default', label: 'Default model' }];
  });
  protected readonly composerCommands = computed<SlashCommandOption[]>(() => {
    const active = this.activeSession();
    if (active?.commands?.length) {
      return active.commands;
    }
    const targetEngine = active?.engineId ?? this.selectedEngineId();
    if (this.engineCatalogForId() === targetEngine) {
      return this.engineCommands();
    }
    return [];
  });
  protected readonly selectedModel = signal('default');
  protected readonly initializing = signal(true);
  protected readonly initStatus = signal('Starting Morse...');
  protected readonly deletingSessionIds = signal<ReadonlySet<string>>(new Set());
  protected readonly deletingProjectCwds = signal<ReadonlySet<string>>(new Set());
  protected readonly previewingImage = signal<{ src: string; name: string } | null>(
    null,
  );
  protected readonly previewingPin = signal<ParsedPinChip | null>(null);
  protected readonly compactConfirm = signal<{
    instructions?: string;
    engineName: string;
    method: 'acp' | 'native' | 'relay';
    methodLabel: string;
  } | null>(null);
  protected readonly switchEngineModal = signal<{
    sessionId: string;
    fromEngineId: string;
    targetEngineId: string;
    contextMode: SwitchEngineContextMode;
    instructions: string;
    preparing: boolean;
    switching: boolean;
    prepared: PrepareSwitchEngineResponse | null;
    summaryDraft: string;
    error: string | null;
  } | null>(null);
  protected readonly switchEngineDraftTokens = computed(() => {
    const modal = this.switchEngineModal();
    if (!modal) return 0;
    const trimmed = modal.summaryDraft.trim();
    return trimmed ? Math.max(1, Math.ceil(trimmed.length / 4)) : 0;
  });
  protected readonly availableSwitchEngines = computed(() =>
    this.engines().filter((e) => e.available),
  );
  private switchPrepareSeq = 0;
  protected readonly paletteOpen = signal(false);
  protected readonly paletteInitialQuery = signal('');
  protected readonly findInFilesOpen = signal(false);
  protected readonly findInFilesInitialQuery = signal('');
  protected readonly findInFilesInitialDir = signal('');
  protected readonly findInFilesOpenFiles = computed<readonly string[]>(() => {
    const cwd = this.activeWorkspaceCwd();
    if (!cwd) return [];
    const seen = new Set<string>();
    const paths: string[] = [];
    for (const tab of this.workspaceTabs.tabs()) {
      if (tab.cwd === cwd && !seen.has(tab.path)) {
        seen.add(tab.path);
        paths.push(tab.path);
      }
    }
    return paths;
  });
  protected readonly keysModalOpen = signal(false);
  protected readonly projectPickerOpen = signal(false);
  protected readonly projectPickerOptions = computed<ProjectPickerOption[]>(
    () => {
      const all = this.sessions();
      const ids = new Set(all.map((s) => s.id));
      const byCwd = new Map<
        string,
        { displayPath: string; count: number; latestUpdatedAt: string }
      >();
      for (const s of all) {
        if (!s.cwd || (s.parentId && ids.has(s.parentId))) {
          continue;
        }
        const key = canonicalCwdKey(s.cwd);
        if (!key) {
          continue;
        }
        const displayPath = normalizeDisplayCwd(s.cwd);
        const existing = byCwd.get(key);
        if (existing) {
          existing.count += 1;
          if (s.updatedAt > existing.latestUpdatedAt) {
            existing.latestUpdatedAt = s.updatedAt;
          }
        } else {
          byCwd.set(key, {
            displayPath,
            count: 1,
            latestUpdatedAt: s.updatedAt,
          });
        }
      }
      return Array.from(byCwd.values())
        .sort((a, b) => b.latestUpdatedAt.localeCompare(a.latestUpdatedAt))
        .map((info) => ({
          name: projectBaseName(info.displayPath),
          path: info.displayPath,
          sessionCount: info.count,
        }));
    },
  );
  protected readonly expandedCompactionId = signal<string | null>(null);
  protected readonly expandedFileChipId = signal<string | null>(null);
  protected readonly resolvingInteractionId = signal<string | null>(null);
  protected readonly activePendingInteractions = computed(
    () => this.activeSession()?.pendingInteractions ?? [],
  );
  private readonly runStartedAtBySession = signal<Record<string, number>>({});
  private readonly runBaselineCharsBySession = signal<Record<string, number>>(
    {},
  );

  protected readonly modes = computed<ModelOption[]>(() => {
    const active = this.activeSession();
    if (active?.modes?.length) {
      return active.modes.map((m) => ({
        id: m.id,
        label: m.name,
        description: m.description,
      }));
    }
    const targetEngine = active?.engineId ?? this.selectedEngineId();
    return this.engineCatalogForId() === targetEngine ? this.engineModes() : [];
  });
  protected readonly selectedMode = signal<string | undefined>(undefined);

  protected readonly thinkingLevels = computed<ModelOption[]>(() => {
    const active = this.activeSession();
    if (active?.thinkingLevels?.length) {
      return active.thinkingLevels.map((t) => ({ id: t.id, label: t.name }));
    }
    const targetEngine = active?.engineId ?? this.selectedEngineId();
    return this.engineCatalogForId() === targetEngine
      ? this.engineThinkingLevels()
      : [];
  });
  protected readonly selectedThinking = signal<string | undefined>(undefined);

  protected readonly activeEngineLabel = computed(() => {
    const id = this.activeSession()?.engineId ?? this.selectedEngineId();
    if (!id) return undefined;
    return this.engines().find((e) => e.id === id)?.name ?? id;
  });

  protected readonly activeEngineCapabilities = computed(() => {
    const id = this.activeSession()?.engineId ?? this.selectedEngineId();
    if (!id) return undefined;
    return this.engines().find((e) => e.id === id)?.capabilities;
  });

  protected readonly activeEngineQuota = computed<EngineQuota | null>(() => {
    const id = this.activeSession()?.engineId ?? this.selectedEngineId();
    if (!id) return null;
    return this.engineQuotaById().get(id) ?? null;
  });

  protected readonly activeTuiActions = computed<EngineTuiAction[]>(() => {
    const id = this.activeSession()?.engineId ?? this.selectedEngineId();
    if (!id || this.activeEngineCapabilities()?.tui !== true) {
      return [];
    }
    return this.tuiActionsByEngine().get(id) ?? [];
  });

  protected readonly activeWorkspaceLabel = computed(() => {
    const cwd = this.activeSession()?.cwd ?? this.selectedCwd();
    if (!cwd) return undefined;
    const parts = cwd.split(/[\\/]/).filter(Boolean);
    return parts.at(-1) ?? cwd;
  });

  protected readonly activeDisplaySessionId = computed(() => {
    const active = this.activeSession();
    if (!active) return undefined;
    if (
      active.id.startsWith(DRAFT_TAB_PREFIX) ||
      active.id.startsWith(PENDING_SESSION_PREFIX)
    ) {
      return undefined;
    }
    return active.engineSessionId || active.id;
  });

  protected readonly activeWorkingStartedAt = computed<number | undefined>(() => {
    const id = this.activeSession()?.id;
    return id ? this.runStartedAtBySession()[id] : undefined;
  });

  protected readonly activeOutputChars = computed<number>(() =>
    countAssistantOutputChars(this.activeSession()?.messages ?? []),
  );

  protected readonly activeBaselineChars = computed<number>(() => {
    const id = this.activeSession()?.id;
    return id ? (this.runBaselineCharsBySession()[id] ?? 0) : 0;
  });

  protected readonly isFreshSession = computed(
    () => this.activeSession() === null,
  );
  protected readonly composerDisabled = computed(
    () => this.isFreshSession() && !this.selectedEngineId(),
  );

  @HostListener('window:keydown', ['$event'])
  protected onGlobalKeydown(event: KeyboardEvent): void {
    if (event.key !== 'Escape') {
      return;
    }
    // Let Escape pass straight through to the running TUI, Code Editor, or Pin Annotation modal.
    if (
      this.activeTuiModal() ||
      this.codeBlockModal.isOpen() ||
      this.editingComposerPin()
    ) {
      return;
    }
    if (this.paletteOpen()) {
      event.preventDefault();
      this.closeCommandPalette();
      return;
    }
    if (this.findInFilesOpen()) {
      event.preventDefault();
      this.closeFindInFiles();
      return;
    }
    if (this.keysModalOpen()) {
      event.preventDefault();
      this.closeKeysModal();
      return;
    }
    if (this.previewingPin()) {
      return;
    }
    if (this.previewingImage()) {
      event.preventDefault();
      this.closeImagePreview();
      return;
    }
    if (this.useRightPanelDrawer() && this.rightPanel()) {
      event.preventDefault();
      this.rightPanel.set(null);
      return;
    }
    if (this.useSidebarDrawer() && this.sidebarOpen()) {
      event.preventDefault();
      this.closeSidebarDrawer();
    }
  }

  /** Any modal up? The registry stands down while one is open. */
  protected anyModalOpen(): boolean {
    return (
      this.activeTuiModal() !== null ||
      this.codeBlockModal.isOpen() ||
      this.editingComposerPin() !== null ||
      this.paletteOpen() ||
      this.findInFilesOpen() ||
      this.keysModalOpen() ||
      this.projectPickerOpen() ||
      this.previewingImage() !== null ||
      this.previewingPin() !== null ||
      this.compactConfirm() !== null
    );
  }

  protected readonly commandPaletteShortcut = computed(() => {
    const spec = SHORTCUTS.find(
      (candidate) => candidate.id === 'command.palette',
    );
    return spec && isManagedShortcut(spec)
      ? bindingLabel(spec.binding)
      : 'Ctrl+K';
  });

  protected readonly findInFilesShortcut = computed(() => {
    const spec = SHORTCUTS.find(
      (candidate) => candidate.id === 'find.inFiles',
    );
    return spec && isManagedShortcut(spec)
      ? bindingLabel(spec.binding)
      : 'Ctrl+Shift+F';
  });

  protected readonly paletteItems = computed<PaletteItem[]>(() => {
    const items: PaletteItem[] = [];
    const availability = this.shortcuts.available();

    // 1. Shortcut-backed commands (same source of truth as the `?` help dialog)
    for (const spec of SHORTCUTS) {
      if (
        !isManagedShortcut(spec) ||
        spec.id === 'command.palette' ||
        availability.get(spec.id) !== true
      ) {
        continue;
      }
      items.push({
        id: `command:${spec.id}`,
        kind: 'command',
        label: spec.label,
        description: spec.detail,
        badge: spec.group.toLowerCase(),
        icon: '›',
        shortcut: bindingLabel(spec.binding),
        keywords: spec.id,
        run: () => {
          this.shortcuts.run(spec.id);
        },
      });
    }

    // 2. Shell actions without dedicated keybindings
    for (const action of this.activeTuiActions()) {
      items.push({
        id: `command:tui.${action.id}`,
        kind: 'command',
        label: action.label,
        description: action.description,
        badge: 'tui',
        icon: '>_',
        keywords: `tui terminal ${action.id} ${action.slashCommand ?? ''} ${action.command}`,
        run: () => this.openTuiAction(action),
      });
    }
    if (!this.isEmbeddedTab()) {
      const open = this.sidebarOpen();
      items.push({
        id: 'command:sidebar.toggle',
        kind: 'command',
        label: open ? 'Hide sidebar' : 'Show sidebar',
        description: 'Toggle the sessions sidebar',
        badge: 'view',
        icon: '›',
        keywords: 'sidebar panel toggle',
        run: () => this.toggleSidebar(),
      });
    }
    if (this.showWebChrome() && this.hasWorkspaceContext()) {
      items.push({
        id: 'command:explorer.toggle',
        kind: 'command',
        label: this.filesPanelOpen()
          ? 'Hide Files sidebar'
          : 'Show Files sidebar',
        description: 'Browse and search workspace files',
        badge: 'files',
        icon: '›',
        keywords: 'explorer files tree right sidebar panel browse code',
        run: () => this.toggleFilesPanel(),
      });
      items.push({
        id: 'command:git.toggle',
        kind: 'command',
        label: this.gitPanelOpen() ? 'Hide Git sidebar' : 'Show Git sidebar',
        description:
          'Stage, unstage, commit, and switch or create Git branches',
        badge: 'git',
        icon: '⎇',
        keywords:
          'git stage unstage commit branch checkout right sidebar panel',
        run: () => this.toggleGitPanel(),
      });
      items.push({
        id: 'command:git-log.toggle',
        kind: 'command',
        label: this.gitLogOpen() ? 'Hide Git Log panel' : 'Show Git Log panel',
        description:
          'Browse commit graph, branch history, and commit file diffs',
        badge: 'git',
        icon: '⎇',
        keywords: 'git log history graph commits branches bottom panel',
        run: () => this.toggleGitLog(),
      });
      items.push({
        id: 'command:git-worktrees.open',
        kind: 'command',
        label: 'Show Git Worktrees',
        description: 'List, add, lock, prune, or open linked git worktrees',
        badge: 'git',
        icon: '⎇',
        keywords: 'git worktree worktrees branch checkout folder bottom panel',
        run: () => this.openGitDrawerTab('worktrees'),
      });
    }
    if (!this.reconciling()) {
      items.push({
        id: 'command:sessions.reconcile',
        kind: 'command',
        label: 'Reconcile sessions',
        description: 'Rescan session histories across installed engines',
        badge: 'session',
        icon: '↻',
        keywords: 'refresh sync reload sessions',
        run: () => void this.onReconcileSessions(),
      });
    }
    const notificationsEnabled = this.notifications.enabled();
    items.push({
      id: 'command:notifications.toggle',
      kind: 'command',
      label: notificationsEnabled
        ? 'Turn off notifications'
        : 'Turn on notifications',
      description: notificationsEnabled
        ? 'Mute in-app and browser turn alerts'
        : 'Alert when a session finishes or needs input',
      badge: 'notify',
      icon: '›',
      keywords: 'notifications alerts mute toast',
      run: () => this.notifications.setEnabled(!notificationsEnabled),
    });
    if (
      !this.vscode.isVsCode &&
      notificationsEnabled &&
      this.notifications.secureContext() &&
      this.notifications.permission() === 'default'
    ) {
      items.push({
        id: 'command:notifications.enableBrowser',
        kind: 'command',
        label: 'Enable browser notifications',
        description: 'Ask the browser for native desktop notification permission',
        badge: 'notify',
        icon: '›',
        keywords: 'notifications permission desktop browser allow',
        run: () => void this.notifications.requestBrowserPermission(),
      });
    }
    if (notificationsEnabled) {
      items.push({
        id: 'command:notifications.test',
        kind: 'command',
        label: 'Send test notification',
        description: 'Preview how alerts appear in this browser',
        badge: 'notify',
        icon: '›',
        keywords: 'notifications test alert',
        run: () => this.notifications.sendTestNotification(),
      });

      const cwd = this.activeWorkspaceCwd();
      if (cwd) {
        for (const filePath of this.workspaceTabs.filesFor(cwd).slice(0, 500)) {
          items.push({
            id: `file:${filePath}`,
            kind: 'file',
            label: fileBaseName(filePath),
            description: fileDirName(filePath) || undefined,
            badge: 'file',
            icon: '▸',
            keywords: filePath,
            run: () => this.openWorkspaceFile(cwd, filePath),
          });
        }
      }
    }

    // 3. Open tabs (web workbench)
    if (this.showWebChrome()) {
      const activeId = this.activeTabId();
      for (const tab of this.openTabs()) {
        items.push({
          id: `tab:${tab.id}`,
          kind: 'tab',
          label: tab.title || 'New session',
          description: tab.isDraft ? 'Draft tab' : tab.engineId || undefined,
          badge: tab.streaming
            ? 'running'
            : tab.isDraft
              ? 'draft'
              : tab.id === activeId
                ? 'active'
                : undefined,
          icon: tab.id === activeId ? '✓' : '▸',
          active: tab.id === activeId,
          keywords: `tab ${tab.engineId}`,
          run: () => this.onSelectTab(tab.id),
        });
      }
    }

    // 4. All loaded sessions (already sorted most-recent-first)
    const engineNames = new Map(this.engines().map((e) => [e.id, e.name]));
    const currentSessionId = this.activeSession()?.id;
    for (const session of this.sessions()) {
      const engineName = engineNames.get(session.engineId) ?? session.engineId;
      items.push({
        id: `session:${session.id}`,
        kind: 'session',
        label: session.title || 'New session',
        description: normalizeDisplayCwd(session.cwd),
        badge: session.streaming ? 'running' : engineName,
        icon: session.id === currentSessionId ? '✓' : '▸',
        active: session.id === currentSessionId,
        keywords: `${session.cwd} ${session.engineId} ${engineName}`,
        run: () => void this.onSelectSession(session.id),
      });
    }

    // 5. Projects (starts a new session in that directory)
    for (const project of this.projectPickerOptions()) {
      items.push({
        id: `project:${project.path}`,
        kind: 'project',
        label: project.name,
        description: project.path,
        badge: `${project.sessionCount}`,
        icon: '⌂',
        keywords: `new session project folder ${project.path}`,
        run: () => this.onNewSession(project.path),
      });
    }

    // 6. Active composer controls (model, mode, thinking)
    const controlsReady = !this.composerDisabled() && !this.loadingModels();
    if (controlsReady) {
      const modelList = this.models();
      const hasRealModels =
        modelList.length > 1 ||
        (modelList.length === 1 && modelList[0]?.id !== 'default');
      if (hasRealModels) {
        const currentModel = this.selectedModel();
        for (const model of modelList) {
          const isCurrent = model.id === currentModel;
          items.push({
            id: `model:${model.id}`,
            kind: 'model',
            label: model.label,
            description: model.contextWindow
              ? `context ${formatCompactTokenCount(model.contextWindow)}`
              : model.description,
            badge: model.provider,
            icon: isCurrent ? '✓' : '◆',
            active: isCurrent,
            keywords: `model ${model.id} ${model.provider ?? ''}`,
            run: () => void this.onModelChange(model.id),
          });
        }
      }

      const currentMode = this.selectedMode();
      for (const mode of this.modes()) {
        const isCurrent = mode.id === currentMode;
        items.push({
          id: `mode:${mode.id}`,
          kind: 'mode',
          label: mode.label,
          description: mode.description,
          badge: isCurrent ? 'active' : 'mode',
          icon: isCurrent ? '✓' : '◇',
          active: isCurrent,
          keywords: `mode ${mode.id}`,
          run: () => void this.onModeChange(mode.id),
        });
      }

      const currentThinking = this.selectedThinking();
      for (const level of this.thinkingLevels()) {
        const isCurrent = level.id === currentThinking;
        items.push({
          id: `thinking:${level.id}`,
          kind: 'thinking',
          label: level.label,
          description: isCurrent
            ? 'Current thinking level'
            : 'Set thinking level',
          icon: isCurrent ? '✓' : '○',
          active: isCurrent,
          keywords: `thinking reasoning level ${level.id}`,
          run: () => void this.onThinkingChange(level.id),
        });
      }
    }

    return items;
  });

  /** The keys help, grouped and labelled from the same catalog the keys use. */
  protected readonly shortcutGroups = computed<
    Array<{
      name: ShortcutGroup;
      rows: Array<{
        id: ShortcutId;
        label: string;
        detail: string;
        keys: string;
        available: boolean | undefined;
      }>;
    }>
  >(() => {
    const availability = this.shortcuts.available();
    const groups = new Map<ShortcutGroup, Array<{
      id: ShortcutId;
      label: string;
      detail: string;
      keys: string;
      available: boolean | undefined;
    }>>();
    for (const spec of SHORTCUTS) {
      const rows = groups.get(spec.group) ?? [];
      rows.push({
        id: spec.id,
        label: spec.label,
        detail: spec.detail,
        keys: isManagedShortcut(spec) ? bindingLabel(spec.binding) : spec.keys,
        available: isManagedShortcut(spec)
          ? availability.get(spec.id) === true
          : undefined,
      });
      groups.set(spec.group, rows);
    }
    return [...groups].map(([name, rows]) => ({ name, rows }));
  });

  private lastStreamEventAt = 0;
  private streamWatchdogTimer: ReturnType<typeof setInterval> | null = null;
  private activeRealSessionId(): string | null {
    const id = this.activeSession()?.id ?? this.activeTabId();
    if (
      !id ||
      isFileTabId(id) ||
      id.startsWith(DRAFT_TAB_PREFIX) ||
      id.startsWith(PENDING_SESSION_PREFIX)
    ) {
      return null;
    }
    return id;
  }

  private readonly onVisibilityChange = () => {
    if (document.visibilityState !== 'visible') return;
    if (
      !this.isVsCode &&
      (this.globalStreamClosed || Date.now() - this.lastGlobalEventAt > 20_000)
    ) {
      this.connectGlobalSessionEvents();
      void this.loadSessions();
    }
    const activeId = this.activeRealSessionId();
    if (!activeId) {
      return;
    }
    const streamStale =
      this.sessionStreamClosed ||
      this.activeStreamSessionId !== activeId ||
      Date.now() - this.lastStreamEventAt > 20_000;
    if (!this.isVsCode && streamStale) {
      void this.subscribeToSession(activeId);
    }
    if (this.streaming() || streamStale || Date.now() - this.lastStreamEventAt > 5_000) {
      void this.refreshActiveSessionQuietly(activeId);
    }
  };

  private connectGlobalSessionEvents(): void {
    if (this.globalReconnectTimer !== null) {
      clearTimeout(this.globalReconnectTimer);
      this.globalReconnectTimer = null;
    }
    this.unsubscribeGlobalEvents?.();
    this.lastGlobalEventAt = Date.now();
    this.globalStreamClosed = false;
    this.unsubscribeGlobalEvents = this.api.subscribeGlobalSessionEvents(
      (event) => this.handleGlobalSessionEvent(event),
      () => {
        this.lastGlobalEventAt = Date.now();
        this.globalStreamClosed = false;
        void this.loadSessions();
        const activeId = this.activeRealSessionId();
        if (activeId) {
          void this.onSelectSession(activeId, true);
        }
      },
      () => {
        this.lastGlobalEventAt = Date.now();
        this.globalStreamClosed = false;
      },
      (closed) => {
        if (!closed) return;
        this.globalStreamClosed = true;
        if (this.globalReconnectTimer !== null) return;
        this.globalReconnectTimer = setTimeout(() => {
          this.globalReconnectTimer = null;
          this.connectGlobalSessionEvents();
          void this.loadSessions();
        }, 2_000);
      },
    );
  }

  async ngOnInit(): Promise<void> {
    if (
      typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function'
    ) {
      this.compactMediaQuery = window.matchMedia(COMPACT_VIEWPORT_MEDIA);
      this.isCompactViewport.set(this.compactMediaQuery.matches);
      if (this.compactMediaQuery.matches) {
        this.sidebarOpen.set(false);
        this.rightPanel.set(null);
      }
      this.compactMediaQuery.addEventListener(
        'change',
        this.onCompactMediaChange,
      );
    }
    document.addEventListener('visibilitychange', this.onVisibilityChange);
    this.streamWatchdogTimer = setInterval(() => {
      if (
        !this.isVsCode &&
        (this.globalStreamClosed ||
          Date.now() - this.lastGlobalEventAt > 40_000)
      ) {
        this.connectGlobalSessionEvents();
        void this.loadSessions();
      }
      const activeId = this.activeRealSessionId();
      if (!activeId) {
        return;
      }
      const streamDead =
        !this.isVsCode &&
        (this.sessionStreamClosed ||
          this.activeStreamSessionId !== activeId ||
          Date.now() - this.lastStreamEventAt > 35_000);
      if (streamDead) {
        void this.subscribeToSession(activeId);
        void this.refreshActiveSessionQuietly(activeId);
      } else if (
        this.streaming() &&
        Date.now() - this.lastStreamEventAt > 20_000
      ) {
        void this.refreshActiveSessionQuietly(activeId);
      }
    }, 10_000);
    this.connectGlobalSessionEvents();
    if (this.vscode.isVsCode) {
      const ctx = this.vscode.context;
      this.hostSurface.set(ctx.surface);
      if (ctx.workspaceCwd && !this.selectedCwd()) {
        this.selectedCwd.set(ctx.workspaceCwd);
      }
      this.sidebarOpen.set(false);
      this.vscodeDisposables.push(
        this.vscode.onContext((nextCtx) => {
          this.hostSurface.set(nextCtx.surface);
          if (nextCtx.workspaceCwd && !this.selectedCwd()) {
            this.selectedCwd.set(nextCtx.workspaceCwd);
          }
          if (nextCtx.surface === 'tab' && nextCtx.sessionId) {
            this.sidebarOpen.set(false);
            void this.onSelectSession(nextCtx.sessionId, true);
          }
        }),
        this.vscode.onCommand((command, sessionId) => {
          if (command === 'newSession') {
            this.onNewSession(this.vscode.context.workspaceCwd);
          } else if (command === 'openSession' && sessionId) {
            void this.onSelectSession(sessionId, true);
          }
        }),
        this.vscode.onAttachSelection((selection) => {
          this.handleAttachSelection(selection);
        }),
        this.vscode.onSelectionPreview((selection) => {
          if (!selection) {
            this.dismissedSelectionKey = null;
            this.liveSelection.set(null);
            return;
          }
          const key = selectionKeyOf(selection);
          if (this.dismissedSelectionKey === key) {
            return;
          }
          this.dismissedSelectionKey = null;
          this.liveSelection.set(selection);
        }),
        this.vscode.onNotify((notification) => {
          this.notifications.presentHostNotification(notification);
        }),
        this.vscode.onDismissNotification((id) => {
          this.notifications.dismiss(id);
        }),
      );
      this.vscode.notifyReady();
    }

    try {
      this.initStatus.set('Loading engines and sessions...');
      await Promise.all([this.loadEngines(), this.loadSessions()]);
      this.initStatus.set('Restoring workspace...');
      const pinnedSessionId =
        this.vscode.isVsCode && this.vscode.context.surface === 'tab'
          ? this.vscode.context.sessionId
          : undefined;
      if (pinnedSessionId) {
        await this.onSelectSession(pinnedSessionId, true);
      } else {
        await this.restorePersistedTabs();
      }
    } finally {
      this.initializing.set(false);
    }
  }

  private handleAttachSelection(selection: EditorSelectionPayload): void {
    const span = pinRangeLabel(selection);
    const attachment: PromptAttachment = {
      id: `sel-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
      name: `${selection.relativePath}:${span}`,
      mimeType: 'text/plain',
      size: 0,
    };
    this.composerRef()?.appendAttachment(attachment);
  }

  ngOnDestroy(): void {
    for (const dispose of this.vscodeDisposables) {
      dispose();
    }
    this.vscodeDisposables.length = 0;
    this.compactMediaQuery?.removeEventListener(
      'change',
      this.onCompactMediaChange,
    );
    this.compactMediaQuery = null;
    document.removeEventListener('visibilitychange', this.onVisibilityChange);
    if (this.streamWatchdogTimer !== null) {
      clearInterval(this.streamWatchdogTimer);
      this.streamWatchdogTimer = null;
    }
    if (this.globalReconnectTimer !== null) {
      clearTimeout(this.globalReconnectTimer);
      this.globalReconnectTimer = null;
    }
    this.unsubscribeGlobalEvents?.();
    this.disconnectSessionStream();
    if (this.scrollRafId !== null) {
      cancelAnimationFrame(this.scrollRafId);
      this.scrollRafId = null;
    }
  }

  protected toggleSidebar(): void {
    if (this.isEmbeddedTab()) return;
    this.sidebarOpen.update((open) => {
      const next = !open;
      if (next && this.useRightPanelDrawer()) {
        this.rightPanel.set(null);
      }
      return next;
    });
  }

  protected toggleFilesPanel(): void {
    if (!this.showWebChrome() || !this.hasWorkspaceContext()) return;
    const next: RightPanelMode =
      this.rightPanel() === 'files' ? null : 'files';
    if (next && this.useSidebarDrawer()) {
      this.sidebarOpen.set(false);
    }
    if (this.useRightPanelDrawer()) {
      this.rightPanel.set(next);
    } else {
      this.setRightPanel(next);
    }
    const cwd = this.activeWorkspaceCwd();
    if (next === 'files' && cwd) {
      void this.workspaceTabs.refreshFilesIndex(cwd);
    }
  }

  protected toggleGitPanel(): void {
    if (!this.showWebChrome() || !this.hasWorkspaceContext()) return;
    const next: RightPanelMode = this.rightPanel() === 'git' ? null : 'git';
    if (next && this.useSidebarDrawer()) {
      this.sidebarOpen.set(false);
    }
    if (this.useRightPanelDrawer()) {
      this.rightPanel.set(next);
    } else {
      this.setRightPanel(next);
    }
  }

  protected closeRightPanel(): void {
    this.rightPanelDrawerDragging.set(false);
    if (this.useRightPanelDrawer()) {
      this.rightPanel.set(null);
    } else {
      this.setRightPanel(null);
    }
  }

  protected onRightPanelDragStart(event: DragEvent): void {
    if (!this.useRightPanelDrawer()) return;
    if (!hasWorkspaceDragItem(event.dataTransfer)) return;
    this.rightPanelDrawerDragging.set(true);
  }

  protected onRightPanelDragEnd(): void {
    if (!this.rightPanelDrawerDragging()) return;
    this.rightPanelDrawerDragging.set(false);
    this.closeRightPanel();
  }

  private setRightPanel(panel: RightPanelMode): void {
    this.rightPanel.set(panel);
    try {
      globalThis.localStorage?.setItem(
        STORAGE_RIGHT_PANEL_KEY,
        panel ?? 'none',
      );
      globalThis.localStorage?.setItem(
        STORAGE_GIT_PANEL_OPEN_KEY,
        panel === 'git' ? '1' : '0',
      );
    } catch {
      // Ignore storage errors
    }
  }

  protected closeSidebarDrawer(): void {
    if (this.useSidebarDrawer()) {
      this.sidebarOpen.set(false);
    }
  }

  protected openActiveSessionInTab(): void {
    const active = this.activeSession();
    if (
      !active ||
      active.id.startsWith(DRAFT_TAB_PREFIX) ||
      active.id.startsWith(PENDING_SESSION_PREFIX)
    ) {
      return;
    }
    this.vscode.requestOpenSessionInTab(active.id, active.title);
  }

  protected onSidebarResizeStart(event: PointerEvent): void {
    event.preventDefault();
    this.resizingSidebar.set(true);
    this.sidebarResizeStartX = event.clientX;
    this.sidebarResizeStartWidth = this.sidebarWidth();
  }

  protected resetSidebarWidth(): void {
    this.setSidebarWidth(DEFAULT_SIDEBAR_WIDTH);
  }

  protected onRightPanelResizeStart(event: PointerEvent): void {
    event.preventDefault();
    this.resizingRightPanel.set(true);
    this.rightPanelResizeStartX = event.clientX;
    this.rightPanelResizeStartWidth = this.rightPanelWidth();
  }

  protected resetRightPanelWidth(): void {
    this.setRightPanelWidth(DEFAULT_RIGHT_PANEL_WIDTH);
  }

  protected toggleGitLog(): void {
    if (!this.showWebChrome() || !this.hasWorkspaceContext()) return;
    const next = !this.gitLogOpen();
    this.gitLogOpen.set(next);
    if (!next) {
      this.gitLogMaximized.set(false);
    }
    try {
      globalThis.localStorage?.setItem(STORAGE_GIT_LOG_OPEN_KEY, String(next));
    } catch {
      // Ignore storage errors
    }
  }

  protected setGitDrawerTab(tab: GitDrawerTab): void {
    this.gitDrawerTab.set(tab);
    try {
      globalThis.localStorage?.setItem(STORAGE_GIT_DRAWER_TAB_KEY, tab);
    } catch {
      // Ignore storage errors
    }
  }

  protected openGitDrawerTab(tab: GitDrawerTab): void {
    if (!this.showWebChrome() || !this.hasWorkspaceContext()) return;
    this.setGitDrawerTab(tab);
    if (!this.gitLogOpen()) {
      this.gitLogOpen.set(true);
      try {
        globalThis.localStorage?.setItem(STORAGE_GIT_LOG_OPEN_KEY, 'true');
      } catch {
        // Ignore storage errors
      }
    }
  }

  protected closeGitLog(): void {
    this.gitLogOpen.set(false);
    this.gitLogMaximized.set(false);
    try {
      globalThis.localStorage?.setItem(STORAGE_GIT_LOG_OPEN_KEY, 'false');
    } catch {
      // Ignore storage errors
    }
  }

  protected toggleGitLogMaximized(): void {
    this.gitLogMaximized.update((v) => !v);
  }

  protected onGitLogResizeStart(event: PointerEvent): void {
    if (this.gitLogMaximized()) return;
    event.preventDefault();
    this.resizingGitLog.set(true);
    this.gitLogResizeStartY = event.clientY;
    this.gitLogResizeStartHeight = this.gitLogHeight();
  }

  protected resetGitLogHeight(): void {
    this.setGitLogHeight(DEFAULT_GIT_LOG_HEIGHT);
  }

  @HostListener('window:pointermove', ['$event'])
  protected onSidebarResizeMove(event: PointerEvent): void {
    if (this.resizingSidebar()) {
      const next = Math.min(
        MAX_SIDEBAR_WIDTH,
        Math.max(
          MIN_SIDEBAR_WIDTH,
          Math.round(
            this.sidebarResizeStartWidth +
              (event.clientX - this.sidebarResizeStartX),
          ),
        ),
      );
      this.setSidebarWidth(next);
    }
    if (this.resizingRightPanel()) {
      const next = Math.min(
        MAX_RIGHT_PANEL_WIDTH,
        Math.max(
          MIN_RIGHT_PANEL_WIDTH,
          Math.round(
            this.rightPanelResizeStartWidth -
              (event.clientX - this.rightPanelResizeStartX),
          ),
        ),
      );
      this.setRightPanelWidth(next);
    }
    if (this.resizingGitLog()) {
      const maxH = Math.min(
        MAX_GIT_LOG_HEIGHT,
        Math.max(260, Math.round(window.innerHeight * 0.72)),
      );
      const next = Math.min(
        maxH,
        Math.max(
          MIN_GIT_LOG_HEIGHT,
          Math.round(
            this.gitLogResizeStartHeight +
              (this.gitLogResizeStartY - event.clientY),
          ),
        ),
      );
      this.setGitLogHeight(next);
    }
  }

  @HostListener('window:pointerup')
  protected onSidebarResizeEnd(): void {
    if (this.resizingSidebar()) {
      this.resizingSidebar.set(false);
    }
    if (this.resizingRightPanel()) {
      this.resizingRightPanel.set(false);
    }
    if (this.resizingGitLog()) {
      this.resizingGitLog.set(false);
    }
  }

  private setSidebarWidth(width: number): void {
    this.sidebarWidth.set(width);
    try {
      globalThis.localStorage?.setItem(STORAGE_SIDEBAR_WIDTH_KEY, String(width));
    } catch {
      // Ignore storage errors
    }
  }

  private setRightPanelWidth(width: number): void {
    this.rightPanelWidth.set(width);
    try {
      globalThis.localStorage?.setItem(
        STORAGE_GIT_PANEL_WIDTH_KEY,
        String(width),
      );
    } catch {
      // Ignore storage errors
    }
  }

  private setGitLogHeight(height: number): void {
    this.gitLogHeight.set(height);
    try {
      globalThis.localStorage?.setItem(
        STORAGE_GIT_LOG_HEIGHT_KEY,
        String(height),
      );
    } catch {
      // Ignore storage errors
    }
  }

  private loadGitLogOpen(): boolean {
    try {
      return globalThis.localStorage?.getItem(STORAGE_GIT_LOG_OPEN_KEY) === 'true';
    } catch {
      return false;
    }
  }

  private loadGitDrawerTab(): GitDrawerTab {
    try {
      return globalThis.localStorage?.getItem(STORAGE_GIT_DRAWER_TAB_KEY) ===
        'worktrees'
        ? 'worktrees'
        : 'log';
    } catch {
      return 'log';
    }
  }

  private loadGitLogHeight(): number {
    try {
      const raw = globalThis.localStorage?.getItem(STORAGE_GIT_LOG_HEIGHT_KEY);
      const parsed = raw ? Number.parseInt(raw, 10) : NaN;
      if (Number.isFinite(parsed)) {
        return Math.min(MAX_GIT_LOG_HEIGHT, Math.max(MIN_GIT_LOG_HEIGHT, parsed));
      }
    } catch {
      // Ignore storage errors
    }
    return DEFAULT_GIT_LOG_HEIGHT;
  }

  protected focusSearch(): void {
    if (!this.sidebarOpen()) {
      this.sidebarOpen.set(true);
    }
    queueMicrotask(() => this.sidebarRef()?.focusSearch());
  }

  protected onNewSession(cwd?: string): void {
    this.saveTranscriptScroll();
    const resolvedCwd = cwd ?? this.vscode.context.workspaceCwd;
    const draftId = `${DRAFT_TAB_PREFIX}${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    const engineId = this.selectedEngineId() ?? undefined;
    this.setDraftTabs({
      ...this.draftTabs(),
      [draftId]: { cwd: resolvedCwd, engineId },
    });
    this.setOpenTabIds([...this.openTabIds(), draftId]);
    this.activateDraftTab(draftId);
    if (this.isVsCode) {
      this.sidebarOpen.set(false);
    }
  }

  protected onSelectTab(id: string): void {
    if (this.activeTabId() !== id) {
      this.saveTranscriptScroll();
    }
    if (isFileTabId(id)) {
      this.activeTabId.set(id);
      return;
    }
    if (id.startsWith(DRAFT_TAB_PREFIX)) {
      this.activateDraftTab(id);
    } else {
      void this.onSelectSession(id);
    }
  }

  protected openWorkspaceFile(
    cwd: string,
    path: string,
    line?: number,
    explicitSessionId?: string,
    endLine?: number,
    mode?: DiffViewMode,
    commitHash?: string,
  ): void {
    this.saveTranscriptScroll();
    const sessionId = explicitSessionId ?? this.contextSessionId();
    const tab = this.workspaceTabs.openFile(cwd, path, {
      ...(sessionId ? { sessionId } : {}),
      ...(line !== undefined ? { line } : {}),
      ...(endLine !== undefined ? { endLine } : {}),
      ...(mode ? { mode } : {}),
      ...(commitHash ? { commitHash } : {}),
    });
    if (!tab.mention) {
      // Standalone file (no owning session) sits on the main tab row.
      this.ensureTabOpen(tab.id);
    }
    this.activeTabId.set(tab.id);
  }

  protected onSelectFileChip(chipId: string): void {
    if (!this.workspaceTabs.getTab(chipId)) return;
    if (this.activeTabId() === chipId) {
      const owner = this.workspaceTabs.chipOwner(chipId);
      if (owner) {
        this.onSelectTab(owner);
      }
      return;
    }
    this.saveTranscriptScroll();
    this.activeTabId.set(chipId);
  }

  protected onCloseFileChip(chipId: string): void {
    const owner = this.workspaceTabs.chipOwner(chipId);
    const wasActive = this.activeTabId() === chipId;
    this.workspaceTabs.closeTab(chipId);
    if (wasActive) {
      if (owner && this.openTabIds().includes(owner)) {
        this.onSelectTab(owner);
      } else {
        const remaining = this.workspaceTabs.chipsForSession(owner);
        const nextChip = remaining.at(-1);
        if (nextChip) {
          this.activeTabId.set(nextChip.id);
        } else {
          const fallbackSessionId = this.activeSession()?.id ?? null;
          this.activeTabId.set(fallbackSessionId);
          if (fallbackSessionId) {
            this.restoreTranscriptScroll(fallbackSessionId);
          }
        }
      }
    }
  }

  protected onCloseOtherFileChips(chipId: string): void {
    const owner = this.workspaceTabs.closeOtherChips(chipId);
    if (!owner) return;
    const activeId = this.activeTabId();
    if (activeId !== chipId) {
      if (activeId && !isFileTabId(activeId)) {
        this.saveTranscriptScroll();
      }
      this.activeTabId.set(chipId);
    }
  }

  protected onCloseFileChipsToRight(chipId: string): void {
    const result = this.workspaceTabs.closeChipsToRight(chipId);
    if (!result || result.closedIds.length === 0) return;
    const activeId = this.activeTabId();
    if (activeId && result.closedIds.includes(activeId)) {
      this.activeTabId.set(chipId);
    }
  }

  protected onCloseAllFileChips(chipId: string): void {
    const owner = this.workspaceTabs.chipOwner(chipId);
    if (!owner) return;
    const activeId = this.activeTabId();
    const wasActiveInRow =
      activeId !== null && this.workspaceTabs.chipOwner(activeId) === owner;
    this.workspaceTabs.closeSessionChips(owner);
    if (wasActiveInRow) {
      if (this.openTabIds().includes(owner)) {
        this.onSelectTab(owner);
      } else {
        const fallbackSessionId = this.activeSession()?.id ?? null;
        this.activeTabId.set(fallbackSessionId);
        if (fallbackSessionId) {
          this.restoreTranscriptScroll(fallbackSessionId);
        }
      }
    }
  }

  protected onOpenPinFile(pin: CodePin): void {
    if (pin.kind === 'dir') return;
    this.openWorkspaceFile(
      pin.cwd,
      pin.path,
      pin.startLine,
      pin.sessionId,
      pin.endLine,
    );
  }

  protected onWorkspaceItemDropped(item: WorkspaceDragItem): void {
    const workspaceCwd = this.activeWorkspaceCwd();
    const effectiveCwd = workspaceCwd ?? item.cwd ?? '';
    const path = resolveWorkspaceRelativePath(item, workspaceCwd);
    if (!path) return;
    this.codePins.addPathPin(
      this.contextSessionId(),
      effectiveCwd,
      path,
      item.kind,
    );
  }

  protected onOpenExplorerFile(path: string): void {
    const cwd = this.activeWorkspaceCwd();
    if (!cwd) return;
    this.openWorkspaceFile(cwd, path);
  }

  protected onOpenGitFile(path: string): void {
    const cwd = this.activeGitCwd();
    if (!cwd) return;
    this.openWorkspaceFile(cwd, path, undefined, undefined, undefined, 'unified');
  }

  protected onOpenCommitFile(event: OpenCommitFileEvent): void {
    const cwd = this.activeGitCwd();
    if (!cwd) return;
    this.openWorkspaceFile(
      cwd,
      event.path,
      undefined,
      undefined,
      undefined,
      'unified',
      event.commitHash,
    );
  }

  protected onOpenWorktree(path: string): void {
    this.onNewSession(path);
  }

  protected onSelectEngine(engineId: string): void {
    const active = this.activeSession();
    if (
      active &&
      !active.id.startsWith(DRAFT_TAB_PREFIX) &&
      !active.id.startsWith(PENDING_SESSION_PREFIX)
    ) {
      if (engineId === active.engineId) {
        return;
      }
      this.openSwitchEngineModal(engineId);
      return;
    }

    this.selectedEngineId.set(engineId);
    this.selectedMode.set(undefined);
    this.selectedThinking.set(undefined);
    this.errorMessage.set(null);
    const activeTab = this.activeTabId();
    if (activeTab?.startsWith(DRAFT_TAB_PREFIX)) {
      const current = this.draftTabs();
      this.setDraftTabs({
        ...current,
        [activeTab]: { ...current[activeTab], engineId },
      });
      this.composerState.replaceControls(activeTab, { engineId });
    } else if (!this.activeSession()) {
      this.composerState.replaceControls(undefined, { engineId });
    }
    void this.loadEngineModels(engineId);
  }

  protected onSwitchEngineRequest(targetEngineId?: string): void {
    const active = this.activeSession();
    if (
      !active ||
      active.id.startsWith(DRAFT_TAB_PREFIX) ||
      active.id.startsWith(PENDING_SESSION_PREFIX)
    ) {
      if (targetEngineId) {
        this.onSelectEngine(targetEngineId);
        return;
      }
      this.errorMessage.set(
        'Start a conversation first, or use the engine dropdown in the composer.',
      );
      return;
    }

    const available = this.availableSwitchEngines();
    const fallbackTarget =
      available.find((e) => e.id !== active.engineId)?.id ?? available[0]?.id;
    const resolvedTarget = targetEngineId || fallbackTarget;
    if (!resolvedTarget) {
      this.errorMessage.set('No available target engine found.');
      return;
    }
    this.openSwitchEngineModal(resolvedTarget);
  }

  protected openSwitchEngineModal(targetEngineId: string): void {
    const active = this.activeSession();
    if (!active) return;
    if (active.subagent) {
      this.errorMessage.set('Subagent sessions are read-only.');
      return;
    }
    if (this.streaming()) {
      this.errorMessage.set(
        'Wait for the current response to finish before switching engines.',
      );
      return;
    }
    this.errorMessage.set(null);
    this.switchEngineModal.set({
      sessionId: active.id,
      fromEngineId: active.engineId,
      targetEngineId,
      contextMode: 'auto',
      instructions: '',
      preparing: false,
      switching: false,
      prepared: null,
      summaryDraft: '',
      error: null,
    });
    void this.runPrepareSwitchEngine();
  }

  protected closeSwitchEngineModal(): void {
    const modal = this.switchEngineModal();
    if (modal?.switching) return;
    this.switchPrepareSeq += 1;
    this.switchEngineModal.set(null);
  }

  protected onSwitchContextModeSelect(mode: SwitchEngineContextMode): void {
    const current = this.switchEngineModal();
    if (!current || current.switching) return;
    this.switchEngineModal.set({
      ...current,
      contextMode: mode,
      error: null,
    });
    void this.runPrepareSwitchEngine();
  }

  protected onSwitchInstructionsInput(event: Event): void {
    const value = (event.target as HTMLInputElement).value;
    this.switchEngineModal.update((m) =>
      m ? { ...m, instructions: value } : null,
    );
  }

  protected onSwitchSummaryDraftInput(event: Event): void {
    const value = (event.target as HTMLTextAreaElement).value;
    this.switchEngineModal.update((m) =>
      m ? { ...m, summaryDraft: value } : null,
    );
  }

  protected async runPrepareSwitchEngine(): Promise<void> {
    const current = this.switchEngineModal();
    if (!current || current.switching) return;
    const seq = ++this.switchPrepareSeq;
    this.switchEngineModal.update((m) =>
      m ? { ...m, preparing: true, error: null } : null,
    );
    try {
      const prepared = await this.api.prepareSwitchEngine(current.sessionId, {
        targetEngineId: current.targetEngineId,
        contextMode: current.contextMode,
        ...(current.instructions.trim()
          ? { instructions: current.instructions.trim() }
          : {}),
      });
      if (this.switchPrepareSeq !== seq) return;
      this.switchEngineModal.update((m) =>
        m
          ? {
              ...m,
              preparing: false,
              prepared,
              summaryDraft: prepared.summary,
              error: null,
            }
          : null,
      );
    } catch (error) {
      if (this.switchPrepareSeq !== seq) return;
      this.switchEngineModal.update((m) =>
        m
          ? {
              ...m,
              preparing: false,
              error: extractApiErrorMessage(
                error,
                'Failed to prepare handoff summary',
              ),
            }
          : null,
      );
    }
  }

  protected async confirmSwitchEngine(): Promise<void> {
    const modal = this.switchEngineModal();
    if (!modal || modal.preparing || modal.switching) return;
    this.switchEngineModal.update((m) =>
      m ? { ...m, switching: true, error: null } : null,
    );
    try {
      const tier: SessionHandoffTier =
        modal.contextMode === 'none' || !modal.summaryDraft.trim()
          ? 'none'
          : (modal.prepared?.tier ?? 'transcript-digest');
      const res = await this.api.switchEngine(modal.sessionId, {
        targetEngineId: modal.targetEngineId,
        summary: modal.summaryDraft,
        tier,
        ...(modal.prepared?.fallbackReason
          ? { fallbackReason: modal.prepared.fallbackReason }
          : {}),
      });
      this.switchEngineModal.set(null);

      // Update active session state and composer controls for the new engine.
      this.activeSession.set(res.session);
      this.selectedEngineId.set(res.session.engineId);
      this.selectedModel.set(res.session.currentModelId ?? 'default');
      this.selectedMode.set(res.session.currentModeId);
      this.selectedThinking.set(res.session.currentThinkingLevel);
      this.upsertSessionSummary(res.session);
      void this.loadEngineModels(res.session.engineId);
      this.scrollTranscriptToBottom();
    } catch (error) {
      this.switchEngineModal.update((m) =>
        m
          ? {
              ...m,
              switching: false,
              error: extractApiErrorMessage(error, 'Failed to switch engine'),
            }
          : null,
      );
    }
  }

  protected async onReconcileSessions(): Promise<void> {
    if (this.reconciling()) {
      return;
    }
    this.reconciling.set(true);
    this.errorMessage.set(null);
    try {
      await this.api.reconcileSessions();
      await this.loadSessions();
    } catch (error) {
      this.errorMessage.set(
        error instanceof Error ? error.message : 'Failed to reconcile sessions',
      );
    } finally {
      this.reconciling.set(false);
    }
  }

  protected async onRenameSession(event: {
    id: string;
    title: string;
  }): Promise<void> {
    try {
      const updated = await this.api.renameSession(event.id, {
        title: event.title,
      });
      this.sessions.update((list) =>
        list.map((item) => (item.id === updated.id ? updated : item)),
      );
      this.activeSession.update((current) =>
        current && current.id === updated.id
          ? { ...current, title: updated.title, titlePinned: true }
          : current,
      );
    } catch (error) {
      this.errorMessage.set(
        error instanceof Error ? error.message : 'Failed to rename session',
      );
    }
  }

  protected async onSelectSession(id: string, force = false): Promise<void> {
    if (this.useSidebarDrawer()) {
      this.sidebarOpen.set(false);
    }
    const prevSessionId = this.activeSession()?.id;
    if (prevSessionId && prevSessionId !== id) {
      this.saveTranscriptScroll(prevSessionId);
    }
    if (!force && prevSessionId === id && !this.loadingSession()) {
      const returningFromOtherTab = this.activeTabId() !== id;
      if (returningFromOtherTab) {
        this.ensureTabOpen(id);
        this.activeTabId.set(id);
        this.persistActiveTab(id);
        this.restoreTranscriptScroll(id);
        if (
          !this.isVsCode &&
          (this.sessionStreamClosed || this.activeStreamSessionId !== id)
        ) {
          void this.subscribeToSession(id);
        }
        void this.refreshActiveSessionQuietly(id);
      }
      return;
    }
    const seq = ++this.selectSessionSeq;
    this.cancelEditUserMessage();
    this.errorMessage.set(null);
    this.disconnectSessionStream();
    this.streaming.set(false);
    this.activity.set(null);
    this.loadingSession.set(true);
    this.ensureTabOpen(id);
    this.activeTabId.set(id);
    this.persistActiveTab(id);

    try {
      const detail = await this.api.getSession(id, {
        limit: MESSAGE_PAGE_SIZE,
      });
      if (seq !== this.selectSessionSeq || this.activeTabId() !== id) {
        return;
      }
      this.activeSession.set(detail);
      this.applyQueueState({
        sessionId: detail.id,
        queue: detail.queue ?? [],
        ...(detail.queuePaused ? { paused: detail.queuePaused } : {}),
      });
      const isStreaming = Boolean(detail.streaming);
      this.streaming.set(isStreaming);
      this.setSessionStreaming(id, isStreaming);
      this.activity.set(isStreaming ? (detail.activity ?? null) : null);
      if (isStreaming) {
        this.startSessionRunClock(id, detail.messages);
      } else {
        this.stopSessionRunClock(id);
      }
      this.selectedCwd.set(detail.cwd);
      this.syncSelectedModel(detail);
      this.selectedEngineId.set(detail.engineId);
      if (
        !detail.models?.length ||
        (!detail.commands?.length &&
          this.engineCatalogForId() !== detail.engineId)
      ) {
        void this.loadEngineModels(detail.engineId);
      }
      void this.subscribeToSession(id);
      this.loadingSession.set(false);
      this.restoreTranscriptScroll(id);
    } catch (error) {
      if (seq !== this.selectSessionSeq || this.activeTabId() !== id) {
        return;
      }
      this.loadingSession.set(false);
      this.errorMessage.set(
        error instanceof Error ? error.message : 'Failed to load session',
      );
    }
  }

  protected onCloseTab(id: string): void {
    const tabs = this.openTabIds();
    const idx = tabs.indexOf(id);
    if (idx < 0) {
      return;
    }
    const nextTabs = tabs.filter((tabId) => tabId !== id);
    this.setOpenTabIds(nextTabs);
    if (isFileTabId(id)) {
      this.workspaceTabs.closeTab(id);
    } else if (id.startsWith(DRAFT_TAB_PREFIX)) {
      this.workspaceTabs.closeSessionChips(id);
      this.codePins.clearSession(id);
      this.composerState.deleteSession(id);
      const nextDrafts = { ...this.draftTabs() };
      delete nextDrafts[id];
      this.setDraftTabs(nextDrafts);
    } else {
      this.workspaceTabs.closeSessionChips(id);
      this.codePins.clearSession(id);
      this.sessionScrollPositions.delete(id);
    }

    if (this.activeTabId() === id) {
      const fallbackId = nextTabs[Math.min(idx, nextTabs.length - 1)];
      if (fallbackId) {
        this.onSelectTab(fallbackId);
      } else {
        this.clearActiveView();
      }
    }
  }

  protected onCloseOtherTabs(id: string): void {
    const tabs = this.openTabIds();
    if (!tabs.includes(id)) return;
    for (const tabId of tabs) {
      if (tabId !== id && tabId.startsWith(DRAFT_TAB_PREFIX)) {
        this.composerState.deleteSession(tabId);
      }
    }
    this.setOpenTabIds([id]);
    const nextDrafts: Record<string, DraftTabMeta> = {};
    if (id.startsWith(DRAFT_TAB_PREFIX) && this.draftTabs()[id]) {
      nextDrafts[id] = this.draftTabs()[id]!;
    }
    this.setDraftTabs(nextDrafts);
    if (this.activeTabId() !== id) {
      this.onSelectTab(id);
    }
  }

  protected onCloseTabsToRight(id: string): void {
    const tabs = this.openTabIds();
    const idx = tabs.indexOf(id);
    if (idx < 0 || idx === tabs.length - 1) return;
    const nextTabs = tabs.slice(0, idx + 1);
    const keepSet = new Set(nextTabs);
    for (const tabId of tabs) {
      if (!keepSet.has(tabId) && tabId.startsWith(DRAFT_TAB_PREFIX)) {
        this.composerState.deleteSession(tabId);
      }
    }
    this.setOpenTabIds(nextTabs);
    const nextDrafts: Record<string, DraftTabMeta> = {};
    for (const [k, v] of Object.entries(this.draftTabs())) {
      if (keepSet.has(k)) nextDrafts[k] = v;
    }
    this.setDraftTabs(nextDrafts);
    const activeId = this.activeTabId();
    if (activeId && !keepSet.has(activeId)) {
      this.onSelectTab(id);
    }
  }

  protected onCloseAllTabs(): void {
    for (const id of this.openTabIds()) {
      if (isFileTabId(id)) {
        this.workspaceTabs.closeTab(id);
      } else {
        this.workspaceTabs.closeSessionChips(id);
        this.codePins.clearSession(id);
        if (id.startsWith(DRAFT_TAB_PREFIX)) {
          this.composerState.deleteSession(id);
        }
      }
    }
    this.setOpenTabIds([]);
    this.setDraftTabs({});
    this.clearActiveView();
  }

  protected onReorderTabs(event: TabReorderEvent): void {
    const tabs = [...this.openTabIds()];
    if (
      event.fromIndex < 0 ||
      event.fromIndex >= tabs.length ||
      event.toIndex < 0 ||
      event.toIndex >= tabs.length ||
      event.fromIndex === event.toIndex
    ) {
      return;
    }
    const [moved] = tabs.splice(event.fromIndex, 1);
    if (!moved) return;
    tabs.splice(event.toIndex, 0, moved);
    this.setOpenTabIds(tabs);
  }

  protected async onDeleteSession(id: string): Promise<void> {
    if (this.deletingSessionIds().has(id)) {
      return;
    }
    const removedIds = this.collectSessionTreeIds(id);
    this.deletingSessionIds.update((prev) => {
      const next = new Set(prev);
      for (const targetId of removedIds) {
        next.add(targetId);
      }
      return next;
    });
    try {
      await this.api.deleteSession(id);
      this.sessions.update((list) =>
        list.filter((item) => !removedIds.has(item.id)),
      );
      for (const removedId of removedIds) {
        this.composerState.deleteSession(removedId);
        this.sessionScrollPositions.delete(removedId);
      }
      const nextTabs = this.openTabIds().filter(
        (tabId) => !removedIds.has(tabId),
      );
      this.setOpenTabIds(nextTabs);
      const activeId = this.activeSession()?.id;
      if (activeId && removedIds.has(activeId)) {
        const fallbackId = nextTabs[0];
        if (fallbackId) {
          void this.onSelectSession(fallbackId);
        } else {
          this.onNewSession();
        }
      }
    } catch (error) {
      this.errorMessage.set(
        extractApiErrorMessage(error, 'Failed to delete session'),
      );
    } finally {
      this.deletingSessionIds.update((prev) => {
        const next = new Set(prev);
        for (const targetId of removedIds) {
          next.delete(targetId);
        }
        return next;
      });
    }
  }

  private collectSessionTreeIds(rootId: string): Set<string> {
    const childrenByParent = new Map<string, string[]>();
    for (const item of this.sessions()) {
      if (!item.parentId) continue;
      const bucket = childrenByParent.get(item.parentId);
      if (bucket) bucket.push(item.id);
      else childrenByParent.set(item.parentId, [item.id]);
    }
    const visited = new Set<string>([rootId]);
    const queue: string[] = [rootId];
    for (let i = 0; i < queue.length; i += 1) {
      const currentId = queue[i]!;
      for (const childId of childrenByParent.get(currentId) ?? []) {
        if (!visited.has(childId)) {
          visited.add(childId);
          queue.push(childId);
        }
      }
    }
    return visited;
  }

  protected async onDeleteProject(cwd: string): Promise<void> {
    if (this.deletingProjectCwds().has(cwd)) {
      return;
    }
    this.deletingProjectCwds.update((prev) => {
      const next = new Set(prev);
      next.add(cwd);
      return next;
    });
    try {
      const { deletedIds } = await this.api.deleteProject(cwd);
      const removed = new Set(deletedIds);
      this.sessions.update((list) =>
        list.filter((item) => !removed.has(item.id) && item.cwd !== cwd),
      );
      for (const removedId of removed) {
        this.composerState.deleteSession(removedId);
        this.sessionScrollPositions.delete(removedId);
      }
      const nextTabs = this.openTabIds().filter((tabId) => !removed.has(tabId));
      this.setOpenTabIds(nextTabs);
      const activeId = this.activeSession()?.id;
      if (activeId && removed.has(activeId)) {
        const fallbackId = nextTabs[0];
        if (fallbackId) {
          this.onSelectTab(fallbackId);
        } else {
          this.clearActiveView();
        }
      }
    } catch (error) {
      this.errorMessage.set(
        extractApiErrorMessage(error, 'Failed to delete project'),
      );
    } finally {
      this.deletingProjectCwds.update((prev) => {
        const next = new Set(prev);
        next.delete(cwd);
        return next;
      });
    }
  }

  protected async onSubmitPrompt(rawPayload: ComposerSubmitEvent): Promise<void> {
    const scopeId = this.contextSessionId();
    const pinContext = this.codePins.formatForPrompt(scopeId);
    const payload: ComposerSubmitEvent = pinContext
      ? {
          ...rawPayload,
          text: rawPayload.text.trim()
            ? `${pinContext}\n\n${rawPayload.text}`
            : pinContext,
        }
      : rawPayload;
    if (pinContext) {
      this.codePins.clearSession(scopeId);
    }
    this.errorMessage.set(null);
    const chosenModel = this.selectedModel();
    const chosenMode = this.selectedMode();
    const chosenThinking = this.selectedThinking();
    const nowIso = new Date().toISOString();
    const optimisticText = formatOptimisticPromptText(payload);
    const imageAttachments = payload.attachments.filter(
      (a) => a.mimeType.startsWith('image/') && Boolean(a.dataUrl),
    );
    const optimisticUserMessage: SessionMessage = {
      id: `${OPTIMISTIC_USER_PREFIX}${Date.now()}`,
      role: 'user',
      text: optimisticText,
      ...(imageAttachments.length > 0 ? { attachments: imageAttachments } : {}),
      createdAt: nowIso,
    };

    let current = this.activeSession();
    const creatingNew = !current;
    const activeDraftId = this.activeTabId();
    const pendingId = activeDraftId ?? `${PENDING_SESSION_PREFIX}${Date.now()}`;
    let createdSessionId: string | null = null;

    try {
      if (!current) {
        const engineId = this.selectedEngineId();
        if (!engineId) {
          return;
        }
        const optimisticTitle = (
          payload.text.trim() ||
          payload.attachments[0]?.name ||
          'New session'
        ).slice(0, 64);

        // Show the user's message and live status immediately instead of leaving
        // the welcome screen blank while the backend starts the engine session.
        this.activeSession.set({
          id: pendingId,
          engineId,
          cwd: this.selectedCwd() ?? '',
          title: optimisticTitle,
          createdAt: nowIso,
          updatedAt: nowIso,
          messageCount: 1,
          streaming: true,
          messages: [optimisticUserMessage],
          totalMessages: 1,
          hasMoreMessages: false,
          firstMessageIndex: 0,
          turns: [
            {
              id: optimisticUserMessage.id,
              text: formatTurnPreview(optimisticText, payload.attachments),
              messageIndex: 0,
            },
          ],
        });
        this.streaming.set(true);
        this.activity.set({
          sessionId: pendingId,
          status: 'thinking',
          detail: 'Starting session...',
        });
        this.scrollTranscriptToBottom(true);

        current = await this.api.createSession({
          engineId,
          ...(this.selectedCwd() ? { cwd: this.selectedCwd() } : {}),
        });
        createdSessionId = current.id;
        this.pendingPromptStarts.add(current.id);

        const stillOnPending = this.activeSession()?.id === pendingId;
        if (activeDraftId?.startsWith(DRAFT_TAB_PREFIX)) {
          this.promoteDraftTab(activeDraftId, current.id);
        } else {
          this.ensureTabOpen(current.id);
        }
        this.composerState.patchControls(current.id, {
          engineId: current.engineId,
          ...(chosenModel && chosenModel !== 'default'
            ? { modelId: chosenModel }
            : {}),
          ...(chosenMode ? { modeId: chosenMode } : {}),
          ...(chosenThinking ? { thinkingLevel: chosenThinking } : {}),
        });

        const initialTitle =
          !current.titlePinned &&
          (current.title === 'Untitled session' ||
            current.title === 'New Session')
            ? optimisticTitle
            : current.title;

        const hydratedSession: SessionDetail = {
          ...current,
          title: initialTitle,
          streaming: true,
          messages: [optimisticUserMessage],
          totalMessages: 1,
          hasMoreMessages: false,
          firstMessageIndex: 0,
          turns: [
            {
              id: optimisticUserMessage.id,
              text: formatTurnPreview(optimisticText, payload.attachments),
              messageIndex: 0,
            },
          ],
        };

        this.sessions.update((list) => [
          { ...current!, title: initialTitle, streaming: true },
          ...list.filter((s) => s.id !== current!.id),
        ]);

        if (stillOnPending) {
          this.activeSession.set(hydratedSession);
          this.activeTabId.set(current.id);
          this.persistActiveTab(current.id);
          this.startSessionRunClock(current.id, hydratedSession.messages);
          this.syncControlsForScope(current.id, current.engineId, current);
          this.activity.set({
            sessionId: current.id,
            status: 'thinking',
            detail: 'Sending prompt...',
          });
          await this.subscribeToSession(current.id);
        }
      } else {
        this.upsertMessage(optimisticUserMessage);
        this.streaming.set(true);
        this.setSessionStreaming(current.id, true);
        this.startSessionRunClock(
          current.id,
          this.activeSession()?.messages ?? [],
        );
        this.activity.set({
          sessionId: current.id,
          status: 'thinking',
          detail: 'Sending prompt...',
        });
        this.scrollTranscriptToBottom(true);
      }

      this.pendingPromptStarts.add(current.id);
      try {
        await this.api.sendPrompt(current.id, {
          text: payload.text,
          ...(payload.attachments.length > 0
            ? { attachments: payload.attachments }
            : {}),
          model: this.selectedModel(),
          ...(this.modes().length > 0 && this.selectedMode()
            ? { mode: this.selectedMode() }
            : {}),
          ...(this.thinkingLevels().length > 0 && this.selectedThinking()
            ? { thinkingLevel: this.selectedThinking() }
            : {}),
        });
      } finally {
        this.pendingPromptStarts.delete(current.id);
      }
    } catch (error) {
      if (createdSessionId) {
        this.pendingPromptStarts.delete(createdSessionId);
      }
      if (creatingNew && !createdSessionId && this.activeSession()?.id === pendingId) {
        this.activeSession.set(null);
      } else {
        this.removeOptimisticMessage(optimisticUserMessage.id);
        const failedId = createdSessionId ?? current?.id;
        if (failedId) {
          this.setSessionStreaming(failedId, false);
        }
      }
      this.streaming.set(false);
      this.activity.set(null);
      this.errorMessage.set(
        extractApiErrorMessage(error, 'Failed to send prompt'),
      );
    }
  }

  protected async onResolveInteraction(
    event: InteractionSubmitEvent,
  ): Promise<void> {
    const sessionId = this.activeSession()?.id;
    if (!sessionId) {
      return;
    }
    this.resolvingInteractionId.set(event.interactionId);
    try {
      await this.api.resolveInteraction(
        sessionId,
        event.interactionId,
        event.resolution,
      );
      this.activeSession.update((current) => {
        if (!current || current.id !== sessionId) return current;
        const existing = current.pendingInteractions;
        if (!existing?.length) return current;
        return {
          ...current,
          pendingInteractions: existing.filter(
            (item) => item.id !== event.interactionId,
          ),
        };
      });
    } catch (error) {
      this.errorMessage.set(
        extractApiErrorMessage(error, 'Failed to submit response'),
      );
    } finally {
      if (this.resolvingInteractionId() === event.interactionId) {
        this.resolvingInteractionId.set(null);
      }
    }
  }

  protected async onAbortTurn(): Promise<void> {
    const current = this.activeSession();
    if (!current) {
      return;
    }
    if (
      current.id.startsWith(DRAFT_TAB_PREFIX) ||
      current.id.startsWith(PENDING_SESSION_PREFIX)
    ) {
      this.streaming.set(false);
      this.activity.set(null);
      return;
    }
    try {
      await this.api.abortSession(current.id);
    } catch (error) {
      this.errorMessage.set(
        error instanceof Error ? error.message : 'Failed to abort session',
      );
    } finally {
      this.streaming.set(false);
      this.activity.set(null);
      this.setSessionStreaming(current.id, false);
      this.stopSessionRunClock(current.id);
    }
  }

  protected async onModelChange(modelId: string): Promise<void> {
    const current = this.activeSession();
    const targetScopeId = current?.id ?? this.contextSessionId();
    this.selectedModel.set(modelId);
    if (modelId !== 'default') {
      this.composerState.patchControls(targetScopeId, { modelId });
    }
    if (!current || modelId === 'default') {
      return;
    }

    try {
      const updated = await this.api.setSessionModel(current.id, { modelId });
      this.mergeSessionControls(current.id, updated);
    } catch (error) {
      this.errorMessage.set(
        error instanceof Error ? error.message : 'Failed to change model',
      );
    }
  }

  protected async onModeChange(modeId: string): Promise<void> {
    const current = this.activeSession();
    const targetScopeId = current?.id ?? this.contextSessionId();
    this.selectedMode.set(modeId);
    this.composerState.patchControls(targetScopeId, { modeId });
    if (!current) {
      return;
    }

    try {
      const updated = await this.api.setSessionMode(current.id, { modeId });
      this.mergeSessionControls(current.id, updated);
    } catch (error) {
      this.errorMessage.set(
        error instanceof Error ? error.message : 'Failed to change mode',
      );
    }
  }

  protected async onThinkingChange(level: string): Promise<void> {
    const current = this.activeSession();
    const targetScopeId = current?.id ?? this.contextSessionId();
    this.selectedThinking.set(level);
    this.composerState.patchControls(targetScopeId, { thinkingLevel: level });
    if (!current) {
      return;
    }

    try {
      const updated = await this.api.setSessionThinking(current.id, { level });
      this.mergeSessionControls(current.id, updated);
    } catch (error) {
      this.errorMessage.set(
        error instanceof Error
          ? error.message
          : 'Failed to change thinking level',
      );
    }
  }

  private mergeSessionControls(id: string, updated: SessionDetail): void {
    this.activeSession.update((session) =>
      session && session.id === id
        ? {
            ...session,
            currentModelId: updated.currentModelId ?? session.currentModelId,
            currentModeId: updated.currentModeId ?? session.currentModeId,
            currentThinkingLevel:
              updated.currentThinkingLevel ?? session.currentThinkingLevel,
            ...(updated.models?.length ? { models: updated.models } : {}),
            ...(updated.modes?.length ? { modes: updated.modes } : {}),
            ...(updated.thinkingLevels?.length
              ? { thinkingLevels: updated.thinkingLevels }
              : {}),
          }
        : session,
    );
  }

  protected openImagePreview(image: { src: string; name: string }): void {
    this.previewingImage.set(image);
  }

  protected closeImagePreview(): void {
    this.previewingImage.set(null);
  }

  protected openPinPreview(pin: ParsedPinChip): void {
    this.previewingPin.set(pin);
  }

  protected closePinPreview(): void {
    this.previewingPin.set(null);
  }

  protected formatPinChipName(pin: ParsedPinChip): string {
    const base = fileBaseName(pin.path);
    return pin.kind === 'dir' ? `${base}/` : base;
  }

  protected pinChipIconKind(pin: ParsedPinChip): FileIconKind {
    return fileIconKind(pin.path, pin.kind === 'dir');
  }

  protected openPreviewedPinFile(pin: ParsedPinChip): void {
    const cwd = this.activeWorkspaceCwd();
    if (!cwd) return;
    const rel =
      relativePathWithinWorkspace(pin.path, cwd) ??
      (!pin.path.startsWith('/') && !/^[a-zA-Z]:/.test(pin.path)
        ? pin.path
        : undefined);
    if (!rel) return;
    const range = parseLineRangeFragment(pin.range);
    this.closePinPreview();
    this.openWorkspaceFile(
      cwd,
      rel,
      range?.startLine,
      undefined,
      range?.endLine,
    );
  }

  protected onCompactRequest(instructions?: string): void {
    const active = this.activeSession();
    if (!active) {
      this.errorMessage.set(
        'Start a conversation first — a draft has no context to compact.',
      );
      return;
    }
    const acpSupported =
      active.engineId !== 'pi' &&
      (active.engineId === 'opencode' ||
        this.composerCommands().some((cmd) => cmd.name === 'compact'));
    const nativeSupported =
      this.activeEngineCapabilities()?.nativeCompact === true;
    const method: 'acp' | 'native' | 'relay' = acpSupported
      ? 'acp'
      : nativeSupported
        ? 'native'
        : 'relay';
    const methodLabel =
      method === 'acp'
        ? 'In-place via ACP (auto-falls back to native CLI or fresh relay)'
        : method === 'native'
          ? 'In-place via native CLI without ACP (auto-falls back to fresh relay)'
          : 'Fresh session relay (summarizes into a clean context on the same engine)';
    this.compactConfirm.set({
      instructions,
      engineName: this.activeEngineLabel() || active.engineId,
      method,
      methodLabel,
    });
  }

  protected cancelCompactConfirm(): void {
    this.compactConfirm.set(null);
  }

  protected async confirmCompact(): Promise<void> {
    const pending = this.compactConfirm();
    this.compactConfirm.set(null);
    if (!pending) return;
    const active = this.activeSession();
    if (!active) return;
    if (this.streaming()) {
      try {
        const state = await this.api.enqueuePrompt(active.id, {
          text: 'Compact context',
          compaction: pending.instructions
            ? { instructions: pending.instructions }
            : {},
        });
        this.applyQueueState(state);
      } catch (error) {
        this.errorMessage.set(
          extractApiErrorMessage(error, 'Failed to queue compaction'),
        );
      }
      return;
    }
    this.errorMessage.set(null);
    this.streaming.set(true);
    this.setSessionStreaming(active.id, true);
    this.startSessionRunClock(active.id, active.messages);
    this.activity.set({
      sessionId: active.id,
      status: 'thinking',
      detail: 'Compacting context',
    });
    this.pendingPromptStarts.add(active.id);
    try {
      await this.api.compactSession(active.id, pending.instructions);
    } catch (error) {
      this.streaming.set(false);
      this.activity.set(null);
      this.setSessionStreaming(active.id, false);
      this.stopSessionRunClock(active.id);
      this.errorMessage.set(
        extractApiErrorMessage(error, 'Failed to compact session'),
      );
    } finally {
      this.pendingPromptStarts.delete(active.id);
    }
  }

  private applyQueueState(state: SessionQueueState): void {
    this.queuesBySession.update((current) => {
      const next = new Map(current);
      if (state.queue.length === 0 && !state.paused) {
        next.delete(state.sessionId);
      } else {
        next.set(state.sessionId, state);
      }
      return next;
    });
    this.activeSession.update((cur) =>
      cur && cur.id === state.sessionId
        ? {
            ...cur,
            queue: state.queue,
            queuePaused: state.paused,
          }
        : cur,
    );
  }

  protected async onQueuePrompt(rawPayload: ComposerSubmitEvent): Promise<void> {
    const scopeId = this.contextSessionId();
    const pinContext = this.codePins.formatForPrompt(scopeId);
    const payload: ComposerSubmitEvent = pinContext
      ? {
          ...rawPayload,
          text: rawPayload.text.trim()
            ? `${pinContext}\n\n${rawPayload.text}`
            : pinContext,
        }
      : rawPayload;
    if (pinContext) {
      this.codePins.clearSession(scopeId);
    }
    const active = this.activeSession();
    if (
      !active ||
      active.id.startsWith(DRAFT_TAB_PREFIX) ||
      active.id.startsWith(PENDING_SESSION_PREFIX)
    ) {
      return;
    }
    this.errorMessage.set(null);
    const chosenModel = this.selectedModel();
    const chosenMode = this.selectedMode();
    const chosenThinking = this.selectedThinking();
    try {
      const state = await this.api.enqueuePrompt(active.id, {
        text: payload.text,
        ...(payload.attachments.length > 0
          ? { attachments: payload.attachments }
          : {}),
        ...(chosenModel && chosenModel !== 'default'
          ? { model: chosenModel }
          : {}),
        ...(this.modes().length > 0 && chosenMode ? { mode: chosenMode } : {}),
        ...(this.thinkingLevels().length > 0 && chosenThinking
          ? { thinkingLevel: chosenThinking }
          : {}),
      });
      this.applyQueueState(state);
    } catch (error) {
      this.errorMessage.set(
        extractApiErrorMessage(error, 'Failed to queue prompt'),
      );
    }
  }

  protected async onRemoveQueued(itemId: string): Promise<void> {
    const active = this.activeSession();
    if (!active) return;
    const previous = this.activeQueueState();
    if (previous) {
      const remaining = previous.queue.filter((item) => item.id !== itemId);
      this.applyQueueState({
        sessionId: active.id,
        queue: remaining,
        ...(remaining.length > 0 && previous.paused
          ? { paused: previous.paused }
          : {}),
      });
    }
    try {
      const state = await this.api.removeQueuedPrompt(active.id, itemId);
      this.applyQueueState(state);
    } catch (error) {
      if (previous) {
        this.applyQueueState(previous);
      }
      this.errorMessage.set(
        extractApiErrorMessage(error, 'Failed to remove queued item'),
      );
    }
  }

  protected async onReorderQueue(event: {
    itemId: string;
    targetId: string;
  }): Promise<void> {
    const active = this.activeSession();
    if (!active) return;
    try {
      const state = await this.api.reorderQueue(active.id, event);
      this.applyQueueState(state);
    } catch (error) {
      this.errorMessage.set(
        extractApiErrorMessage(error, 'Failed to reorder queue'),
      );
    }
  }

  protected async onSendQueuedNow(itemId: string): Promise<void> {
    const active = this.activeSession();
    if (!active) return;
    this.errorMessage.set(null);
    try {
      const state = await this.api.sendQueuedNow(active.id, itemId);
      this.applyQueueState(state);
    } catch (error) {
      this.errorMessage.set(
        extractApiErrorMessage(error, 'Failed to send queued item'),
      );
    }
  }

  protected async onContinueQueue(): Promise<void> {
    const active = this.activeSession();
    if (!active) return;
    this.errorMessage.set(null);
    try {
      const state = await this.api.continueQueue(active.id);
      this.applyQueueState(state);
    } catch (error) {
      this.errorMessage.set(
        extractApiErrorMessage(error, 'Failed to continue queue'),
      );
    }
  }

  protected async onContinueInterruptedAnswer(): Promise<void> {
    const active = this.activeSession();
    if (!active) return;
    this.errorMessage.set(null);
    try {
      const state = await this.api.continueInterruptedAnswer(active.id);
      this.applyQueueState(state);
    } catch (error) {
      this.errorMessage.set(
        extractApiErrorMessage(error, 'Failed to continue answer'),
      );
    }
  }

  protected onRequestQuota(refresh: boolean): void {
    void this.loadEngineQuota(refresh);
  }

  private async loadEngineQuota(refresh: boolean): Promise<void> {
    const engineId = this.activeSession()?.engineId ?? this.selectedEngineId();
    if (!engineId || this.activeEngineCapabilities()?.quota !== true) {
      return;
    }
    if (this.quotaLoading()) {
      return;
    }
    if (!refresh) {
      const existing = this.engineQuotaById().get(engineId);
      if (existing) {
        const ageMs = Date.now() - Date.parse(existing.fetchedAt);
        if (Number.isFinite(ageMs) && ageMs < 60_000) {
          return;
        }
      }
    }
    this.quotaLoading.set(true);
    this.quotaError.set(null);
    try {
      const quota = await this.api.getEngineQuota(engineId, refresh);
      if (quota) {
        this.engineQuotaById.update((prev) => {
          const next = new Map(prev);
          next.set(engineId, quota);
          return next;
        });
      }
    } catch (error) {
      this.quotaError.set(
        extractApiErrorMessage(error, 'Failed to load quota'),
      );
    } finally {
      this.quotaLoading.set(false);
    }
  }

  protected openTuiAction(action: EngineTuiAction): void {
    const engineId = this.activeSession()?.engineId ?? this.selectedEngineId();
    if (!engineId) {
      return;
    }
    const cwd = this.activeSession()?.cwd ?? this.selectedCwd();
    if (this.vscode.isVsCode) {
      void this.api.openVsCodeTerminal(engineId, action.id, cwd).catch((err) => {
        this.errorMessage.set(
          extractApiErrorMessage(err, 'Failed to open terminal'),
        );
      });
      return;
    }
    this.activeTuiModal.set({
      engineId,
      actionId: action.id,
      title: action.label,
      cwd,
    });
  }

  protected closeTuiModal(): void {
    this.activeTuiModal.set(null);
  }

  protected openComposerPinNote(req: PinNoteEditRequest): void {
    this.editingComposerPin.set(req);
  }

  protected saveComposerPinNote(note: string): void {
    const req = this.editingComposerPin();
    this.editingComposerPin.set(null);
    if (!req) return;
    this.codePins.updateNote(req.pin.id, note);
  }

  protected closeComposerPinNote(): void {
    this.editingComposerPin.set(null);
  }

  protected removeComposerPin(pinId: string): void {
    if (this.editingComposerPin()?.pin.id === pinId) {
      this.editingComposerPin.set(null);
    }
    this.codePins.removePin(pinId);
  }

  private async loadEngineTuiActions(engineId: string): Promise<void> {
    try {
      const actions = await this.api.getEngineTuiActions(engineId);
      this.tuiActionsByEngine.update((prev) => {
        const next = new Map(prev);
        next.set(engineId, actions);
        return next;
      });
    } catch {
      // Non-fatal: simply omit TUI actions if lookup fails
    }
  }

  protected openCommandPalette(initialQuery = ''): void {
    this.paletteInitialQuery.set(initialQuery);
    this.paletteOpen.set(true);
  }

  protected closeCommandPalette(): void {
    this.paletteOpen.set(false);
    this.paletteInitialQuery.set('');
  }

  protected onSelectPaletteItem(item: PaletteItem): void {
    // Close first so commands that open another modal never stack behind it.
    this.closeCommandPalette();
    item.run();
  }

  protected openFindInFiles(): void {
    if (!this.showWebChrome() || !this.activeWorkspaceCwd()) return;
    const selected = globalThis.getSelection?.()?.toString().trim() ?? '';
    const seedQuery =
      selected.length > 0 && selected.length <= 120 && !selected.includes('\n')
        ? selected
        : '';
    const activeTab = this.activeFileTab();
    this.findInFilesInitialQuery.set(seedQuery);
    this.findInFilesInitialDir.set(
      activeTab ? fileDirName(activeTab.path) : '',
    );
    this.findInFilesOpen.set(true);
  }

  protected closeFindInFiles(): void {
    this.findInFilesOpen.set(false);
    this.findInFilesInitialQuery.set('');
  }

  protected onOpenSearchMatch(event: OpenSearchMatchEvent): void {
    const cwd = this.activeWorkspaceCwd();
    if (!cwd) return;
    this.openWorkspaceFile(cwd, event.path, event.line);
    if (!event.keepOpen) {
      this.closeFindInFiles();
    }
  }

  protected openKeysModal(): void {
    this.keysModalOpen.set(true);
  }

  protected closeKeysModal(): void {
    this.keysModalOpen.set(false);
  }

  protected dismissLiveSelection(): void {
    const current = this.liveSelection();
    if (current) {
      this.dismissedSelectionKey = selectionKeyOf(current);
    }
    this.liveSelection.set(null);
  }

  protected openProjectPicker(): void {
    if (this.isVsCode && this.vscode.context.workspaceCwd) {
      this.onNewSession(this.vscode.context.workspaceCwd);
      return;
    }
    this.projectPickerOpen.set(true);
  }

  protected closeProjectPicker(): void {
    this.projectPickerOpen.set(false);
  }

  protected onChooseProjectDirectory(cwd: string): void {
    this.projectPickerOpen.set(false);
    this.onNewSession(cwd);
  }

  protected onSidebarNewSession(cwd?: string): void {
    if (cwd) {
      this.onNewSession(cwd);
      return;
    }
    this.openProjectPicker();
  }

  protected toggleCompaction(id: string): void {
    this.expandedCompactionId.update((cur) => (cur === id ? null : id));
  }

  protected parseUserMessageView(message: SessionMessage): ParsedUserMessage {
    return parseUserMessage(message);
  }

  protected toggleFileChip(chip: ParsedFileChip): void {
    if (!chip.textContent) return;
    this.expandedFileChipId.update((cur) => (cur === chip.id ? null : chip.id));
  }

  protected formatCompactTokens(tokens: number): string {
    if (tokens >= 1000) {
      return `${(tokens / 1000).toFixed(1).replace(/\.0$/, '')}k`;
    }
    return String(Math.round(tokens));
  }

  protected renderMessageHtml(text: string): SafeHtml {
    if (!text) return '';
    const cached = this.safeHtmlCache.get(text);
    if (cached !== undefined) {
      return cached;
    }
    const safe = this.sanitizer.bypassSecurityTrustHtml(renderMarkdown(text));
    if (this.safeHtmlCache.size >= 400) {
      const oldest = this.safeHtmlCache.keys().next().value;
      if (oldest !== undefined) {
        this.safeHtmlCache.delete(oldest);
      }
    }
    this.safeHtmlCache.set(text, safe);
    return safe;
  }

  protected onTranscriptClick(event: MouseEvent): void {
    const target = event.target as HTMLElement | null;
    if (this.tryOpenTranscriptFileChip(target, event)) {
      return;
    }

    const copyBtn = target?.closest('.md-copy-btn') as HTMLElement | null;
    if (!copyBtn) {
      return;
    }
    const block = copyBtn.closest('.md-code-block');
    const codeText = block?.querySelector('code')?.textContent ?? '';
    if (!codeText) {
      return;
    }
    void navigator.clipboard?.writeText(codeText).then(() => {
      copyBtn.textContent = 'Copied';
      setTimeout(() => {
        copyBtn.textContent = 'Copy';
      }, 1500);
    });
  }

  protected onTranscriptKeydown(event: KeyboardEvent): void {
    if (event.key !== 'Enter' && event.key !== ' ') {
      return;
    }
    const target = event.target as HTMLElement | null;
    this.tryOpenTranscriptFileChip(target, event);
  }

  private tryOpenTranscriptFileChip(
    target: HTMLElement | null,
    event: Event,
  ): boolean {
    const fileChip = target?.closest('.md-file-chip') as HTMLElement | null;
    if (!fileChip || !this.showWebChrome()) {
      return false;
    }
    let rawPath = fileChip.getAttribute('data-file-path') ?? '';
    let rawLine = fileChip.getAttribute('data-file-line') ?? undefined;
    if (!rawPath) {
      // Fallback: parse `title` (`/abs/path.ts:10-25`) if data-* was stripped.
      const title = fileChip.getAttribute('title') ?? '';
      const titleMatch = /^(.*?)(?::(L?\d+(?:-L?\d+)?))?$/i.exec(title.trim());
      if (titleMatch?.[1]) {
        rawPath = titleMatch[1];
        rawLine ??= titleMatch[2];
      }
    }
    const cwd = this.activeWorkspaceCwd();
    if (!rawPath || !cwd) {
      return false;
    }
    const rel =
      relativePathWithinWorkspace(rawPath, cwd) ??
      (!rawPath.startsWith('/') && !/^[a-zA-Z]:/.test(rawPath)
        ? rawPath
        : undefined);
    if (!rel) {
      return false;
    }
    event.preventDefault();
    const range = parseLineRangeFragment(rawLine);
    this.openWorkspaceFile(
      cwd,
      rel,
      range?.startLine,
      undefined,
      range?.endLine,
    );
    return true;
  }

  protected onTranscriptScroll(): void {
    if (this.scrollRafId !== null) {
      return;
    }
    this.scrollRafId = requestAnimationFrame(() => {
      this.scrollRafId = null;
      const container = this.transcriptRef()?.nativeElement;
      if (!container) return;

      // Lazy-load older messages when scrolled near the top
      if (
        container.scrollTop <= 120 &&
        this.activeSession()?.hasMoreMessages &&
        !this.loadingOlderMessages()
      ) {
        void this.loadOlderMessages();
      }

      const distanceFromBottom =
        container.scrollHeight - container.scrollTop - container.clientHeight;
      this.userScrolledAway = distanceFromBottom > 80;

      const turnEls = container.querySelectorAll<HTMLElement>(
        '[data-user-turn-id]',
      );
      if (turnEls.length === 0) return;

      const atBottom =
        container.scrollHeight - container.scrollTop - container.clientHeight <=
        24;
      let currentId: string | null;
      if (atBottom) {
        currentId =
          turnEls[turnEls.length - 1]?.getAttribute('data-user-turn-id') ??
          null;
      } else {
        const topEdge = container.getBoundingClientRect().top + 80;
        currentId = turnEls[0]?.getAttribute('data-user-turn-id') ?? null;
        for (const el of turnEls) {
          if (el.getBoundingClientRect().top <= topEdge) {
            currentId = el.getAttribute('data-user-turn-id');
          } else {
            break;
          }
        }
      }
      if (this.activeTurnId() !== currentId) {
        this.activeTurnId.set(currentId);
      }
      this.saveTranscriptScroll();
    });
  }

  protected async loadOlderMessages(limit = MESSAGE_PAGE_SIZE): Promise<void> {
    const session = this.activeSession();
    if (
      !session ||
      !session.hasMoreMessages ||
      this.loadingOlderMessages()
    ) {
      return;
    }
    const before = session.firstMessageIndex ?? 0;
    if (before <= 0) {
      return;
    }

    this.loadingOlderMessages.set(true);
    const container = this.transcriptRef()?.nativeElement;
    const prevScrollHeight = container?.scrollHeight ?? 0;
    const prevScrollTop = container?.scrollTop ?? 0;

    try {
      const page = await this.api.getSessionMessages(session.id, {
        limit,
        before,
        ...(session.messages[0]?.id
          ? { beforeId: session.messages[0].id }
          : {}),
      });
      if (this.activeSession()?.id !== session.id) {
        return;
      }
      this.activeSession.update((current) => {
        if (!current || current.id !== session.id) {
          return current;
        }
        return {
          ...current,
          messages: [...page.messages, ...current.messages],
          totalMessages: page.totalMessages,
          hasMoreMessages: page.hasMoreMessages,
          firstMessageIndex: page.firstMessageIndex,
        };
      });

      requestAnimationFrame(() => {
        const el = this.transcriptRef()?.nativeElement;
        if (el) {
          el.scrollTop = prevScrollTop + (el.scrollHeight - prevScrollHeight);
        }
      });
    } catch {
      // Ignore transient load-older errors
    } finally {
      this.loadingOlderMessages.set(false);
    }
  }

  protected async scrollToTurn(id: string): Promise<void> {
    const container = this.transcriptRef()?.nativeElement;
    if (!container) return;

    let target = container.querySelector<HTMLElement>(
      `[data-user-turn-id="${id}"]`,
    );

    // If the turn is earlier than the currently loaded window, load up to it first
    if (!target) {
      const session = this.activeSession();
      const turnMeta = session?.turns?.find((t) => t.id === id);
      const loadedFrom = session?.firstMessageIndex ?? 0;
      if (session && turnMeta && turnMeta.messageIndex < loadedFrom) {
        const needed = loadedFrom - turnMeta.messageIndex + 4;
        await this.loadOlderMessages(needed);
        await new Promise<void>((resolve) =>
          requestAnimationFrame(() => resolve()),
        );
        target =
          this.transcriptRef()?.nativeElement.querySelector<HTMLElement>(
            `[data-user-turn-id="${id}"]`,
          ) ?? null;
      }
    }

    if (target) {
      this.activeTurnId.set(id);
      target.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
  }

  protected jumpToLatest(): void {
    const container = this.transcriptRef()?.nativeElement;
    if (container) {
      container.scrollTo({ top: container.scrollHeight, behavior: 'smooth' });
    }
    const turns = this.userTurns();
    if (turns.length > 0) {
      this.activeTurnId.set(turns[turns.length - 1]!.id);
    }
  }

  protected isSegmentStreaming(
    isLastMessage: boolean,
    isLastSegment: boolean,
    segment: SessionMessageSegment,
  ): boolean {
    if (!this.streaming() || !isLastMessage || segment.kind !== 'steps') {
      return false;
    }
    return isLastSegment || segment.steps.some((s) => s.status === 'running');
  }

  protected formatMessageTime(iso: string): string {
    const date = new Date(iso);
    if (Number.isNaN(date.getTime())) return '';
    return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  }

  protected formatEngineName(engineId: string | undefined): string {
    if (!engineId) return '';
    const hit = this.engines().find((e) => e.id === engineId);
    if (hit?.name) return hit.name;
    return engineId.charAt(0).toUpperCase() + engineId.slice(1);
  }

  protected formatMessageEngineLabel(message: SessionMessage): string | null {
    const id = message.engineId ?? this.activeSession()?.engineId;
    return id ? this.formatEngineName(id) : null;
  }

  protected formatMessageModelLabel(message: SessionMessage): string | null {
    const activeEngineId = this.activeSession()?.engineId;
    const sameEngine = !message.engineId || message.engineId === activeEngineId;
    const rawId = message.model;
    if (rawId) {
      if (sameEngine) {
        const hit = this.models().find(
          (m) => m.id === rawId || m.id.endsWith(`/${rawId}`),
        );
        if (hit) return hit.label;
      }
      const slash = rawId.indexOf('/');
      return slash >= 0 ? rawId.slice(slash + 1) : rawId;
    }
    if (sameEngine) {
      const activeModel = this.selectedModel();
      if (activeModel && activeModel !== 'default') {
        const hit = this.models().find((m) => m.id === activeModel);
        if (hit) return hit.label;
      }
    }
    return null;
  }

  protected formatThinkingLabel(level: string | undefined): string | null {
    if (!level) return null;
    const hit = this.thinkingLevels().find((t) => t.id === level);
    if (hit) return hit.label;
    return level.charAt(0).toUpperCase() + level.slice(1);
  }

  protected formatHandoffTierShort(tier: SessionHandoffTier): string {
    switch (tier) {
      case 'existing-compaction':
        return 'Reused compaction';
      case 'handoff-prompt':
        return 'Compacted';
      case 'compaction-plus-digest':
        return 'Compaction + digest';
      case 'transcript-digest':
        return 'Offline digest';
      case 'full-transcript':
        return 'Full transcript';
      case 'none':
        return 'Fresh start';
    }
  }

  protected formatMessageMetaTooltip(message: SessionMessage): string {
    const parts: string[] = [];
    const engineName = this.formatMessageEngineLabel(message);
    if (engineName) {
      parts.push(engineName);
    }
    if (message.model) {
      parts.push(message.model);
    }
    if (message.thinkingLevel) {
      parts.push(`thinking: ${message.thinkingLevel}`);
    }
    const date = new Date(message.createdAt);
    if (!Number.isNaN(date.getTime())) {
      parts.push(date.toLocaleString());
    }
    return parts.join(' · ');
  }

  protected copyMessage(message: SessionMessage): void {
    if (!message.text) return;
    void navigator.clipboard?.writeText(message.text).then(() => {
      this.copiedMessageId.set(message.id);
      setTimeout(() => {
        if (this.copiedMessageId() === message.id) {
          this.copiedMessageId.set(null);
        }
      }, 1500);
    });
  }

  protected canEditUserMessage(): boolean {
    if (this.streaming() || this.messageActionBusyId() !== null) {
      return false;
    }
    return this.activeEngineCapabilities()?.messageEdit === true;
  }

  protected canForkUserMessage(): boolean {
    if (this.streaming() || this.messageActionBusyId() !== null) {
      return false;
    }
    return this.activeEngineCapabilities()?.messageFork === true;
  }

  protected startEditUserMessage(message: SessionMessage): void {
    if (!this.canEditUserMessage()) return;
    this.editingMessageId.set(message.id);
    this.editingMessageText.set(message.text);
    setTimeout(() => {
      const box = this.transcriptRef()?.nativeElement.querySelector<HTMLTextAreaElement>(
        '.user-edit-input',
      );
      if (box) {
        box.focus();
        const end = box.value.length;
        box.setSelectionRange(end, end);
      }
    }, 0);
  }

  protected cancelEditUserMessage(): void {
    this.editingMessageId.set(null);
    this.editingMessageText.set('');
  }

  protected onEditUserMessageInput(event: Event): void {
    this.editingMessageText.set((event.target as HTMLTextAreaElement).value);
  }

  protected onEditUserMessageKeydown(
    event: KeyboardEvent,
    message: SessionMessage,
  ): void {
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      void this.submitEditUserMessage(message);
      return;
    }
    if (event.key === 'Escape') {
      event.preventDefault();
      this.cancelEditUserMessage();
    }
  }

  protected async submitEditUserMessage(
    message: SessionMessage,
  ): Promise<void> {
    const session = this.activeSession();
    if (!session || this.messageActionBusyId() !== null) return;
    const text = this.editingMessageText().trim();
    if (!text && !(message.attachments?.length)) {
      return;
    }

    const editIndex = session.messages.findIndex((m) => m.id === message.id);
    const previousSession = session;
    const optimisticUserMessage: SessionMessage = {
      id: `${OPTIMISTIC_USER_PREFIX}${Date.now()}`,
      role: 'user',
      text,
      createdAt: new Date().toISOString(),
      ...(message.attachments?.length
        ? { attachments: structuredClone(message.attachments) }
        : {}),
    };
    const nextMessages =
      editIndex >= 0
        ? [...session.messages.slice(0, editIndex), optimisticUserMessage]
        : [...session.messages, optimisticUserMessage];

    this.errorMessage.set(null);
    this.messageActionBusyId.set(message.id);
    this.cancelEditUserMessage();
    this.activeSession.set({
      ...session,
      messages: nextMessages,
      streaming: true,
    });
    this.streaming.set(true);
    this.setSessionStreaming(session.id, true);
    this.startSessionRunClock(session.id, nextMessages);
    this.activity.set({
      sessionId: session.id,
      status: 'thinking',
      detail: 'Sending prompt...',
    });
    this.scrollTranscriptToBottom(true);

    this.pendingPromptStarts.add(session.id);
    try {
      const result = await this.api.editSessionMessage(session.id, {
        messageId: message.id,
        text,
      });
      this.upsertSessionSummary(result.session);
    } catch (error) {
      this.activeSession.set(previousSession);
      this.setSessionStreaming(session.id, false);
      this.streaming.set(false);
      this.activity.set(null);
      this.errorMessage.set(
        extractApiErrorMessage(error, 'Failed to edit message'),
      );
    } finally {
      this.pendingPromptStarts.delete(session.id);
      this.messageActionBusyId.set(null);
    }
  }

  protected async forkUserMessage(message: SessionMessage): Promise<void> {
    const session = this.activeSession();
    if (!session || !this.canForkUserMessage()) return;

    this.cancelEditUserMessage();
    this.errorMessage.set(null);
    this.messageActionBusyId.set(message.id);
    try {
      const result = await this.api.forkSessionMessage(session.id, {
        messageId: message.id,
      });
      this.upsertSessionSummary(result.session);
      await this.onSelectSession(result.session.id, true);
      this.composerRef()?.seedDraft(
        result.seedText,
        result.seedAttachments,
        result.session.id,
      );
    } catch (error) {
      this.errorMessage.set(
        extractApiErrorMessage(error, 'Failed to fork from message'),
      );
    } finally {
      this.messageActionBusyId.set(null);
    }
  }

  private upsertSessionSummary(session: SessionSummary): void {
    this.sessions.update((list) => {
      const exists = list.some((s) => s.id === session.id);
      const next = exists
        ? list.map((s) => (s.id === session.id ? session : s))
        : [session, ...list];
      return [...next].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    });
  }

  private activateDraftTab(draftId: string): void {
    this.cancelEditUserMessage();
    const meta = this.draftTabs()[draftId];
    this.disconnectSessionStream();
    this.activeSession.set(null);
    this.activeTabId.set(draftId);
    this.persistActiveTab(draftId);
    this.selectedCwd.set(meta?.cwd);
    const saved = this.composerState.getControls(draftId);
    const draftEngineId = saved?.engineId ?? meta?.engineId;
    if (draftEngineId) {
      this.selectedEngineId.set(draftEngineId);
    }
    this.loadingSession.set(false);
    this.streaming.set(false);
    this.activity.set(null);
    this.errorMessage.set(null);
    const engineId = this.selectedEngineId();
    if (engineId) {
      this.syncControlsForScope(draftId, engineId, null);
      void this.loadEngineModels(engineId);
    } else {
      this.selectedModel.set('default');
      this.selectedMode.set(undefined);
      this.selectedThinking.set(undefined);
    }
  }

  private clearActiveView(): void {
    this.disconnectSessionStream();
    this.activeSession.set(null);
    this.activeTabId.set(null);
    this.persistActiveTab(null);
    this.loadingSession.set(false);
    this.streaming.set(false);
    this.activity.set(null);
    this.errorMessage.set(null);
    this.syncControlsForScope(undefined, this.selectedEngineId(), null);
  }

  private promoteDraftTab(draftId: string, sessionId: string): void {
    this.workspaceTabs.rekeySession(draftId, sessionId);
    this.codePins.rekeySession(draftId, sessionId);
    this.composerState.rekeySession(draftId, sessionId);
    const tabs = this.openTabIds();
    const replaced = tabs.map((t) => (t === draftId ? sessionId : t));
    this.setOpenTabIds([...new Set(replaced)]);
    const nextDrafts = { ...this.draftTabs() };
    delete nextDrafts[draftId];
    this.setDraftTabs(nextDrafts);
  }

  private setDraftTabs(drafts: Record<string, DraftTabMeta>): void {
    this.draftTabs.set(drafts);
    try {
      globalThis.localStorage?.setItem(
        STORAGE_DRAFT_TABS_KEY,
        JSON.stringify(drafts),
      );
    } catch {
      // Ignore storage errors
    }
  }

  private ensureTabOpen(id: string): void {
    const current = this.openTabIds();
    if (!current.includes(id)) {
      this.setOpenTabIds([...current, id]);
    }
  }

  private setOpenTabIds(ids: string[]): void {
    this.openTabIds.set(ids);
    try {
      const persistable = ids.filter(
        (id) => !id.startsWith(FILE_TAB_PREFIX) && !isMentionTabId(id),
      );
      globalThis.localStorage?.setItem(
        STORAGE_OPEN_TABS_KEY,
        JSON.stringify(persistable),
      );
    } catch {
      // Ignore storage quota or private-mode errors
    }
  }

  private persistActiveTab(id: string | null): void {
    try {
      if (id) {
        globalThis.localStorage?.setItem(STORAGE_ACTIVE_TAB_KEY, id);
      } else {
        globalThis.localStorage?.removeItem(STORAGE_ACTIVE_TAB_KEY);
      }
    } catch {
      // Ignore storage quota or private-mode errors
    }
  }

  private async restorePersistedTabs(): Promise<void> {
    try {
      const rawTabs = globalThis.localStorage?.getItem(STORAGE_OPEN_TABS_KEY);
      const rawDrafts = globalThis.localStorage?.getItem(STORAGE_DRAFT_TABS_KEY);
      const savedActive = globalThis.localStorage?.getItem(STORAGE_ACTIVE_TAB_KEY);
      if (!rawTabs) return;
      const parsed = JSON.parse(rawTabs) as unknown;
      if (!Array.isArray(parsed)) return;

      let parsedDrafts: Record<string, DraftTabMeta> = {};
      if (rawDrafts) {
        const d = JSON.parse(rawDrafts) as unknown;
        if (d && typeof d === 'object' && !Array.isArray(d)) {
          parsedDrafts = d as Record<string, DraftTabMeta>;
        }
      }

      const knownIds = new Set(this.sessions().map((s) => s.id));
      const validIds = parsed.filter(
        (item): item is string =>
          typeof item === 'string' &&
          (item.startsWith(DRAFT_TAB_PREFIX) || knownIds.has(item)),
      );
      const deduped = [...new Set(validIds)];
      const keepDrafts: Record<string, DraftTabMeta> = {};
      for (const id of deduped) {
        if (id.startsWith(DRAFT_TAB_PREFIX)) {
          keepDrafts[id] = parsedDrafts[id] ?? {};
        }
      }
      this.setDraftTabs(keepDrafts);
      this.setOpenTabIds(deduped);

      const targetId =
        savedActive && deduped.includes(savedActive)
          ? savedActive
          : deduped[0];
      if (targetId) {
        if (targetId.startsWith(DRAFT_TAB_PREFIX)) {
          this.activateDraftTab(targetId);
        } else {
          await this.onSelectSession(targetId);
        }
      }
    } catch {
      // Ignore corrupted localStorage entries
    }
  }

  private resolveSelectedControlId(
    options: readonly { id: string }[],
    ...candidates: Array<string | undefined>
  ): string | undefined {
    for (const id of candidates) {
      if (id && options.some((option) => option.id === id)) {
        return id;
      }
    }
    return options[0]?.id;
  }

  private controlOptionsForSession(
    detailOptions: readonly { id: string }[] | undefined,
    catalogOptions: readonly { id: string }[],
    engineId: string,
  ): readonly { id: string }[] {
    if (detailOptions?.length) {
      return detailOptions;
    }
    return this.engineCatalogForId() === engineId ? catalogOptions : [];
  }

  private syncSelectedModel(detail: SessionDetail): void {
    this.syncControlsForScope(detail.id, detail.engineId, detail);
  }

  private syncControlsForScope(
    scopeId: string | undefined,
    engineId: string | null,
    detail: SessionDetail | null | undefined,
  ): void {
    const saved = this.composerState.getControls(scopeId);
    const defaults = engineId
      ? this.engineCatalogDefaults.get(engineId)
      : undefined;

    const modelOptions = this.controlOptionsForSession(
      detail?.models,
      this.engineModels(),
      engineId ?? '',
    );
    this.selectedModel.set(
      this.resolveSelectedControlId(
        modelOptions,
        saved?.modelId,
        detail?.currentModelId,
        defaults?.modelId,
      ) ?? 'default',
    );

    const modeOptions = this.controlOptionsForSession(
      detail?.modes,
      this.engineModes(),
      engineId ?? '',
    );
    this.selectedMode.set(
      this.resolveSelectedControlId(
        modeOptions,
        saved?.modeId,
        detail?.currentModeId,
        defaults?.modeId,
      ),
    );

    const thinkingOptions = this.controlOptionsForSession(
      detail?.thinkingLevels,
      this.engineThinkingLevels(),
      engineId ?? '',
    );
    this.selectedThinking.set(
      this.resolveSelectedControlId(
        thinkingOptions,
        saved?.thinkingLevel,
        detail?.currentThinkingLevel,
        defaults?.thinkingLevel,
      ),
    );
  }

  private async loadEngines(): Promise<void> {
    this.loadingEngines.set(true);
    try {
      const list = await this.api.listEngines();
      this.engines.set(list);
      const preferredId = this.vscode.context.defaultEngine;
      const preferred = preferredId
        ? list.find((e) => e.available && e.id === preferredId)
        : undefined;
      const firstAvailable = preferred ?? list.find((e) => e.available);
      if (firstAvailable && !this.selectedEngineId()) {
        this.selectedEngineId.set(firstAvailable.id);
        void this.loadEngineModels(firstAvailable.id);
      }
    } catch {
      this.engines.set([]);
    } finally {
      this.loadingEngines.set(false);
    }
  }

  private async loadEngineModels(engineId: string): Promise<void> {
    if (
      this.engineCatalogForId() === engineId &&
      this.engineModels().length > 0
    ) {
      this.loadingModels.set(false);
      const active = this.activeSession();
      const targetEngine = active?.engineId ?? this.selectedEngineId();
      if (targetEngine === engineId) {
        this.syncControlsForScope(this.contextSessionId(), engineId, active);
      }
      return;
    }

    const seq = ++this.modelLoadSeq;
    this.loadingModels.set(true);
    if (this.engineCatalogForId() !== engineId) {
      this.engineCatalogForId.set(null);
      this.engineModels.set([]);
      this.engineModes.set([]);
      this.engineThinkingLevels.set([]);
      this.engineCommands.set([]);
    }
    try {
      const response = await this.api.getEngineModels(engineId);
      if (seq !== this.modelLoadSeq) {
        return;
      }
      this.engineCatalogForId.set(engineId);
      this.engineCatalogDefaults.set(engineId, {
        ...(response.currentModelId ? { modelId: response.currentModelId } : {}),
        ...(response.currentModeId ? { modeId: response.currentModeId } : {}),
        ...(response.currentThinkingLevel
          ? { thinkingLevel: response.currentThinkingLevel }
          : {}),
      });
      const options = response.models.map((m) => ({
        id: m.id,
        label: m.name,
        provider: m.provider,
        description: m.description,
        contextWindow: m.contextWindow,
        outputLimit: m.outputLimit,
        capabilities: m.capabilities,
      }));
      this.engineModels.set(options);

      const modeOpts = (response.modes ?? []).map((m) => ({
        id: m.id,
        label: m.name,
        description: m.description,
      }));
      this.engineModes.set(modeOpts);

      const thinkingOpts = (response.thinkingLevels ?? []).map((t) => ({
        id: t.id,
        label: t.name,
      }));
      this.engineThinkingLevels.set(thinkingOpts);
      this.engineCommands.set(response.commands ?? []);

      const active = this.activeSession();
      const targetEngine = active?.engineId ?? this.selectedEngineId();
      if (targetEngine === engineId) {
        this.syncControlsForScope(this.contextSessionId(), engineId, active);
      }
    } catch (error) {
      if (seq !== this.modelLoadSeq) {
        return;
      }
      this.engineCatalogForId.set(null);
      this.engineModels.set([]);
      this.engineModes.set([]);
      this.engineThinkingLevels.set([]);
      this.engineCommands.set([]);
      this.errorMessage.set(
        extractApiErrorMessage(error, 'Failed to load engine models'),
      );
    } finally {
      if (seq === this.modelLoadSeq) {
        this.loadingModels.set(false);
      }
    }
  }

  protected openNotificationSession(sessionId: string): void {
    if (this.vscode.isVsCode) {
      const title = this.sessions().find((s) => s.id === sessionId)?.title;
      this.vscode.requestOpenSessionInTab(sessionId, title);
      return;
    }
    void this.onSelectSession(sessionId);
  }

  private handleGlobalSessionEvent(event: GlobalSessionEvent): void {
    this.lastGlobalEventAt = Date.now();
    if (!this.vscode.isVsCode) {
      this.notifications.handleEvent(event);
    }
    if (event.type === 'session/upsert') {
      if (!this.matchesWorkspaceScope(event.session.cwd)) {
        return;
      }
      const incoming =
        this.pendingPromptStarts.has(event.session.id) && !event.session.streaming
          ? { ...event.session, streaming: true }
          : event.session;
      this.sessions.update((list) => {
        const exists = list.some((s) => s.id === incoming.id);
        const next = exists
          ? list.map((s) => (s.id === incoming.id ? incoming : s))
          : [incoming, ...list];
        return [...next].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
      });
      const isIncomingStreaming = Boolean(incoming.streaming);
      if (isIncomingStreaming) {
        const activeMessages =
          this.activeSession()?.id === incoming.id
            ? this.activeSession()!.messages
            : [];
        this.startSessionRunClock(incoming.id, activeMessages);
      } else {
        this.stopSessionRunClock(incoming.id);
      }
      const active = this.activeSession();
      if (active && active.id === incoming.id) {
        const isStreaming = Boolean(incoming.streaming);
        if (Boolean(active.streaming) !== isStreaming || active.title !== incoming.title) {
          this.activeSession.set({
            ...active,
            title: incoming.title,
            streaming: isStreaming,
          });
        }
        if (isStreaming && !this.streaming()) {
          this.streaming.set(true);
          if (
            !this.isVsCode &&
            (this.sessionStreamClosed ||
              this.activeStreamSessionId !== incoming.id)
          ) {
            void this.subscribeToSession(incoming.id);
          }
        } else if (!isStreaming && this.streaming()) {
          this.streaming.set(false);
          this.activity.set(null);
        }
      }
    } else if (event.type === 'session/queue') {
      this.applyQueueState(event.state);
    } else if (event.type === 'session/deleted') {
      this.sessions.update((list) => list.filter((s) => s.id !== event.id));
      if (this.openTabIds().includes(event.id)) {
        this.onCloseTab(event.id);
      }
    } else if (event.type === 'sessions/reconciled') {
      void this.loadSessions();
      const active = this.activeSession();
      if (
        active &&
        !this.streaming() &&
        !active.id.startsWith(DRAFT_TAB_PREFIX) &&
        !active.id.startsWith(PENDING_SESSION_PREFIX)
      ) {
        void this.api
          .getSession(active.id, { limit: MESSAGE_PAGE_SIZE })
          .then((detail) => {
            if (this.activeSession()?.id === active.id && !this.streaming()) {
              this.activeSession.set(detail);
              this.syncSelectedModel(detail);
              const isStreaming = Boolean(detail.streaming);
              this.streaming.set(isStreaming);
              this.setSessionStreaming(detail.id, isStreaming);
              this.activity.set(isStreaming ? (detail.activity ?? null) : null);
              if (isStreaming) {
                this.startSessionRunClock(detail.id, detail.messages);
              } else {
                this.stopSessionRunClock(detail.id);
              }
            }
          })
          .catch(() => {
            // Ignore transient refresh errors during reconcile
          });
      }
    }
  }

  private setSessionStreaming(id: string, streaming: boolean): void {
    this.sessions.update((list) => {
      let changed = false;
      const next = list.map((item) => {
        if (item.id !== id || Boolean(item.streaming) === streaming) {
          return item;
        }
        changed = true;
        return { ...item, streaming };
      });
      return changed ? next : list;
    });
    this.activeSession.update((current) =>
      current && current.id === id && Boolean(current.streaming) !== streaming
        ? { ...current, streaming }
        : current,
    );
  }

  private async loadSessions(): Promise<void> {
    try {
      const list = await this.api.listSessions({ includeSubagents: true });
      this.sessions.set(
        list.filter((s) => this.matchesWorkspaceScope(s.cwd)),
      );
    } catch {
      this.sessions.set([]);
    }
  }

  private matchesWorkspaceScope(cwd: string | undefined): boolean {
    if (!this.isVsCode) {
      return true;
    }
    const roots = this.vscode.context.workspaceRoots?.length
      ? this.vscode.context.workspaceRoots
      : this.vscode.context.workspaceCwd
        ? [this.vscode.context.workspaceCwd]
        : [];
    if (roots.length === 0) {
      return true;
    }
    if (!cwd) {
      return false;
    }
    const normCwd = canonicalCwdKey(cwd);
    return roots.some((root) => {
      const normRoot = canonicalCwdKey(root);
      return normCwd === normRoot || normCwd.startsWith(`${normRoot}/`);
    });
  }

  private disconnectSessionStream(): void {
    if (this.sessionReconnectTimer !== null) {
      clearTimeout(this.sessionReconnectTimer);
      this.sessionReconnectTimer = null;
    }
    this.unsubscribeStream?.();
    this.unsubscribeStream = undefined;
    this.activeStreamSessionId = null;
    this.sessionStreamClosed = false;
  }

  private subscribeToSession(id: string): Promise<void> {
    this.disconnectSessionStream();
    this.activeStreamSessionId = id;
    this.sessionStreamClosed = false;
    return new Promise<void>((resolve) => {
      let settled = false;
      const done = () => {
        if (!settled) {
          settled = true;
          resolve();
        }
      };

      this.lastStreamEventAt = Date.now();
      this.unsubscribeStream = this.api.subscribeSessionEvents(
        id,
        (event) => {
          if (this.activeStreamSessionId !== id) {
            return;
          }
          this.lastStreamEventAt = Date.now();
          this.sessionStreamClosed = false;
          if (event.type === 'session/message') {
            this.upsertMessage(event.message);
            if (
              event.message.role === 'assistant' &&
              event.message.steps?.some((s) => s.status === 'running') &&
              !this.streaming()
            ) {
              this.streaming.set(true);
              this.setSessionStreaming(id, true);
              this.startSessionRunClock(
                id,
                this.activeSession()?.messages ?? [],
              );
            }
            if (!this.userScrolledAway) {
              this.scrollTranscriptToBottom();
            }
          } else if (event.type === 'session/sync') {
            void this.refreshActiveSessionQuietly(id);
          } else if (event.type === 'session/activity') {
            if (event.activity.status === 'idle') {
              this.activity.set(null);
            } else {
              this.activity.set(event.activity);
              if (!this.streaming()) {
                this.streaming.set(true);
                this.setSessionStreaming(id, true);
                this.startSessionRunClock(
                  id,
                  this.activeSession()?.messages ?? [],
                );
              }
            }
            if (!this.userScrolledAway) {
              this.scrollTranscriptToBottom();
            }
          } else if (event.type === 'session/usage') {
            this.activeSession.update((current) =>
              current && current.id === id
                ? { ...current, usage: event.usage }
                : current,
            );
          } else if (event.type === 'session/queue') {
            this.applyQueueState(event.state);
          } else if (event.type === 'commands') {
            this.activeSession.update((current) =>
              current && current.id === id
                ? { ...current, commands: event.commands }
                : current,
            );
          } else if (event.type === 'interaction/requested') {
            this.activeSession.update((current) => {
              if (!current || current.id !== id) return current;
              const existing = current.pendingInteractions ?? [];
              if (existing.some((item) => item.id === event.interaction.id)) {
                return current;
              }
              return {
                ...current,
                pendingInteractions: [...existing, event.interaction],
              };
            });
          } else if (event.type === 'interaction/resolved') {
            this.activeSession.update((current) => {
              if (!current || current.id !== id) return current;
              const existing = current.pendingInteractions;
              if (!existing?.length) return current;
              const next = existing.filter(
                (item) => item.id !== event.interactionId,
              );
              return { ...current, pendingInteractions: next };
            });
            if (this.resolvingInteractionId() === event.interactionId) {
              this.resolvingInteractionId.set(null);
            }
          } else if (event.type === 'turn/done') {
            this.streaming.set(false);
            this.activity.set(null);
            this.setSessionStreaming(id, false);
            this.stopSessionRunClock(id);
            void this.loadSessions();
          } else if (event.type === 'turn/error') {
            this.streaming.set(false);
            this.activity.set(null);
            this.setSessionStreaming(id, false);
            this.stopSessionRunClock(id);
            this.errorMessage.set(event.message);
          }
        },
        done,
        () => {
          if (this.activeStreamSessionId !== id) return;
          this.lastStreamEventAt = Date.now();
          this.sessionStreamClosed = false;
          void this.refreshActiveSessionQuietly(id);
        },
        () => {
          if (this.activeStreamSessionId !== id) return;
          this.lastStreamEventAt = Date.now();
          this.sessionStreamClosed = false;
        },
        (closed) => {
          if (!closed || this.activeStreamSessionId !== id) return;
          this.sessionStreamClosed = true;
          if (this.sessionReconnectTimer !== null) return;
          this.sessionReconnectTimer = setTimeout(() => {
            this.sessionReconnectTimer = null;
            if (this.activeSession()?.id !== id) return;
            void this.subscribeToSession(id);
            void this.refreshActiveSessionQuietly(id);
          }, 1_500);
        },
      );

      setTimeout(done, 150);
    });
  }

  private async refreshActiveSessionQuietly(id: string): Promise<void> {
    try {
      const detail = await this.api.getSession(id, {
        limit: MESSAGE_PAGE_SIZE,
      });
      if (this.activeSession()?.id !== id) {
        return;
      }
      const prevCount = this.activeSession()?.messages.length ?? 0;
      const prevLastText = this.activeSession()?.messages.at(-1)?.text;
      const prevEngineId = this.activeSession()?.engineId;
      this.activeSession.set(detail);
      if (detail.engineId && detail.engineId !== prevEngineId) {
        this.selectedEngineId.set(detail.engineId);
        this.selectedModel.set(detail.currentModelId ?? 'default');
        this.selectedMode.set(detail.currentModeId);
        this.selectedThinking.set(detail.currentThinkingLevel);
        void this.loadEngineModels(detail.engineId);
      }
      this.applyQueueState({
        sessionId: detail.id,
        queue: detail.queue ?? [],
        ...(detail.queuePaused ? { paused: detail.queuePaused } : {}),
      });
      const isStreaming = Boolean(detail.streaming);
      this.streaming.set(isStreaming);
      this.setSessionStreaming(id, isStreaming);
      if (isStreaming) {
        this.activity.set(detail.activity ?? this.activity());
        this.startSessionRunClock(id, detail.messages);
      } else {
        this.activity.set(null);
        this.stopSessionRunClock(id);
      }
      if (
        !this.isVsCode &&
        (this.sessionStreamClosed || this.activeStreamSessionId !== id)
      ) {
        void this.subscribeToSession(id);
      }
      if (
        !this.userScrolledAway &&
        (detail.messages.length !== prevCount ||
          detail.messages.at(-1)?.text !== prevLastText)
      ) {
        this.scrollTranscriptToBottom();
      }
    } catch {
      // Best-effort quiet refresh
    }
  }

  private saveTranscriptScroll(
    sessionId: string | undefined = this.activeSession()?.id,
  ): void {
    if (!sessionId) return;
    const el = this.transcriptRef()?.nativeElement;
    if (!el) return;
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    this.sessionScrollPositions.set(sessionId, {
      scrollTop: el.scrollTop,
      atBottom: distanceFromBottom <= 80,
      activeTurnId: this.activeTurnId(),
      firstMessageIndex: this.activeSession()?.firstMessageIndex ?? 0,
    });
  }

  private restoreTranscriptScroll(sessionId: string): void {
    const saved = this.sessionScrollPositions.get(sessionId);
    if (!saved || saved.atBottom) {
      this.scrollTranscriptToBottom(true);
      return;
    }
    this.userScrolledAway = true;
    if (saved.activeTurnId) {
      this.activeTurnId.set(saved.activeTurnId);
    }
    const restore = () => {
      if (this.activeTabId() !== sessionId) return;
      const el = this.transcriptRef()?.nativeElement;
      if (!el) return;
      const currentFirst = this.activeSession()?.firstMessageIndex ?? 0;
      if (currentFirst === saved.firstMessageIndex) {
        const maxTop = Math.max(0, el.scrollHeight - el.clientHeight);
        el.scrollTop = Math.min(saved.scrollTop, maxTop);
      } else if (saved.activeTurnId) {
        const target = el.querySelector<HTMLElement>(
          `[data-user-turn-id="${saved.activeTurnId}"]`,
        );
        if (target) {
          target.scrollIntoView({ behavior: 'auto', block: 'start' });
        } else {
          const maxTop = Math.max(0, el.scrollHeight - el.clientHeight);
          el.scrollTop = Math.min(saved.scrollTop, maxTop);
        }
      }
      if (saved.activeTurnId) {
        this.activeTurnId.set(saved.activeTurnId);
      }
    };
    requestAnimationFrame(() => {
      restore();
      requestAnimationFrame(restore);
    });
  }

  private scrollTranscriptToBottom(force = false): void {
    if (force) {
      this.userScrolledAway = false;
    }
    const snap = () => {
      if (!force && this.userScrolledAway) return;
      const el = this.transcriptRef()?.nativeElement;
      if (el) {
        el.scrollTop = el.scrollHeight;
      }
      const turns = this.userTurns();
      if (turns.length > 0) {
        this.activeTurnId.set(turns[turns.length - 1]!.id);
      }
    };
    requestAnimationFrame(() => {
      snap();
      requestAnimationFrame(snap);
    });
  }

  private removeOptimisticMessage(optimisticId: string): void {
    this.activeSession.update((session) => {
      if (!session) return session;
      if (!session.messages.some((m) => m.id === optimisticId)) {
        return session;
      }
      const messages = session.messages.filter((m) => m.id !== optimisticId);
      const turns = session.turns?.filter((t) => t.id !== optimisticId);
      const totalMessages =
        session.totalMessages !== undefined
          ? Math.max(0, session.totalMessages - 1)
          : messages.length;
      return {
        ...session,
        messages,
        totalMessages,
        turns,
      };
    });
  }

  private startSessionRunClock(
    id: string,
    messages: readonly SessionMessage[],
  ): void {
    this.runStartedAtBySession.update((prev) =>
      prev[id] !== undefined ? prev : { ...prev, [id]: Date.now() },
    );
    this.runBaselineCharsBySession.update((prev) =>
      prev[id] !== undefined
        ? prev
        : { ...prev, [id]: countAssistantOutputChars(messages) },
    );
  }

  private stopSessionRunClock(id: string): void {
    if (
      this.runStartedAtBySession()[id] === undefined &&
      this.runBaselineCharsBySession()[id] === undefined
    ) {
      return;
    }
    this.runStartedAtBySession.update((prev) => {
      const next = { ...prev };
      delete next[id];
      return next;
    });
    this.runBaselineCharsBySession.update((prev) => {
      const next = { ...prev };
      delete next[id];
      return next;
    });
  }

  private upsertMessage(message: SessionMessage): void {
    this.activeSession.update((session) => {
      if (!session) {
        return session;
      }
      let existingIndex = session.messages.findIndex(
        (m) => m.id === message.id,
      );
      let replacedOptimisticId: string | null = null;
      if (
        existingIndex < 0 &&
        message.role === 'user' &&
        !message.id.startsWith(OPTIMISTIC_USER_PREFIX)
      ) {
        for (let i = session.messages.length - 1; i >= 0; i -= 1) {
          const candidate = session.messages[i];
          if (
            candidate &&
            candidate.role === 'user' &&
            candidate.id.startsWith(OPTIMISTIC_USER_PREFIX)
          ) {
            existingIndex = i;
            replacedOptimisticId = candidate.id;
            break;
          }
        }
      }

      const messages =
        existingIndex >= 0
          ? session.messages.map((m, idx) =>
              idx === existingIndex ? message : m,
            )
          : [...session.messages, message];

      const totalMessages =
        existingIndex >= 0
          ? session.totalMessages
          : (session.totalMessages ?? session.messages.length) + 1;

      let turns = session.turns;
      const turnPreview =
        message.role === 'user'
          ? formatTurnPreview(message.text, message.attachments)
          : '';
      if (replacedOptimisticId && turns) {
        turns = turns.map((t) =>
          t.id === replacedOptimisticId
            ? { ...t, id: message.id, text: turnPreview }
            : t,
        );
      } else if (existingIndex < 0 && message.role === 'user') {
        const nextTurn = {
          id: message.id,
          text: turnPreview,
          messageIndex: (totalMessages ?? messages.length) - 1,
        };
        turns = turns ? [...turns, nextTurn] : [nextTurn];
      }

      return {
        ...session,
        title:
          !session.titlePinned &&
          (session.title === 'Untitled session' ||
            session.title === 'New Session') &&
          message.role === 'user'
            ? turnPreview.slice(0, 64) || session.title
            : session.title,
        messages,
        totalMessages,
        turns,
      };
    });
  }
}

function countAssistantOutputChars(
  messages: readonly SessionMessage[],
): number {
  let total = 0;
  for (const msg of messages) {
    if (msg.role !== 'assistant') continue;
    total += msg.text.length + (msg.thinking?.length ?? 0);
  }
  return total;
}

function extractApiErrorMessage(error: unknown, fallback: string): string {
  if (error && typeof error === 'object') {
    const errObj = error as { error?: unknown; message?: unknown };
    if (errObj.error && typeof errObj.error === 'object') {
      const innerMsg = (errObj.error as { message?: unknown }).message;
      if (typeof innerMsg === 'string' && innerMsg.trim()) {
        return innerMsg.trim();
      }
      if (Array.isArray(innerMsg) && typeof innerMsg[0] === 'string') {
        return innerMsg.join(', ');
      }
    }
    if (typeof errObj.error === 'string' && errObj.error.trim()) {
      return errObj.error.trim();
    }
    if (typeof errObj.message === 'string' && errObj.message.trim()) {
      return errObj.message.trim();
    }
  }
  return fallback;
}

function formatOptimisticPromptText(payload: ComposerSubmitEvent): string {
  return payload.text.trim();
}

function readStoredSidebarWidth(): number {
  try {
    const raw = globalThis.localStorage?.getItem(STORAGE_SIDEBAR_WIDTH_KEY);
    if (!raw) return DEFAULT_SIDEBAR_WIDTH;
    const parsed = Number(raw);
    if (!Number.isFinite(parsed)) return DEFAULT_SIDEBAR_WIDTH;
    return Math.min(MAX_SIDEBAR_WIDTH, Math.max(MIN_SIDEBAR_WIDTH, Math.round(parsed)));
  } catch {
    return DEFAULT_SIDEBAR_WIDTH;
  }
}

function readStoredRightPanel(): RightPanelMode {
  try {
    const raw = globalThis.localStorage?.getItem(STORAGE_RIGHT_PANEL_KEY);
    if (raw === 'files' || raw === 'git') return raw;
    if (raw === 'none' || raw === '') return null;
    return globalThis.localStorage?.getItem(STORAGE_GIT_PANEL_OPEN_KEY) === '1'
      ? 'git'
      : null;
  } catch {
    return null;
  }
}

function readStoredRightPanelWidth(): number {
  try {
    const raw = globalThis.localStorage?.getItem(STORAGE_GIT_PANEL_WIDTH_KEY);
    if (!raw) return DEFAULT_RIGHT_PANEL_WIDTH;
    const parsed = Number(raw);
    if (!Number.isFinite(parsed)) return DEFAULT_RIGHT_PANEL_WIDTH;
    return Math.min(
      MAX_RIGHT_PANEL_WIDTH,
      Math.max(MIN_RIGHT_PANEL_WIDTH, Math.round(parsed)),
    );
  } catch {
    return DEFAULT_RIGHT_PANEL_WIDTH;
  }
}

function selectionKeyOf(selection: EditorSelectionPayload): string {
  return [
    selection.filePath,
    selection.startLine,
    selection.startColumn ?? 0,
    selection.endLine,
    selection.endColumn ?? 0,
  ].join(':');
}
