export interface PromptMediaCapabilities {
  image?: boolean;
  audio?: boolean;
  video?: boolean;
}

export interface EngineCapabilitiesDto {
  streaming: boolean;
  modes: boolean;
  models: boolean;
  resume: boolean;
  messageEdit: boolean;
  messageFork: boolean;
  quota?: boolean;
  tui?: boolean;
  nativeCompact?: boolean;
  promptMedia?: PromptMediaCapabilities;
}

export interface EngineInfo {
  id: string;
  name: string;
  transport: string;
  available: boolean;
  executablePath?: string;
  error?: string;
  capabilities: EngineCapabilitiesDto;
}

export type SwitchEngineContextMode =
  | 'auto'
  | 'handoff-prompt'
  | 'digest'
  | 'full-transcript'
  | 'none';

export type SessionHandoffTier =
  | 'existing-compaction'
  | 'handoff-prompt'
  | 'compaction-plus-digest'
  | 'transcript-digest'
  | 'full-transcript'
  | 'none';

export interface SessionHandoffMeta {
  fromEngineId: string;
  toEngineId: string;
  fromModelId?: string;
  toModelId?: string;
  tier: SessionHandoffTier;
  fallbackReason?: string;
  estimatedTokens: number;
}

export interface SessionSegmentSummary {
  engineId: string;
  sessionId: string;
  modelId?: string;
  startedAt: string;
  endedAt?: string;
  messageCount?: number;
  handoff?: {
    tier: SessionHandoffTier;
    estimatedTokens: number;
    fallbackReason?: string;
  };
}

export interface SessionSummary {
  id: string;
  engineId: string;
  engineSessionId?: string;
  cwd: string;
  title: string;
  titlePinned?: boolean;
  messageCount?: number;
  segmentCount?: number;
  engineIds?: string[];
  parentId?: string;
  subagent?: boolean;
  origin?: 'fork' | 'edit' | 'subagent';
  active?: boolean;
  streaming?: boolean;
  createdAt: string;
  updatedAt: string;
}

export type TraceStepStatus = 'running' | 'completed' | 'failed';

export interface SessionTraceStep {
  id: string;
  kind: 'thought' | 'tool';
  title: string;
  preview?: string;
  input?: string;
  output?: string;
  content?: string;
  status?: TraceStepStatus;
  startedAt?: number;
  durationMs?: number;
}

export type SessionMessageSegment =
  | { kind: 'steps'; steps: SessionTraceStep[] }
  | { kind: 'text'; text: string };

export interface SessionMessage {
  id: string;
  role: 'user' | 'assistant' | 'system' | 'compaction' | 'handoff';
  text: string;
  thinking?: string;
  attachments?: PromptAttachment[];
  steps?: SessionTraceStep[];
  segments?: SessionMessageSegment[];
  engineId?: string;
  segmentIndex?: number;
  model?: string;
  thinkingLevel?: string;
  tokensBefore?: number;
  handoff?: SessionHandoffMeta;
  createdAt: string;
}

export interface SessionActivity {
  sessionId: string;
  status: 'thinking' | 'typing' | 'tool' | 'idle';
  detail?: string;
}

export interface ModelOption {
  id: string;
  name: string;
  provider?: string;
  description?: string;
  contextWindow?: number;
  outputLimit?: number;
  capabilities?: string[];
}

export interface SlashCommandOption {
  name: string;
  description?: string;
  inputHint?: string;
}

export interface EngineModelsResponse {
  models: ModelOption[];
  currentModelId?: string;
  modes?: ModelOption[];
  currentModeId?: string;
  thinkingLevels?: ModelOption[];
  currentThinkingLevel?: string;
  commands?: SlashCommandOption[];
}

export interface EngineQuotaBucket {
  id: string;
  name: string;
  description?: string;
  window?: string;
  /** Fraction of quota remaining, clamped to [0, 1]. */
  remainingFraction: number;
  /** ISO-8601 timestamp when this bucket resets, if active. */
  resetTime?: string;
}

export interface EngineQuotaGroup {
  name: string;
  description?: string;
  buckets: EngineQuotaBucket[];
}

export interface EngineQuota {
  engineId: string;
  description?: string;
  groups: EngineQuotaGroup[];
  fetchedAt: string;
}

