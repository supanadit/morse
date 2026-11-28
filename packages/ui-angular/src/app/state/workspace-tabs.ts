import { Injectable, computed, effect, inject, signal } from '@angular/core';
import { languageForPath } from '@morse/ui-runtime';
import { ComposerDrafts } from './composer-drafts';
import { MorseService } from '../host/morse.service';
import { ModePrefs, type ShellMode } from './mode-prefs';
import { QueuedPrompts } from './queued-prompts';
import { ShellState } from './shell-state';
import { TerminalStore } from './terminal-store';
import { FileTabLoader } from './workspace-tabs-loader.js';

export interface SessionTab {
  kind: 'session';
  /** The session id, which is also the tab id; `draft` before a session exists. */
  id: string;
  title: string;
  cwd?: string;
  /** A brand-new session the host has not opened yet (`session/new` draft). */
  draft?: boolean;
}

export interface FileTab {
  kind: 'file';
  /** `file:<path>` (Explorer) or `mention:<sessionId>:<path>` (the `@` picker). */
  id: string;
  path: string;
  title: string;
  /** Opened from the `@` picker: shown in its own row below the sessions. */
  mention?: boolean;
  /**
   * A quoted file's session: it is that session's context — shown only while the
   * session is in front, and closed with it. Quoting the same path in another
   * session is a second tab, keyed by this id.
   */
  sessionId?: string;
  language?: string;
  /**
   * The line a jump sent this tab to (1-based, as it renders). The editor
   * reveals and flashes it; a plain Explorer click leaves it unset, so the file
   * opens at the top.
   */
  line?: number;
  content?: string;
  size?: number;
  truncated?: boolean;
  binary?: boolean;
  loading: boolean;
  error?: string;
  /** Unified diff text for a changed file, read on demand by the preview. */
  diff?: string;
  diffLoading?: boolean;
  diffError?: string;
  /**
   * The project the file was opened under. The host resolves a preview against
   * the viewing session's directory, which is not necessarily this file's when a
   * restored tab is loaded before its own session is in front, so the tab
   * carries the directory it was read from.
   */
  projectCwd?: string;
  /** Opened from a commit's file list: the diff is `git show <hash>`, not HEAD. */
  commitHash?: string;
  /** The commit's subject, so the preview can name the commit it is showing. */
  commitSubject?: string;
  /**
   * The nested repository this file's diff must be read from, when the git panel
   * opened it from a repository below the session directory. Absent for the
   * session's own repository and for an Explorer click.
   */
  repo?: string;
}

/**
 * One bot conversation, opened from the roster. Its id is the conversation id,
 * so clicking a bot twice focuses the same room instead of stacking two chats.
 */
export interface BotChatTab {
  kind: 'bot';
  id: string;
  title: string;
}

/**
 * One bot editor tab. An edit is keyed by handle (one form per bot); a new bot is
 * numbered, so "New bot" can be clicked again and again to draft several at once.
 */
export interface BotEditorTab {
  kind: 'bot-editor';
  id: string;
  title: string;
  /** The bot being edited, or `null` for a new one. */
  target: string | null;
}

export type WorkspaceTab = SessionTab | FileTab | McpTab | SettingsTab | BotChatTab | BotEditorTab;

/**
 * The MCP editor, opened in the strip. There is exactly one (`MCP_TAB_ID`), so
 * "Add server" re-focuses the open editor instead of stacking a second one.
 */
export interface McpTab {
  kind: 'mcp';
  id: string;
  title: string;
}

/**
 * A host settings page, opened in the strip like every other tab. One tab per
 * page (`settings:members` today), so a second settings page is a second tab
 * id — the strip, its router and its persistence already know what to do.
 */
export interface SettingsTab {
  kind: 'settings';
  id: string;
  title: string;
  /** Which settings page this tab shows. More pages reuse the same shape. */
  page: 'members' | 'oidc' | 'access' | 'password' | 'gpg' | 'git' | 'providers' | 'agents';
}

import type {
  FilePreviewPayload,
  PersistedTab,
  TabsSnapshot,
} from './workspace-tabs-codec.js';
import {
  MENTION_PREFIX,
  asDiff,
  botEditorNumber,
  asPreview,
  asTabsSnapshot,
  basename,
  chipOwner,
  clearedPreview,
  commitTabId,
  draftNumber,
  mentionTabId,
  tabRow,
} from './workspace-tabs-codec.js';

export type {
  FilePreviewPayload,
  PersistedBotChatTab,
  PersistedBotEditorTab,
  PersistedFileTab,
  PersistedMcpTab,
  PersistedSessionTab,
  PersistedSettingsTab,
  PersistedTab,
  PersistedTabBase,
  TabsSnapshot,
} from './workspace-tabs-codec.js';

const FILE_PREFIX = 'file:';
/** There is one MCP editor tab, whatever the directory. */
export const MCP_TAB_ID = 'mcp:servers';
/** The settings pages the strip can show, by tab id. */
export const SETTINGS_MEMBERS_TAB_ID = 'settings:members';
export const SETTINGS_OIDC_TAB_ID = 'settings:authentication';
export const SETTINGS_ACCESS_TAB_ID = 'settings:access';
export const SETTINGS_PASSWORD_TAB_ID = 'settings:password';
export const SETTINGS_GPG_TAB_ID = 'settings:gpg';
export const SETTINGS_GIT_TAB_ID = 'settings:git';
export const SETTINGS_PROVIDERS_TAB_ID = 'settings:providers';
export const SETTINGS_AGENTS_TAB_ID = 'settings:agents';

/**
 * The browser host's tab strip: sessions and files open side by side, one active
 * at a time. A session tab is navigation — selecting it activates that session on
 * the host, which replays its transcript — while a file tab holds the preview the
 * host read for it.
 *
 * Frontend shell state, not wire state: which tabs are open is the user's, and the
 * host is told only what it must act on (`session/activate`, `readFile`). The
 * strip renders only where `capabilities.filePreview` is set (the browser host);
 * VS Code keeps its native editor tabs and hides this one, but the store still
 * follows the active session so the per-session composer draft has a key.
 */
@Injectable({ providedIn: 'root' })
export class WorkspaceTabs {
  private readonly morse = inject(MorseService);
  private readonly drafts = inject(ComposerDrafts);
  private readonly terminals = inject(TerminalStore);
  private readonly queued = inject(QueuedPrompts);
  private readonly shell = inject(ShellState);
  private readonly modePrefs = inject(ModePrefs);
  private readonly items = signal<WorkspaceTab[]>([]);
  private readonly active = signal<string | undefined>(undefined);
  /**
   * Which product's tabs the strip is showing. One store holds both sets so a
   * mode switch never rebuilds or loses a tab; only the visible slice changes.
   */
  private readonly currentMode = signal<ShellMode>('code');
  /** Names the draft tabs, so each "New session" is its own tab and its own draft. */
  private draftCounter = 0;
  /** Names new-bot tabs, so several can be drafted at once without a clash. */
  private botEditorCounter = 0;
  /**
   * The tab each product was last on. A mode switch comes back to this tab —
   * an edit left half-done, the new bot being drafted — instead of the row's
   * first one. A tab closed since only misses the lookup, and then the first
   * tab stays the fallback.
   */
  private lastActiveByMode: Record<ShellMode, string | undefined> = {
    code: undefined,
    bot: undefined,
  };
  /**
   * The draft the host is holding right now. It becomes the next session the
   * host opens; `undefined` once the reader moves to a real session. Without it,
   * a draft left in the strip could be mistaken for the session that just opened.
   */
  private pendingDraft: string | undefined;
  /**
   * True while a restored layout owns the front tab. The host's reattached
   * session must join the strip without stealing focus, so the first
   * `showSession` after a restore keeps the restored active tab and only asks
   * the host to switch when that tab is another session. Cleared by that first
   * `showSession` (or `endRestore`, when the host never sends one).
   */
  private restorePending = false;
  private readonly loader: FileTabLoader;

