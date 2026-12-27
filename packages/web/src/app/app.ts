import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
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
import type {
  DiffViewMode,
  EditorSelectionPayload,
  EngineQuota,
  EngineTuiAction,
  HostSurface,
  SessionMessage,
  SlashCommandOption,
  SwitchEngineContextMode,
} from '@morse/protocol';
import {
  ChatComposer,
  type ComposerSubmitEvent,
  type ModelOption,
  type PinNoteEditRequest,
  type PromptTemplateInvokeEvent,
} from '@features/composer/components/chat-composer/chat-composer';
import { CodeEditorModal } from '@features/workspace/components/code-editor-modal/code-editor-modal';
import { CommandPalette } from '@shared/ui/command-palette/command-palette';
import {
  FindInFilesModal,
  type OpenSearchMatchEvent,
} from '@features/search/components/find-in-files-modal/find-in-files-modal';
import { FileExplorer } from '@features/workspace/components/file-explorer/file-explorer';
import { FilePreview } from '@features/workspace/components/file-preview/file-preview';
import {
  GitLog,
  type OpenCommitFileEvent,
} from '@features/git/components/git-log/git-log';
import { GitPanel } from '@features/git/components/git-panel/git-panel';
import { GitWorktrees } from '@features/git/components/git-worktrees/git-worktrees';
import {
  PinAnnotation,
  type AnnotationTarget,
} from '@features/workspace/components/pin-annotation/pin-annotation';
import { TuiModal } from '@features/terminal/components/tui-modal/tui-modal';
import { TerminalDrawer } from '@features/terminal/components/terminal-drawer/terminal-drawer';
import { TerminalWorkbenchService } from '@features/terminal/services/terminal-workbench.service';
import {
  InteractionCard,
  type InteractionSubmitEvent,
} from '@features/transcript/components/interaction-card/interaction-card';
import {
  ProjectPicker,
} from '@features/sessions/components/project-picker/project-picker';
import { SessionSidebar } from '@features/sessions/components/session-sidebar/session-sidebar';
import {
  SessionTabs,
  type SessionFileChipItem,
  type SessionTabItem,
  type TabReorderEvent,
} from '@features/sessions/components/session-tabs/session-tabs';
import {
  TranscriptView,
  type TranscriptFileOpenEvent,
} from '@features/transcript/components/transcript-view/transcript-view';
import { NotificationToast } from '@shared/ui/notification-toast/notification-toast';
import { NotificationService } from '@core/notifications/notification.service';
import { CodeBlockModalService } from '@features/workspace/services/code-block-modal.service';
import { CodePinsService } from '@features/workspace/services/code-pins.service';
import { ComposerStateService } from '@features/composer/services/composer-state.service';
import { EngineCatalogService } from '@features/sessions/services/engine-catalog.service';
import { GitPanelService } from '@features/git/services/git-panel.service';
import { GitReposService } from '@features/git/services/git-repos.service';
import { TerminalApiService } from '@core/api/terminal-api.service';
import { SessionStreamService } from '@features/sessions/services/session-stream.service';
import {
  DRAFT_TAB_PREFIX,
  SessionTabsService,
  type DraftTabMeta,
} from '@features/sessions/services/session-tabs.service';
import {
  WorkspaceTabsService,
  duplicateBasenames,
  isFileTabId,
  isMentionTabId,
  relativePathWithinWorkspace,
} from '@features/workspace/services/workspace-tabs.service';
import { ShortcutService } from '@core/shortcuts/shortcut.service';
import { ShortcutKeys } from '@core/shortcuts/shortcut-keys';
import {
  SHORTCUTS,
  bindingLabel,
  isManagedShortcut,
  type ShortcutGroup,
} from '@core/shortcuts/shortcuts.catalog';
import { VsCodeBridgeService } from '@core/host/vscode-bridge.service';
import {
  ActivityRail,
  type ActivityRailItem,
} from '@shared/ui/activity-rail/activity-rail';
import {
  WorkbenchLayoutService,
  type GitDrawerTab,
  type LeftRailView,
} from '@core/layout/workbench-layout.service';
import { WorkbenchUiStateService } from '@core/state/workbench-ui-state.service';
import {
  MESSAGE_PAGE_SIZE,
  PENDING_SESSION_PREFIX,
  SessionStore,
} from '@features/sessions/services/session.store';
import { extractApiErrorMessage } from '@core/utils/api-error';
import { type ParsedPinChip } from '@features/transcript/utils/attached-files';
import {
  formatCompactTokenCount,
  type PaletteItem,
} from '@shared/utils/command-palette';
import { fileDirName } from '@shared/utils/file-tree';
import {
  parseLineRangeFragment,
  pinRangeLabel,
  selectionToPinRequest,
  type CodePin,
} from '@features/workspace/utils/pin';
import {
  hasWorkspaceDragItem,
  resolveWorkspaceRelativePath,
  type WorkspaceDragItem,
} from '@features/workspace/utils/workspace-drag';
import { PinDetailModal } from '@features/transcript/components/pin-detail-modal/pin-detail-modal';
import { CompactConfirmModal } from '@shared/ui/compact-confirm-modal/compact-confirm-modal';
import { ImageLightboxModal } from '@shared/ui/image-lightbox-modal/image-lightbox-modal';
import {
  ShortcutsHelpModal,
  type ShortcutHelpGroup,
  type ShortcutHelpRow,
} from '@shared/ui/shortcuts-help-modal/shortcuts-help-modal';
import { SwitchEngineModal } from '@features/sessions/components/switch-engine-modal/switch-engine-modal';
import {
  PromptArgsModal,
  type PendingPromptTemplateRequest,
} from '@features/prompts/components/prompt-args-modal/prompt-args-modal';
import { PromptEditor } from '@features/prompts/components/prompt-editor/prompt-editor';
import { PromptInspector } from '@features/prompts/components/prompt-inspector/prompt-inspector';
import { PromptSidebar } from '@features/prompts/components/prompt-sidebar/prompt-sidebar';
import {
  PromptTabsService,
  isPromptTabId,
} from '@features/prompts/services/prompt-tabs.service';
import { PromptTemplatesService } from '@features/prompts/services/prompt-templates.service';
import type { PromptTemplate, WorkbenchUiState } from '@morse/protocol';
import { UsagePanel } from '@features/sessions/components/usage-panel/usage-panel';
import { SwitchEngineFlowService } from '@features/sessions/services/switch-engine-flow.service';
import { TranscriptScrollService } from '@features/transcript/services/transcript-scroll.service';
import { WorkbenchOverlayService } from './workbench-overlay.service';
import { buildPaletteItems } from '@shared/utils/command-palette-items';
import {
  PaneResizeDirective,
  type PaneResizeDelta,
} from '@shared/directives/pane-resize.directive';

export type OpenTab = SessionTabItem;