export interface EngineTuiAction {
  id: string;
  label: string;
  description?: string;
  /** Optional slash command name (without leading `/`) to surface in the composer. */
  slashCommand?: string;
  /** Executable invoked inside the PTY (or integrated terminal). */
  command: string;
  args?: string[];
  /** Optional keystrokes sent once the TUI finishes booting (e.g. `"/usage\\r"`). */
  initialInput?: string;
  /** Settle delay after first output before sending `initialInput`. */
  initialInputDelayMs?: number;
}

export interface CreateTerminalRequest {
  engineId: string;
  actionId: string;
  cwd?: string;
  cols?: number;
  rows?: number;
}

export interface TerminalSessionInfo {
  id: string;
  engineId: string;
  actionId: string;
  title: string;
  commandLabel: string;
  cwd: string;
}

export interface TerminalInputRequest {
  data: string;
}

export interface TerminalResizeRequest {
  cols: number;
  rows: number;
}

export type TerminalStreamEvent =
  | { type: 'data'; data: string }
  | { type: 'exit'; exitCode: number | null; signal?: string };

export interface SessionTurnSummary {
  id: string;
  text: string;
  messageIndex: number;
}

export interface SessionSpeed {
  avgTokensPerSecond: number;
  peakTokensPerSecond?: number;
  slowestTokensPerSecond?: number;
  lastTokensPerSecond?: number;
}

export interface SessionUsage {
  contextTokens?: number;
  contextWindow?: number;
  outputLimit?: number;
  inputTokens?: number;
  outputTokens?: number;
  reasoningTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  cost?: number;
  speed?: SessionSpeed;
  totalMessages: number;
  userMessages: number;
  assistantMessages: number;
  toolCalls: number;
}

export interface PromptAttachment {
  id: string;
  name: string;
  mimeType: string;
  size: number;
  dataUrl?: string;
  textContent?: string;
}

export interface SessionDetail extends SessionSummary {
  messages: SessionMessage[];
  totalMessages?: number;
  hasMoreMessages?: boolean;
  firstMessageIndex?: number;
  turns?: SessionTurnSummary[];
  segments?: SessionSegmentSummary[];
  usage?: SessionUsage;
  activity?: SessionActivity;
  models?: ModelOption[];
  currentModelId?: string;
  modes?: ModelOption[];
  currentModeId?: string;
  thinkingLevels?: ModelOption[];
  currentThinkingLevel?: string;
  commands?: SlashCommandOption[];
  queue?: QueuedPromptItem[];
  queuePaused?: QueuePauseReason;
  pendingInteractions?: PendingInteraction[];
}

export type InteractionKind = 'permission' | 'elicitation';

export interface PermissionOption {
  optionId: string;
  name: string;
  kind?: 'allow_once' | 'allow_always' | 'reject_once' | 'reject_always' | string;
}

export interface ElicitationFieldOption {
  value: string;
  label: string;
  description?: string;
}

export type ElicitationFieldType =
  | 'string'
  | 'number'
  | 'integer'
  | 'boolean'
  | 'array';

export interface ElicitationField {
  name: string;
  title: string;
  description?: string;
  type: ElicitationFieldType;
  required?: boolean;
  defaultValue?: string | number | boolean | string[];
  options?: ElicitationFieldOption[];
  multiple?: boolean;
}

export interface PendingInteraction {
  id: string;
  sessionId: string;
  kind: InteractionKind;
  title: string;
  description?: string;
  toolCallId?: string;
  toolTitle?: string;
  toolKind?: string;
  rawInput?: unknown;
  options?: PermissionOption[];
  fields?: ElicitationField[];
  createdAt: string;
}

export type ElicitationAnswerValue = string | number | boolean | string[];

export type ResolveInteractionRequest =
  | {
      action: 'select';
      optionId: string;
    }
  | {
      action: 'accept';
      content: Record<string, ElicitationAnswerValue>;
    }
  | {
      action: 'decline';
    }
  | {
      action: 'cancel';
    };

export type QueuePauseReason = 'stopped' | 'failed';

export interface QueuedPromptItem {
  id: string;
  text: string;
  attachments?: PromptAttachment[];
  compaction?: { instructions?: string };
  model?: string;
  mode?: string;
  thinkingLevel?: string;
  createdAt: string;
}

export interface SessionQueueState {
  sessionId: string;
  queue: QueuedPromptItem[];
  paused?: QueuePauseReason;
}