  constructor() {
    this.loader = new FileTabLoader(
      this.morse,
      () => this.items(),
      (id, change) => this.patch(id, change),
    );
    // The composer edits the draft of the tab in front. Pointing the store here,
    // where the active tab is known, keeps a half-typed message with its session
    // even while the composer is unmounted by a file preview.
    effect(() => this.drafts.use(this.composerKey()));
  }

  readonly tabs = this.items.asReadonly();
  readonly activeId = this.active.asReadonly();
  /** Whether a tab belongs in the strip the current mode shows. */
  private inMode(tab: WorkspaceTab, mode: ShellMode): boolean {
    return this.modeOf(tab) === mode;
  }

  private modeOf(tab: WorkspaceTab): ShellMode {
    return tab.kind === 'bot' || tab.kind === 'bot-editor' ? 'bot' : 'code';
  }

  /** Points the strip at `id`, remembering it as its mode's tab. */
  private setActive(id: string | undefined): void {
    this.active.set(id);
    if (id === undefined) {
      return;
    }
    const tab = this.items().find((candidate) => candidate.id === id);
    if (tab !== undefined) {
      this.lastActiveByMode[this.modeOf(tab)] = id;
    }
  }
  /** The first row of this mode's strip: sessions (or bots), and standalone files. */
  readonly mainTabs = computed(() => {
    const mode = this.currentMode();
    return this.items().filter(
      (tab) => this.inMode(tab, mode) && (tab.kind !== 'file' || tab.mention !== true),
    );
  });
  readonly activeTab = computed<WorkspaceTab | undefined>(() => {
    const mode = this.currentMode();
    return this.items().find((tab) => tab.id === this.active() && this.inMode(tab, mode));
  });
  /**
   * A folder another part of the workbench (a dropped chip) asked the Explorer
   * to show. No file tab is opened: a fresh object per request makes clicking the
   * same chip twice reveal it again after the reader scrolled away.
   */
  private readonly directoryRevealSignal = signal<{ path: string } | undefined>(undefined);
  readonly directoryReveal = this.directoryRevealSignal.asReadonly();

  revealDirectory(path: string): void {
    this.directoryRevealSignal.set({ path });
  }
  /**
   * No session is in front on a host that shows the strip: the panel is the empty
   * placeholder, not a conversation. Only a tabbed host has this state — VS Code
   * has no strip, and its session-less panel is a normal "start a session".
   */
  readonly noSessionInFront = computed(
    () => this.morse.capabilities()?.filePreview === true && this.active() === undefined,
  );
  /**
   * The session the strip is showing context for: the active session tab, or the
   * owner of the file in front. `undefined` when neither is a session (a plain
   * file standing alone), so no session's context leaks into another's view.
   *
   * Public because the strip uses it to mark the session a chip belongs to.
   */
  readonly contextSessionId = computed<string | undefined>(() => {
    const tab = this.activeTab();
    if (tab?.kind === 'session') {
      return tab.id;
    }
    if (tab?.kind !== 'file' || tab.sessionId === undefined) {
      return undefined;
    }
    // A file opened from the Explorer or git carries the session it was opened
    // under, so a pin from its preview lands in that conversation. The id only
    // counts while that session is still open: a stale one falls through to the
    // host's active session instead of reviving a closed tab.
    return this.findSession(tab.sessionId) !== undefined ? tab.sessionId : undefined;
  });
  /**
   * The draft key the composer should be editing. A plain file tab has no session
   * of its own, so the host's active session keeps its draft behind the preview:
   * a drop while a file is in front still lands in the conversation it belongs to.
   */
  readonly composerKey = computed<string | undefined>(
    () => this.contextSessionId() ?? this.morse.state().sessionId,
  );
  /**
   * The second row: the files attached to the session in front, as chips — from
   * the Explorer, the git panel, or the `@` picker. A file attached to another
   * session is not this session's context, so it does not appear here.
   */
  readonly mentionTabs = computed<FileTab[]>(() => {
    const owner = this.contextSessionId();
    return this.items().filter(
      (tab): tab is FileTab =>
        tab.kind === 'file' &&
        tab.mention === true &&
        (owner === undefined ? tab.sessionId === undefined : tab.sessionId === owner),
    );
  });
  /** The sessions that have a tab open, so the sidebar can mark them. */
  readonly openSessionIds = computed(
    () =>
      new Set(
        this.items()
          .filter((tab): tab is SessionTab => tab.kind === 'session')
          .map((tab) => tab.id),
      ),
  );

  /**
   * The host's active session always has a tab. Called from an effect when the
   * session changes; a session that opens in the background joins the strip
   * without stealing focus from the file or session the user is looking at.
   */
  ensureSession(session: { id: string; title: string; cwd?: string }): void {
    const existing = this.findSession(session.id);
    if (existing === undefined) {
      this.items.update((tabs) => [...tabs, { kind: 'session', ...session }]);
      if (this.active() === undefined) {
        this.setActive(session.id);
      }
      return;
    }
    this.refreshSession(session);
  }

  /**
   * Keeps an already-open session tab's label current, and does nothing when the
   * tab is gone. The distinction from `ensureSession` is what lets a user close
   * the active session's tab for good: the host's state keeps re-emitting, but a
   * closed tab must not be resurrected by it.
   */
  refreshSession(session: { id: string; title: string; cwd?: string }): void {
    const existing = this.findSession(session.id);
    if (
      existing === undefined ||
      (existing.title === session.title && existing.cwd === session.cwd)
    ) {
      return;
    }
    this.items.update((tabs) =>
      tabs.map((tab) =>
        tab.kind === 'session' && tab.id === session.id ? { ...tab, ...session } : tab,
      ),
    );
  }

  /**
   * Starts a brand-new session: the host's `session/new` only makes an empty
   * draft, so the tab is opened here and promoted to the real session once the
   * first prompt gives it an id (`showSession`).
   */
  startDraft(cwd?: string): void {
    this.openDraft(cwd);
    this.morse.newSession(cwd);
    this.closePromptEditorIfOpen();
  }

