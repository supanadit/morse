import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { dirname } from 'node:path';
import type {
  TabUiLayoutState,
  UiStateGitDrawerTab,
  UiStateLeftRail,
  UiStateRightPanel,
  WorkbenchUiState,
} from '@morse/protocol';
import { morseUiStatePath } from '../session/data-dir.js';

export interface FileUiStateStoreOptions {
  filePath?: string;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function normalizeRail(raw: unknown): UiStateLeftRail {
  return raw === 'prompts' ? 'prompts' : 'sessions';
}

function normalizeRightPanel(raw: unknown): UiStateRightPanel {
  return raw === 'files' ||
    raw === 'git' ||
    raw === 'usage' ||
    raw === 'activity' ||
    raw === 'prompt'
    ? raw
    : null;
}

function normalizeDrawerTab(raw: unknown): UiStateGitDrawerTab {
  return raw === 'worktrees' ? 'worktrees' : 'log';
}

function normalizeOptionalNumber(raw: unknown): number | undefined {
  return typeof raw === 'number' && Number.isFinite(raw) ? raw : undefined;
}

function sanitizeUiState(raw: unknown): WorkbenchUiState | null {
  if (!isPlainObject(raw)) return null;

  const openTabIds = Array.isArray(raw['openTabIds'])
    ? [...new Set(raw['openTabIds'].filter((id): id is string => typeof id === 'string' && id.length > 0))]
    : [];
  const activeTabId =
    typeof raw['activeTabId'] === 'string' && raw['activeTabId'].length > 0
      ? raw['activeTabId']
      : null;

  const draftTabs: WorkbenchUiState['draftTabs'] = {};
  if (isPlainObject(raw['draftTabs'])) {
    for (const [key, val] of Object.entries(raw['draftTabs'])) {
      if (!isPlainObject(val)) continue;
      draftTabs[key] = {
        ...(typeof val['cwd'] === 'string' ? { cwd: val['cwd'] } : {}),
        ...(typeof val['engineId'] === 'string'
          ? { engineId: val['engineId'] }
          : {}),
      };
    }
  }

  const promptTabs: WorkbenchUiState['promptTabs'] = {};
  if (isPlainObject(raw['promptTabs'])) {
    for (const [key, val] of Object.entries(raw['promptTabs'])) {
      if (isPlainObject(val) && isPlainObject(val['draft'])) {
        promptTabs[key] = val as unknown as WorkbenchUiState['promptTabs'][string];
      }
    }
  }

  const fileTabs: NonNullable<WorkbenchUiState['fileTabs']> = [];
  if (Array.isArray(raw['fileTabs'])) {
    for (const item of raw['fileTabs']) {
      if (
        !isPlainObject(item) ||
        typeof item['id'] !== 'string' ||
        typeof item['cwd'] !== 'string' ||
        typeof item['path'] !== 'string' ||
        !item['cwd'].trim() ||
        !item['path'].trim()
      ) {
        continue;
      }
      const mode =
        item['mode'] === 'file' ||
        item['mode'] === 'unified' ||
        item['mode'] === 'split'
          ? item['mode']
          : undefined;
      fileTabs.push({
        id: item['id'],
        ...(typeof item['sessionId'] === 'string' && item['sessionId'].trim()
          ? { sessionId: item['sessionId'] }
          : {}),
        ...(typeof item['mention'] === 'boolean'
          ? { mention: item['mention'] }
          : {}),
        cwd: item['cwd'],
        path: item['path'],
        ...(mode ? { mode } : {}),
        ...(typeof item['commitHash'] === 'string' && item['commitHash'].trim()
          ? { commitHash: item['commitHash'] }
          : {}),
        ...(typeof item['focusLine'] === 'number' &&
        Number.isFinite(item['focusLine'])
          ? { focusLine: item['focusLine'] }
          : {}),
        ...(typeof item['focusEndLine'] === 'number' &&
        Number.isFinite(item['focusEndLine'])
          ? { focusEndLine: item['focusEndLine'] }
          : {}),
      });
    }
  }

  const tabStates: Record<string, TabUiLayoutState> = {};
  if (isPlainObject(raw['tabStates'])) {
    for (const [key, val] of Object.entries(raw['tabStates'])) {
      if (!isPlainObject(val)) continue;
      const entry: TabUiLayoutState = {};
      if ('rightPanel' in val) {
        entry.rightPanel = normalizeRightPanel(val['rightPanel']);
      }
      if (typeof val['gitLogOpen'] === 'boolean') {
        entry.gitLogOpen = val['gitLogOpen'];
      }
      if (val['gitDrawerTab'] === 'log' || val['gitDrawerTab'] === 'worktrees') {
        entry.gitDrawerTab = val['gitDrawerTab'];
      }
      if (
        val['activeChipId'] === null ||
        typeof val['activeChipId'] === 'string'
      ) {
        entry.activeChipId = val['activeChipId'];
      }
      tabStates[key] = entry;
    }
  }

  const sidebarWidth = normalizeOptionalNumber(raw['sidebarWidth']);
  const rightPanelWidth = normalizeOptionalNumber(raw['rightPanelWidth']);
  const gitLogHeight = normalizeOptionalNumber(raw['gitLogHeight']);
  const terminalHeight = normalizeOptionalNumber(raw['terminalHeight']);
  const activeTerminalId =
    typeof raw['activeTerminalId'] === 'string' &&
    raw['activeTerminalId'].length > 0
      ? raw['activeTerminalId']
      : raw['activeTerminalId'] === null
        ? null
        : undefined;

  return {
    version: 1,
    openTabIds,
    activeTabId,
    draftTabs,
    promptTabs,
    fileTabs,
    activeRailView: normalizeRail(raw['activeRailView']),
    sidebarOpen: typeof raw['sidebarOpen'] === 'boolean' ? raw['sidebarOpen'] : true,
    ...(sidebarWidth !== undefined ? { sidebarWidth } : {}),
    rightPanel: normalizeRightPanel(raw['rightPanel']),
    ...(rightPanelWidth !== undefined ? { rightPanelWidth } : {}),
    gitLogOpen: Boolean(raw['gitLogOpen']),
    gitDrawerTab: normalizeDrawerTab(raw['gitDrawerTab']),
    ...(gitLogHeight !== undefined ? { gitLogHeight } : {}),
    ...(typeof raw['terminalOpen'] === 'boolean'
      ? { terminalOpen: raw['terminalOpen'] }
      : {}),
    ...(terminalHeight !== undefined ? { terminalHeight } : {}),
    ...(activeTerminalId !== undefined ? { activeTerminalId } : {}),
    tabStates,
    ...(typeof raw['updatedAt'] === 'string' ? { updatedAt: raw['updatedAt'] } : {}),
  };
}

/**
 * Atomic JSON store for Morse's workbench UI state (`~/.morse/ui-state.json`).
 */
export class FileUiStateStore {
  private readonly filePath: string;

  constructor(options?: FileUiStateStoreOptions) {
    this.filePath = options?.filePath ?? morseUiStatePath();
  }

  getPath(): string {
    return this.filePath;
  }

  read(): WorkbenchUiState | null {
    if (!existsSync(this.filePath)) {
      return null;
    }
    try {
      const raw = readFileSync(this.filePath, 'utf8');
      return sanitizeUiState(JSON.parse(raw));
    } catch {
      return null;
    }
  }

  write(state: WorkbenchUiState): WorkbenchUiState {
    const sanitized = sanitizeUiState({
      ...state,
      version: 1,
      updatedAt: new Date().toISOString(),
    });
    if (!sanitized) {
      throw new Error('Invalid workbench UI state payload.');
    }
    const dir = dirname(this.filePath);
    mkdirSync(dir, { recursive: true });
    const tempPath = `${this.filePath}.${process.pid}.${Date.now()}.tmp`;
    writeFileSync(tempPath, `${JSON.stringify(sanitized, null, 2)}\n`, 'utf8');
    renameSync(tempPath, this.filePath);
    return sanitized;
  }
}
