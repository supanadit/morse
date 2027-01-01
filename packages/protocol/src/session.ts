import type { ModelOption, SlashCommandOption } from './engine.js';
import type { PendingInteraction } from './interaction.js';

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

export type BackgroundTaskKind = 'subagent' | 'process' | 'timer' | 'workflow';

export type BackgroundTaskStatus = 'running' | 'completed' | 'failed' | 'killed';

export type BackgroundTaskStopMode = 'abort' | 'kill' | 'prompt';

export interface SessionBackgroundTask {
  id: string;
  kind: BackgroundTaskKind;
  title: string;
  detail?: string;
  status: BackgroundTaskStatus;
  startedAt?: string;
  completedAt?: string;
  exitCode?: number;
  /** OS process ID when the engine exposes a local background process PID. */
  pid?: number;
  /** How Morse can stop this task while running: child session abort, PID kill, or agent prompt. */
  stoppable?: BackgroundTaskStopMode;
  /** Linked Morse session ID when this task corresponds to a clickable child subagent session. */
  childSessionId?: string;
  /** Engine-native task, process, or child session identifier. */
  engineTaskId?: string;
  /** Optional local log/output file path for quick inspection. */
  logPath?: string;
  /** Live summary of what the subagent or process is currently doing. */
  currentActivity?: string;
}

export interface StopBackgroundTaskRequest {
  force?: boolean;
}

export interface StopBackgroundTaskResponse {
  ok: boolean;
  mode: BackgroundTaskStopMode;
  status: BackgroundTaskStatus;
  message?: string;
}

export type StopSessionStatus =
  | 'idle'
  | 'stopped'
  | 'forced'
  | 'unconfirmed'
  | 'unowned';

export type StopSessionMethod = 'protocol' | 'signal' | 'kill' | 'none';

export interface StopSessionRequest {
  /** Skip cooperative cancel and immediately terminate an isolated worker process. */
  force?: boolean;
}

export interface StopSessionResponse {
  status: StopSessionStatus;
  method: StopSessionMethod;
  /** True only when the underlying turn or isolated worker process is confirmed stopped. */
  guaranteed: boolean;
  durationMs: number;
  message?: string;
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
  /** True when background workers or child subagents are running while the main turn is idle. */
  backgroundActive?: boolean;
  /** Count of currently active child subagents or background workers, when known. */
  activeSubagents?: number;
  /** Tracked background processes, timers, workflows, and subagents for this session. */
  backgroundTasks?: SessionBackgroundTask[];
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

export type SystemMessageKind = 'wake' | 'mirror' | 'error' | 'info';

export interface SessionMessage {
  id: string;
  role: 'user' | 'assistant' | 'system' | 'compaction' | 'handoff';
  /** Semantic category for `role: 'system'` notices (wake trigger, delivery mirror, interruption, info). */
  systemKind?: SystemMessageKind;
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

export interface CompletedThoughtDelta {
  id: string;
  durationMs?: number;
}

export interface FinalizedStepUpdate {
  id: string;
  status: TraceStepStatus;
  durationMs?: number;
}

export type SessionMessageDelta =
  | {
      kind: 'text_delta';
      messageId: string;
      chunk: string;
      completedThoughts?: CompletedThoughtDelta[];
    }
  | {
      kind: 'thought_delta';
      messageId: string;
      stepId: string;
      chunk: string;
      preview: string;
      startedAt?: number;
      status: TraceStepStatus;
    }
  | {
      kind: 'step_upsert';
      messageId: string;
      step: SessionTraceStep;
      completedThoughts?: CompletedThoughtDelta[];
    }
  | {
      kind: 'finalize_steps';
      messageId: string;
      updates: FinalizedStepUpdate[];
    };

export interface SessionActivity {
  sessionId: string;
  status: 'thinking' | 'typing' | 'tool' | 'idle';
  detail?: string;
}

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

export interface SessionMessagesQuery {
  limit?: number;
  before?: number;
  beforeId?: string;
}

export interface SessionMessagesPage {
  messages: SessionMessage[];
  totalMessages: number;
  hasMoreMessages: boolean;
  firstMessageIndex: number;
}

export interface SessionListFilter {
  q?: string;
  cwd?: string;
  engine?: string;
  includeSubagents?: boolean;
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