export interface EnqueuePromptRequest {
  text: string;
  attachments?: PromptAttachment[];
  compaction?: { instructions?: string };
  model?: string;
  mode?: string;
  thinkingLevel?: string;
}

export interface ReorderQueueRequest {
  itemId: string;
  targetId: string;
}

export interface SessionMessagesPage {
  messages: SessionMessage[];
  totalMessages: number;
  hasMoreMessages: boolean;
  firstMessageIndex: number;
}

export interface CreateSessionRequest {
  engineId: string;
  cwd?: string;
  title?: string;
}

export interface RenameSessionRequest {
  title: string;
}

export interface SendPromptRequest {
  text: string;
  model?: string;
  mode?: string;
  thinkingLevel?: string;
  attachments?: PromptAttachment[];
}

export interface SetSessionModelRequest {
  modelId: string;
}

export interface SetSessionModeRequest {
  modeId: string;
}

export interface SetSessionThinkingRequest {
  level: string;
}

export interface ReconcileEngineSummary {
  engineId: string;
  reported: number;
  upserted: number;
  removed: number;
  error?: string;
}

export interface ReconcileSessionsResponse {
  totalSessions: number;
  engines: ReconcileEngineSummary[];
  reconciledAt: string;
}

export interface DirectoryEntry {
  name: string;
  path: string;
}

export interface DirectoryListing {
  path: string;
  parent?: string;
  directories: DirectoryEntry[];
  isGitRepo: boolean;
  roots: DirectoryEntry[];
}

export interface WorkspaceDirItem {
  name: string;
  /** Project-relative POSIX path. */
  path: string;
  kind: 'dir' | 'file';
  size?: number;
}

export interface WorkspaceDirListing {
  /** Project-relative POSIX path (`''` for root). */
  path: string;
  entries: WorkspaceDirItem[];
}

export interface WorkspaceFilesListing {
  cwd: string;
  files: string[];
  /** Project-relative POSIX directory paths (without trailing `/`), sorted. */
  directories?: string[];
  truncated: boolean;
}

export interface WorkspaceFilePreview {
  path: string;
  content: string;
  size: number;
  truncated: boolean;
  binary: boolean;
}

export interface WorkspaceSearchMatchRange {
  /** Inclusive 0-based UTF-16 offset within `lineText`. */
  start: number;
  /** Exclusive 0-based UTF-16 offset within `lineText`. */
  end: number;
}

export interface WorkspaceSearchResult {
  /** Project-relative POSIX path. */
  path: string;
  /** 1-based line number of the match. */
  line: number;
  /** 1-based column number of the first match on this line. */
  column: number;
  /** Line content (windowed around the first match for very long lines). */
  lineText: string;
  /** All match ranges within `lineText`. */
  matches: WorkspaceSearchMatchRange[];
}

export interface WorkspaceSearchRequest {
  cwd: string;
  query: string;
  matchCase?: boolean;
  wholeWord?: boolean;
  regex?: boolean;
  /** Comma/semicolon/space-separated globs, with `!pattern` exclusions. */
  fileMask?: string;
  /** Optional project-relative directory prefix to search within. */
  directory?: string;
  /** Optional explicit project-relative file list (e.g. Open Files scope). */
  paths?: string[];
  /** Maximum matched lines returned (default 500, capped at 2000). */
  maxMatches?: number;
}

export interface WorkspaceSearchResponse {
  cwd: string;
  query: string;
  results: WorkspaceSearchResult[];
  /** Total individual match occurrences across returned lines. */
  totalMatches: number;
  /** Number of distinct files with at least one returned match. */
  matchedFiles: number;
  /** Number of candidate text files scanned. */
  scannedFiles: number;
  /** True when stopped early because `maxMatches` was reached. */
  truncated: boolean;
}

export interface GitFileStatus {
  path: string;
  /** Two-letter `git status --porcelain=v1` code (e.g. ` M`, `M `, `??`, `A `). */
  status: string;
}

export interface GitStatus {
  isRepo: boolean;
  files: GitFileStatus[];
  branch?: string;
  refs?: string;
}

export interface GitSync {
  isRepo: boolean;
  branch?: string;
  upstream?: string;
  ahead: number;
  behind: number;
}

export interface GitBranches {
  isRepo: boolean;
  current?: string;
  local: string[];
  remote: string[];
  tags: string[];
}

export interface GitCommit {
  hash: string;
  shortHash: string;
  parents: string[];
  refs: string[];
  author: string;
  authorEmail?: string;
  date: string;
  subject: string;
  body?: string;
}

