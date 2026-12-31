import * as path from 'node:path';
import * as vscode from 'vscode';
import type { SessionSummary } from '@morse/protocol';
import type { MorseRuntime } from '@morse/runtime';

export const SESSIONS_VIEW_ID = 'morse.sessions';

const REFRESH_COALESCE_MS = 120;
const NO_WORKSPACE_LABEL = '(No workspace)';

export type SessionTreeNode =
  | {
      kind: 'project';
      key: string;
      cwd: string;
      name: string;
      roots: SessionSummary[];
    }
  | {
      kind: 'session';
      session: SessionSummary;
    };

export interface SessionsTreeProviderDeps {
  runtime: MorseRuntime;
  getWorkspaceRoots: () => string[];
}

interface SessionGraph {
  roots: SessionSummary[];
  childrenByParent: Map<string, SessionSummary[]>;
  projectGroups: Array<{
    key: string;
    cwd: string;
    name: string;
    roots: SessionSummary[];
  }>;
}

/**
 * Native VS Code TreeView for Morse sessions inside the `morse` view container,
 * replacing the webview's overlay sidebar drawer with a first-class IDE view.
 */
export class SessionsTreeProvider
  implements vscode.TreeDataProvider<SessionTreeNode>, vscode.Disposable
{
  private readonly changeEmitter = new vscode.EventEmitter<
    SessionTreeNode | undefined
  >();
  readonly onDidChangeTreeData = this.changeEmitter.event;

  private readonly unsubscribeGlobal: () => void;
  private refreshTimer?: ReturnType<typeof setTimeout>;
  private activeSessionId?: string;
  private graph: SessionGraph = {
    roots: [],
    childrenByParent: new Map(),
    projectGroups: [],
  };
  private loaded = false;
  private loading?: Promise<void>;
  private disposed = false;

  constructor(private readonly deps: SessionsTreeProviderDeps) {
    this.unsubscribeGlobal = this.deps.runtime.sessions.subscribeGlobalEvents(
      () => {
        this.scheduleRefresh();
      },
    );
  }

  setActiveSession(sessionId?: string): void {
    if (this.activeSessionId === sessionId) {
      return;
    }
    this.activeSessionId = sessionId;
    this.changeEmitter.fire(undefined);
  }

  refresh(): void {
    if (this.disposed) {
      return;
    }
    this.loaded = false;
    this.loading = undefined;
    this.changeEmitter.fire(undefined);
  }

  async getChildren(element?: SessionTreeNode): Promise<SessionTreeNode[]> {
    if (!this.loaded) {
      await this.loadSessions();
    }

    if (!element) {
      const workspaceRoots = this.deps.getWorkspaceRoots();
      if (workspaceRoots.length === 1) {
        return this.graph.roots.map((session) => ({
          kind: 'session',
          session,
        }));
      }
      return this.graph.projectGroups.map((group) => ({
        kind: 'project',
        ...group,
      }));
    }

    if (element.kind === 'project') {
      return element.roots.map((session) => ({
        kind: 'session',
        session,
      }));
    }

    const children = this.graph.childrenByParent.get(element.session.id) ?? [];
    return children.map((session) => ({
      kind: 'session',
      session,
    }));
  }

  getTreeItem(element: SessionTreeNode): vscode.TreeItem {
    if (element.kind === 'project') {
      const item = new vscode.TreeItem(
        element.name,
        vscode.TreeItemCollapsibleState.Expanded,
      );
      item.id = `project:${element.key}`;
      item.description = `${element.roots.length}`;
      item.tooltip = element.cwd;
      item.iconPath = new vscode.ThemeIcon('folder');
      item.contextValue = 'sessionProject';
      return item;
    }

    const { session } = element;
    const children = this.graph.childrenByParent.get(session.id);
    const hasChildren = Boolean(children && children.length > 0);
    const isActive = this.activeSessionId === session.id;
    const item = new vscode.TreeItem(
      session.title || 'New session',
      hasChildren
        ? vscode.TreeItemCollapsibleState.Collapsed
        : vscode.TreeItemCollapsibleState.None,
    );
    item.id = `session:${session.id}`;
    item.description = formatSessionDescription(session, isActive);
    item.tooltip = buildSessionTooltip(session);
    item.iconPath = resolveSessionIcon(session, isActive);
    item.contextValue = session.subagent ? 'session.subagent' : 'session';
    item.command = {
      command: 'morse.openSession',
      title: 'Open Session',
      arguments: [session.id],
    };
    return item;
  }

  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    if (this.refreshTimer) {
      clearTimeout(this.refreshTimer);
      this.refreshTimer = undefined;
    }
    this.unsubscribeGlobal();
    this.changeEmitter.dispose();
  }

  private scheduleRefresh(): void {
    if (this.disposed || this.refreshTimer) {
      return;
    }
    this.refreshTimer = setTimeout(() => {
      this.refreshTimer = undefined;
      this.refresh();
    }, REFRESH_COALESCE_MS);
  }

  private async loadSessions(): Promise<void> {
    if (this.loading) {
      await this.loading;
      return;
    }
    const run = (async () => {
      try {
        const all = await this.deps.runtime.sessions.listSessions({
          includeSubagents: true,
        });
        const roots = this.deps.getWorkspaceRoots();
        const scoped = all.filter((session) =>
          matchesWorkspaceRoots(session.cwd, roots),
        );
        this.graph = buildSessionGraph(scoped);
      } catch {
        this.graph = {
          roots: [],
          childrenByParent: new Map(),
          projectGroups: [],
        };
      } finally {
        this.loaded = true;
        this.loading = undefined;
      }
    })();
    this.loading = run;
    await run;
  }
}