  /** Opens a fresh draft tab for a new session; every call is its own tab. */
  openDraft(cwd?: string): void {
    this.draftCounter += 1;
    const id = `draft-${this.draftCounter}`;
    this.items.update((tabs) => [
      ...tabs,
      { kind: 'session', id, title: 'New session', cwd, draft: true },
    ]);
    this.setActive(id);
    this.closePromptEditorIfOpen();
    this.pendingDraft = id;
  }

  /** The user picked a session (from the sidebar or its tab): show it and activate it. */
  focusSession(session: { id: string; title: string; cwd?: string }): void {
    // A pick is the reader's own navigation: it always wins over a restored
    // layout's hold on the front tab.
    this.restorePending = false;
    // The draft stops being the host's pending session; it stays in the strip as
    // the reader's own tab, though. Focusing another session must never close an
    // untouched "New session" — it is a place to come back to, not noise.
    this.pendingDraft = undefined;
    this.showSession(session);
    this.morse.activateSession(session.id, session.cwd);
    this.closePromptEditorIfOpen();
  }

  /**
   * The host's active session changed on its own (a fresh session, a resume):
   * put its tab in front without asking the host to switch to what it already
   * shows. A draft tab becomes this session, so "New session" is the tab the
   * first prompt fills in rather than a second tab beside it.
   */
  showSession(session: { id: string; title: string; cwd?: string }): void {
    if (this.restorePending) {
      // A restored layout owns the front tab. The host's reattached session is
      // added without being brought forward; when the restored tab is a *different*
      // session, the host is asked to switch to it, which is what makes the tab
      // the reader left on the one they see. A restored file tab — or a restored
      // "New session" draft — leaves the host on the session it reattached; a
      // restored draft is not promoted here, so the first prompt still fills it in.
      this.restorePending = false;
      this.ensureSession(session);
      const active = this.activeTab();
      if (active?.kind === 'session' && active.draft !== true && active.id !== session.id) {
        this.morse.activateSession(active.id, active.cwd);
        return;
      }
      if (active === undefined) {
        this.setActive(session.id);
      }
      return;
    }
    this.promoteDraft(session);
    this.ensureSession(session);
    this.setActive(session.id);
  }

  /**
   * What the strip remembers: every tab, in order, and the one in front. A draft
   * is kept too — its tab carries the reader's half-written "New session", and the
   * prompt itself lives in the saved drafts.
   */
  snapshot(): TabsSnapshot {
    // A quoted file is that session's context, so it only survives with the
    // session it was quoted in; files quoted in a draft are left out together.
    const sessionIds = new Set(
      this.items()
        .filter((tab): tab is SessionTab => tab.kind === 'session' && tab.draft !== true)
        .map((tab) => tab.id),
    );
    const tabs = this.items().flatMap<PersistedTab>((tab) => {
      if (tab.kind === 'session') {
        return [
          {
            kind: 'session',
            id: tab.id,
            title: tab.title,
            cwd: tab.cwd,
            ...(tab.draft === true ? { draft: true } : {}),
          },
        ];
      }
      if (tab.kind === 'mcp') {
        return [{ kind: 'mcp', id: tab.id, title: tab.title }];
      }
      if (tab.kind === 'settings') {
        return [{ kind: 'settings', id: tab.id, title: tab.title, page: tab.page }];
      }
      if (tab.kind === 'bot') {
        return [{ kind: 'bot', id: tab.id, title: tab.title }];
      }
      if (tab.kind === 'bot-editor') {
        return [{ kind: 'bot-editor', id: tab.id, title: tab.title, target: tab.target }];
      }
      if (tab.mention === true && (tab.sessionId === undefined || !sessionIds.has(tab.sessionId))) {
        return [];
      }
      return [
        {
          kind: 'file',
          id: tab.id,
          path: tab.path,
          title: tab.title,
          ...(tab.mention === true ? { mention: true } : {}),
          // Only an owner that is still an open session is worth restoring; a
          // stale one would resurrect a closed conversation on the next boot.
          ...(tab.sessionId !== undefined && sessionIds.has(tab.sessionId)
            ? { sessionId: tab.sessionId }
            : {}),
          ...(tab.language !== undefined ? { language: tab.language } : {}),
          ...(tab.commitHash !== undefined ? { commitHash: tab.commitHash } : {}),
          ...(tab.commitSubject !== undefined ? { commitSubject: tab.commitSubject } : {}),
          ...(tab.projectCwd !== undefined ? { projectCwd: tab.projectCwd } : {}),
        },
      ];
    });
    const active = this.active();
    return {
      tabs,
      ...(active !== undefined && tabs.some((tab) => tab.id === active) ? { activeId: active } : {}),
    };
  }

  /**
   * Applies a layout from `~/.morse/workbench.json`. Tabs are built without
   * their content: a file is re-read from disk the moment it is selected (or is
   * already in front), so the preview is never a stale copy. An unknown shape is
   * ignored — a layout written by another version is not worth guessing at.
   */
  restore(snapshot: unknown): void {
    const parsed = asTabsSnapshot(snapshot);
    if (parsed === undefined) {
      return;
    }
    const items = parsed.tabs.flatMap<WorkspaceTab>((tab) => {
      if (tab.kind === 'session') {
        return [
          {
            kind: 'session',
            id: tab.id,
            title: tab.title,
            cwd: tab.cwd,
            ...(tab.draft === true ? { draft: true } : {}),
          },
        ];
      }
      if (tab.kind === 'mcp') {
        return [{ kind: 'mcp', id: tab.id, title: tab.title }];
      }
      if (tab.kind === 'settings') {
        return [{ kind: 'settings', id: tab.id, title: tab.title, page: tab.page }];
      }
      if (tab.kind === 'bot') {
        return [{ kind: 'bot', id: tab.id, title: tab.title }];
      }
      if (tab.kind === 'bot-editor') {
        return [{ kind: 'bot-editor', id: tab.id, title: tab.title, target: tab.target }];
      }
      return [
        {
          kind: 'file',
          id: tab.id,
          path: tab.path,
          title: tab.title,
          language: tab.language ?? languageForPath(tab.path),
          loading: false,
          ...(tab.mention === true ? { mention: true } : {}),
          ...(tab.sessionId !== undefined ? { sessionId: tab.sessionId } : {}),
          ...(tab.commitHash !== undefined ? { commitHash: tab.commitHash } : {}),
          ...(tab.commitSubject !== undefined ? { commitSubject: tab.commitSubject } : {}),
          ...(tab.projectCwd !== undefined ? { projectCwd: tab.projectCwd } : {}),
        },
      ];
    });
    this.items.set(items);
    const active =
      parsed.activeId !== undefined && items.some((tab) => tab.id === parsed.activeId)
        ? parsed.activeId
        : undefined;
    this.setActive(active);
    this.restorePending = active !== undefined;
    // A restored "New session" is still pending the first prompt that fills it in.
    const activeTab = items.find((tab) => tab.id === active);
    this.pendingDraft =
      activeTab?.kind === 'session' && activeTab.draft === true ? active : undefined;
    // A new draft must not reuse a restored `draft-N` id.
    this.draftCounter = items.reduce(
      (highest, tab) =>
        tab.kind === 'session' && tab.draft === true
          ? Math.max(highest, draftNumber(tab.id))
          : highest,
      this.draftCounter,
    );
    this.botEditorCounter = items.reduce(
      (highest, tab) =>
        tab.kind === 'bot-editor' ? Math.max(highest, botEditorNumber(tab.id)) : highest,
      this.botEditorCounter,
    );
    // A restored bot tab is already the conversation in front; ask the host for
    // its transcript, the same as clicking the tab after a reload.
    if (activeTab?.kind === 'bot') {
      this.activateBot(activeTab.id);
    }
    const inFront = this.activeTab();
    if (inFront?.kind === 'file' && this.loader.needsLoad(inFront)) {
      void this.loader.load(inFront.id);
    }
  }