export interface GitLog {
  isRepo: boolean;
  root?: string;
  branch?: string;
  commits: GitCommit[];
  hasMore?: boolean;
}

export interface GitCommitFiles {
  isRepo: boolean;
  hash: string;
  files: GitFileStatus[];
}

export interface GitRepoInfo {
  /** Path relative to workspace cwd (`''` when cwd itself is the repo). */
  path: string;
  /** Absolute path to the repository root. */
  root: string;
  /** Display name (folder basename). */
  name: string;
  /** True when the workspace cwd itself belongs to this repository. */
  current: boolean;
  branch?: string;
  changedCount?: number;
}

export interface GitRepos {
  isRepo: boolean;
  repos: GitRepoInfo[];
}

export interface GitMutationResult {
  ok: boolean;
  message?: string;
}

export interface GitSyncMutationResult extends GitMutationResult {
  sync: GitSync;
}

export interface GitCwdRequest {
  cwd?: string;
}

export interface GitPathsRequest {
  cwd?: string;
  paths: string[];
}

export interface GitCommitRequest {
  cwd?: string;
  message: string;
  amend?: boolean;
}

export interface GitCheckoutRequest {
  cwd?: string;
  branch: string;
  create?: boolean;
}

export interface GitWorktreeInfo {
  /** Absolute path to the worktree directory. */
  path: string;
  /** Display name (directory basename). */
  name: string;
  /** Full commit hash checked out in this worktree, if any. */
  head?: string;
  /** Short local branch name, omitted when detached or bare. */
  branch?: string;
  /** True when the worktree is a bare repository. */
  bare: boolean;
  /** True when HEAD is detached. */
  detached: boolean;
  /** True when the worktree is locked (`git worktree lock`). */
  locked: boolean;
  /** Optional lock reason reported by git. */
  lockReason?: string;
  /** True when git reports the worktree as prunable/stale. */
  prunable: boolean;
  /** Optional prune reason reported by git. */
  pruneReason?: string;
  /** True when this is the main worktree for the repository. */
  isMain: boolean;
  /** True when the requested `cwd` belongs to this worktree. */
  current: boolean;
}

export interface GitWorktrees {
  isRepo: boolean;
  worktrees: GitWorktreeInfo[];
}

export interface GitWorktreeAddRequest {
  cwd?: string;
  /** Target directory path (absolute, or relative to repository root). */
  path: string;
  /** Branch name to checkout or create. */
  branch?: string;
  /** When true, create a new branch (`-b <branch>`) from `startPoint` or `HEAD`. */
  createBranch?: boolean;
  /** Optional commit/branch/tag start point when creating a branch or detaching. */
  startPoint?: string;
  /** When true, checkout a detached HEAD (`--detach`). */
  detach?: boolean;
}

export interface GitWorktreeRemoveRequest {
  cwd?: string;
  path: string;
  force?: boolean;
}

export interface GitWorktreeLockRequest {
  cwd?: string;
  path: string;
  reason?: string;
}

export interface GitWorktreePathRequest {
  cwd?: string;
  path: string;
}

export interface WorkspaceGitDiff {
  path: string;
  diff: string;
}

export type DiffViewMode = 'file' | 'unified' | 'split';

export interface ForkMessageRequest {
  messageId: string;
}

export interface ForkMessageResponse {
  session: SessionDetail;
  seedText: string;
  seedAttachments?: PromptAttachment[];
}

export interface EditMessageRequest {
  messageId: string;
  text: string;
}

export interface EditMessageResponse {
  session: SessionDetail;
}

export interface PrepareSwitchEngineRequest {
  targetEngineId: string;
  contextMode?: SwitchEngineContextMode;
  instructions?: string;
}

export interface PrepareSwitchEngineResponse {
  fromEngineId: string;
  toEngineId: string;
  contextMode: SwitchEngineContextMode;
  tier: SessionHandoffTier;
  tierLabel: string;
  summary: string;
  estimatedTokens: number;
  fullTranscriptTokens: number;
  hasExistingCompaction: boolean;
  fallbackReason?: string;
  highCostWarning?: boolean;
}

export interface SwitchEngineRequest {
  targetEngineId: string;
  summary?: string;
  tier?: SessionHandoffTier;
  fallbackReason?: string;
  model?: string;
  mode?: string;
  thinkingLevel?: string;
}