@Component({
  selector: 'app-root',
  imports: [
    SessionSidebar,
    FileExplorer,
    FilePreview,
    GitLog,
    GitPanel,
    GitWorktrees,
    SessionTabs,
    ChatComposer,
    CodeEditorModal,
    PinAnnotation,
    PinDetailModal,
    CompactConfirmModal,
    ImageLightboxModal,
    ShortcutsHelpModal,
    SwitchEngineModal,
    ActivityRail,
    PromptArgsModal,
    PromptEditor,
    PromptInspector,
    PromptSidebar,
    UsagePanel,
    TranscriptView,
    CommandPalette,
    FindInFilesModal,
    TuiModal,
    TerminalDrawer,
    InteractionCard,
    ProjectPicker,
    NotificationToast,
    PaneResizeDirective,
  ],
  templateUrl: './app.html',
  styleUrl: './app.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: {
    '(window:keydown)': 'onGlobalKeydown($event)',
  },
})
export class App implements OnInit, OnDestroy {
  private readonly sessionStore = inject(SessionStore);
  private readonly engineCatalog = inject(EngineCatalogService);
  private readonly terminalApi = inject(TerminalApiService);
  protected readonly terminalWorkbench = inject(TerminalWorkbenchService);
  private readonly vscode = inject(VsCodeBridgeService);
  private readonly shortcuts = inject(ShortcutService);
  protected readonly notifications = inject(NotificationService);
  protected readonly codeBlockModal = inject(CodeBlockModalService);
  protected readonly workspaceTabs = inject(WorkspaceTabsService);
  protected readonly codePins = inject(CodePinsService);
  protected readonly gitPanel = inject(GitPanelService);
  protected readonly layout = inject(WorkbenchLayoutService);
  private readonly sessionStream = inject(SessionStreamService);
  private readonly sessionTabs = inject(SessionTabsService);
  private readonly switchEngineFlow = inject(SwitchEngineFlowService);
  protected readonly gitRepos = inject(GitReposService);
  private readonly composerState = inject(ComposerStateService);
  private readonly transcriptScroll = inject(TranscriptScrollService);
  private readonly overlays = inject(WorkbenchOverlayService);
  private readonly promptTemplatesStore = inject(PromptTemplatesService);
  private readonly promptTabs = inject(PromptTabsService);
  private readonly uiState = inject(WorkbenchUiStateService);
  private readonly vscodeDisposables: Array<() => void> = [];
  private restoringTabLayout = false;
  private lastLayoutTabId: string | null = null;

  private readonly transcriptView = viewChild(TranscriptView);
  private transcriptRef(): { nativeElement: HTMLElement } | undefined {
    const el = this.transcriptView()?.scrollElement;
    return el ? { nativeElement: el } : undefined;
  }
  private readonly floatingDockRef =
    viewChild<ElementRef<HTMLElement>>('floatingDockEl');
  private readonly sidebarRef = viewChild(SessionSidebar);
  private readonly composerRef = viewChild(ChatComposer);
  protected readonly transcriptBottomPad = signal(216);

  constructor() {
    this.sessionStore.configure({
      saveScroll: (sessionId) => this.saveTranscriptScroll(sessionId),
      restoreScroll: (sessionId) => this.restoreTranscriptScroll(sessionId),
      scrollToBottom: (force) => this.scrollTranscriptToBottom(force),
      isUserScrolledAway: () => this.transcriptScroll.isUserScrolledAway,
      cancelEdit: () => this.cancelEditUserMessage(),
      onDeleteScrollPosition: (sessionId) =>
        this.transcriptScroll.deletePosition(sessionId),
      onCloseSidebarDrawer: () => {
        if (this.useSidebarDrawer()) {
          this.sidebarOpen.set(false);
        }
      },
      onCloseTab: (id) => this.onCloseTab(id),
      onSelectTabFallback: (id) => this.onSelectTab(id),
      onClearActiveView: () => this.clearActiveView(),
      onNewSessionFallback: () => this.onNewSession(),
      onSeedDraft: (text, attachments, sessionId) =>
        this.composerRef()?.seedDraft(text, attachments, sessionId),
      getContextSessionId: () => this.contextSessionId(),
      getActiveEngineCapabilities: () => this.activeEngineCapabilities(),
      getModes: () => this.modes(),
      getThinkingLevels: () => this.thinkingLevels(),
      getComposerCommands: () => this.composerCommands(),
    });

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
        'terminal.toggle',
        () => this.toggleTerminal(),
        () => this.showWebChrome() && this.terminalAvailable(),
      ),
      this.shortcuts.bind('session.new', () => this.openProjectPicker()),
      this.shortcuts.bind('session.search', () => this.focusSearch()),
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
        this.keysModalOpen() ? this.closeKeysModal() : this.openKeysModal(),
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

    this.notifications.setTitleResolver(
      (id) => this.sessions().find((s) => s.id === id)?.title,
    );
    this.notifications.onOpenSession = (sessionId) =>
      this.openNotificationSession(sessionId);

    effect(() => {
      const engineId =
        this.activeSession()?.engineId ?? this.selectedEngineId();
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
      const cwd = this.activeWorkspaceCwd();
      untracked(() => {
        void this.promptTemplatesStore.ensureLoaded(cwd);
      });
    });

    // Remember right-sidebar, Git Log drawer, and focused file chip per tab,
    // and restore the incoming tab's remembered layout when switching tabs.
    effect(() => {
      const rawTabId = this.activeTabId();
      const rightPanel = this.layout.rightPanel();
      const gitLogOpen = this.layout.gitLogOpen();
      const gitDrawerTab = this.layout.gitDrawerTab();
      if (!this.uiState.ready() || this.isEmbeddedTab()) return;
      untracked(() => {
        if (this.restoringTabLayout) return;
        const chipOwner = this.workspaceTabs.chipOwner(rawTabId);
        const ownerTabId = chipOwner ?? rawTabId;
        const activeChipId = chipOwner ? rawTabId : null;

        if (ownerTabId && ownerTabId === this.lastLayoutTabId) {
          this.uiState.setTabState(ownerTabId, {
            rightPanel,
            gitLogOpen,
            gitDrawerTab,
            activeChipId,
          });
          return;
        }
        if (ownerTabId !== this.lastLayoutTabId) {
          this.lastLayoutTabId = ownerTabId;
          const remembered = this.uiState.getTabState(ownerTabId);
          if (remembered) {
            this.restoringTabLayout = true;
            try {
              this.layout.applyTabLayout(remembered);
            } finally {
              this.restoringTabLayout = false;
            }
            if (activeChipId) {
              this.uiState.setTabState(ownerTabId!, {
                rightPanel: remembered.rightPanel ?? rightPanel,
                gitLogOpen: remembered.gitLogOpen ?? gitLogOpen,
                gitDrawerTab: remembered.gitDrawerTab ?? gitDrawerTab,
                activeChipId,
              });
            }
          } else if (ownerTabId) {
            this.uiState.setTabState(ownerTabId, {
              rightPanel,
              gitLogOpen,
              gitDrawerTab,
              activeChipId,
            });
          }
        }
      });
    });

    // Persist tabs, open file chips, unsaved prompt drafts, layout, and
    // per-tab state to the server (`~/.morse/ui-state.json`).
    effect(() => {
      if (!this.uiState.ready() || this.isEmbeddedTab()) return;
      const openTabIds = this.openTabIds().filter(
        (id) => !isMentionTabId(id),
      );
      const rawActive = this.activeTabId();
      const snapshot: WorkbenchUiState = {
        version: 1,
        openTabIds,
        activeTabId: rawActive,
        draftTabs: this.draftTabs(),
        promptTabs: this.promptTabs.tabs(),
        fileTabs: this.workspaceTabs.serializeTabs(),
        activeRailView: this.layout.activeRailView(),
        sidebarOpen: this.layout.sidebarOpen(),
        sidebarWidth: this.layout.sidebarWidth(),
        rightPanel: this.layout.rightPanel(),
        rightPanelWidth: this.layout.rightPanelWidth(),
        gitLogOpen: this.layout.gitLogOpen(),
        gitDrawerTab: this.layout.gitDrawerTab(),
        gitLogHeight: this.layout.gitLogHeight(),
        terminalOpen: this.layout.terminalOpen(),
        terminalHeight: this.layout.terminalHeight(),
        activeTerminalId: this.terminalWorkbench.activeTerminalId(),
        tabStates: this.uiState.tabStates(),
      };
      untracked(() => this.uiState.scheduleSave(snapshot));
    });

