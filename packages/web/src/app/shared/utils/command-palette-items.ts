import type {
  EngineInfo,
  EngineTuiAction,
  SessionSummary,
} from '@morse/protocol';
import {
  SHORTCUTS,
  bindingLabel,
  isManagedShortcut,
  type ActionId,
  type ShortcutId,
} from '@core/shortcuts/shortcuts.catalog';
import { formatCompactTokenCount, type PaletteItem } from './command-palette';
import { normalizeDisplayCwd } from '@core/utils/cwd';
import { fileBaseName, fileDirName } from './file-tree';

export interface PaletteTabOption {
  id: string;
  title: string;
  engineId: string;
  streaming: boolean;
  isFile?: boolean;
  isDraft?: boolean;
  tooltip?: string;
}

export interface PaletteProjectOption {
  name: string;
  path: string;
  sessionCount: number;
}

export interface PaletteModelOption {
  id: string;
  label: string;
  provider?: string;
  description?: string;
  contextWindow?: number;
}

export interface BuildPaletteItemsInput {
  shortcutAvailability: ReadonlyMap<ShortcutId, boolean>;
  runShortcut: (id: ActionId) => void;
  tuiActions: readonly EngineTuiAction[];
  openTuiAction: (action: EngineTuiAction) => void;
  isEmbeddedTab: boolean;
  canToggleSidebar?: boolean;
  sidebarOpen: boolean;
  toggleSidebar: () => void;
  showWebChrome: boolean;
  hasWorkspaceContext: boolean;
  usagePanelOpen: boolean;
  toggleUsagePanel: () => void;
  filesPanelOpen: boolean;
  toggleFilesPanel: () => void;
  gitPanelOpen: boolean;
  toggleGitPanel: () => void;
  gitLogOpen: boolean;
  toggleGitLog: () => void;
  openGitWorktrees: () => void;
  terminalAvailable: boolean;
  terminalOpen: boolean;
  toggleTerminal: () => void;
  newTerminal: () => void;
  openPromptManager: () => void;
  reconciling: boolean;
  reconcileSessions: () => void;
  notificationsEnabled: boolean;
  toggleNotifications: () => void;
  canEnableBrowserNotifications: boolean;
  requestBrowserNotifications: () => void;
  sendTestNotification: () => void;
  activeWorkspaceCwd: string | undefined;
  workspaceFiles: readonly string[];
  openWorkspaceFile: (cwd: string, filePath: string) => void;
  activeTabId: string | null;
  openTabs: readonly PaletteTabOption[];
  selectTab: (id: string) => void;
  engines: readonly Pick<EngineInfo, 'id' | 'name'>[];
  currentSessionId: string | undefined;
  sessions: readonly SessionSummary[];
  selectSession: (id: string) => void;
  projects: readonly PaletteProjectOption[];
  newSessionInProject: (cwd: string) => void;
  controlsReady: boolean;
  models: readonly PaletteModelOption[];
  selectedModel: string;
  selectModel: (id: string) => void;
  modes: readonly PaletteModelOption[];
  selectedMode: string | undefined;
  selectMode: (id: string) => void;
  thinkingLevels: readonly PaletteModelOption[];
  selectedThinking: string | undefined;
  selectThinking: (id: string) => void;
}