  /**
   * Releases a restored layout's hold on the front tab. The browser host calls
   * this when its reattached session never arrived (a host with no open session),
   * so a later session does not silently fail to come forward.
   */
  endRestore(): void {
    this.restorePending = false;
  }

  /**
   * Points the strip at one product's tabs. The other set stays in the store —
   * its order, drafts and presence are untouched — but cannot show up here, and
   * whatever was in front from the other mode steps aside for this mode's tabs.
   */
  setMode(mode: ShellMode): void {
    this.currentMode.set(mode);
    const active = this.items().find((tab) => tab.id === this.active());
    if (active === undefined || this.inMode(active, mode)) {
      return;
    }
    // Back to the tab this mode was last on — an edit left half-done, the new
    // bot being drafted — not the row's first one. A tab closed since only
    // misses the lookup, and the first tab stays the fallback.
    const remembered = this.lastActiveByMode[mode];
    const target =
      remembered !== undefined
        ? this.items().find((tab) => tab.id === remembered && this.inMode(tab, mode))
        : undefined;
    const first = target ?? this.items().find((tab) => this.inMode(tab, mode));
    if (first !== undefined) {
      this.select(first.id);
    } else {
      this.setActive(undefined);
    }
  }

  /**
   * Opens the one MCP editor tab, or brings it forward when it is already open.
   * A single tab is the point: "Add server" while the editor is up is a focus,
   * never a second editor holding a half-filled form.
   */
  openMcp(): void {
    this.focusOrOpen({ kind: 'mcp', id: MCP_TAB_ID, title: 'MCP servers' });
  }

  /**
   * Opens the Members page, or brings it forward when it is already open. One
   * tab per page is the point: opening Members twice is a focus, never a
   * second roster holding a half-filled form.
   */
  openSettingsPage(): void {
    this.focusOrOpen({
      kind: 'settings',
      id: SETTINGS_MEMBERS_TAB_ID,
      title: 'Members',
      page: 'members',
    });
  }

  /** Opens the Authentication page (SSO provider) under Management. */
  openOidcPage(): void {
    this.focusOrOpen({
      kind: 'settings',
      id: SETTINGS_OIDC_TAB_ID,
      title: 'Authentication',
      page: 'oidc',
    });
  }

  /** Opens the Providers page below Members in the settings menu. */
  openProvidersPage(): void {
    this.focusOrOpen({
      kind: 'settings',
      id: SETTINGS_PROVIDERS_TAB_ID,
      title: 'Providers',
      page: 'providers',
    });
  }

  /** Opens the OpenCode Agents page below Providers in the settings menu. */
  openAgentsPage(): void {
    this.focusOrOpen({
      kind: 'settings',
      id: SETTINGS_AGENTS_TAB_ID,
      title: 'OpenCode Agents',
      page: 'agents',
    });
  }

  /** Opens the Access page (SSH keys) under Access in the settings menu. */
  openAccessPage(): void {
    this.focusOrOpen({
      kind: 'settings',
      id: SETTINGS_ACCESS_TAB_ID,
      title: 'SSH keys',
      page: 'access',
    });
  }

  /** Opens the Password page under Access in the settings menu. */
  openPasswordPage(): void {
    this.focusOrOpen({
      kind: 'settings',
      id: SETTINGS_PASSWORD_TAB_ID,
      title: 'Password',
      page: 'password',
    });
  }

  /** Opens the GPG page under Access in the settings menu. */
  openGpgPage(): void {
    this.focusOrOpen({
      kind: 'settings',
      id: SETTINGS_GPG_TAB_ID,
      title: 'GPG keys',
      page: 'gpg',
    });
  }

  /** Opens the Git identity page under Access in the settings menu. */
  openGitPage(): void {
    this.focusOrOpen({
      kind: 'settings',
      id: SETTINGS_GIT_TAB_ID,
      title: 'Git identity',
      page: 'git',
    });
  }

  /**
   * Focuses an open tab, or appends it. Every singleton page goes through here:
   * the tab store holds one list and one active id, whatever the tab shows.
   */
  private focusOrOpen(tab: WorkspaceTab): void {
    if (!this.items().some((candidate) => candidate.id === tab.id)) {
      this.items.update((tabs) => [...tabs, tab]);
    }
    this.setActive(tab.id);
    this.closePromptEditorIfOpen();
  }

  /** Opens a bot conversation, or focuses the tab it already has. */
  openBotChat(id: string, title: string): void {
    this.focusOrOpen({ kind: 'bot', id, title });
    this.activateBot(id);
  }

  /**
   * Opens a bot editor tab: one per bot being edited, a fresh numbered one for
   * every "New bot", so several can be drafted before any of them is saved.
   */
  openBotEditor(target: string | null, title: string): void {
    const id = target === null ? `bot:new-${++this.botEditorCounter}` : `bot:edit:${target}`;
    this.focusOrOpen({ kind: 'bot-editor', id, title, target });
  }

  /** Brings a conversation to the front on the host, but only when it changed. */
  private activateBot(id: string): void {
    if (this.morse.bot.activeId() !== id) {
      this.morse.openBotConversation(id);
    }
  }

  /**
   * Opens the prompt-template editor the way this host can show it: a full-page
   * editor on a host with a Morse tab strip (the browser), the host's own editor
   * panel where there is none (VS Code). Shared so the keyboard, the palette and
   * the toolbar button all take the same path.
   */
  openPromptEditor(): void {
    if (this.morse.capabilities()?.filePreview === true) {
      this.shell.togglePromptEditor();
    } else {
      void this.morse.requestHostCommand('openPromptEditor', {}).catch(() => undefined);
    }
  }

  /** Closes the full-page prompt editor when navigation brings a tab forward. */
  private closePromptEditorIfOpen(): void {
    if (this.shell.promptEditorOpen()) {
      this.shell.closePromptEditor();
    }
  }

  /**
   * Opens or reveals a file tab from the Explorer. With a session in front the
   * file is that session's **chip** (the row that never pushes a session tab
   * aside); with no session it stands on its own, like a session.
   */
  openFile(path: string, line?: number, repo?: string): void {
    const owner = this.focusedOwner();
    this.placeFileTab(
      `${FILE_PREFIX}${path}`,
      path,
      path,
      owner.id !== undefined,
      owner.id,
      owner.cwd,
      { ...(line === undefined ? {} : { line }), ...(repo === undefined ? {} : { repo }) },
    );
  }