export function buildSessionGraph(
  sessions: readonly SessionSummary[],
): SessionGraph {
  const byId = new Map(sessions.map((s) => [s.id, s]));
  const childrenByParent = new Map<string, SessionSummary[]>();
  const roots: SessionSummary[] = [];

  for (const session of sessions) {
    if (session.parentId && byId.has(session.parentId)) {
      const list = childrenByParent.get(session.parentId);
      if (list) {
        list.push(session);
      } else {
        childrenByParent.set(session.parentId, [session]);
      }
    } else {
      roots.push(session);
    }
  }

  roots.sort(compareSessions);
  for (const children of childrenByParent.values()) {
    children.sort(compareSessions);
  }

  const groupMap = new Map<
    string,
    {
      key: string;
      cwd: string;
      name: string;
      roots: SessionSummary[];
      latestUpdatedAt: string;
    }
  >();

  for (const root of roots) {
    const displayCwd = root.cwd?.trim() || NO_WORKSPACE_LABEL;
    const key = canonicalPathKey(root.cwd) || NO_WORKSPACE_LABEL;
    const existing = groupMap.get(key);
    if (existing) {
      existing.roots.push(root);
      if (root.updatedAt > existing.latestUpdatedAt) {
        existing.latestUpdatedAt = root.updatedAt;
      }
    } else {
      groupMap.set(key, {
        key,
        cwd: displayCwd,
        name:
          displayCwd === NO_WORKSPACE_LABEL
            ? NO_WORKSPACE_LABEL
            : path.basename(displayCwd) || displayCwd,
        roots: [root],
        latestUpdatedAt: root.updatedAt,
      });
    }
  }

  const projectGroups = [...groupMap.values()]
    .sort((a, b) => b.latestUpdatedAt.localeCompare(a.latestUpdatedAt))
    .map(({ key, cwd, name, roots: groupRoots }) => ({
      key,
      cwd,
      name,
      roots: groupRoots,
    }));

  return { roots, childrenByParent, projectGroups };
}

export function matchesWorkspaceRoots(
  cwd: string | undefined,
  workspaceRoots: readonly string[],
): boolean {
  if (workspaceRoots.length === 0) {
    return true;
  }
  if (!cwd) {
    return false;
  }
  const normCwd = canonicalPathKey(cwd);
  return workspaceRoots.some((root) => {
    const normRoot = canonicalPathKey(root);
    return normCwd === normRoot || normCwd.startsWith(`${normRoot}/`);
  });
}

function canonicalPathKey(raw: string | undefined): string {
  if (!raw) {
    return '';
  }
  const normalized = raw.trim().replace(/\\/g, '/').replace(/\/+$/, '');
  return /^[a-z]:/i.test(normalized) ? normalized.toLowerCase() : normalized;
}

function compareSessions(a: SessionSummary, b: SessionSummary): number {
  const aRunning = a.streaming || a.backgroundActive ? 1 : 0;
  const bRunning = b.streaming || b.backgroundActive ? 1 : 0;
  if (aRunning !== bRunning) {
    return bRunning - aRunning;
  }
  return b.updatedAt.localeCompare(a.updatedAt);
}

function resolveSessionIcon(
  session: SessionSummary,
  isActive: boolean,
): vscode.ThemeIcon {
  if (session.streaming) {
    return new vscode.ThemeIcon(
      'loading~spin',
      new vscode.ThemeColor('charts.blue'),
    );
  }
  if (session.backgroundActive) {
    return new vscode.ThemeIcon('pulse', new vscode.ThemeColor('charts.blue'));
  }
  const color = isActive ? new vscode.ThemeColor('charts.blue') : undefined;
  if (session.subagent || session.origin === 'subagent') {
    return new vscode.ThemeIcon('sparkle', color);
  }
  if (session.origin === 'edit') {
    return new vscode.ThemeIcon('edit', color);
  }
  if (session.origin === 'fork' || session.parentId) {
    return new vscode.ThemeIcon('repo-forked', color);
  }
  return new vscode.ThemeIcon('comment-discussion', color);
}

function formatSessionDescription(
  session: SessionSummary,
  isActive: boolean,
): string {
  const parts: string[] = [];
  if (session.streaming) {
    parts.push('running');
  } else if (isActive) {
    parts.push('active');
  }
  if (session.engineId) {
    parts.push(session.engineId);
  }
  const rel = formatRelativeTime(session.updatedAt);
  if (rel) {
    parts.push(rel);
  }
  return parts.join(' · ');
}

function buildSessionTooltip(session: SessionSummary): vscode.MarkdownString {
  const md = new vscode.MarkdownString();
  md.appendMarkdown(`**${escapeMarkdown(session.title || 'New session')}**\n\n`);
  md.appendMarkdown(`Engine: \`${session.engineId}\``);
  if (session.cwd) {
    md.appendMarkdown(`  \nWorkspace: \`${session.cwd}\``);
  }
  if (session.updatedAt) {
    md.appendMarkdown(`  \nUpdated: ${session.updatedAt}`);
  }
  return md;
}

function formatRelativeTime(iso: string | undefined): string {
  if (!iso) {
    return '';
  }
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) {
    return '';
  }
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) {
    return 'now';
  }
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) {
    return `${diffMin}m`;
  }
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) {
    return `${diffHr}h`;
  }
  const diffDay = Math.floor(diffHr / 24);
  return `${diffDay}d`;
}

function escapeMarkdown(value: string): string {
  return value.replace(/[\\`*_{}[\]()#+\-.!]/g, '\\$&');
}
