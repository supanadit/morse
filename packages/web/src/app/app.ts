import {
  ChangeDetectionStrategy,
  Component,
  HostListener,
  type ElementRef,
  OnDestroy,
  OnInit,
  computed,
  inject,
  signal,
  viewChild,
} from '@angular/core';
import type {
  EngineInfo,
  SessionActivity,
  SessionDetail,
  SessionMessage,
  SessionSummary,
} from '@morse/protocol';
import {
  ChatComposer,
  type ModelOption,
} from './components/chat-composer/chat-composer';
import { SessionSidebar } from './components/session-sidebar/session-sidebar';
import {
  TurnMinimap,
  type TurnMinimapItem,
} from './components/turn-minimap/turn-minimap';
import { TurnTrace } from './components/turn-trace/turn-trace';
import { MorseApiService } from './services/morse-api.service';
import { renderMarkdown } from './utils/markdown';

const MESSAGE_PAGE_SIZE = 30;

export interface OpenTab {
  id: string;
  title: string;
  engineId: string;
  streaming: boolean;
}

@Component({
  selector: 'app-root',
  standalone: true,
  imports: [SessionSidebar, ChatComposer, TurnMinimap, TurnTrace],
  templateUrl: './app.html',
  styleUrl: './app.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class App implements OnInit, OnDestroy {
  private readonly api = inject(MorseApiService);
  private unsubscribeStream?: () => void;
  private scrollRafId: number | null = null;

  private readonly transcriptRef =
    viewChild<ElementRef<HTMLElement>>('transcriptEl');
  private readonly sidebarRef = viewChild(SessionSidebar);

  protected readonly sidebarOpen = signal(true);
  protected readonly engines = signal<EngineInfo[]>([]);
  protected readonly loadingEngines = signal(true);
  protected readonly selectedEngineId = signal<string | null>(null);
  private readonly engineCatalogForId = signal<string | null>(null);
  protected readonly engineModels = signal<ModelOption[]>([]);
  protected readonly engineModes = signal<ModelOption[]>([]);
  protected readonly engineThinkingLevels = signal<ModelOption[]>([]);

  protected readonly sessions = signal<SessionSummary[]>([]);
  protected readonly openTabIds = signal<string[]>([]);
  protected readonly activeSession = signal<SessionDetail | null>(null);
  protected readonly selectedCwd = signal<string | undefined>(undefined);
  protected readonly loadingSession = signal(false);
  protected readonly loadingOlderMessages = signal(false);
  protected readonly reconciling = signal(false);
  protected readonly streaming = signal(false);
  protected readonly activity = signal<SessionActivity | null>(null);
  protected readonly errorMessage = signal<string | null>(null);
  protected readonly activeTurnId = signal<string | null>(null);

  protected readonly userTurns = computed<TurnMinimapItem[]>(() => {
    const session = this.activeSession();
    if (!session) return [];
    if (session.turns && session.turns.length > 0) {
      return session.turns.map((t) => ({ id: t.id, text: t.text }));
    }
    return session.messages
      .filter((m) => m.role === 'user')
      .map((m) => ({ id: m.id, text: m.text }));
  });

  protected readonly availableEngineCount = computed(
    () => this.engines().filter((e) => e.available).length,
  );

  protected readonly openTabs = computed<OpenTab[]>(() => {
    const byId = new Map(this.sessions().map((s) => [s.id, s]));
    const active = this.activeSession();
    return this.openTabIds()
      .map((id) => {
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
      return active.models.map((m) => ({ id: m.id, label: m.name }));
    }
    const targetEngine = active?.engineId ?? this.selectedEngineId();
    if (
      this.engineCatalogForId() === targetEngine &&
      this.engineModels().length
    ) {
      return this.engineModels();
    }
    return [{ id: 'default', label: 'Default model' }];
  });
  protected readonly selectedModel = signal('default');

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

  protected readonly activeWorkspaceLabel = computed(() => {
    const cwd = this.activeSession()?.cwd ?? this.selectedCwd();
    if (!cwd) return undefined;
    const parts = cwd.split(/[\\/]/).filter(Boolean);
    return parts.at(-1) ?? cwd;
  });

  protected readonly isFreshSession = computed(
    () => this.activeSession() === null,
  );
  protected readonly composerDisabled = computed(
    () => this.isFreshSession() && !this.selectedEngineId(),
  );

  @HostListener('window:keydown', ['$event'])
  protected onGlobalKeydown(event: KeyboardEvent): void {
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
      event.preventDefault();
      this.focusSearch();
    }
  }

  async ngOnInit(): Promise<void> {
    await Promise.all([this.loadEngines(), this.loadSessions()]);
  }

  ngOnDestroy(): void {
    this.unsubscribeStream?.();
    if (this.scrollRafId !== null) {
      cancelAnimationFrame(this.scrollRafId);
      this.scrollRafId = null;
    }
  }

  protected toggleSidebar(): void {
    this.sidebarOpen.update((v) => !v);
  }

  protected focusSearch(): void {
    if (!this.sidebarOpen()) {
      this.sidebarOpen.set(true);
    }
    queueMicrotask(() => this.sidebarRef()?.focusSearch());
  }

  protected onNewSession(cwd?: string): void {
    this.unsubscribeStream?.();
    this.unsubscribeStream = undefined;
    this.activeSession.set(null);
    this.selectedCwd.set(cwd);
    this.loadingSession.set(false);
    this.streaming.set(false);
    this.activity.set(null);
    this.errorMessage.set(null);
    const engineId = this.selectedEngineId();
    if (engineId) {
      void this.loadEngineModels(engineId);
    } else {
      this.selectedModel.set('default');
    }
  }

  protected onSelectEngine(engineId: string): void {
    this.selectedEngineId.set(engineId);
    void this.loadEngineModels(engineId);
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

  protected async onSelectSession(id: string): Promise<void> {
    if (this.activeSession()?.id === id && !this.loadingSession()) {
      return;
    }
    this.errorMessage.set(null);
    this.unsubscribeStream?.();
    this.streaming.set(false);
    this.activity.set(null);
    this.loadingSession.set(true);
    this.ensureTabOpen(id);

    try {
      const detail = await this.api.getSession(id, {
        limit: MESSAGE_PAGE_SIZE,
      });
      this.activeSession.set(detail);
      this.selectedCwd.set(detail.cwd);
      this.syncSelectedModel(detail);
      if (!detail.models?.length) {
        this.selectedEngineId.set(detail.engineId);
        void this.loadEngineModels(detail.engineId);
      }
      this.subscribeToSession(id);
      this.loadingSession.set(false);
      this.scrollTranscriptToBottom();
    } catch (error) {
      this.loadingSession.set(false);
      this.errorMessage.set(
        error instanceof Error ? error.message : 'Failed to load session',
      );
    }
  }

  protected onCloseTab(event: Event, id: string): void {
    event.stopPropagation();
    const tabs = this.openTabIds();
    const idx = tabs.indexOf(id);
    if (idx < 0) {
      return;
    }
    const nextTabs = tabs.filter((tabId) => tabId !== id);
    this.openTabIds.set(nextTabs);

    if (this.activeSession()?.id === id) {
      const fallbackId = nextTabs[Math.min(idx, nextTabs.length - 1)];
      if (fallbackId) {
        void this.onSelectSession(fallbackId);
      } else {
        this.onNewSession(this.selectedCwd());
      }
    }
  }

  protected async onDeleteSession(id: string): Promise<void> {
    try {
      await this.api.deleteSession(id);
      this.sessions.update((list) => list.filter((item) => item.id !== id));
      const nextTabs = this.openTabIds().filter((tabId) => tabId !== id);
      this.openTabIds.set(nextTabs);
      if (this.activeSession()?.id === id) {
        const fallbackId = nextTabs[0];
        if (fallbackId) {
          void this.onSelectSession(fallbackId);
        } else {
          this.onNewSession();
        }
      }
    } catch (error) {
      this.errorMessage.set(
        error instanceof Error ? error.message : 'Failed to delete session',
      );
    }
  }

  protected async onSubmitPrompt(text: string): Promise<void> {
    this.errorMessage.set(null);

    try {
      const chosenModel = this.selectedModel();
      let current = this.activeSession();
      if (!current) {
        const engineId = this.selectedEngineId();
        if (!engineId) {
          return;
        }
        current = await this.api.createSession({
          engineId,
          ...(this.selectedCwd() ? { cwd: this.selectedCwd() } : {}),
        });
        this.activeSession.set(current);
        this.ensureTabOpen(current.id);
        const hasChosen =
          chosenModel !== 'default' &&
          (!current.models?.length ||
            current.models.some((m) => m.id === chosenModel));
        if (hasChosen) {
          this.selectedModel.set(chosenModel);
        } else {
          this.syncSelectedModel(current);
        }
        this.sessions.update((list) => [current!, ...list]);
        await this.subscribeToSession(current.id);
      }

      this.streaming.set(true);
      await this.api.sendPrompt(current.id, {
        text,
        model: this.selectedModel(),
        ...(this.selectedMode() ? { mode: this.selectedMode() } : {}),
        ...(this.selectedThinking()
          ? { thinkingLevel: this.selectedThinking() }
          : {}),
      });
    } catch (error) {
      this.streaming.set(false);
      this.errorMessage.set(
        error instanceof Error ? error.message : 'Failed to send prompt',
      );
    }
  }

  protected async onAbortTurn(): Promise<void> {
    const current = this.activeSession();
    if (!current) {
      return;
    }
    try {
      await this.api.abortSession(current.id);
    } finally {
      this.streaming.set(false);
      this.activity.set(null);
    }
  }

  protected async onModelChange(modelId: string): Promise<void> {
    this.selectedModel.set(modelId);
    const current = this.activeSession();
    if (!current || modelId === 'default') {
      return;
    }

    try {
      const updated = await this.api.setSessionModel(current.id, { modelId });
      this.activeSession.set(updated);
    } catch (error) {
      this.errorMessage.set(
        error instanceof Error ? error.message : 'Failed to change model',
      );
    }
  }

  protected async onModeChange(modeId: string): Promise<void> {
    this.selectedMode.set(modeId);
    const current = this.activeSession();
    if (!current) {
      return;
    }

    try {
      const updated = await this.api.setSessionMode(current.id, { modeId });
      this.activeSession.set(updated);
    } catch (error) {
      this.errorMessage.set(
        error instanceof Error ? error.message : 'Failed to change mode',
      );
    }
  }

  protected async onThinkingChange(level: string): Promise<void> {
    this.selectedThinking.set(level);
    const current = this.activeSession();
    if (!current) {
      return;
    }

    try {
      const updated = await this.api.setSessionThinking(current.id, { level });
      this.activeSession.set(updated);
    } catch (error) {
      this.errorMessage.set(
        error instanceof Error
          ? error.message
          : 'Failed to change thinking level',
      );
    }
  }

  protected renderMessageHtml(text: string): string {
    return renderMarkdown(text);
  }

  protected onTranscriptClick(event: MouseEvent): void {
    const target = event.target as HTMLElement | null;
    const copyBtn = target?.closest('.md-copy-btn') as HTMLButtonElement | null;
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

  protected formatMessageTime(iso: string): string {
    const date = new Date(iso);
    if (Number.isNaN(date.getTime())) return '';
    return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  }

  private ensureTabOpen(id: string): void {
    this.openTabIds.update((tabs) => (tabs.includes(id) ? tabs : [...tabs, id]));
  }

  private syncSelectedModel(detail: SessionDetail): void {
    if (detail.currentModelId) {
      this.selectedModel.set(detail.currentModelId);
    } else {
      const firstModel = detail.models?.[0];
      this.selectedModel.set(firstModel ? firstModel.id : 'default');
    }

    if (detail.currentModeId) {
      this.selectedMode.set(detail.currentModeId);
    } else if (detail.modes?.[0]) {
      this.selectedMode.set(detail.modes[0].id);
    } else {
      this.selectedMode.set(undefined);
    }

    if (detail.currentThinkingLevel) {
      this.selectedThinking.set(detail.currentThinkingLevel);
    } else if (detail.thinkingLevels?.[0]) {
      this.selectedThinking.set(detail.thinkingLevels[0].id);
    } else {
      this.selectedThinking.set(undefined);
    }
  }

  private async loadEngines(): Promise<void> {
    this.loadingEngines.set(true);
    try {
      const list = await this.api.listEngines();
      this.engines.set(list);
      const firstAvailable = list.find((e) => e.available);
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
    if (this.engineCatalogForId() !== engineId) {
      this.engineCatalogForId.set(null);
      this.engineModels.set([]);
      this.engineModes.set([]);
      this.engineThinkingLevels.set([]);
    }
    try {
      const response = await this.api.getEngineModels(engineId);
      const currentTarget =
        this.activeSession()?.engineId ?? this.selectedEngineId();
      if (currentTarget !== engineId) {
        return;
      }
      this.engineCatalogForId.set(engineId);
      const options = response.models.map((m) => ({ id: m.id, label: m.name }));
      this.engineModels.set(options);
      if (!this.activeSession()?.currentModelId) {
        if (response.currentModelId) {
          this.selectedModel.set(response.currentModelId);
        } else if (options[0]) {
          this.selectedModel.set(options[0].id);
        } else {
          this.selectedModel.set('default');
        }
      }

      const modeOpts = (response.modes ?? []).map((m) => ({
        id: m.id,
        label: m.name,
        description: m.description,
      }));
      this.engineModes.set(modeOpts);
      if (!this.activeSession()?.currentModeId) {
        if (response.currentModeId) {
          this.selectedMode.set(response.currentModeId);
        } else if (modeOpts[0]) {
          this.selectedMode.set(modeOpts[0].id);
        } else {
          this.selectedMode.set(undefined);
        }
      }

      const thinkingOpts = (response.thinkingLevels ?? []).map((t) => ({
        id: t.id,
        label: t.name,
      }));
      this.engineThinkingLevels.set(thinkingOpts);
      if (!this.activeSession()?.currentThinkingLevel) {
        if (response.currentThinkingLevel) {
          this.selectedThinking.set(response.currentThinkingLevel);
        } else if (thinkingOpts[0]) {
          this.selectedThinking.set(thinkingOpts[0].id);
        } else {
          this.selectedThinking.set(undefined);
        }
      }
    } catch {
      this.engineCatalogForId.set(null);
      this.engineModels.set([]);
      this.engineModes.set([]);
      this.engineThinkingLevels.set([]);
    }
  }

  private async loadSessions(): Promise<void> {
    try {
      const list = await this.api.listSessions();
      this.sessions.set(list);
    } catch {
      this.sessions.set([]);
    }
  }

  private subscribeToSession(id: string): Promise<void> {
    this.unsubscribeStream?.();
    return new Promise<void>((resolve) => {
      let settled = false;
      const done = () => {
        if (!settled) {
          settled = true;
          resolve();
        }
      };

      this.unsubscribeStream = this.api.subscribeSessionEvents(
        id,
        (event) => {
          if (event.type === 'session/message') {
            this.upsertMessage(event.message);
            this.scrollTranscriptToBottom();
          } else if (event.type === 'session/activity') {
            this.activity.set(
              event.activity.status === 'idle' ? null : event.activity,
            );
            this.scrollTranscriptToBottom();
          } else if (event.type === 'turn/done') {
            this.streaming.set(false);
            this.activity.set(null);
            void this.loadSessions();
          } else if (event.type === 'turn/error') {
            this.streaming.set(false);
            this.activity.set(null);
            this.errorMessage.set(event.message);
          }
        },
        done,
      );

      setTimeout(done, 150);
    });
  }

  private scrollTranscriptToBottom(): void {
    const snap = () => {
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

  private upsertMessage(message: SessionMessage): void {
    this.activeSession.update((session) => {
      if (!session) {
        return session;
      }
      const existingIndex = session.messages.findIndex(
        (m) => m.id === message.id,
      );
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
      if (existingIndex < 0 && message.role === 'user') {
        const nextTurn = {
          id: message.id,
          text: message.text.slice(0, 160),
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
            ? message.text.slice(0, 64)
            : session.title,
        messages,
        totalMessages,
        turns,
      };
    });
  }
}