  /**
   * Sends an already-open file tab to a line — the preview's jump when the target
   * is the file it is already showing. The tab is replaced rather than mutated so
   * the preview's effect fires even when the same line is asked for twice.
   */
  revealLine(id: string, line: number): void {
    this.items.update((tabs) =>
      tabs.map((tab) => (tab.id === id && tab.kind === 'file' ? { ...tab, line } : tab)),
    );
    this.setActive(id);
    this.closePromptEditorIfOpen();
  }

  /**
   * Opens a file's diff *inside a commit*, from the git panel's expanded row. It
   * is its own tab, separate from the working-tree preview of the same path — the
   * diff is against the commit, not HEAD — and follows the same rule as the
   * Explorer: a chip for the session in front, a plain tab when there is none.
   */
  openCommitFile(hash: string, path: string, subject: string, repo?: string): void {
    const owner = this.focusedOwner();
    const commitId = commitTabId(hash, path);
    this.placeFileTab(commitId, commitId, path, owner.id !== undefined, owner.id, owner.cwd, {
      commitHash: hash,
      commitSubject: subject,
      ...(repo === undefined ? {} : { repo }),
    });
  }

  /**
   * Opens or reveals a file tab from the `@` picker. It always belongs to the
   * session in front — a chip in that session's row, keyed by it, so the same
   * path quoted elsewhere is a second chip.
   */
  openMentionFile(path: string, line?: number): void {
    const owner = this.focusedOwner();
    const id = mentionTabId(owner.id, path);
    const open = this.items().some((tab) => tab.id === id);
    this.placeFileTab(
      `${FILE_PREFIX}${path}`,
      path,
      path,
      true,
      owner.id,
      owner.cwd,
      line === undefined ? {} : { line },
    );
    // A tab that was already open keeps its old line: send it to the new one.
    if (open && line !== undefined) {
      this.revealLine(id, line);
    }
  }

  /**
   * The session a file opened right now belongs to: the tab in front (a session,
   * or a file that already carries one), else the host's active session — but only
   * while that session has a tab to attach to. With no session to belong to, a
   * file from the Explorer or git stands alone instead of becoming a chip nobody
   * can see.
   */
  private focusedOwner(): { id?: string; cwd?: string } {
    const tab = this.activeTab();
    if (tab?.kind === 'session') {
      return { id: tab.id, cwd: tab.cwd ?? this.morse.state().workspace?.cwd };
    }
    if (tab?.kind === 'file' && tab.sessionId !== undefined && this.findSession(tab.sessionId) !== undefined) {
      return { id: tab.sessionId, cwd: tab.projectCwd ?? this.morse.state().workspace?.cwd };
    }
    const host = this.morse.state().sessionId;
    if (host !== undefined && this.findSession(host) !== undefined) {
      return { id: host, cwd: this.morse.state().workspace?.cwd };
    }
    return { cwd: this.morse.state().workspace?.cwd };
  }

  /**
   * Opens or reveals one file tab in the form the caller asked for: attached to a
   * session (`mention`, a chip in its row, id keyed by the session) or standing
   * alone (a main-row tab). Attaching a path that is already open on its own moves
   * that tab rather than leaving the same file open twice.
   */
  private placeFileTab(
    standaloneId: string,
    mentionKey: string,
    path: string,
    mention: boolean,
    sessionId: string | undefined,
    projectCwd: string | undefined,
    extra: Partial<FileTab> = {},
  ): void {
    const id = mention ? mentionTabId(sessionId, mentionKey) : standaloneId;
    const existing = this.items().find((tab) => tab.id === id);
    if (existing !== undefined) {
      if (existing.kind === 'file') {
        this.revealFileTab(id, existing, sessionId, projectCwd);
      }
      return;
    }
    // The path may be open in the other form; move it rather than duplicate it.
    const standalone = mention
      ? this.items().find((tab): tab is FileTab => tab.kind === 'file' && tab.id === standaloneId)
      : undefined;
    if (standalone !== undefined) {
      const reread = standalone.projectCwd !== projectCwd;
      this.items.update((tabs) =>
        tabs.map((tab) =>
          tab.id === standalone.id && tab.kind === 'file'
            ? { ...tab, id, mention: true, sessionId, projectCwd, ...(reread ? clearedPreview() : {}) }
            : tab,
        ),
      );
      this.setActive(id);
      this.closePromptEditorIfOpen();
      if (reread || this.loader.needsLoad(standalone)) {
        void this.loader.load(id);
      }
      return;
    }
    this.items.update((tabs) => [
      ...tabs,
      {
        kind: 'file',
        id,
        path,
        title: basename(path),
        language: languageForPath(path),
        loading: false,
        mention,
        sessionId,
        projectCwd,
        ...extra,
      },
    ]);
    this.setActive(id);
    this.closePromptEditorIfOpen();
    void this.loader.load(id);
  }

  /** Focuses an already-open file tab, re-reading it when its project moved. */
  private revealFileTab(
    id: string,
    tab: FileTab,
    sessionId: string | undefined,
    projectCwd: string | undefined,
  ): void {
    const reread = tab.projectCwd !== projectCwd;
    if (tab.sessionId !== sessionId || reread) {
      this.patch(id, { sessionId, projectCwd, ...(reread ? clearedPreview() : {}) });
    }
    this.setActive(id);
    this.closePromptEditorIfOpen();
    if (reread || this.loader.needsLoad(tab)) {
      void this.loader.load(id);
    }
  }

  select(id: string): void {
    const tab = this.items().find((candidate) => candidate.id === id);
    if (tab === undefined) {
      return;
    }
    // Clicking the chip already in front goes back to its session: the chip is
    // that conversation's context, so a second click means "show me the chat
    // again", not a no-op. A file with no session has nowhere to go.
    if (
      id === this.active() &&
      tab.kind === 'file' &&
      tab.mention === true &&
      tab.sessionId !== undefined
    ) {
      const owner = this.findSession(tab.sessionId);
      if (owner !== undefined) {
        this.select(owner.id);
        return;
      }
    }
    this.setActive(id);
    this.closePromptEditorIfOpen();
    if (tab.kind === 'bot') {
      this.activateBot(tab.id);
      return;
    }
    if (tab.kind === 'session') {
      // The draft is a placeholder, not a pi session: activating it would ask
      // the host to resume a session literally named "draft". The host holds one
      // draft, though, and that draft belongs to a project (`cwd`), so a host on
      // a real session — or on a draft in *another* project — has to be told to
      // step back to this tab's own empty draft. Skipping that when the host is
      // merely *a* draft left two "New session" tabs from two projects showing
      // the same (the previous) workspace.
      if (tab.draft === true) {
        this.pendingDraft = tab.id;
        const state = this.morse.state();
        const otherProject =
          tab.cwd !== undefined && state.workspace.cwd !== tab.cwd;
        if (state.sessionId !== undefined || otherProject) {
          this.morse.newSession(tab.cwd);
        }
      } else {
        // Picking a real session leaves the "New session" tab in place: it is the
        // reader's own tab, and closing it out from under them is the surprise.
        this.pendingDraft = undefined;
        this.morse.activateSession(tab.id, tab.cwd);
      }
      return;
    }
    if (this.loader.needsLoad(tab)) {
      void this.loader.load(id);
    }
  }

