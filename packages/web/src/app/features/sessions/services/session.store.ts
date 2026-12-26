import { Injectable, computed, inject, signal } from '@angular/core';
import type {
  EngineInfo,
  PromptAttachment,
  QueuePauseReason,
  QueuedPromptItem,
  SessionActivity,
  SessionDetail,
  SessionMessage,
  SessionQueueState,
  SessionSummary,
  SlashCommandOption,
} from '@morse/protocol';
import type {
  ComposerSubmitEvent,
  ModelOption,
} from '@features/composer/components/chat-composer/chat-composer';
import type { InteractionSubmitEvent } from '@features/transcript/components/interaction-card/interaction-card';
import type { ProjectPickerOption } from '@features/sessions/components/project-picker/project-picker';
import type { TurnMinimapItem } from '@features/transcript/components/turn-minimap/turn-minimap';
import { extractApiErrorMessage } from '@core/utils/api-error';
import { formatTurnPreview } from '@features/transcript/utils/attached-files';
import { canonicalCwdKey, normalizeDisplayCwd, projectBaseName } from '@core/utils/cwd';
import { ComposerStateService } from '@features/composer/services/composer-state.service';
import { EngineCatalogService } from './engine-catalog.service';
import { NotificationService } from '@core/notifications/notification.service';
import {
  SessionApiService,
  type GlobalSessionEvent,
  type SessionStreamEvent,
} from '@core/api/session-api.service';
import { SessionStreamService } from './session-stream.service';
import { DRAFT_TAB_PREFIX, SessionTabsService } from './session-tabs.service';
import { VsCodeBridgeService } from '@core/host/vscode-bridge.service';

export const MESSAGE_PAGE_SIZE = 30;
export const PENDING_SESSION_PREFIX = 'pending:';
export const OPTIMISTIC_USER_PREFIX = 'optimistic-user-';

export interface SessionStoreHooks {
  saveScroll(sessionId?: string): void;
  restoreScroll(sessionId: string): void;
  scrollToBottom(force?: boolean): void;
  isUserScrolledAway(): boolean;
  cancelEdit(): void;
  onDeleteScrollPosition(sessionId: string): void;
  onCloseSidebarDrawer(): void;
  onCloseTab(id: string): void;
  onSelectTabFallback(fallbackId: string): void;
  onClearActiveView(): void;
  onNewSessionFallback(): void;
  onSeedDraft(
    text: string,
    attachments: PromptAttachment[] | undefined,
    sessionId: string,
  ): void;
  getContextSessionId(): string | undefined;
  getActiveEngineCapabilities(): EngineInfo['capabilities'] | undefined;
  getModes(): readonly ModelOption[];
  getThinkingLevels(): readonly ModelOption[];
  getComposerCommands(): readonly SlashCommandOption[];
}

export interface CompactSessionRequest {
  instructions?: string;
}

@Injectable({ providedIn: 'root' })
export class SessionStore {
  private readonly api = inject(SessionApiService);
  private readonly engineCatalog = inject(EngineCatalogService);
  private readonly composerState = inject(ComposerStateService);
  private readonly sessionStream = inject(SessionStreamService);
  private readonly sessionTabs = inject(SessionTabsService);
  private readonly notifications = inject(NotificationService);
  private readonly vscode = inject(VsCodeBridgeService);

  private hooks: SessionStoreHooks = {
    saveScroll: () => {},
    restoreScroll: () => {},
    scrollToBottom: () => {},
    isUserScrolledAway: () => false,
    cancelEdit: () => {},
    onDeleteScrollPosition: () => {},
    onCloseSidebarDrawer: () => {},
    onCloseTab: () => {},
    onSelectTabFallback: () => {},
    onClearActiveView: () => {},
    onNewSessionFallback: () => {},
    onSeedDraft: () => {},
    getContextSessionId: () => undefined,
    getActiveEngineCapabilities: () => undefined,
    getModes: () => [],
    getThinkingLevels: () => [],
    getComposerCommands: () => [],
  };

  private selectSessionSeq = 0;
  private readonly pendingPromptStarts = new Set<string>();