export function buildPaletteItems(input: BuildPaletteItemsInput): PaletteItem[] {
  const items: PaletteItem[] = [];

  // 1. Shortcut-backed commands (same source of truth as the `?` help dialog)
  for (const spec of SHORTCUTS) {
    if (
      !isManagedShortcut(spec) ||
      spec.id === 'command.palette' ||
      input.shortcutAvailability.get(spec.id) !== true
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
      run: () => input.runShortcut(spec.id),
    });
  }

  // 2. Shell actions without dedicated keybindings
  for (const action of input.tuiActions) {
    items.push({
      id: `command:tui.${action.id}`,
      kind: 'command',
      label: action.label,
      description: action.description,
      badge: 'tui',
      icon: '>_',
      keywords: `tui terminal ${action.id} ${action.slashCommand ?? ''} ${action.command}`,
      run: () => input.openTuiAction(action),
    });
  }
  if ((input.canToggleSidebar ?? input.showWebChrome) && !input.isEmbeddedTab) {
    items.push({
      id: 'command:sidebar.toggle',
      kind: 'command',
      label: input.sidebarOpen ? 'Hide sidebar' : 'Show sidebar',
      description: 'Toggle the sessions sidebar',
      badge: 'view',
      icon: '›',
      keywords: 'sidebar panel toggle',
      run: input.toggleSidebar,
    });
  }
  items.push({
    id: 'command:usage.toggle',
    kind: 'command',
    label: input.usagePanelOpen ? 'Hide Usage sidebar' : 'Show Usage sidebar',
    description:
      'View remaining quota across installed engines and switch engines',
    badge: 'usage',
    icon: '›',
    keywords:
      'usage quota limits credits engines rate limit right sidebar panel',
    run: input.toggleUsagePanel,
  });
  if (input.showWebChrome && input.hasWorkspaceContext) {
    items.push({
      id: 'command:explorer.toggle',
      kind: 'command',
      label: input.filesPanelOpen ? 'Hide Files sidebar' : 'Show Files sidebar',
      description: 'Browse and search workspace files',
      badge: 'files',
      icon: '›',
      keywords: 'explorer files tree right sidebar panel browse code',
      run: input.toggleFilesPanel,
    });
    items.push({
      id: 'command:git.toggle',
      kind: 'command',
      label: input.gitPanelOpen ? 'Hide Git sidebar' : 'Show Git sidebar',
      description:
        'Stage, unstage, commit, and switch or create Git branches',
      badge: 'git',
      icon: '⎇',
      keywords: 'git stage unstage commit branch checkout right sidebar panel',
      run: input.toggleGitPanel,
    });
    items.push({
      id: 'command:git-log.toggle',
      kind: 'command',
      label: input.gitLogOpen ? 'Hide Git Log panel' : 'Show Git Log panel',
      description:
        'Browse commit graph, branch history, and commit file diffs',
      badge: 'git',
      icon: '⎇',
      keywords: 'git log history graph commits branches bottom panel',
      run: input.toggleGitLog,
    });
    items.push({
      id: 'command:git-worktrees.open',
      kind: 'command',
      label: 'Show Git Worktrees',
      description: 'List, add, lock, prune, or open linked git worktrees',
      badge: 'git',
      icon: '⎇',
      keywords: 'git worktree worktrees branch checkout folder bottom panel',
      run: input.openGitWorktrees,
    });
  }
  if (input.showWebChrome && input.terminalAvailable) {
    items.push({
      id: 'command:terminal.new',
      kind: 'command',
      label: 'New Terminal',
      description: 'Open a new persistent shell tab in the bottom terminal drawer',
      badge: 'terminal',
      icon: '>_',
      keywords: 'terminal shell console bash zsh powershell cmd new tab',
      run: input.newTerminal,
    });
  }
  items.push({
    id: 'command:prompts.manage',
    kind: 'command',
    label: 'Manage prompt templates',
    description: 'Create, edit, or normalize reusable /slash prompt templates',
    badge: 'prompts',
    icon: '/',
    keywords: 'prompt templates slash command pi opencode manage',
    run: () => input.openPromptManager(),
  });
  if (!input.reconciling) {
    items.push({
      id: 'command:sessions.reconcile',
      kind: 'command',
      label: 'Reconcile sessions',
      description: 'Rescan session histories across installed engines',
      badge: 'session',
      icon: '↻',
      keywords: 'refresh sync reload sessions',
      run: input.reconcileSessions,
    });
  }
  items.push({
    id: 'command:notifications.toggle',
    kind: 'command',
    label: input.notificationsEnabled
      ? 'Turn off notifications'
      : 'Turn on notifications',
    description: input.notificationsEnabled
      ? 'Mute in-app and browser turn alerts'
      : 'Alert when a session finishes or needs input',
    badge: 'notify',
    icon: '›',
    keywords: 'notifications alerts mute toast',
    run: input.toggleNotifications,
  });
  if (input.canEnableBrowserNotifications) {
    items.push({
      id: 'command:notifications.enableBrowser',
      kind: 'command',
      label: 'Enable browser notifications',
      description: 'Ask the browser for native desktop notification permission',
      badge: 'notify',
      icon: '›',
      keywords: 'notifications permission desktop browser allow',
      run: input.requestBrowserNotifications,
    });
  }
  if (input.notificationsEnabled) {
    items.push({
      id: 'command:notifications.test',
      kind: 'command',
      label: 'Send test notification',
      description: 'Preview how alerts appear in this browser',
      badge: 'notify',
      icon: '›',
      keywords: 'notifications test alert',
      run: input.sendTestNotification,
    });
    const cwd = input.activeWorkspaceCwd;
    if (cwd) {
      for (const filePath of input.workspaceFiles.slice(0, 500)) {
        items.push({
          id: `file:${filePath}`,
          kind: 'file',
          label: fileBaseName(filePath),
          description: fileDirName(filePath) || undefined,
          badge: 'file',
          icon: '▸',
          keywords: filePath,
          run: () => input.openWorkspaceFile(cwd, filePath),
        });
      }
    }
  }

  // 3. Open tabs (web workbench)
  if (input.showWebChrome) {
    for (const tab of input.openTabs) {
      items.push({
        id: `tab:${tab.id}`,
        kind: 'tab',
        label: tab.title || 'New session',
        description: tab.isDraft ? 'Draft tab' : tab.engineId || undefined,
        badge: tab.streaming
          ? 'running'
          : tab.isDraft
            ? 'draft'
            : tab.id === input.activeTabId
              ? 'active'
              : undefined,
        icon: tab.id === input.activeTabId ? '✓' : '▸',
        active: tab.id === input.activeTabId,
        keywords: `tab ${tab.engineId}`,
        run: () => input.selectTab(tab.id),
      });
    }
  }

  // 4. All loaded sessions (already sorted most-recent-first)
  const engineNames = new Map(input.engines.map((e) => [e.id, e.name]));
  for (const session of input.sessions) {
    const engineName = engineNames.get(session.engineId) ?? session.engineId;
    items.push({
      id: `session:${session.id}`,
      kind: 'session',
      label: session.title || 'New session',
      description: normalizeDisplayCwd(session.cwd),
      badge: session.streaming ? 'running' : engineName,
      icon: session.id === input.currentSessionId ? '✓' : '▸',
      active: session.id === input.currentSessionId,
      keywords: `${session.cwd} ${session.engineId} ${engineName}`,
      run: () => input.selectSession(session.id),
    });
  }

  // 5. Projects (starts a new session in that directory)
  for (const project of input.projects) {
    items.push({
      id: `project:${project.path}`,
      kind: 'project',
      label: project.name,
      description: project.path,
      badge: `${project.sessionCount}`,
      icon: '⌂',
      keywords: `new session project folder ${project.path}`,
      run: () => input.newSessionInProject(project.path),
    });
  }

  // 6. Active composer controls (model, mode, thinking)
  if (input.controlsReady) {
    const hasRealModels =
      input.models.length > 1 ||
      (input.models.length === 1 && input.models[0]?.id !== 'default');
    if (hasRealModels) {
      for (const model of input.models) {
        const isCurrent = model.id === input.selectedModel;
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
          run: () => input.selectModel(model.id),
        });
      }
    }
    for (const mode of input.modes) {
      const isCurrent = mode.id === input.selectedMode;
      items.push({
        id: `mode:${mode.id}`,
        kind: 'mode',
        label: mode.label,
        description: mode.description,
        badge: isCurrent ? 'active' : 'mode',
        icon: isCurrent ? '✓' : '◇',
        active: isCurrent,
        keywords: `mode ${mode.id}`,
        run: () => input.selectMode(mode.id),
      });
    }
    for (const level of input.thinkingLevels) {
      const isCurrent = level.id === input.selectedThinking;
      items.push({
        id: `thinking:${level.id}`,
        kind: 'thinking',
        label: level.label,
        description: isCurrent ? 'Current thinking level' : 'Set thinking level',
        icon: isCurrent ? '✓' : '○',
        active: isCurrent,
        keywords: `thinking reasoning level ${level.id}`,
        run: () => input.selectThinking(level.id),
      });
    }
  }

  return items;
}