    effect(() => {
      if (!this.usagePanelOpen()) return;
      if (this.loadingEngines() || this.engines().length === 0) return;
      untracked(() => {
        void this.engineCatalog.loadAllEngineQuotas(false);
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

  protected readonly isCompactViewport = this.layout.isCompactViewport;
  protected readonly useSidebarDrawer = this.layout.useSidebarDrawer;
  protected readonly useRightPanelDrawer = this.layout.useRightPanelDrawer;
  protected readonly rightPanelDrawerDragging =
    this.layout.rightPanelDrawerDragging;

  protected readonly sidebarOpen = this.layout.sidebarOpen;
  protected readonly sidebarWidth = this.layout.sidebarWidth;
  protected readonly rightPanel = this.layout.rightPanel;
  protected readonly gitPanelOpen = this.layout.gitPanelOpen;
  protected readonly filesPanelOpen = this.layout.filesPanelOpen;
  protected readonly usagePanelOpen = this.layout.usagePanelOpen;
  protected readonly rightPanelWidth = this.layout.rightPanelWidth;
  private readonly activeSessionId = computed(
    () => this.activeSession()?.id ?? null,
  );
  private readonly activeSessionCwd = computed(
    () => this.activeSession()?.cwd,
  );
  private readonly activeSessionEngineId = computed(
    () => this.activeSession()?.engineId,
  );
  private readonly activeSessionModels = computed(
    () => this.activeSession()?.models,
  );
  private readonly activeSessionModes = computed(
    () => this.activeSession()?.modes,
  );
  private readonly activeSessionThinkingLevels = computed(
    () => this.activeSession()?.thinkingLevels,
  );
  private readonly activeSessionCommands = computed(
    () => this.activeSession()?.commands,
  );
  private readonly activeSessionTabMeta = computed(
    () => {
      const active = this.activeSession();
      return active
        ? { id: active.id, title: active.title, engineId: active.engineId }
        : null;
    },
    {
      equal: (a, b) =>
        a === b ||
        (a !== null &&
          b !== null &&
          a.id === b.id &&
          a.title === b.title &&
          a.engineId === b.engineId),
    },
  );

  protected readonly activeWorkspaceCwd = computed(
    () => this.activeSessionCwd() || this.selectedCwd() || undefined,
  );
  protected readonly hasWorkspaceContext = computed(
    () =>
      this.openTabs().length > 0 ||
      this.activeFileTab() !== undefined ||
      this.activeSessionId() !== null,
  );
  protected readonly showRightPanel = computed(() => {
    const panel = this.rightPanel();
    if (!panel) return false;
    if (panel === 'prompt') return this.activePromptTab() !== undefined;
    if (panel === 'usage') return true;
    return this.showWebChrome() && this.hasWorkspaceContext();
  });
  protected readonly promptInspectorOpen = this.layout.promptInspectorOpen;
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
  protected readonly resizingSidebar = this.layout.resizingSidebar;
  protected readonly resizingRightPanel = this.layout.resizingRightPanel;
  protected readonly gitLogOpen = this.layout.gitLogOpen;
  protected readonly gitDrawerTab = this.layout.gitDrawerTab;
  protected readonly gitLogHeight = this.layout.gitLogHeight;
  protected readonly gitLogMaximized = this.layout.gitLogMaximized;
  protected readonly resizingGitLog = this.layout.resizingGitLog;
  protected readonly terminalOpen = this.layout.terminalOpen;
  protected readonly terminalHeight = this.layout.terminalHeight;
  protected readonly terminalMaximized = this.layout.terminalMaximized;
  protected readonly resizingTerminal = this.layout.resizingTerminal;
  protected readonly terminalAvailable = this.terminalWorkbench.available;
  protected readonly terminalRunningCount = this.terminalWorkbench.runningCount;
  protected readonly terminalTotalCount = this.terminalWorkbench.totalCount;
  protected readonly engines = this.engineCatalog.engines;
  protected readonly loadingEngines = this.engineCatalog.loadingEngines;
  protected readonly loadingModels = this.engineCatalog.loadingModels;
  protected readonly selectedEngineId = this.engineCatalog.selectedEngineId;
  protected readonly engineModels = this.engineCatalog.engineModels;
  protected readonly engineModes = this.engineCatalog.engineModes;
  protected readonly engineThinkingLevels =
    this.engineCatalog.engineThinkingLevels;
  protected readonly engineCommands = this.engineCatalog.engineCommands;
  protected readonly engineQuotaById = this.engineCatalog.engineQuotaById;
  protected readonly quotaLoadingById = this.engineCatalog.quotaLoadingById;
  protected readonly quotaErrorById = this.engineCatalog.quotaErrorById;
  protected readonly quotaCheckedById = this.engineCatalog.quotaCheckedById;
  protected readonly tuiActionsByEngine = this.engineCatalog.tuiActionsByEngine;
  protected readonly activeTuiModal = this.overlays.activeTuiModal;
  protected readonly editingComposerPin = this.overlays.editingComposerPin;
  protected readonly editingComposerPinTarget = computed<
    AnnotationTarget | undefined
  >(() => {
    const req = this.editingComposerPin();
    if (!req) return undefined;
    const range = pinRangeLabel(req.pin);
    const path = req.pin.kind === 'dir' ? `${req.pin.path}/` : req.pin.path;
    return range ? { path, range } : { path };
  });

  // Session state aliases backed by SessionStore
  protected readonly sessions = this.sessionStore.sessions;
  protected readonly openTabIds = this.sessionTabs.openTabIds;
  protected readonly draftTabs = this.sessionTabs.draftTabs;
  protected readonly activeTabId = this.sessionTabs.activeTabId;
  protected readonly activeSession = this.sessionStore.activeSession;
  protected readonly selectedCwd = this.sessionStore.selectedCwd;
  protected readonly loadingSession = this.sessionStore.loadingSession;
  protected readonly loadingOlderMessages =
    this.sessionStore.loadingOlderMessages;
  protected readonly reconciling = this.sessionStore.reconciling;
  protected readonly streaming = this.sessionStore.streaming;
  protected readonly activity = this.sessionStore.activity;
  protected readonly activeQueue = this.sessionStore.activeQueue;
  protected readonly activeQueuePaused = this.sessionStore.activeQueuePaused;
  protected readonly errorMessage = this.sessionStore.errorMessage;
  protected readonly activeTurnId = this.sessionStore.activeTurnId;
  protected readonly messageActionBusyId =
    this.sessionStore.messageActionBusyId;
  protected readonly userTurns = this.sessionStore.userTurns;
  protected readonly selectedModel = this.sessionStore.selectedModel;
  protected readonly selectedMode = this.sessionStore.selectedMode;
  protected readonly selectedThinking = this.sessionStore.selectedThinking;
  protected readonly deletingSessionIds = this.sessionStore.deletingSessionIds;
  protected readonly deletingProjectCwds =
    this.sessionStore.deletingProjectCwds;
  protected readonly resolvingInteractionId =
    this.sessionStore.resolvingInteractionId;
  protected readonly activePendingInteractions =
    this.sessionStore.activePendingInteractions;
  protected readonly projectPickerOptions =
    this.sessionStore.projectPickerOptions;
  protected readonly activeDisplaySessionId =
    this.sessionStore.activeDisplaySessionId;
  protected readonly activeWorkingStartedAt =
    this.sessionStore.activeWorkingStartedAt;
  protected readonly activeOutputChars = this.sessionStore.activeOutputChars;
  protected readonly activeBaselineChars =
    this.sessionStore.activeBaselineChars;
  protected readonly isFreshSession = this.sessionStore.isFreshSession;

  protected readonly availableEngineCount = computed(
    () => this.engines().filter((e) => e.available).length,
  );

  protected readonly openTabs = computed<OpenTab[]>(() => {
    const byId = new Map(this.sessions().map((s) => [s.id, s]));
    const active = this.activeSessionTabMeta();
    const drafts = this.draftTabs();
    return this.openTabIds()
      .map((id): OpenTab | null => {
        if (isPromptTabId(id)) {
          const promptTab = this.promptTabs.getTab(id);
          if (!promptTab) {
            return null;
          }
          return {
            id,
            title: promptTab.title,
            engineId: 'prompt',
            streaming: false,
            isPrompt: true,
            dirty: promptTab.draft.dirty,
            tooltip: promptTab.draft.dirty
              ? `${promptTab.tooltip} (unsaved)`
              : promptTab.tooltip,
          };
        }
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
    const activeModels = this.activeSessionModels();
    if (activeModels?.length) {
      return activeModels.map((m) => ({
        id: m.id,
        label: m.name,
        provider: m.provider,
        description: m.description,
        contextWindow: m.contextWindow,
        outputLimit: m.outputLimit,
        capabilities: m.capabilities,
      }));
    }
    const targetEngine = this.activeSessionEngineId() ?? this.selectedEngineId();
    if (
      this.engineCatalog.engineCatalogForId() === targetEngine &&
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
    const activeCommands = this.activeSessionCommands();
    if (activeCommands?.length) {
      return activeCommands;
    }
    const targetEngine = this.activeSessionEngineId() ?? this.selectedEngineId();
    if (this.engineCatalog.engineCatalogForId() === targetEngine) {
      return this.engineCommands();
    }
    return [];
  });
  protected readonly initializing = signal(true);
  protected readonly initStatus = signal('Starting Morse...');
  protected readonly previewingImage = this.overlays.previewingImage;
  protected readonly activeRailView = this.layout.activeRailView;
  protected readonly railItems = computed<ActivityRailItem[]>(() => {
    const activeSessions = this.sessions().filter((s) => s.streaming).length;
    const unreadSessions = this.notifications.unreadCount();
    const sessionAttention = activeSessions + unreadSessions;
    return [
      {
        id: 'sessions',
        label: 'Sessions',
        tooltip:
          sessionAttention > 0
            ? `Sessions (${activeSessions} running, ${unreadSessions} unread)`
            : 'Sessions',
        icon: 'sessions',
        badge: sessionAttention || undefined,
      },
      {
        id: 'prompts',
        label: 'Prompt Templates',
        tooltip: 'Prompt Templates (/commands)',
        icon: 'prompts',
      },
    ];
  });
  protected readonly activePromptTab = computed(() => {
    const id = this.activeTabId();
    return isPromptTabId(id) ? this.promptTabs.getTab(id) : undefined;
  });
  protected readonly activePromptTemplateId = computed(
    () => this.activePromptTab()?.template?.id ?? null,
  );
  protected readonly previewingPin = this.overlays.previewingPin;
  protected readonly compactConfirm = this.overlays.compactConfirm;
  protected readonly pendingPromptTemplate = this.overlays.pendingPromptTemplate;
  protected readonly promptTemplates = this.promptTemplatesStore.effectiveTemplates;
  protected readonly switchEngineModal = this.switchEngineFlow.modal;
  protected readonly availableSwitchEngines = computed(() =>
    this.engines().filter((e) => e.available),
  );
  protected readonly paletteOpen = this.overlays.paletteOpen;
  protected readonly paletteInitialQuery = this.overlays.paletteInitialQuery;
  protected readonly findInFilesOpen = this.overlays.findInFilesOpen;
  protected readonly findInFilesInitialQuery =
    this.overlays.findInFilesInitialQuery;
  protected readonly findInFilesInitialDir =
    this.overlays.findInFilesInitialDir;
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
  protected readonly keysModalOpen = this.overlays.keysModalOpen;
  protected readonly projectPickerOpen = this.overlays.projectPickerOpen;

  protected readonly modes = computed<ModelOption[]>(() => {
    const activeModes = this.activeSessionModes();
    if (activeModes?.length) {
      return activeModes.map((m) => ({
        id: m.id,
        label: m.name,
        description: m.description,
      }));
    }
    const targetEngine = this.activeSessionEngineId() ?? this.selectedEngineId();
    return this.engineCatalog.engineCatalogForId() === targetEngine
      ? this.engineModes()
      : [];
  });

  protected readonly thinkingLevels = computed<ModelOption[]>(() => {
    const activeThinking = this.activeSessionThinkingLevels();
    if (activeThinking?.length) {
      return activeThinking.map((t) => ({ id: t.id, label: t.name }));
    }
    const targetEngine = this.activeSessionEngineId() ?? this.selectedEngineId();
    return this.engineCatalog.engineCatalogForId() === targetEngine
      ? this.engineThinkingLevels()
      : [];
  });

  protected readonly activeEngineId = computed<string | null>(
    () => this.activeSessionEngineId() ?? this.selectedEngineId(),
  );

  protected readonly hasRealActiveSession = computed(() => {
    const id = this.activeSessionId();
    return (
      id !== null &&
      !id.startsWith(DRAFT_TAB_PREFIX) &&
      !id.startsWith(PENDING_SESSION_PREFIX)
    );
  });

  protected readonly usageSwitchDisabled = computed(
    () => this.streaming() || this.activeSession()?.subagent === true,
  );

  protected readonly usageSwitchDisabledReason = computed<string | null>(() => {
    if (this.activeSession()?.subagent) {
      return 'Subagent sessions are read-only.';
    }
    if (this.streaming()) {
      return 'Wait for the current response to finish before switching engines.';
    }
    return null;
  });

  protected readonly activeEngineLabel = computed(() => {
    const id = this.activeEngineId();
    if (!id) return undefined;
    return this.engines().find((e) => e.id === id)?.name ?? id;
  });

  protected readonly activeEngineCapabilities = computed(() => {
    const id = this.activeEngineId();
    if (!id) return undefined;
    return this.engines().find((e) => e.id === id)?.capabilities;
  });

  protected readonly activeEngineQuota = computed<EngineQuota | null>(() => {
    const id = this.activeEngineId();
    if (!id) return null;
    return this.engineQuotaById().get(id) ?? null;
  });

  protected readonly activeEngineQuotaLoading = computed(() => {
    const id = this.activeEngineId();
    return id ? this.quotaLoadingById().has(id) : false;
  });

  protected readonly activeEngineQuotaError = computed<string | null>(() => {
    const id = this.activeEngineId();
    return id ? (this.quotaErrorById().get(id) ?? null) : null;
  });

  protected readonly activeTuiActions = computed<EngineTuiAction[]>(() => {
    const id = this.activeSessionEngineId() ?? this.selectedEngineId();
    if (!id || this.activeEngineCapabilities()?.tui !== true) {
      return [];
    }
    return this.tuiActionsByEngine().get(id) ?? [];
  });

  protected readonly activeWorkspaceLabel = computed(() => {
    const cwd = this.activeSessionCwd() ?? this.selectedCwd();
    if (!cwd) return undefined;
    const parts = cwd.split(/[\\/]/).filter(Boolean);
    return parts.at(-1) ?? cwd;
  });

  protected readonly composerDisabled = computed(
    () => this.isFreshSession() && !this.selectedEngineId(),
  );

  protected onGlobalKeydown(event: KeyboardEvent): void {
    if (event.key !== 'Escape') {
      return;
    }
    const overlayResult = this.overlays.handleEscape(
      this.codeBlockModal.isOpen(),
    );
    if (overlayResult === 'closed') {
      event.preventDefault();
      return;
    }
    if (overlayResult === 'blocked') {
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

  protected anyModalOpen(): boolean {
    return this.overlays.hasAnyOverlay(this.codeBlockModal.isOpen());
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
    const cwd = this.activeWorkspaceCwd();
    const notificationsEnabled = this.notifications.enabled();
    return buildPaletteItems({
      shortcutAvailability: this.shortcuts.available(),
      runShortcut: (id) => this.shortcuts.run(id),
      tuiActions: this.activeTuiActions(),
      openTuiAction: (action) => this.openTuiAction(action),
      isEmbeddedTab: this.isEmbeddedTab(),
      sidebarOpen: this.sidebarOpen(),
      toggleSidebar: () => this.toggleSidebar(),
      showWebChrome: this.showWebChrome(),
      hasWorkspaceContext: this.hasWorkspaceContext(),
      usagePanelOpen: this.usagePanelOpen(),
      toggleUsagePanel: () => this.toggleUsagePanel(),
      filesPanelOpen: this.filesPanelOpen(),
      toggleFilesPanel: () => this.toggleFilesPanel(),
      gitPanelOpen: this.gitPanelOpen(),
      toggleGitPanel: () => this.toggleGitPanel(),
      gitLogOpen: this.gitLogOpen(),
      toggleGitLog: () => this.toggleGitLog(),
      openGitWorktrees: () => this.openGitDrawerTab('worktrees'),
      terminalAvailable: this.terminalAvailable(),
      terminalOpen: this.terminalOpen(),
      toggleTerminal: () => this.toggleTerminal(),
      newTerminal: () => this.openNewTerminal(),
      openPromptManager: () => this.openPromptManager(),
      reconciling: this.reconciling(),
      reconcileSessions: () => void this.onReconcileSessions(),
      notificationsEnabled,
      toggleNotifications: () =>
        this.notifications.setEnabled(!notificationsEnabled),
      canEnableBrowserNotifications:
        !this.vscode.isVsCode &&
        notificationsEnabled &&
        this.notifications.secureContext() &&
        this.notifications.permission() === 'default',
      requestBrowserNotifications: () =>
        void this.notifications.requestBrowserPermission(),
      sendTestNotification: () => this.notifications.sendTestNotification(),
      activeWorkspaceCwd: cwd,
      workspaceFiles: cwd ? this.workspaceTabs.filesFor(cwd) : [],
      openWorkspaceFile: (fileCwd, filePath) =>
        this.openWorkspaceFile(fileCwd, filePath),
      activeTabId: this.activeTabId(),
      openTabs: this.openTabs(),
      selectTab: (id) => this.onSelectTab(id),
      engines: this.engines(),
      currentSessionId: this.activeSession()?.id,
      sessions: this.sessions(),
      selectSession: (id) => void this.onSelectSession(id),
      projects: this.projectPickerOptions(),
      newSessionInProject: (projectCwd) => this.onNewSession(projectCwd),
      controlsReady: !this.composerDisabled() && !this.loadingModels(),
      models: this.models(),
      selectedModel: this.selectedModel(),
      selectModel: (id) => void this.onModelChange(id),
      modes: this.modes(),
      selectedMode: this.selectedMode(),
      selectMode: (id) => void this.onModeChange(id),
      thinkingLevels: this.thinkingLevels(),
      selectedThinking: this.selectedThinking(),
      selectThinking: (id) => void this.onThinkingChange(id),
    });
  });

  protected readonly shortcutGroups = computed<ShortcutHelpGroup[]>(() => {
    const availability = this.shortcuts.available();
    const groups = new Map<ShortcutGroup, ShortcutHelpRow[]>();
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

  async ngOnInit(): Promise<void> {
    this.sessionStream.start({
      getActiveSessionId: () => this.activeRealSessionId(),
      isStreaming: () => this.streaming(),
      onGlobalEvent: (event) => this.sessionStore.handleGlobalSessionEvent(event),
      onGlobalReconnect: () => {
        void this.sessionStore.loadSessions();
        if (this.showWebChrome()) {
          void this.terminalWorkbench.refresh();
        }
        const activeId = this.activeRealSessionId();
        if (activeId) {
          void this.onSelectSession(activeId, true);
        }
      },
      onReloadSessions: () => void this.sessionStore.loadSessions(),
      onSessionEvent: (id, event) =>
        this.sessionStore.handleSessionStreamEvent(id, event),
      onRefreshActiveSession: (id) =>
        void this.sessionStore.refreshActiveSessionQuietly(id),
    });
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
      await Promise.all([
        this.loadEngines(),
        this.sessionStore.loadSessions(),
      ]);
      this.initStatus.set('Restoring workspace...');
      const pinnedSessionId =
        this.vscode.isVsCode && this.vscode.context.surface === 'tab'
          ? this.vscode.context.sessionId
          : undefined;
      if (pinnedSessionId) {
        await this.onSelectSession(pinnedSessionId, true);
      } else {
        const persisted = await this.uiState.load();
        await this.restorePersistedTabs(persisted);
        if (this.showWebChrome()) {
          await this.terminalWorkbench.load(persisted?.activeTerminalId);
          if (this.terminalOpen() && this.terminalAvailable()) {
            void this.terminalWorkbench.ensureAtLeastOne(
              this.activeWorkspaceCwd(),
            );
          }
        }
      }
    } finally {
      this.initializing.set(false);
    }
  }

  private handleAttachSelection(selection: EditorSelectionPayload): void {
    this.pinLiveSelection(selection);
  }

  ngOnDestroy(): void {
    for (const dispose of this.vscodeDisposables) {
      dispose();
    }
    this.vscodeDisposables.length = 0;
    this.sessionStream.stop();
    this.transcriptScroll.cancelPendingFrame();
  }

  protected toggleSidebar(): void {
    if (this.isEmbeddedTab()) return;
    this.layout.toggleSidebar();
  }

  protected toggleUsagePanel(): void {
    this.layout.toggleRightPanel('usage');
  }

  protected onUsageSelectEngine(engineId: string): void {
    if (this.useRightPanelDrawer()) {
      this.closeRightPanel();
    }
    this.onSelectEngine(engineId);
  }

  protected toggleFilesPanel(): void {
    if (!this.showWebChrome() || !this.hasWorkspaceContext()) return;
    const next = this.layout.toggleRightPanel('files');
    const cwd = this.activeWorkspaceCwd();
    if (next === 'files' && cwd) {
      void this.workspaceTabs.refreshFilesIndex(cwd);
    }
  }

  protected toggleGitPanel(): void {
    if (!this.showWebChrome() || !this.hasWorkspaceContext()) return;
    this.layout.toggleRightPanel('git');
  }

  protected closeRightPanel(): void {
    this.layout.closeRightPanel();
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

  protected closeSidebarDrawer(): void {
    this.layout.closeSidebarDrawer();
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
    this.layout.startSidebarResize(event.clientX);
  }

  protected resetSidebarWidth(): void {
    this.layout.resetSidebarWidth();
  }

  protected onRightPanelResizeStart(event: PointerEvent): void {
    event.preventDefault();
    this.layout.startRightPanelResize(event.clientX);
  }

  protected resetRightPanelWidth(): void {
    this.layout.resetRightPanelWidth();
  }

  protected toggleGitLog(): void {
    if (!this.showWebChrome() || !this.hasWorkspaceContext()) return;
    this.layout.toggleGitLog();
  }

  protected setGitDrawerTab(tab: GitDrawerTab): void {
    this.layout.setGitDrawerTab(tab);
  }

  protected openGitDrawerTab(tab: GitDrawerTab): void {
    if (!this.showWebChrome() || !this.hasWorkspaceContext()) return;
    this.layout.openGitDrawerTab(tab);
  }

  protected closeGitLog(): void {
    this.layout.closeGitLog();
  }

  protected toggleGitLogMaximized(): void {
    this.layout.toggleGitLogMaximized();
  }

  protected onGitLogResizeStart(event: PointerEvent): void {
    if (this.gitLogMaximized()) return;
    event.preventDefault();
    this.layout.startGitLogResize(event.clientY);
  }

  protected resetGitLogHeight(): void {
    this.layout.resetGitLogHeight();
  }

  protected toggleTerminal(): void {
    if (!this.showWebChrome() || !this.terminalAvailable()) return;
    const opened = this.layout.toggleTerminal();
    if (opened) {
      void this.terminalWorkbench.ensureAtLeastOne(this.activeWorkspaceCwd());
    }
  }

  protected openNewTerminal(): void {
    if (!this.showWebChrome() || !this.terminalAvailable()) return;
    this.layout.openTerminal();
    void this.terminalWorkbench.createTerminal({
      cwd: this.activeWorkspaceCwd(),
    });
  }

  protected closeTerminalDrawer(): void {
    this.layout.closeTerminal();
  }

  protected toggleTerminalMaximized(): void {
    this.layout.toggleTerminalMaximized();
  }

  protected onTerminalResizeStart(event: PointerEvent): void {
    if (this.terminalMaximized()) return;
    event.preventDefault();
    this.layout.startTerminalResize(event.clientY);
  }

  protected resetTerminalHeight(): void {
    this.layout.resetTerminalHeight();
  }

  protected onSidebarResizeMove(delta: PaneResizeDelta): void {
    this.layout.handlePointerMove(delta.clientX, delta.clientY);
  }

  protected onSidebarResizeEnd(): void {
    this.layout.handlePointerUp();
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
    const prevRaw = this.activeTabId();
    const prevOwner = this.workspaceTabs.chipOwner(prevRaw) ?? prevRaw;
    if (prevRaw !== id) {
      this.saveTranscriptScroll();
    }
    if (isPromptTabId(id) || isFileTabId(id)) {
      this.activeTabId.set(id);
      return;
    }

    // When switching *from* a different tab onto a session/draft tab, restore
    // that tab's last focused file chip if it is still open.
    const comingFromOtherTab = prevOwner !== id;
    if (comingFromOtherTab) {
      const rememberedChipId = this.uiState.getTabState(id)?.activeChipId;
      if (rememberedChipId && this.workspaceTabs.getTab(rememberedChipId)) {
        if (id.startsWith(DRAFT_TAB_PREFIX)) {
          this.activateDraftTab(id);
        } else {
          void this.onSelectSession(id);
        }
        this.activeTabId.set(rememberedChipId);
        return;
      }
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
    const isDeleted = this.workspaceTabs.statusMapFor(cwd).get(path) === 'D';
    this.openWorkspaceFile(
      cwd,
      path,
      undefined,
      undefined,
      undefined,
      isDeleted ? 'unified' : undefined,
    );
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
    void this.sessionStore.loadEngineModels(engineId);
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
    this.switchEngineFlow.open(active.id, active.engineId, targetEngineId);
  }

  protected closeSwitchEngineModal(): void {
    this.switchEngineFlow.close();
  }

  protected onSwitchContextModeSelect(mode: SwitchEngineContextMode): void {
    this.switchEngineFlow.setContextMode(mode);
  }

  protected onSwitchInstructionsChange(value: string): void {
    this.switchEngineFlow.setInstructions(value);
  }

  protected onSwitchSummaryDraftChange(value: string): void {
    this.switchEngineFlow.setSummaryDraft(value);
  }

  protected runPrepareSwitchEngine(): Promise<void> {
    return this.switchEngineFlow.prepare();
  }

  protected confirmSwitchEngine(): Promise<void> {
    return this.switchEngineFlow.confirm((session) => {
      this.activeSession.set(session);
      this.selectedEngineId.set(session.engineId);
      this.selectedModel.set(session.currentModelId ?? 'default');
      this.selectedMode.set(session.currentModeId);
      this.selectedThinking.set(session.currentThinkingLevel);
      this.sessionStore.upsertSessionSummary(session);
      void this.sessionStore.loadEngineModels(session.engineId);
      this.scrollTranscriptToBottom();
    });
  }

  protected onReconcileSessions(): Promise<void> {
    return this.sessionStore.reconcileSessions();
  }

  protected onRenameSession(event: {
    id: string;
    title: string;
  }): Promise<void> {
    return this.sessionStore.renameSession(event.id, event.title);
  }

  protected onSelectSession(id: string, force = false): Promise<void> {
    return this.sessionStore.selectSession(id, force);
  }

  protected onCloseTab(id: string): void {
    this.uiState.deleteTabState(id);
    if (this.lastLayoutTabId === id) {
      this.lastLayoutTabId = null;
    }
    const { closedActive, fallbackId } = this.sessionTabs.closeTab(
      id,
      (sessionId) => this.transcriptScroll.deletePosition(sessionId),
    );
    if (closedActive) {
      if (fallbackId) {
        this.onSelectTab(fallbackId);
      } else {
        this.clearActiveView();
      }
    }
  }

  protected onCloseOtherTabs(id: string): void {
    if (this.sessionTabs.closeOtherTabs(id)) {
      this.onSelectTab(id);
    }
  }

  protected onCloseTabsToRight(id: string): void {
    if (this.sessionTabs.closeTabsToRight(id)) {
      this.onSelectTab(id);
    }
  }

  protected onCloseAllTabs(): void {
    this.sessionTabs.closeAllTabs();
    this.uiState.clearAllTabStates();
    this.lastLayoutTabId = null;
    this.clearActiveView();
  }

  protected onReorderTabs(event: TabReorderEvent): void {
    this.sessionTabs.reorderTabs(event.fromIndex, event.toIndex);
  }

  protected onDeleteSession(id: string): Promise<void> {
    return this.sessionStore.deleteSession(id);
  }

  protected onDeleteProject(cwd: string): Promise<void> {
    return this.sessionStore.deleteProject(cwd);
  }

  protected onSubmitPrompt(rawPayload: ComposerSubmitEvent): Promise<void> {
    const payload = this.applyPinsToPayload(rawPayload);
    return this.sessionStore.submitPrompt(payload);
  }

  protected onResolveInteraction(
    event: InteractionSubmitEvent,
  ): Promise<void> {
    return this.sessionStore.resolveInteraction(event);
  }

  protected onAbortTurn(): Promise<void> {
    return this.sessionStore.abortTurn();
  }

  protected onModelChange(modelId: string): Promise<void> {
    return this.sessionStore.setModel(modelId);
  }

  protected onModeChange(modeId: string): Promise<void> {
    return this.sessionStore.setMode(modeId);
  }

  protected onThinkingChange(level: string): Promise<void> {
    return this.sessionStore.setThinking(level);
  }

  protected openImagePreview(image: { src: string; name: string }): void {
    this.overlays.openImagePreview(image);
  }

  protected closeImagePreview(): void {
    this.overlays.closeImagePreview();
  }

  protected openPinPreview(pin: ParsedPinChip): void {
    this.overlays.openPinPreview(pin);
  }

  protected closePinPreview(): void {
    this.overlays.closePinPreview();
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
    await this.sessionStore.compactSession(pending.instructions);
  }

  protected onQueuePrompt(rawPayload: ComposerSubmitEvent): Promise<void> {
    const payload = this.applyPinsToPayload(rawPayload);
    return this.sessionStore.queuePrompt(payload);
  }

  protected onRemoveQueued(itemId: string): Promise<void> {
    return this.sessionStore.removeQueued(itemId);
  }

  protected onReorderQueue(event: {
    itemId: string;
    targetId: string;
  }): Promise<void> {
    return this.sessionStore.reorderQueue(event);
  }

  protected onSendQueuedNow(itemId: string): Promise<void> {
    return this.sessionStore.sendQueuedNow(itemId);
  }

  protected onContinueQueue(): Promise<void> {
    return this.sessionStore.continueQueue();
  }

  protected onContinueInterruptedAnswer(): Promise<void> {
    return this.sessionStore.continueInterruptedAnswer();
  }

  protected onRequestQuota(refresh: boolean): void {
    void this.loadEngineQuota(refresh);
  }

  protected onRefreshAllQuotas(): void {
    void this.engineCatalog.loadAllEngineQuotas(true);
  }

  protected onRefreshEngineQuota(engineId: string): void {
    void this.engineCatalog.loadEngineQuota(engineId, true);
  }

  private async loadEngineQuota(refresh: boolean): Promise<void> {
    const engineId = this.activeEngineId();
    if (!engineId || this.activeEngineCapabilities()?.quota !== true) {
      return;
    }
    await this.engineCatalog.loadEngineQuota(engineId, refresh);
  }

  protected openTuiAction(action: EngineTuiAction): void {
    const engineId = this.activeSession()?.engineId ?? this.selectedEngineId();
    if (!engineId) {
      return;
    }
    const cwd = this.activeSession()?.cwd ?? this.selectedCwd();
    if (this.vscode.isVsCode) {
      void this.terminalApi
        .openVsCodeTerminal(engineId, action.id, cwd)
        .catch((err) => {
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

  private loadEngineTuiActions(engineId: string): Promise<void> {
    return this.engineCatalog.loadEngineTuiActions(engineId);
  }

  protected openCommandPalette(initialQuery = ''): void {
    this.overlays.openCommandPalette(initialQuery);
  }

  protected closeCommandPalette(): void {
    this.overlays.closeCommandPalette();
  }

  protected onSelectPaletteItem(item: PaletteItem): void {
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
    this.overlays.openFindInFiles(
      seedQuery,
      activeTab ? fileDirName(activeTab.path) : '',
    );
  }

  protected closeFindInFiles(): void {
    this.overlays.closeFindInFiles();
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
    this.overlays.openKeysModal();
  }

  protected closeKeysModal(): void {
    this.overlays.closeKeysModal();
  }

  protected onSelectRailView(viewId: string): void {
    const view: LeftRailView = viewId === 'prompts' ? 'prompts' : 'sessions';
    if (view === 'prompts') {
      void this.promptTemplatesStore.ensureLoaded(this.activeWorkspaceCwd());
    }
    this.layout.selectRailView(view);
  }

  protected openPromptManager(): void {
    void this.promptTemplatesStore.load(this.activeWorkspaceCwd());
    this.layout.openRailView('prompts');
  }

  protected togglePromptInspector(): void {
    if (!this.activePromptTab()) return;
    this.layout.toggleRightPanel('prompt');
  }

  protected openPromptTemplateTab(tpl: PromptTemplate): void {
    this.saveTranscriptScroll();
    const tab = this.promptTabs.openTemplate(tpl);
    this.ensureTabOpen(tab.id);
    if (!this.uiState.getTabState(tab.id) && !this.useRightPanelDrawer()) {
      this.uiState.setTabState(tab.id, {
        rightPanel: 'prompt',
        gitLogOpen: false,
        gitDrawerTab: this.layout.gitDrawerTab(),
      });
    }
    this.activeTabId.set(tab.id);
    this.layout.closeSidebarDrawer();
  }

  protected openNewPromptTab(): void {
    this.saveTranscriptScroll();
    const tab = this.promptTabs.openNew();
    this.ensureTabOpen(tab.id);
    if (!this.uiState.getTabState(tab.id) && !this.useRightPanelDrawer()) {
      this.uiState.setTabState(tab.id, {
        rightPanel: 'prompt',
        gitLogOpen: false,
        gitDrawerTab: this.layout.gitDrawerTab(),
      });
    }
    this.activeTabId.set(tab.id);
    this.layout.closeSidebarDrawer();
  }

  protected openImportPromptTab(): void {
    this.saveTranscriptScroll();
    const tab = this.promptTabs.openImport();
    this.ensureTabOpen(tab.id);
    if (!this.uiState.getTabState(tab.id) && !this.useRightPanelDrawer()) {
      this.uiState.setTabState(tab.id, {
        rightPanel: 'prompt',
        gitLogOpen: false,
        gitDrawerTab: this.layout.gitDrawerTab(),
      });
    }
    this.activeTabId.set(tab.id);
    this.layout.closeSidebarDrawer();
  }

  protected onPromptSaved(event: {
    previousTabId: string;
    template: PromptTemplate;
  }): void {
    const nextTab = this.promptTabs.markSaved(
      event.previousTabId,
      event.template,
    );
    if (event.previousTabId !== nextTab.id) {
      const prevLayout = this.uiState.getTabState(event.previousTabId);
      if (prevLayout) {
        this.uiState.setTabState(nextTab.id, prevLayout);
        this.uiState.deleteTabState(event.previousTabId);
      }
      const current = this.openTabIds();
      const replaced = current.map((id) =>
        id === event.previousTabId ? nextTab.id : id,
      );
      this.sessionTabs.setOpenTabIds([...new Set(replaced)]);
      if (this.activeTabId() === event.previousTabId) {
        this.lastLayoutTabId = nextTab.id;
        this.activeTabId.set(nextTab.id);
      }
    }
  }

  protected onPromptDeleted(event: {
    tabId: string;
    template: PromptTemplate;
  }): void {
    this.onCloseTab(event.tabId);
  }

  protected onPromptTemplateDeletedFromSidebar(tpl: PromptTemplate): void {
    const tabId = this.promptTabs.findTabIdByTemplate(tpl.id);
    if (tabId) {
      this.onCloseTab(tabId);
    }
  }

  protected onUsePromptTemplate(tpl: PromptTemplate): void {
    this.layout.closeSidebarDrawer();
    if (tpl.args.length > 0) {
      this.overlays.openPromptTemplateArgs({
        template: tpl,
        attachments: [],
        isStreaming: this.streaming(),
      });
      return;
    }
    this.composerRef()?.seedDraft(`/${tpl.name}`);
  }

  protected onPromptTemplateInvoke(event: PromptTemplateInvokeEvent): void {
    this.overlays.openPromptTemplateArgs({
      template: event.template,
      rawArgs: event.rawArgs,
      attachments: event.attachments,
      isStreaming: event.isStreaming,
    });
  }

  protected closePromptTemplateArgs(): void {
    this.overlays.closePromptTemplateArgs();
  }

  protected async confirmPromptTemplateArgs(renderedText: string): Promise<void> {
    const req = this.overlays.pendingPromptTemplate();
    this.overlays.closePromptTemplateArgs();
    if (!req) return;
    this.composerRef()?.consumeTemplateDraft();
    const payload = this.applyPinsToPayload({
      text: renderedText,
      attachments: req.attachments,
    });
    if (req.isStreaming) {
      await this.sessionStore.queuePrompt(payload);
    } else {
      await this.sessionStore.submitPrompt(payload);
    }
  }

  protected pinLiveSelection(selection?: EditorSelectionPayload): void {
    const sel = selection ?? this.liveSelection();
    if (!sel) return;
    const workspaceCwd = this.activeWorkspaceCwd();
    const cwd = workspaceCwd ?? '';
    const path = (
      relativePathWithinWorkspace(sel.filePath, workspaceCwd) ??
      (sel.relativePath || sel.filePath)
    ).replace(/\\/g, '/');
    const openTab = this.workspaceTabs
      .tabs()
      .find(
        (tab) =>
          tab.cwd === cwd &&
          tab.path === path &&
          !tab.loading &&
          !tab.binary &&
          tab.content.length > 0,
      );
    this.codePins.addPin(
      this.contextSessionId(),
      cwd,
      path,
      selectionToPinRequest(sel),
      openTab ? { sourceText: openTab.content } : undefined,
    );
    this.dismissSelection(sel);
  }

  protected dismissLiveSelection(): void {
    const current = this.liveSelection();
    if (current) {
      this.dismissSelection(current);
      return;
    }
    this.liveSelection.set(null);
  }

  private dismissSelection(selection: EditorSelectionPayload): void {
    this.dismissedSelectionKey = selectionKeyOf(selection);
    this.liveSelection.set(null);
  }

  protected openProjectPicker(): void {
    if (this.isVsCode && this.vscode.context.workspaceCwd) {
      this.onNewSession(this.vscode.context.workspaceCwd);
      return;
    }
    this.overlays.openProjectPicker();
  }

  protected closeProjectPicker(): void {
    this.overlays.closeProjectPicker();
  }

  protected onChooseProjectDirectory(cwd: string): void {
    this.overlays.closeProjectPicker();
    this.onNewSession(cwd);
  }

  protected onSidebarNewSession(cwd?: string): void {
    if (cwd) {
      this.onNewSession(cwd);
      return;
    }
    this.openProjectPicker();
  }

  protected readonly formatCompactTokens = formatCompactTokenCount;

  protected onOpenTranscriptFile(event: TranscriptFileOpenEvent): void {
    this.openWorkspaceFile(
      event.cwd,
      event.path,
      event.startLine,
      undefined,
      event.endLine,
    );
  }

  protected onTranscriptScroll(): void {
    this.transcriptScroll.handleScroll(
      () => this.transcriptRef()?.nativeElement,
      () => ({
        sessionId: this.activeSession()?.id,
        firstMessageIndex: this.activeSession()?.firstMessageIndex ?? 0,
        hasMoreMessages: Boolean(this.activeSession()?.hasMoreMessages),
        loadingOlder: this.loadingOlderMessages(),
        activeTurnId: this.activeTurnId(),
        onActiveTurnChange: (id) => this.activeTurnId.set(id),
        onLoadOlder: () => void this.loadOlderMessages(),
      }),
    );
  }

  protected async loadOlderMessages(limit = MESSAGE_PAGE_SIZE): Promise<void> {
    const container = this.transcriptRef()?.nativeElement;
    const prevScrollHeight = container?.scrollHeight ?? 0;
    const prevScrollTop = container?.scrollTop ?? 0;
    const loaded = await this.sessionStore.loadOlderMessages(limit);
    if (!loaded) return;
    this.transcriptScroll.preserveScrollAfterPrepend(
      () => this.transcriptRef()?.nativeElement,
      prevScrollHeight,
      prevScrollTop,
    );
  }

  protected async scrollToTurn(id: string): Promise<void> {
    await this.transcriptScroll.scrollToTurn(
      id,
      () => this.transcriptRef()?.nativeElement,
      async () => {
        const session = this.activeSession();
        const turnMeta = session?.turns?.find((t) => t.id === id);
        const loadedFrom = session?.firstMessageIndex ?? 0;
        if (session && turnMeta && turnMeta.messageIndex < loadedFrom) {
          await this.loadOlderMessages(loadedFrom - turnMeta.messageIndex + 4);
          return true;
        }
        return false;
      },
      (nextId) => this.activeTurnId.set(nextId),
    );
  }

  protected jumpToLatest(): void {
    const turns = this.userTurns();
    this.transcriptScroll.jumpToLatest(
      this.transcriptRef()?.nativeElement,
      turns.at(-1)?.id,
      (id) => this.activeTurnId.set(id),
    );
  }

  protected formatEngineName(engineId: string | undefined): string {
    return this.engineCatalog.formatEngineName(engineId);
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

  protected cancelEditUserMessage(): void {
    this.transcriptView()?.cancelEdit();
  }

  protected submitEditUserMessage(
    message: SessionMessage,
    rawText: string,
  ): Promise<void> {
    return this.sessionStore.editUserMessage(message, rawText);
  }

  protected forkUserMessage(message: SessionMessage): Promise<void> {
    return this.sessionStore.forkUserMessage(message);
  }

  protected openNotificationSession(sessionId: string): void {
    if (this.vscode.isVsCode) {
      const title = this.sessions().find((s) => s.id === sessionId)?.title;
      this.vscode.requestOpenSessionInTab(sessionId, title);
      return;
    }
    void this.onSelectSession(sessionId);
  }

  private applyPinsToPayload(
    rawPayload: ComposerSubmitEvent,
  ): ComposerSubmitEvent {
    const scopeId = this.contextSessionId();
    const pinContext = this.codePins.formatForPrompt(scopeId);
    if (!pinContext) return rawPayload;
    this.codePins.clearSession(scopeId);
    return {
      ...rawPayload,
      text: rawPayload.text.trim()
        ? `${pinContext}\n\n${rawPayload.text}`
        : pinContext,
    };
  }

  private activateDraftTab(draftId: string): void {
    this.cancelEditUserMessage();
    const meta = this.draftTabs()[draftId];
    this.sessionStream.disconnectSession();
    this.sessionStore.clearActiveState();
    this.activeTabId.set(draftId);
    this.sessionTabs.persistActiveTab(draftId);
    this.selectedCwd.set(meta?.cwd);
    const saved = this.composerState.getControls(draftId);
    const draftEngineId = saved?.engineId ?? meta?.engineId;
    if (draftEngineId) {
      this.selectedEngineId.set(draftEngineId);
    }
    const engineId = this.selectedEngineId();
    if (engineId) {
      this.sessionStore.syncControlsForScope(draftId, engineId, null);
      void this.sessionStore.loadEngineModels(engineId);
    } else {
      this.selectedModel.set('default');
      this.selectedMode.set(undefined);
      this.selectedThinking.set(undefined);
    }
  }

  private clearActiveView(): void {
    this.sessionStream.disconnectSession();
    this.sessionStore.clearActiveState();
    this.activeTabId.set(null);
    this.sessionTabs.persistActiveTab(null);
    this.sessionStore.syncControlsForScope(
      undefined,
      this.selectedEngineId(),
      null,
    );
  }

  private setDraftTabs(drafts: Record<string, DraftTabMeta>): void {
    this.sessionTabs.setDraftTabs(drafts);
  }

  private ensureTabOpen(id: string): void {
    this.sessionTabs.ensureTabOpen(id);
  }

  private setOpenTabIds(ids: string[]): void {
    this.sessionTabs.setOpenTabIds(ids);
  }

  private async restorePersistedTabs(
    persisted: WorkbenchUiState | null,
  ): Promise<void> {
    if (persisted) {
      this.layout.applyPersistedState(persisted);
      this.promptTabs.restoreTabs(persisted.promptTabs);
      this.workspaceTabs.restoreTabs(persisted.fileTabs);
    }
    const knownIds = new Set(this.sessions().map((s) => s.id));
    const validPromptTabIds = new Set(Object.keys(this.promptTabs.tabs()));
    const validFileTabIds = new Set(
      this.workspaceTabs
        .tabs()
        .filter((tab) => !tab.mention)
        .map((tab) => tab.id),
    );
    const validOwnerIds = new Set([
      ...validPromptTabIds,
      ...validFileTabIds,
    ]);
    const targetId = this.sessionTabs.restorePersistedTabs(
      knownIds,
      persisted
        ? {
            openTabIds: persisted.openTabIds,
            activeTabId: persisted.activeTabId,
            draftTabs: persisted.draftTabs,
          }
        : undefined,
      validOwnerIds,
    );

    const savedActive = persisted?.activeTabId ?? null;
    const savedChip =
      savedActive &&
      isMentionTabId(savedActive) &&
      this.workspaceTabs.getTab(savedActive)
        ? savedActive
        : null;
    const savedChipOwner = savedChip
      ? this.workspaceTabs.chipOwner(savedChip)
      : undefined;

    const effectiveTarget = savedChipOwner ?? targetId;
    if (effectiveTarget) {
      if (isPromptTabId(effectiveTarget) || isFileTabId(effectiveTarget)) {
        this.activeTabId.set(effectiveTarget);
      } else if (effectiveTarget.startsWith(DRAFT_TAB_PREFIX)) {
        this.activateDraftTab(effectiveTarget);
      } else {
        await this.onSelectSession(effectiveTarget);
      }

      const remembered = this.uiState.getTabState(effectiveTarget);
      if (remembered) {
        this.restoringTabLayout = true;
        try {
          this.layout.applyTabLayout(remembered);
        } finally {
          this.restoringTabLayout = false;
        }
      }

      const chipToFocus =
        savedChip ??
        (remembered?.activeChipId &&
        this.workspaceTabs.getTab(remembered.activeChipId)
          ? remembered.activeChipId
          : null);
      if (chipToFocus) {
        this.activeTabId.set(chipToFocus);
      }
      this.lastLayoutTabId = effectiveTarget;
    }
    if (!this.isEmbeddedTab()) {
      this.uiState.ready.set(true);
    }
  }

  private loadEngines(): Promise<string | undefined> {
    return this.engineCatalog.loadEngines(
      this.vscode.context.defaultEngine,
      (chosen) => {
        void this.sessionStore.loadEngineModels(chosen);
      },
    );
  }

  private saveTranscriptScroll(
    sessionId: string | undefined = this.activeSession()?.id,
  ): void {
    this.transcriptScroll.save(
      sessionId,
      this.transcriptRef()?.nativeElement,
      this.activeTurnId(),
      this.activeSession()?.firstMessageIndex ?? 0,
    );
  }

  private restoreTranscriptScroll(sessionId: string): void {
    this.transcriptScroll.restore(
      sessionId,
      () => ({
        activeTabId: this.activeTabId(),
        container: this.transcriptRef()?.nativeElement,
        firstMessageIndex: this.activeSession()?.firstMessageIndex ?? 0,
        lastTurnId: this.userTurns().at(-1)?.id,
      }),
      (id) => this.activeTurnId.set(id),
    );
  }

  private scrollTranscriptToBottom(force = false): void {
    this.transcriptScroll.scrollToBottom(
      () => this.transcriptRef()?.nativeElement,
      () => this.userTurns().at(-1)?.id,
      (id) => this.activeTurnId.set(id),
      force,
    );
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