  readonly sessions = signal<SessionSummary[]>([]);
  readonly activeSession = signal<SessionDetail | null>(null);
  readonly selectedCwd = signal<string | undefined>(undefined);
  readonly loadingSession = signal(false);
  readonly loadingOlderMessages = signal(false);
  readonly reconciling = signal(false);
  readonly streaming = signal(false);
  readonly activity = signal<SessionActivity | null>(null);
  readonly queuesBySession = signal<ReadonlyMap<string, SessionQueueState>>(
    new Map(),
  );
  readonly activeQueueState = computed<SessionQueueState | null>(() => {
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
  });
  readonly activeQueue = computed<QueuedPromptItem[]>(
    () => this.activeQueueState()?.queue ?? [],
  );
  readonly activeQueuePaused = computed<QueuePauseReason | null>(
    () => this.activeQueueState()?.paused ?? null,
  );
  readonly errorMessage = signal<string | null>(null);
  readonly activeTurnId = signal<string | null>(null);
  readonly messageActionBusyId = signal<string | null>(null);
  readonly selectedModel = signal('default');
  readonly selectedMode = signal<string | undefined>(undefined);
  readonly selectedThinking = signal<string | undefined>(undefined);
  readonly deletingSessionIds = signal<ReadonlySet<string>>(new Set());
  readonly deletingProjectCwds = signal<ReadonlySet<string>>(new Set());
  readonly resolvingInteractionId = signal<string | null>(null);
  readonly activePendingInteractions = computed(
    () => this.activeSession()?.pendingInteractions ?? [],
  );
  private readonly runStartedAtBySession = signal<Record<string, number>>({});
  private readonly runBaselineCharsBySession = signal<Record<string, number>>(
    {},
  );