export interface SwitchEngineResponse {
  session: SessionDetail;
  handoffMessage: SessionMessage;
}

export interface HostConfirmRequest {
  message: string;
  title?: string;
  confirmLabel?: string;
  danger?: boolean;
}

export type HostSurface = 'browser' | 'sidebar' | 'tab';

export interface HostEnvironmentContext {
  host: 'browser' | 'vscode';
  surface: HostSurface;
  /** When `surface === 'tab'`, the session id pinned to this editor tab. */
  sessionId?: string;
  /** Primary active workspace folder path, if any. */
  workspaceCwd?: string;
  /** All open workspace folder paths. */
  workspaceRoots?: string[];
  /** Preferred default engine id from host settings, if configured. */
  defaultEngine?: string;
}

export type HostNotificationKind =
  | 'interaction'
  | 'error'
  | 'completed'
  | 'queue'
  | 'deleted'
  | 'reconciled';

export interface HostNotificationPayload {
  id: string;
  kind: HostNotificationKind;
  sessionId?: string;
  title: string;
  message?: string;
  /** Sticky toasts (interaction requests) stay until resolved or dismissed. */
  sticky: boolean;
}

export interface EditorSelectionPayload {
  filePath: string;
  relativePath: string;
  languageId?: string;
  startLine: number;
  endLine: number;
  startColumn?: number;
  endColumn?: number;
  text?: string;
}

export type MorseRpcMethod =
  | 'host/confirm'
  | 'engines/list'
  | 'engines/models'
  | 'engines/quota'
  | 'engines/tui-actions'
  | 'terminals/open'
  | 'workspace/directories'
  | 'workspace/files'
  | 'sessions/list'
  | 'sessions/reconcile'
  | 'sessions/rename'
  | 'sessions/get'
  | 'sessions/messages'
  | 'sessions/create'
  | 'sessions/prompt'
  | 'sessions/fork'
  | 'sessions/edit'
  | 'sessions/compact'
  | 'sessions/switch-engine/prepare'
  | 'sessions/switch-engine'
  | 'sessions/queue/get'
  | 'sessions/queue/enqueue'
  | 'sessions/queue/remove'
  | 'sessions/queue/reorder'
  | 'sessions/queue/sendNow'
  | 'sessions/queue/continue'
  | 'sessions/queue/continueAnswer'
  | 'sessions/queue/resume'
  | 'sessions/model'
  | 'sessions/mode'
  | 'sessions/thinking'
  | 'sessions/abort'
  | 'sessions/interactions/resolve'
  | 'sessions/delete'
  | 'sessions/deleteProject';

export type WebviewToHostMessage =
  | {
      type: 'rpc/request';
      id: string;
      method: MorseRpcMethod;
      params?: unknown;
    }
  | {
      type: 'stream/subscribe';
      subscriptionId: string;
      channel: 'global' | 'session';
      sessionId?: string;
    }
  | {
      type: 'stream/unsubscribe';
      subscriptionId: string;
    }
  | {
      type: 'host/ready';
    }
  | {
      type: 'host/activeSessionChanged';
      sessionId?: string;
      title?: string;
    }
  | {
      type: 'host/openSessionInTab';
      sessionId: string;
      title?: string;
    }
  | {
      type: 'host/openExternal';
      url: string;
    };

export type HostToWebviewMessage =
  | {
      type: 'rpc/response';
      id: string;
      ok: true;
      result: unknown;
    }
  | {
      type: 'rpc/response';
      id: string;
      ok: false;
      error: string;
      code?: string;
    }
  | {
      type: 'stream/opened';
      subscriptionId: string;
    }
  | {
      type: 'stream/event';
      subscriptionId: string;
      event: { type: string; data?: unknown };
    }
  | {
      type: 'stream/error';
      subscriptionId: string;
      error: string;
    }
  | {
      type: 'host/context';
      context: HostEnvironmentContext;
    }
  | {
      type: 'host/command';
      command: 'newSession' | 'openSession';
      sessionId?: string;
    }
  | {
      type: 'host/attachSelection';
      selection: EditorSelectionPayload;
    }
  | {
      type: 'host/selectionPreview';
      selection: EditorSelectionPayload | null;
    }
  | {
      type: 'host/notify';
      notification: HostNotificationPayload;
    }
  | {
      type: 'host/dismissNotification';
      id: string;
    };