  /**
   * True when `id` can be dropped on `targetId`: a different tab, in the same
   * row. The two rows are separate lists (`items` holds both), so a session tab
   * cannot be dropped among the quoted files and vice versa.
   */
  canMove(id: string, targetId: string): boolean {
    if (id === targetId) {
      return false;
    }
    const items = this.items();
    const from = items.find((tab) => tab.id === id);
    const to = items.find((tab) => tab.id === targetId);
    return from !== undefined && to !== undefined && tabRow(from) === tabRow(to);
  }

  /**
   * Reorders a tab, putting it where it was dropped: dragged rightward it lands
   * after the tab it was dropped on, leftward before it — the way an editor's
   * dragged tab takes the slot it was released over. The active tab is unchanged;
   * reordering is not selecting.
   */
  move(id: string, targetId: string): void {
    if (!this.canMove(id, targetId)) {
      return;
    }
    const items = this.items();
    const from = items.findIndex((tab) => tab.id === id);
    const to = items.findIndex((tab) => tab.id === targetId);
    const moved = items[from];
    if (!moved) {
      return;
    }
    const next = items.filter((tab) => tab.id !== id);
    const target = next.findIndex((tab) => tab.id === targetId);
    next.splice(from < to ? target + 1 : target, 0, moved);
    this.items.set(next);
  }

  /** True while an admin settings page is open, even if it is not in front. */
  hasSettingsTabs(): boolean {
    return this.items().some((tab) => tab.kind === 'settings');
  }

  /** True while an admin-only settings page (Members, Providers) is open. */
  hasAdminSettingsTabs(): boolean {
    return this.items().some(
      (tab) => tab.kind === 'settings' && tab.page !== 'access' && tab.page !== 'password' && tab.page !== 'gpg' && tab.page !== 'git',
    );
  }

  /**
   * Drops every admin settings page. Called when the signed-in user is not an
   * admin, so a workbench restored from a previous admin login cannot keep those
   * pages alive for a regular user. Access is self-service and stays.
   * No host command rides on these tabs.
   */
  dropSettingsTabs(): void {
    this.dropAdminSettingsTabs();
  }

  /** Drops admin-only settings pages, keeping the self-service pages. */
  dropAdminSettingsTabs(): void {
    if (!this.hasAdminSettingsTabs()) {
      return;
    }
    this.items.update((list) =>
      list.filter((tab) => tab.kind !== 'settings' || tab.page === 'access' || tab.page === 'password' || tab.page === 'gpg' || tab.page === 'git'),
    );
    const active = this.active();
    if (active !== undefined && !this.items().some((tab) => tab.id === active)) {
      this.setActive(this.items().find((tab) => tab.kind === 'session')?.id);
    }
  }

  /**
   * Closes a tab, falling back to its neighbour when it was the active one. When
   * no session is left in front — the strip is empty, or a file tab takes over —
   * the host is sent back to an empty draft, so the panel never keeps showing the
   * session the user just closed.
   */
  close(id: string): void {
    const index = this.items().findIndex((tab) => tab.id === id);
    if (index === -1) {
      return;
    }
    const tab = this.items()[index];
    if (!tab) {
      return;
    }
    const closedSession = tab.kind === 'session' && tab.draft !== true;
    const cwd = tab.kind === 'session' ? tab.cwd : undefined;
    // A draft tab's persisted composition dies with it: a later tab reusing
    // the id starts from the defaults instead of inheriting a dead pick.
    if (tab.kind === 'session' && tab.draft === true) {
      this.morse.clearDraftCard(id);
    }
    this.remove(this.doomedWith(id), index, chipOwner(tab));
    if (closedSession) {
      this.fallBackToEmptySession(cwd);
    }
  }

  /**
   * Forgets every session tab of one project. A project delete removes those
   * conversations from the host, so leaving their tabs would point at sessions
   * that no longer open. File tabs stay: the directory itself is untouched.
   */
  forgetProject(cwd: string): void {
    for (const tab of this.items()) {
      if (tab.kind === 'session' && tab.cwd === cwd && tab.draft !== true) {
        this.forget(tab.id);
      }
    }
  }

  /**
   * Removes a tab because the host was told to close or delete that session; no
   * action is sent (the caller does that). Falls back to the neighbour like
   * `close`, so the panel does not sit on a tab that just disappeared.
   */
  forget(id: string): void {
    const index = this.items().findIndex((tab) => tab.id === id);
    if (index === -1) {
      return;
    }
    this.remove(this.doomedWith(id), index, chipOwner(this.items()[index]));
    // The host no longer has this session: unlike a closed tab, there is no
    // room to come back to, so its draft goes with it.
    this.drafts.forget(id);
  }

  /**
   * Drops session tabs whose session the host no longer has. A session closed or
   * deleted elsewhere (another window, the CLI, a `morse stop`) leaves the host's
   * list but not this strip, and a host with no tab strip — VS Code — gives the
   * reader no way to close the orphan, so it would sit there, counted, forever.
   *
   * This is also how a persisted layout survives the id scheme changing: a tab
   * stored under an engine's own id names nothing the host knows any more, so it
   * is dropped here instead of being reopened as a different conversation.
   *
   * `known` is every session the host still has (see `MorseService.sessions`). The
   * session in front and every draft are kept whatever the list says: the list can
   * lag the very session the reader just opened, and a draft is not a session yet.
   */
  reconcileSessions(known: readonly { id: string }[]): void {
    const alive = new Set(known.map((session) => session.id));
    const active = this.active();
    const orphans = this.items().filter(
      (tab): tab is SessionTab =>
        tab.kind === 'session' &&
        tab.draft !== true &&
        tab.id !== active &&
        !alive.has(tab.id),
    );
    for (const tab of orphans) {
      this.forget(tab.id);
    }
  }

  /**
   * The host shows no session (an empty draft): a real session tab cannot be the
   * one on screen. Clears the active flag so a stale tab does not look active
   * over an empty panel; a draft tab stays, since it *is* that empty session.
   */
  clearActiveSession(): void {
    // A restored layout still owns the front tab; the host's empty draft must not
    // clear it before the session the layout asked for has had a chance to open.
    if (this.restorePending) {
      return;
    }
    const active = this.items().find((tab) => tab.id === this.active());
    if (active !== undefined && active.kind === 'session' && active.draft !== true) {
      this.setActive(undefined);
    }
  }