  readonly userTurns = computed<TurnMinimapItem[]>(() => {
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

  readonly projectPickerOptions = computed<ProjectPickerOption[]>(() => {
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
  });

  readonly activeDisplaySessionId = computed(() => {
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

  readonly activeWorkingStartedAt = computed<number | undefined>(() => {
    const id = this.activeSession()?.id;
    return id ? this.runStartedAtBySession()[id] : undefined;
  });

  readonly activeOutputChars = computed<number>(() =>
    countAssistantOutputChars(this.activeSession()?.messages ?? []),
  );

  readonly activeBaselineChars = computed<number>(() => {
    const id = this.activeSession()?.id;
    return id ? (this.runBaselineCharsBySession()[id] ?? 0) : 0;
  });

  readonly isFreshSession = computed(() => this.activeSession() === null);

  configure(hooks: SessionStoreHooks): void {
    this.hooks = hooks;
  }

  async loadSessions(): Promise<void> {
    try {
      const list = await this.api.listSessions({ includeSubagents: true });
      this.sessions.set(list.filter((s) => this.matchesWorkspaceScope(s.cwd)));
    } catch {
      this.sessions.set([]);
    }
  }

  matchesWorkspaceScope(cwd: string | undefined): boolean {
    if (!this.vscode.isVsCode) {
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

  async reconcileSessions(): Promise<void> {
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

  async renameSession(id: string, title: string): Promise<void> {
    try {
      const updated = await this.api.renameSession(id, { title });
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

  async selectSession(id: string, force = false): Promise<void> {
    this.hooks.onCloseSidebarDrawer();
    const prevSessionId = this.activeSession()?.id;
    if (prevSessionId && prevSessionId !== id) {
      this.hooks.saveScroll(prevSessionId);
    }
    if (!force && prevSessionId === id && !this.loadingSession()) {
      const returningFromOtherTab = this.sessionTabs.activeTabId() !== id;
      if (returningFromOtherTab) {
        this.sessionTabs.ensureTabOpen(id);
        this.sessionTabs.activeTabId.set(id);
        this.sessionTabs.persistActiveTab(id);
        this.hooks.restoreScroll(id);
        if (
          !this.vscode.isVsCode &&
          (this.sessionStream.isSessionStreamDisconnected ||
            this.sessionStream.currentStreamSessionId !== id)
        ) {
          void this.sessionStream.connectSession(id);
        }
        void this.refreshActiveSessionQuietly(id);
      }
      return;
    }
    const seq = ++this.selectSessionSeq;
    this.hooks.cancelEdit();
    this.errorMessage.set(null);
    this.sessionStream.disconnectSession();
    this.streaming.set(false);
    this.activity.set(null);
    this.loadingSession.set(true);
    this.sessionTabs.ensureTabOpen(id);
    this.sessionTabs.activeTabId.set(id);
    this.sessionTabs.persistActiveTab(id);

    try {
      const detail = await this.api.getSession(id, {
        limit: MESSAGE_PAGE_SIZE,
      });
      if (
        seq !== this.selectSessionSeq ||
        this.sessionTabs.activeTabId() !== id
      ) {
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
      this.syncControlsForScope(detail.id, detail.engineId, detail);
      this.engineCatalog.selectedEngineId.set(detail.engineId);
      if (
        !detail.models?.length ||
        (!detail.commands?.length &&
          this.engineCatalog.engineCatalogForId() !== detail.engineId)
      ) {
        void this.loadEngineModels(detail.engineId);
      }
      void this.sessionStream.connectSession(id);
      this.loadingSession.set(false);
      this.hooks.restoreScroll(id);
    } catch (error) {
      if (
        seq !== this.selectSessionSeq ||
        this.sessionTabs.activeTabId() !== id
      ) {
        return;
      }
      this.loadingSession.set(false);
      this.errorMessage.set(
        error instanceof Error ? error.message : 'Failed to load session',
      );
    }
  }

  async deleteSession(id: string): Promise<void> {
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
        this.hooks.onDeleteScrollPosition(removedId);
      }
      const nextTabs = this.sessionTabs
        .openTabIds()
        .filter((tabId) => !removedIds.has(tabId));
      this.sessionTabs.setOpenTabIds(nextTabs);
      const activeId = this.activeSession()?.id;
      if (activeId && removedIds.has(activeId)) {
        const fallbackId = nextTabs[0];
        if (fallbackId) {
          void this.selectSession(fallbackId);
        } else {
          this.hooks.onNewSessionFallback();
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

  async deleteProject(cwd: string): Promise<void> {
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
        this.hooks.onDeleteScrollPosition(removedId);
      }
      const nextTabs = this.sessionTabs
        .openTabIds()
        .filter((tabId) => !removed.has(tabId));
      this.sessionTabs.setOpenTabIds(nextTabs);
      const activeId = this.activeSession()?.id;
      if (activeId && removed.has(activeId)) {
        const fallbackId = nextTabs[0];
        if (fallbackId) {
          this.hooks.onSelectTabFallback(fallbackId);
        } else {
          this.hooks.onClearActiveView();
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

  async submitPrompt(payload: ComposerSubmitEvent): Promise<void> {
    this.errorMessage.set(null);
    const chosenModel = this.selectedModel();
    const chosenMode = this.selectedMode();
    const chosenThinking = this.selectedThinking();
    const nowIso = new Date().toISOString();
    const optimisticText = payload.text.trim();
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
    const activeDraftId = this.sessionTabs.activeTabId();
    const pendingId =
      activeDraftId ?? `${PENDING_SESSION_PREFIX}${Date.now()}`;
    let createdSessionId: string | null = null;

    try {
      if (!current) {
        const engineId = this.engineCatalog.selectedEngineId();
        if (!engineId) {
          return;
        }
        const optimisticTitle = (
          payload.text.trim() ||
          payload.attachments[0]?.name ||
          'New session'
        ).slice(0, 64);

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
        this.hooks.scrollToBottom(true);

        current = await this.api.createSession({
          engineId,
          ...(this.selectedCwd() ? { cwd: this.selectedCwd() } : {}),
        });
        createdSessionId = current.id;
        this.pendingPromptStarts.add(current.id);

        const stillOnPending = this.activeSession()?.id === pendingId;
        if (activeDraftId?.startsWith(DRAFT_TAB_PREFIX)) {
          this.sessionTabs.promoteDraftTab(activeDraftId, current.id);
        } else {
          this.sessionTabs.ensureTabOpen(current.id);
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
          this.sessionTabs.activeTabId.set(current.id);
          this.sessionTabs.persistActiveTab(current.id);
          this.startSessionRunClock(current.id, hydratedSession.messages);
          this.syncControlsForScope(current.id, current.engineId, current);
          this.activity.set({
            sessionId: current.id,
            status: 'thinking',
            detail: 'Sending prompt...',
          });
          await this.sessionStream.connectSession(current.id);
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
        this.hooks.scrollToBottom(true);
      }

      this.pendingPromptStarts.add(current.id);
      try {
        await this.api.sendPrompt(current.id, {
          text: payload.text,
          ...(payload.attachments.length > 0
            ? { attachments: payload.attachments }
            : {}),
          model: this.selectedModel(),
          ...(this.hooks.getModes().length > 0 && this.selectedMode()
            ? { mode: this.selectedMode() }
            : {}),
          ...(this.hooks.getThinkingLevels().length > 0 &&
          this.selectedThinking()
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
      if (
        creatingNew &&
        !createdSessionId &&
        this.activeSession()?.id === pendingId
      ) {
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

  async resolveInteraction(event: InteractionSubmitEvent): Promise<void> {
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

  async abortTurn(): Promise<void> {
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

  async setModel(modelId: string): Promise<void> {
    const current = this.activeSession();
    const targetScopeId = current?.id ?? this.hooks.getContextSessionId();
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

  async setMode(modeId: string): Promise<void> {
    const current = this.activeSession();
    const targetScopeId = current?.id ?? this.hooks.getContextSessionId();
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

  async setThinking(level: string): Promise<void> {
    const current = this.activeSession();
    const targetScopeId = current?.id ?? this.hooks.getContextSessionId();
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

  async compactSession(instructions?: string): Promise<void> {
    const active = this.activeSession();
    if (!active) return;
    if (this.streaming()) {
      try {
        const state = await this.api.enqueuePrompt(active.id, {
          text: 'Compact context',
          compaction: instructions ? { instructions } : {},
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
      await this.api.compactSession(active.id, instructions);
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

  async queuePrompt(payload: ComposerSubmitEvent): Promise<void> {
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
        ...(this.hooks.getModes().length > 0 && chosenMode
          ? { mode: chosenMode }
          : {}),
        ...(this.hooks.getThinkingLevels().length > 0 && chosenThinking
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

  async removeQueued(itemId: string): Promise<void> {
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

  async reorderQueue(event: {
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

  async sendQueuedNow(itemId: string): Promise<void> {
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

  async continueQueue(): Promise<void> {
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

  async continueInterruptedAnswer(): Promise<void> {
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

  async loadOlderMessages(limit = MESSAGE_PAGE_SIZE): Promise<boolean> {
    const session = this.activeSession();
    if (
      !session ||
      !session.hasMoreMessages ||
      this.loadingOlderMessages()
    ) {
      return false;
    }
    const before = session.firstMessageIndex ?? 0;
    if (before <= 0) {
      return false;
    }

    this.loadingOlderMessages.set(true);
    try {
      const page = await this.api.getSessionMessages(session.id, {
        limit,
        before,
        ...(session.messages[0]?.id
          ? { beforeId: session.messages[0].id }
          : {}),
      });
      if (this.activeSession()?.id !== session.id) {
        return false;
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
      return true;
    } catch {
      return false;
    } finally {
      this.loadingOlderMessages.set(false);
    }
  }

  async editUserMessage(
    message: SessionMessage,
    rawText: string,
  ): Promise<void> {
    const session = this.activeSession();
    if (!session || this.messageActionBusyId() !== null) return;
    const text = rawText.trim();
    if (!text && !message.attachments?.length) {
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
    this.hooks.cancelEdit();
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
    this.hooks.scrollToBottom(true);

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

  async forkUserMessage(message: SessionMessage): Promise<void> {
    const session = this.activeSession();
    if (
      !session ||
      this.streaming() ||
      this.messageActionBusyId() !== null ||
      this.hooks.getActiveEngineCapabilities()?.messageFork !== true
    ) {
      return;
    }

    this.hooks.cancelEdit();
    this.errorMessage.set(null);
    this.messageActionBusyId.set(message.id);
    try {
      const result = await this.api.forkSessionMessage(session.id, {
        messageId: message.id,
      });
      this.upsertSessionSummary(result.session);
      await this.selectSession(result.session.id, true);
      this.hooks.onSeedDraft(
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

  upsertSessionSummary(session: SessionSummary): void {
    this.sessions.update((list) => {
      const exists = list.some((s) => s.id === session.id);
      const next = exists
        ? list.map((s) => (s.id === session.id ? session : s))
        : [session, ...list];
      return [...next].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    });
  }

  syncControlsForScope(
    scopeId: string | undefined,
    engineId: string | null,
    detail: SessionDetail | null | undefined,
  ): void {
    const saved = this.composerState.getControls(scopeId);
    const resolved = this.engineCatalog.resolveControlsForScope(
      engineId,
      detail,
      saved,
    );
    this.selectedModel.set(resolved.modelId);
    this.selectedMode.set(resolved.modeId);
    this.selectedThinking.set(resolved.thinkingLevel);
  }

  loadEngineModels(engineId: string): Promise<void> {
    return this.engineCatalog.loadEngineModels(engineId, {
      onLoaded: () => {
        const active = this.activeSession();
        const targetEngine =
          active?.engineId ?? this.engineCatalog.selectedEngineId();
        if (targetEngine === engineId) {
          this.syncControlsForScope(
            this.hooks.getContextSessionId(),
            engineId,
            active,
          );
        }
      },
      onError: (message) => {
        this.errorMessage.set(message);
      },
    });
  }

  handleGlobalSessionEvent(event: GlobalSessionEvent): void {
    if (!this.vscode.isVsCode) {
      this.notifications.handleEvent(event);
    }
    if (event.type === 'session/upsert') {
      if (!this.matchesWorkspaceScope(event.session.cwd)) {
        return;
      }
      const incoming =
        this.pendingPromptStarts.has(event.session.id) &&
        !event.session.streaming
          ? { ...event.session, streaming: true }
          : event.session;
      this.upsertSessionSummary(incoming);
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
        if (
          Boolean(active.streaming) !== isStreaming ||
          active.title !== incoming.title
        ) {
          this.activeSession.set({
            ...active,
            title: incoming.title,
            streaming: isStreaming,
          });
        }
        if (isStreaming && !this.streaming()) {
          this.streaming.set(true);
          if (
            !this.vscode.isVsCode &&
            (this.sessionStream.isSessionStreamDisconnected ||
              this.sessionStream.currentStreamSessionId !== incoming.id)
          ) {
            void this.sessionStream.connectSession(incoming.id);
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
      if (this.sessionTabs.openTabIds().includes(event.id)) {
        this.hooks.onCloseTab(event.id);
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
              this.syncControlsForScope(detail.id, detail.engineId, detail);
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

  handleSessionStreamEvent(id: string, event: SessionStreamEvent): void {
    if (event.type === 'session/message') {
      this.upsertMessage(event.message);
      if (
        event.message.role === 'assistant' &&
        event.message.steps?.some((s) => s.status === 'running') &&
        !this.streaming()
      ) {
        this.streaming.set(true);
        this.setSessionStreaming(id, true);
        this.startSessionRunClock(id, this.activeSession()?.messages ?? []);
      }
      if (!this.hooks.isUserScrolledAway()) {
        this.hooks.scrollToBottom();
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
          this.startSessionRunClock(id, this.activeSession()?.messages ?? []);
        }
      }
      if (!this.hooks.isUserScrolledAway()) {
        this.hooks.scrollToBottom();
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
  }

  async refreshActiveSessionQuietly(id: string): Promise<void> {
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
        this.engineCatalog.selectedEngineId.set(detail.engineId);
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
        !this.vscode.isVsCode &&
        (this.sessionStream.isSessionStreamDisconnected ||
          this.sessionStream.currentStreamSessionId !== id)
      ) {
        void this.sessionStream.connectSession(id);
      }
      if (
        !this.hooks.isUserScrolledAway() &&
        (detail.messages.length !== prevCount ||
          detail.messages.at(-1)?.text !== prevLastText)
      ) {
        this.hooks.scrollToBottom();
      }
    } catch {
      // Best-effort quiet refresh
    }
  }

  applyQueueState(state: SessionQueueState): void {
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

  setSessionStreaming(id: string, streaming: boolean): void {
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

  clearActiveState(): void {
    this.activeSession.set(null);
    this.loadingSession.set(false);
    this.streaming.set(false);
    this.activity.set(null);
    this.errorMessage.set(null);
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
