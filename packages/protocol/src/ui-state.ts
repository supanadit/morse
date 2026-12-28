import type {
  PromptTemplate,
  PromptTemplateArgInputType,
  PromptTemplateScope,
  PromptTemplateSource,
} from './prompt-template.js';

export type UiStateLeftRail = 'sessions' | 'prompts';
export type UiStateRightPanel =
  | 'files'
  | 'git'
  | 'usage'
  | 'activity'
  | 'prompt'
  | null;
export type UiStateGitDrawerTab = 'log' | 'worktrees';

export interface PersistedDraftTabMeta {
  cwd?: string;
  engineId?: string;
}

export interface PersistedPromptArg {
  key: string;
  name: string;
  label: string;
  description: string;
  defaultValue: string;
  hasDefault: boolean;
  required: boolean;
  placeholder: string;
  variadic: boolean;
  inputType?: PromptTemplateArgInputType;
  codeLanguage?: string;
}

export interface PersistedPromptDraft {
  mode: 'edit' | 'import';
  previousName?: string;
  editingScope: PromptTemplateScope;
  originalScope: PromptTemplateScope | null;
  source: PromptTemplateSource;
  name: string;
  description: string;
  argumentHint: string;
  body: string;
  args: PersistedPromptArg[];
  importSource: PromptTemplateSource | 'auto';
  importName: string;
  importRaw: string;
  testInlineArgs: string;
  testValues: Record<string, string>;
  dirty: boolean;
}

export interface PersistedPromptTab {
  id: string;
  mode: 'edit' | 'import';
  title: string;
  tooltip: string;
  template?: PromptTemplate;
  isNew: boolean;
  draft: PersistedPromptDraft;
}

export interface PersistedFileTab {
  id: string;
  sessionId?: string;
  mention?: boolean;
  cwd: string;
  path: string;
  mode?: 'file' | 'unified' | 'split';
  commitHash?: string;
  focusLine?: number;
  focusEndLine?: number;
}

export interface TabUiLayoutState {
  rightPanel?: UiStateRightPanel;
  gitLogOpen?: boolean;
  gitDrawerTab?: UiStateGitDrawerTab;
  activeChipId?: string | null;
}

/**
 * Persisted workbench UI state stored server-side (`~/.morse/ui-state.json`)
 * and mirrored locally so tabs, open file chips, unsaved prompt drafts, active
 * sidebars, and per-tab panel/git-log state survive refreshes and browser restarts.
 */
export interface WorkbenchUiState {
  version: 1;
  openTabIds: string[];
  activeTabId: string | null;
  draftTabs: Record<string, PersistedDraftTabMeta>;
  promptTabs: Record<string, PersistedPromptTab>;
  fileTabs?: PersistedFileTab[];
  activeRailView: UiStateLeftRail;
  sidebarOpen: boolean;
  sidebarWidth?: number;
  rightPanel: UiStateRightPanel;
  rightPanelWidth?: number;
  gitLogOpen: boolean;
  gitDrawerTab: UiStateGitDrawerTab;
  gitLogHeight?: number;
  terminalOpen?: boolean;
  terminalHeight?: number;
  activeTerminalId?: string | null;
  tabStates: Record<string, TabUiLayoutState>;
  updatedAt?: string;
}
