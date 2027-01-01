import { Injectable, computed, inject, signal, untracked } from '@angular/core';
import type {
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
import type { ComposerSubmitEvent } from '@features/composer/models/composer.models';
import type { ModelOption } from '@shared/domain/model-option';
import type {
  InteractionSubmitEvent,
  TurnMinimapItem,
} from '@shared/domain/session-ui-events';
import type { ProjectPickerOption } from '@features/sessions/models/session.models';
import { extractApiErrorMessage } from '@core/utils/api-error';
import { formatTurnPreview } from '@shared/domain/attached-files';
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
import { SessionRunClockService } from './session-run-clock.service';
import { DRAFT_TAB_PREFIX, SessionTabsService } from './session-tabs.service';
import { VsCodeBridgeService } from '@core/host/vscode-bridge.service';
import { isFileTabId } from '@shared/domain/workspace-paths';
import { TranscriptScrollService } from '@shared/services/transcript-scroll/transcript-scroll.service';
import { WorkspaceTabsService } from '@features/workspace/services/workspace-tabs.service';
import {
  applySessionInteractionRequested,
  applySessionInteractionResolved,
  applySessionMessageDelta,
  applySessionQueueState,
  collectSessionTreeIds,
  countAssistantOutputChars,
  hasRunningTraceStep,
  mergeSessionControlsUpdate,
  removeOptimisticUserMessage,
  setSessionStreamingFlag,
  upsertSessionMessage,
  upsertSessionSummaryInList,
} from '../utils/session-reducers';

export const MESSAGE_PAGE_SIZE = 30;
export const PENDING_SESSION_PREFIX = 'pending:';
export const OPTIMISTIC_USER_PREFIX = 'optimistic-user-';

export type SessionUiIntentPayload =
  | { kind: 'close-sidebar-drawer' }
  | { kind: 'restore-scroll'; sessionId: string }
  | { kind: 'cancel-edit' }
  | { kind: 'scroll-to-bottom'; force: boolean }
  | { kind: 'close-tab'; id: string }
  | { kind: 'select-tab'; id: string }
  | { kind: 'clear-active-view' }
  | { kind: 'new-session' }
  | {
      kind: 'seed-draft';
      text: string;
      attachments?: PromptAttachment[];
      sessionId: string;
    };

export type SessionUiIntent = SessionUiIntentPayload & { seq: number };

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
  private readonly transcriptScroll = inject(TranscriptScrollService);
  private readonly workspaceTabs = inject(WorkspaceTabsService);
  private readonly runClock = inject(SessionRunClockService);

  private selectSessionSeq = 0;
  private intentSeq = 0;
  private readonly pendingPromptStarts = new Set<string>();
  private readonly uiIntentsState = signal<readonly SessionUiIntent[]>([]);

  readonly uiIntents = this.uiIntentsState.asReadonly();

  readonly sessions = signal<SessionSummary[]>([]);
  readonly activeSession = signal<SessionDetail | null>(null);
  readonly selectedCwd = signal<string | undefined>(undefined);
  readonly loadingSession = signal(false);
  readonly loadingOlderMessages = signal(false);
  readonly reconciling = signal(false);
  readonly streaming = signal(false);
  readonly activity = signal<SessionActivity | null>(null);
  readonly stoppingTaskIds = signal<ReadonlySet<string>>(new Set());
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

  private readonly activeSessionId = computed(
    () => this.activeSession()?.id ?? null,
  );
  private readonly activeTurnsRaw = computed(
    () => this.activeSession()?.turns,
  );
  private readonly activeMessageCount = computed(
    () => this.activeSession()?.messages.length ?? 0,
  );

  readonly userTurns = computed<TurnMinimapItem[]>(() => {
    const sessionId = this.activeSessionId();
    const turns = this.activeTurnsRaw();
    const count = this.activeMessageCount();
    void count;
    if (!sessionId) return [];
    const messages = untracked(() => this.activeSession()?.messages ?? []);
    if (turns && turns.length > 0) {
      const msgById = new Map(messages.map((m) => [m.id, m]));
      return turns.map((t) => {
        const msg = msgById.get(t.id);
        return {
          id: t.id,
          text: msg
            ? formatTurnPreview(msg.text, msg.attachments)
            : formatTurnPreview(t.text),
        };
      });
    }
    return messages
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

  readonly activeWorkingStartedAt = computed<number | undefined>(() =>
    this.runClock.startedAtFor(this.activeSession()?.id),
  );

  readonly activeOutputChars = computed<number>(() =>
    countAssistantOutputChars(this.activeSession()?.messages ?? []),
  );

  readonly activeBaselineChars = computed<number>(() =>
    this.runClock.baselineCharsFor(this.activeSession()?.id),
  );

  readonly isFreshSession = computed(() => this.activeSession() === null);

  readonly contextSessionId = computed<string | undefined>(() => {
    const tabId = this.sessionTabs.activeTabId();
    if (tabId && isFileTabId(tabId)) {
      const tab = this.workspaceTabs.getTab(tabId);
      if (tab?.mention && tab.sessionId) {
        return tab.sessionId;
      }
      return this.activeSession()?.id;
    }
    if (tabId) {
      return tabId;
    }
    return this.activeSession()?.id;
  });

  private readonly activeEngineId = computed<string | null>(
    () =>
      this.activeSession()?.engineId ?? this.engineCatalog.selectedEngineId(),
  );

  readonly activeEngineCapabilities = computed(
    () => {
      const id = this.activeEngineId();
      if (!id) return undefined;
      return this.engineCatalog.engines().find((e) => e.id === id)?.capabilities;
    },
  );

  readonly composerModes = computed<ModelOption[]>(() => {
    const activeModes = this.activeSession()?.modes;
    if (activeModes?.length) {
      return activeModes.map((m) => ({
        id: m.id,
        label: m.name,
        description: m.description,
      }));
    }
    const targetEngine = this.activeEngineId();
    return this.engineCatalog.engineCatalogForId() === targetEngine
      ? this.engineCatalog.engineModes()
      : [];
  });

  readonly composerThinkingLevels = computed<ModelOption[]>(() => {
    const activeThinking = this.activeSession()?.thinkingLevels;
    if (activeThinking?.length) {
      return activeThinking.map((t) => ({ id: t.id, label: t.name }));
    }
    const targetEngine = this.activeEngineId();
    return this.engineCatalog.engineCatalogForId() === targetEngine
      ? this.engineCatalog.engineThinkingLevels()
      : [];
  });

  readonly composerCommands = computed<SlashCommandOption[]>(() => {
    const activeCommands = this.activeSession()?.commands;
    if (activeCommands?.length) {
      return activeCommands;
    }
    const targetEngine = this.activeEngineId();
    if (this.engineCatalog.engineCatalogForId() === targetEngine) {
      return this.engineCatalog.engineCommands();
    }
    return [];
  });

  consumeUiIntents(): readonly SessionUiIntent[] {
    const intents = this.uiIntentsState();
    if (intents.length > 0) {
      this.uiIntentsState.set([]);
    }
    return intents;
  }

  emitUiIntent(intent: SessionUiIntentPayload): void {
    this.intentSeq += 1;
    const seq = this.intentSeq;
    this.uiIntentsState.update((list) => [...list, { ...intent, seq }]);
  }

  markPromptStartPending(id: string): void {
    this.pendingPromptStarts.add(id);
  }

  unmarkPromptStartPending(id: string): void {
    this.pendingPromptStarts.delete(id);
  }

  private requestAutoScroll(): void {
    if (this.transcriptScroll.isUserScrolledAway) {
      return;
    }
    this.emitUiIntent({ kind: 'scroll-to-bottom', force: false });
  }

  private requestScrollToBottom(force = true): void {
    this.emitUiIntent({ kind: 'scroll-to-bottom', force });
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

  async stopBackgroundTask(
    sessionId: string,
    taskId: string,
    force = false,
  ): Promise<void> {
    const key = `${sessionId}:${taskId}`;
    this.stoppingTaskIds.update((prev) => {
      const next = new Set(prev);
      next.add(key);
      return next;
    });
    try {
      const result = await this.api.stopBackgroundTask(sessionId, taskId, {
        ...(force ? { force: true } : {}),
      });
      if (!result.ok) {
        this.errorMessage.set(
          result.message ?? 'Failed to stop background task',
        );
      } else if (this.activeSession()?.id === sessionId) {
        await this.refreshActiveSessionQuietly(sessionId);
      }
    } catch (error) {
      this.errorMessage.set(
        extractApiErrorMessage(error, 'Failed to stop background task'),
      );
    } finally {
      this.stoppingTaskIds.update((prev) => {
        if (!prev.has(key)) return prev;
        const next = new Set(prev);
        next.delete(key);
        return next;
      });
    }
  }

  async selectSession(id: string, force = false): Promise<void> {
    this.emitUiIntent({ kind: 'close-sidebar-drawer' });
    const prevSessionId = this.activeSession()?.id;
    if (!force && prevSessionId === id && !this.loadingSession()) {
      const returningFromOtherTab = this.sessionTabs.activeTabId() !== id;
      if (returningFromOtherTab) {
        this.sessionTabs.ensureTabOpen(id);
        this.sessionTabs.activeTabId.set(id);
        this.sessionTabs.persistActiveTab(id);
        this.emitUiIntent({ kind: 'restore-scroll', sessionId: id });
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
    this.emitUiIntent({ kind: 'cancel-edit' });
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
        this.runClock.start(id, detail.messages);
      } else {
        this.runClock.stop(id);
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
      this.emitUiIntent({ kind: 'restore-scroll', sessionId: id });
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
        this.transcriptScroll.deletePosition(removedId);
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
          this.emitUiIntent({ kind: 'new-session' });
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
        this.transcriptScroll.deletePosition(removedId);
      }
      const nextTabs = this.sessionTabs
        .openTabIds()
        .filter((tabId) => !removed.has(tabId));
      this.sessionTabs.setOpenTabIds(nextTabs);
      const activeId = this.activeSession()?.id;
      if (activeId && removed.has(activeId)) {
        const fallbackId = nextTabs[0];
        if (fallbackId) {
          this.emitUiIntent({ kind: 'select-tab', id: fallbackId });
        } else {
          this.emitUiIntent({ kind: 'clear-active-view' });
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
        this.requestScrollToBottom(true);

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
          this.runClock.start(current.id, hydratedSession.messages);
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
        this.runClock.start(
          current.id,
          this.activeSession()?.messages ?? [],
        );
        this.activity.set({
          sessionId: current.id,
          status: 'thinking',
          detail: 'Sending prompt...',
        });
        this.requestScrollToBottom(true);
      }

      this.pendingPromptStarts.add(current.id);
      try {
        await this.api.sendPrompt(current.id, {
          text: payload.text,
          ...(payload.attachments.length > 0
            ? { attachments: payload.attachments }
            : {}),
          model: this.selectedModel(),
          ...(this.composerModes().length > 0 && this.selectedMode()
            ? { mode: this.selectedMode() }
            : {}),
          ...(this.composerThinkingLevels().length > 0 &&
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

  async abortTurn(force = false): Promise<void> {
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
      const result = await this.api.abortSession(
        current.id,
        force ? { force: true } : {},
      );
      if (result && !result.guaranteed && result.message) {
        this.errorMessage.set(result.message);
      }
    } catch (error) {
      this.errorMessage.set(
        error instanceof Error ? error.message : 'Failed to abort session',
      );
    } finally {
      this.streaming.set(false);
      this.activity.set(null);
      this.setSessionStreaming(current.id, false);
      this.runClock.stop(current.id);
    }
  }

  async setModel(modelId: string): Promise<void> {
    const current = this.activeSession();
    const targetScopeId = current?.id ?? this.contextSessionId();
    const prevModel = this.selectedModel();
    const prevSavedModel = this.composerState.getControls(targetScopeId)?.modelId;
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
      this.composerState.patchControls(targetScopeId, {
        modelId: prevSavedModel,
      });
      if (this.activeSession()?.id === current.id) {
        this.selectedModel.set(prevModel);
      }
      this.errorMessage.set(
        extractApiErrorMessage(error, 'Failed to change model'),
      );
    }
  }

  async setMode(modeId: string): Promise<void> {
    const current = this.activeSession();
    const targetScopeId = current?.id ?? this.contextSessionId();
    const prevMode = this.selectedMode();
    const prevSavedMode = this.composerState.getControls(targetScopeId)?.modeId;
    this.selectedMode.set(modeId);
    this.composerState.patchControls(targetScopeId, { modeId });
    if (!current) {
      return;
    }

    try {
      const updated = await this.api.setSessionMode(current.id, { modeId });
      this.mergeSessionControls(current.id, updated);
    } catch (error) {
      this.composerState.patchControls(targetScopeId, {
        modeId: prevSavedMode,
      });
      if (this.activeSession()?.id === current.id) {
        this.selectedMode.set(prevMode);
      }
      this.errorMessage.set(
        extractApiErrorMessage(error, 'Failed to change mode'),
      );
    }
  }

  async setThinking(level: string): Promise<void> {
    const current = this.activeSession();
    const targetScopeId = current?.id ?? this.contextSessionId();
    const prevThinking = this.selectedThinking();
    const prevSavedThinking =
      this.composerState.getControls(targetScopeId)?.thinkingLevel;
    this.selectedThinking.set(level);
    this.composerState.patchControls(targetScopeId, { thinkingLevel: level });
    if (!current) {
      return;
    }

    try {
      const updated = await this.api.setSessionThinking(current.id, { level });
      this.mergeSessionControls(current.id, updated);
    } catch (error) {
      this.composerState.patchControls(targetScopeId, {
        thinkingLevel: prevSavedThinking,
      });
      if (this.activeSession()?.id === current.id) {
        this.selectedThinking.set(prevThinking);
      }
      this.errorMessage.set(
        extractApiErrorMessage(error, 'Failed to change thinking level'),
      );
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
        ...(this.composerModes().length > 0 && chosenMode
          ? { mode: chosenMode }
          : {}),
        ...(this.composerThinkingLevels().length > 0 && chosenThinking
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

  upsertSessionSummary(session: SessionSummary): void {
    this.sessions.update((list) => upsertSessionSummaryInList(list, session));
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
            this.contextSessionId(),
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
        this.runClock.start(incoming.id, activeMessages);
      } else {
        this.runClock.stop(incoming.id);
      }
      const active = this.activeSession();
      if (active && active.id === incoming.id) {
        const isStreaming = Boolean(incoming.streaming);
        const nextBg = Boolean(incoming.backgroundActive);
        const nextSubagents = incoming.activeSubagents;
        const nextTasks = incoming.backgroundTasks;
        if (
          Boolean(active.streaming) !== isStreaming ||
          Boolean(active.backgroundActive) !== nextBg ||
          active.activeSubagents !== nextSubagents ||
          active.backgroundTasks !== nextTasks ||
          active.title !== incoming.title
        ) {
          this.activeSession.set({
            ...active,
            title: incoming.title,
            streaming: isStreaming,
            backgroundActive: nextBg ? true : undefined,
            activeSubagents: nextSubagents,
            backgroundTasks: nextTasks,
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
        this.emitUiIntent({ kind: 'close-tab', id: event.id });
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
                this.runClock.start(detail.id, detail.messages);
              } else {
                this.runClock.stop(detail.id);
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
    if (event.type === 'session/snapshot') {
      this.applySessionSnapshot(id, event.detail);
      return;
    }
    if (event.type === 'session/message') {
      this.upsertMessage(event.message);
      if (
        event.message.role === 'assistant' &&
        hasRunningTraceStep(event.message) &&
        !this.streaming()
      ) {
        this.streaming.set(true);
        this.setSessionStreaming(id, true);
        this.runClock.start(id, this.activeSession()?.messages ?? []);
      }
      this.requestAutoScroll();
    } else if (event.type === 'session/message-delta') {
      const current = this.activeSession();
      if (!current || current.id !== id) {
        return;
      }
      const next = applySessionMessageDelta(current, event.delta);
      if (next === null) {
        void this.refreshActiveSessionQuietly(id);
        return;
      }
      if (next !== current) {
        this.activeSession.set(next);
      }
      if (
        !this.streaming() &&
        (event.delta.kind === 'text_delta' ||
          event.delta.kind === 'thought_delta' ||
          (event.delta.kind === 'step_upsert' &&
            event.delta.step.status === 'running'))
      ) {
        this.streaming.set(true);
        this.setSessionStreaming(id, true);
        this.runClock.start(id, next.messages);
      }
      this.requestAutoScroll();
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
          this.runClock.start(id, this.activeSession()?.messages ?? []);
        }
      }
      this.requestAutoScroll();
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
      this.activeSession.update((current) =>
        current && current.id === id
          ? applySessionInteractionRequested(current, event.interaction)
          : current,
      );
    } else if (event.type === 'interaction/resolved') {
      this.activeSession.update((current) =>
        current && current.id === id
          ? applySessionInteractionResolved(current, event.interactionId)
          : current,
      );
      if (this.resolvingInteractionId() === event.interactionId) {
        this.resolvingInteractionId.set(null);
      }
    } else if (event.type === 'turn/done') {
      this.streaming.set(false);
      this.activity.set(null);
      this.setSessionStreaming(id, false);
      this.runClock.stop(id);
      void this.loadSessions();
    } else if (event.type === 'turn/error') {
      this.streaming.set(false);
      this.activity.set(null);
      this.setSessionStreaming(id, false);
      this.runClock.stop(id);
      this.errorMessage.set(event.message);
    }
  }

  private applySessionSnapshot(id: string, detail: SessionDetail): void {
    const current = this.activeSession();
    if (!current || current.id !== id) {
      return;
    }
    const prevCount = current.messages.length;
    const prevLastText = current.messages.at(-1)?.text;
    const prevEngineId = current.engineId;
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
      this.runClock.start(id, detail.messages);
    } else {
      this.activity.set(null);
      this.runClock.stop(id);
    }
    if (
      detail.messages.length !== prevCount ||
      detail.messages.at(-1)?.text !== prevLastText
    ) {
      this.requestAutoScroll();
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
      this.applySessionSnapshot(id, detail);
      if (
        !this.vscode.isVsCode &&
        (this.sessionStream.isSessionStreamDisconnected ||
          this.sessionStream.currentStreamSessionId !== id)
      ) {
        void this.sessionStream.connectSession(id);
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
        ? applySessionQueueState(cur, state)
        : cur,
    );
  }

  setSessionStreaming(id: string, streaming: boolean): void {
    this.sessions.update((list) =>
      setSessionStreamingFlag(list, id, streaming),
    );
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
        ? mergeSessionControlsUpdate(session, updated)
        : session,
    );
  }

  private collectSessionTreeIds(rootId: string): Set<string> {
    return collectSessionTreeIds(this.sessions(), rootId);
  }

  private removeOptimisticMessage(optimisticId: string): void {
    this.activeSession.update((session) =>
      session ? removeOptimisticUserMessage(session, optimisticId) : session,
    );
  }

  private upsertMessage(message: SessionMessage): void {
    this.activeSession.update((session) =>
      session
        ? upsertSessionMessage(session, message, OPTIMISTIC_USER_PREFIX)
        : session,
    );
  }
}