  /**
   * The tabs a context-menu action applies to. A session's menu is the whole
   * strip (its quoted files go with it), but a file chip is context, not
   * navigation: its menu is limited to its own row, so closing it can never take
   * a session tab with it. No `id` means the whole strip.
   */
  private menuScope(id: string | undefined): WorkspaceTab[] {
    const mode = this.currentMode();
    const visible = (tab: WorkspaceTab): boolean => this.inMode(tab, mode);
    const target = id === undefined ? undefined : this.items().find((tab) => tab.id === id);
    if (target === undefined || target.kind === 'session') {
      return this.items().filter(visible);
    }
    if (target.kind === 'file' && target.mention === true) {
      return this.items().filter(
        (tab): tab is FileTab =>
          visible(tab) &&
          tab.kind === 'file' &&
          tab.mention === true &&
          tab.sessionId === target.sessionId,
      );
    }
    // A non-session tab's scope is its own row: editor pages (settings, MCP),
    // bot tabs and standalone files. Sessions keep their own, larger scope.
    // Never reach into the other mode's tabs, even when both sets are in the store.
    return this.items().filter(
      (tab) =>
        visible(tab) &&
        (tab.kind === 'settings' ||
          tab.kind === 'mcp' ||
          tab.kind === 'bot' ||
          tab.kind === 'bot-editor' ||
          (tab.kind === 'file' && tab.mention !== true)),
    );
  }

  /** Whether a tab has anything to its right inside its own menu scope. */
  canCloseToTheRight(id: string): boolean {
    const scope = this.menuScope(id);
    const index = scope.findIndex((tab) => tab.id === id);
    return index !== -1 && index < scope.length - 1;
  }

  /** Whether “Close Others” would remove anything within this tab's scope. */
  canCloseOthers(id: string): boolean {
    return this.menuScope(id).length > 1;
  }

  /**
   * Keeps only `id` — plus, when it is a session, its quoted files, which cannot
   * outlive it — inside the tab's own scope. (VS Code's "Close Others".)
   */
  closeOthers(id: string): void {
    const keep = this.items().find((tab) => tab.id === id);
    if (keep === undefined) {
      return;
    }
    const scope = this.menuScope(id);
    const keepIds = new Set<string>([id]);
    if (keep.kind === 'session') {
      for (const mention of this.mentionFilesOf(id)) {
        keepIds.add(mention.id);
      }
    }
    const closing = scope.filter((tab) => !keepIds.has(tab.id));
    if (closing.length === 0) {
      return;
    }
    const closingIds = new Set(closing.map((tab) => tab.id));
    const closedSession = closing.some((tab) => tab.kind === 'session' && tab.draft !== true);
    const cwd = closing.find((tab): tab is SessionTab => tab.kind === 'session')?.cwd;
    this.items.update((tabs) => tabs.filter((tab) => !closingIds.has(tab.id)));
    this.forgetClosedBots(closing);
    this.forgetDrafts(closingIds);
    this.setActive(id);
    if (keep.kind === 'session' && keep.draft !== true) {
      this.morse.activateSession(keep.id, keep.cwd);
    }
    // A closed session may orphan its quoted files; a file-scoped close cannot.
    this.pruneOrphanMentions();
    if (closedSession) {
      this.fallBackToEmptySession(cwd);
    }
  }

  /** Closes every tab to the right of `id` in its scope (VS Code's "Close to the Right"). */
  closeToTheRight(id: string): void {
    const scope = this.menuScope(id);
    const index = scope.findIndex((tab) => tab.id === id);
    if (index === -1) {
      return;
    }
    const closing = scope.slice(index + 1);
    if (closing.length === 0) {
      return;
    }
    const ids = new Set(closing.map((tab) => tab.id));
    const closedSession = closing.some((tab) => tab.kind === 'session' && tab.draft !== true);
    const cwd = closing.find((tab): tab is SessionTab => tab.kind === 'session')?.cwd;
    const active = this.active();
    this.items.update((tabs) => tabs.filter((tab) => !ids.has(tab.id)));
    this.forgetClosedBots(closing);
    this.forgetDrafts(ids);
    this.pruneOrphanMentions();
    if (active !== undefined && ids.has(active)) {
      this.select(id);
    }
    if (closedSession) {
      this.fallBackToEmptySession(cwd);
    }
  }

  /**
   * Closes a tab's scope (VS Code's "Close All"): the whole strip for a session,
   * or only its row for a file chip. Without an `id`, everything goes.
   */
  closeAll(id?: string): void {
    const scope = this.menuScope(id);
    if (scope.length === 0) {
      return;
    }
    const ids = new Set(scope.map((tab) => tab.id));
    const closedSession = scope.some((tab) => tab.kind === 'session' && tab.draft !== true);
    const cwd = scope.find((tab): tab is SessionTab => tab.kind === 'session')?.cwd;
    // A chip scope is one session's context: when the chip in front goes with it,
    // the reader lands on that session, not on whichever tab happens to sit last
    // in the strip. The positional neighbour is only right for a whole-strip close.
    const ownerSessionId = chipOwner(scope[0]);
    const active = this.active();
    this.items.update((tabs) => tabs.filter((tab) => !ids.has(tab.id)));
    this.forgetClosedBots(scope);
    this.forgetDrafts(ids);
    this.pruneOrphanMentions();
    if (active !== undefined && ids.has(active)) {
      if (ownerSessionId !== undefined && this.findSession(ownerSessionId) !== undefined) {
        this.select(ownerSessionId);
      } else {
        const remaining = this.items();
        const neighbour = remaining.at(-1) ?? remaining[0];
        if (neighbour !== undefined) {
          this.select(neighbour.id);
        } else {
          this.setActive(undefined);
        }
      }
    }
    if (closedSession) {
      this.fallBackToEmptySession(cwd);
    }
  }

  /**
   * A close that leaves no session tab in front must not leave the host showing
   * the session it just closed: fall back to an empty draft in the same project.
   * A close that still has a session tab (or a host already on a draft) leaves
   * the host alone.
   */
  private fallBackToEmptySession(cwd: string | undefined): void {
    if (this.items().some((tab) => tab.kind === 'session')) {
      return;
    }
    if (this.morse.state().sessionId === undefined) {
      return;
    }
    this.morse.newSession(cwd ?? this.morse.state().workspace.cwd);
  }

  /**
   * The tabs that leave with `id`: a session takes its quoted files with it, and
   * a quoted file whose session is no longer open is orphaned and goes too.
   */
  private doomedWith(id: string): Set<string> {
    const doomed = new Set<string>([id]);
    const openSessions = new Set(
      this.items()
        .filter((tab): tab is SessionTab => tab.kind === 'session' && tab.id !== id)
        .map((tab) => tab.id),
    );
    for (const tab of this.items()) {
      if (tab.kind !== 'file' || tab.mention !== true) {
        continue;
      }
      if (
        tab.sessionId === undefined ||
        tab.sessionId === id ||
        !openSessions.has(tab.sessionId)
      ) {
        doomed.add(tab.id);
      }
    }
    return doomed;
  }

  /** The quoted files opened as context for `sessionId`. */
  private mentionFilesOf(sessionId: string): FileTab[] {
    return this.items().filter(
      (tab): tab is FileTab =>
        tab.kind === 'file' && tab.mention === true && tab.sessionId === sessionId,
    );
  }

  /**
   * Removes `doomed` and, if the active tab was among them, brings the nearest
   * survivor forward — the index is the closed tab's, so the fallback lands where
   * the user was looking rather than at the end of the strip.
   */
  private remove(doomed: Set<string>, index: number, ownerSessionId?: string): void {
    const active = this.active();
    const removed = this.items().filter((tab) => doomed.has(tab.id));
    // The fallback is the visible strip's neighbour: the index counts the other
    // mode's tabs too, so reading it back directly could land on a tab the
    // reader cannot see — and, for a session, point the host at a conversation
    // behind their back.
    const mode = this.currentMode();
    const slot = this.items()
      .slice(0, index)
      .filter((tab) => this.inMode(tab, mode)).length;
    this.items.update((tabs) => tabs.filter((tab) => !doomed.has(tab.id)));
    this.forgetClosedBots(removed);
    this.forgetDrafts(doomed);
    if (active === undefined || !doomed.has(active)) {
      return;
    }
    // A chip is context for its session, so closing the one in front goes back to
    // that conversation — not to whichever file happens to sit beside it in the
    // list (a chip of another session, usually). The positional neighbour is only
    // the fallback when the owner is gone or this was not a chip.
    if (ownerSessionId !== undefined && this.findSession(ownerSessionId) !== undefined) {
      this.select(ownerSessionId);
      return;
    }
    const visible = this.items().filter((tab) => this.inMode(tab, mode));
    const neighbour = visible[Math.min(slot, visible.length - 1)];
    if (neighbour === undefined) {
      this.setActive(undefined);
      return;
    }
    this.select(neighbour.id);
  }

  /**
   * No room tab left means no conversation to type into. Every close path goes
   * through here, so a bulk "Close All" cannot leave a stale room in front (and
   * keep the placeholder chat showing a conversation that is no longer open).
   */
  private forgetClosedBots(removed: readonly WorkspaceTab[]): void {
    if (
      removed.some((tab) => tab.kind === 'bot') &&
      !this.items().some((tab) => tab.kind === 'bot')
    ) {
      this.morse.bot.activeId.set(null);
      // The sidebar restores a remembered room only on reload. Leaving it set
      // here would make it reopen the room the reader just closed.
      this.modePrefs.rememberBotConversation(null);
    }
  }

  /** A closed tab's draft and terminals have nowhere to return to. */
  private forgetDrafts(ids: Iterable<string>): void {
    for (const id of ids) {
      if (id === this.pendingDraft) {
        this.pendingDraft = undefined;
      }
      // A tab's words and attachments stay with its session or bot: closing
      // the tab forgets the view, not the draft, so reopening finds them.
      // Only a never-sent local draft (`draft-N`) has nothing to come back to.
      if (draftNumber(id) > 0) {
        this.drafts.forget(id);
      }
      // A terminal belongs to its session tab: closing the tab kills its shells.
      this.closeOwnerTerminals(id);
      // A queued follow-up belongs to the tab on a single-client host; a shared
      // host keeps it, so reopening the session shows the queue again.
      if (!this.morse.sharedComposer()) {
        this.queued.forgetOwner(id);
      }
    }
  }

  /**
   * Ends every shell an owner holds and forgets its layout. The store is layout
   * only, so the `terminal/close` is sent from here — the same message the pane's
   * own close button sends, just for a whole session at once.
   */
  private closeOwnerTerminals(owner: string): void {
    for (const pane of this.terminals.panesOf(owner)) {
      this.morse.closeTerminal(pane);
    }
    this.terminals.forgetOwner(owner);
  }

  /**
   * Drops quoted files whose session is no longer open, re-pointing the active
   * tab if it was one of them.
   */
  private pruneOrphanMentions(): void {
    const openSessions = new Set(
      this.items()
        .filter((tab): tab is SessionTab => tab.kind === 'session')
        .map((tab) => tab.id),
    );
    const items = this.items();
    const doomed = new Set(
      items
        .filter(
          (tab) =>
            tab.kind === 'file' &&
            tab.mention === true &&
            (tab.sessionId === undefined || !openSessions.has(tab.sessionId)),
        )
        .map((tab) => tab.id),
    );
    if (doomed.size === 0) {
      return;
    }
    this.remove(
      doomed,
      items.findIndex((tab) => tab.id === this.active()),
    );
  }

  /** Re-reads a file tab from disk (the preview's refresh affordance). */
  reload(id: string): void {
    this.loader.reload(id);
  }

  /**
   * Reads the file's unified diff the first time a diff view needs it. Kept on
   * the tab beside its content, so revealing the same tab again is free. A
   * commit tab asks for the commit's diff instead of the working tree's.
   */
  loadDiff(id: string): void {
    this.loader.loadDiff(id);
  }

  private findSession(id: string): SessionTab | undefined {
    return this.items().find(
      (tab): tab is SessionTab => tab.kind === 'session' && tab.id === id,
    );
  }

  /**
   * Turns the pending draft tab into the session that just got an id, in place.
   * The composer was editing that tab, so its draft follows the new id.
   */
  private promoteDraft(session: { id: string; title: string; cwd?: string }): void {
    const pendingId = this.pendingDraft;
    this.pendingDraft = undefined;
    if (pendingId === undefined) {
      return;
    }
    const activeDraft = this.items().find(
      (tab): tab is SessionTab =>
        tab.kind === 'session' && tab.id === pendingId && tab.draft === true,
    );
    if (activeDraft === undefined) {
      return;
    }
    // A session that already owns a tab is not what this draft became: the user
    // put an open session in front (clicked its tab) and the host followed, so
    // the draft is left alone rather than promoted — keeping it would duplicate a
    // session id, and dropping it would close a tab the reader still wants.
    if (this.findSession(session.id) !== undefined) {
      return;
    }
    this.drafts.rekey(activeDraft.id, session.id);
    // The composition moved into the session's engine with the first prompt:
    // the draft card dies here so a stale pick cannot replay over it later.
    this.morse.clearDraftCard(activeDraft.id);
    // The draft's terminals belong to the session it just became.
    this.terminals.rekey(activeDraft.id, session.id);
    // The draft's queued follow-ups belong to the session it just became too.
    this.queued.rekey(activeDraft.id, session.id);
    this.items.update((tabs) =>
      tabs.map((tab) => {
        if (tab.kind === 'session' && tab.id === activeDraft.id) {
          return { kind: 'session', ...session };
        }
        // The draft's quoted files belong to the session it just became.
        if (tab.kind === 'file' && tab.mention === true && tab.sessionId === activeDraft.id) {
          return {
            ...tab,
            sessionId: session.id,
            id: mentionTabId(session.id, tab.path),
          };
        }
        return tab;
      }),
    );
  }

  private patch(id: string, change: Partial<FileTab>): void {
    this.items.update((tabs) =>
      tabs.map((tab) => (tab.id === id && tab.kind === 'file' ? { ...tab, ...change } : tab)),
    );
  }
}
