import { recordSegments, type EngineSession, type MorseSessionRecord } from '@morse/core';
import { extractLegacyPiUuid } from '@morse/engines';
import type {
  PendingInteraction,
  QueuedPromptItem,
  QueuePauseReason,
  SessionActivity,
  SessionBackgroundTask,
  SessionDetail,
  SessionMessage,
  SessionMessagesPage,
  SessionSegmentSummary,
  SessionSummary,
  SessionTurnSummary,
  SessionUsage,
  SlashCommandOption,
} from '@morse/protocol';
import { compactMessageForWire } from './session-event-parser.js';
import { formatTurnPreview } from './session-formatting.js';

export interface ProjectableSessionState {
  record: MorseSessionRecord;
  engineSession?: EngineSession;
  messages: SessionMessage[];
  loadedFromSegment: number;
  activeSegmentStartIndex: number;
  segmentEstimatedCounts: number[];
  streaming: boolean;
  externalStreaming?: boolean;
  backgroundActive?: boolean;
  activeSubagents?: number;
  backgroundTasks?: SessionBackgroundTask[];
  currentActivity?: SessionActivity;
  currentModelId?: string;
  currentModeId?: string;
  currentThinkingLevel?: string;
  usage?: Partial<SessionUsage>;
  turnStartedAtMs?: number;
  turnStartOutputTokens?: number;
  speedTokensTotal?: number;
  speedSecondsTotal?: number;
  pendingInteractions?: Map<string, { interaction: PendingInteraction }>;
}

export function computeActiveSegmentIndex(
  record: Pick<MorseSessionRecord, 'segments'>,
): number {
  const segments = record.segments;
  return segments && segments.length > 0 ? segments.length - 1 : 0;
}

export function computeUnloadedPrefixCount(
  state: Pick<
    ProjectableSessionState,
    'loadedFromSegment' | 'segmentEstimatedCounts'
  >,
): number {
  let total = 0;
  for (let i = 0; i < state.loadedFromSegment; i += 1) {
    total += state.segmentEstimatedCounts[i] ?? 0;
    // Each unloaded segment except `loadedFromSegment - 1` also has its
    // following handoff divider not yet materialized in `messages`.
    if (i < state.loadedFromSegment - 1) {
      total += 1;
    }
  }
  return total;
}

export function computeTotalVirtualMessageCount(
  state: Pick<
    ProjectableSessionState,
    'loadedFromSegment' | 'segmentEstimatedCounts' | 'messages'
  >,
): number {
  return computeUnloadedPrefixCount(state) + state.messages.length;
}

export function sliceVirtualMessages(
  state: Pick<
    ProjectableSessionState,
    'loadedFromSegment' | 'segmentEstimatedCounts' | 'messages'
  >,
  options?: { limit?: number; before?: number; beforeId?: string },
): SessionMessagesPage {
  const prefix = computeUnloadedPrefixCount(state);
  const total = prefix + state.messages.length;
  const limit =
    options?.limit !== undefined &&
    Number.isFinite(options.limit) &&
    options.limit > 0
      ? Math.floor(options.limit)
      : undefined;

  let localEnd = state.messages.length;
  if (options?.beforeId) {
    const found = state.messages.findIndex((m) => m.id === options.beforeId);
    if (found >= 0) {
      localEnd = found;
    }
  } else if (
    options?.before !== undefined &&
    Number.isFinite(options.before)
  ) {
    const clampedVirtualEnd = Math.max(
      0,
      Math.min(total, Math.floor(options.before)),
    );
    localEnd = Math.max(
      0,
      Math.min(state.messages.length, clampedVirtualEnd - prefix),
    );
  }

  const localStart = limit !== undefined ? Math.max(0, localEnd - limit) : 0;
  const virtualStart = prefix + localStart;

  return {
    messages: state.messages
      .slice(localStart, localEnd)
      .map((m) => compactMessageForWire(m)),
    totalMessages: total,
    hasMoreMessages: virtualStart > 0,
    firstMessageIndex: virtualStart,
  };
}

export function toSessionSummary(
  record: MorseSessionRecord,
  managed?: Pick<
    ProjectableSessionState,
    | 'loadedFromSegment'
    | 'segmentEstimatedCounts'
    | 'messages'
    | 'streaming'
    | 'externalStreaming'
    | 'backgroundActive'
    | 'activeSubagents'
    | 'backgroundTasks'
  >,
): SessionSummary {
  const engineSessionId =
    extractLegacyPiUuid(record.engineRef.sessionId) ??
    record.engineRef.sessionId;
  const segments = recordSegments(record);
  const engineIds: string[] = [];
  for (const seg of segments) {
    if (!engineIds.includes(seg.engine)) {
      engineIds.push(seg.engine);
    }
  }
  return {
    id: record.id,
    engineId: record.engineRef.engine,
    engineSessionId,
    cwd: record.cwd,
    title: record.title,
    ...(record.titlePinned ? { titlePinned: true } : {}),
    messageCount: managed
      ? Math.max(record.messageCount, computeTotalVirtualMessageCount(managed))
      : record.messageCount,
    ...(segments.length > 1
      ? { segmentCount: segments.length, engineIds }
      : {}),
    ...(record.parentId ? { parentId: record.parentId } : {}),
    ...(record.subagent !== undefined ? { subagent: record.subagent } : {}),
    ...(record.origin ? { origin: record.origin } : {}),
    ...(managed
      ? {
          active: true,
          streaming: managed.streaming || Boolean(managed.externalStreaming),
          ...(managed.backgroundActive ? { backgroundActive: true } : {}),
          ...(managed.activeSubagents !== undefined &&
          managed.activeSubagents > 0
            ? { activeSubagents: managed.activeSubagents }
            : {}),
          ...(managed.backgroundTasks && managed.backgroundTasks.length > 0
            ? {
                backgroundTasks: managed.backgroundTasks.map((t) => ({
                  ...t,
                  ...(t.status === 'running' && !t.stoppable
                    ? {
                        stoppable: t.pid
                          ? 'kill'
                          : t.childSessionId
                            ? 'abort'
                            : 'prompt',
                      }
                    : {}),
                })),
              }
            : {}),
        }
      : {}),
    createdAt: new Date(record.createdAt).toISOString(),
    updatedAt: new Date(record.updatedAt).toISOString(),
  };
}

export function computeSessionUsage(
  managed: Pick<ProjectableSessionState, 'messages' | 'usage'>,
): SessionUsage {
  let userMessages = 0;
  let assistantMessages = 0;
  let toolCalls = 0;
  for (const msg of managed.messages) {
    if (msg.role === 'user') {
      userMessages += 1;
    } else if (msg.role === 'assistant') {
      assistantMessages += 1;
      if (msg.steps) {
        for (const step of msg.steps) {
          if (step.kind === 'tool') toolCalls += 1;
        }
      }
    }
  }
  return {
    ...managed.usage,
    totalMessages: managed.messages.length,
    userMessages,
    assistantMessages,
    toolCalls,
  };
}

export function recordSessionTurnSpeed(
  managed: Pick<
    ProjectableSessionState,
    | 'turnStartedAtMs'
    | 'turnStartOutputTokens'
    | 'usage'
    | 'speedTokensTotal'
    | 'speedSecondsTotal'
  >,
  nowMs = Date.now(),
): void {
  const startedAt = managed.turnStartedAtMs;
  if (startedAt === undefined) {
    return;
  }
  const elapsedMs = nowMs - startedAt;
  if (elapsedMs <= 0) {
    return;
  }
  const totalOut = managed.usage?.outputTokens ?? 0;
  const baseOut = managed.turnStartOutputTokens ?? 0;
  const deltaOut = totalOut - baseOut;
  if (deltaOut < 25) {
    return;
  }
  const secs = elapsedMs / 1000;
  const rate = deltaOut / secs;
  managed.speedTokensTotal = (managed.speedTokensTotal ?? 0) + deltaOut;
  managed.speedSecondsTotal = (managed.speedSecondsTotal ?? 0) + secs;
  const prevSpeed = managed.usage?.speed;
  const avg =
    managed.speedSecondsTotal > 0
      ? managed.speedTokensTotal / managed.speedSecondsTotal
      : rate;
  managed.usage = {
    ...(managed.usage ?? {}),
    speed: {
      avgTokensPerSecond: avg,
      peakTokensPerSecond:
        prevSpeed?.peakTokensPerSecond !== undefined
          ? Math.max(prevSpeed.peakTokensPerSecond, rate)
          : rate,
      slowestTokensPerSecond:
        prevSpeed?.slowestTokensPerSecond !== undefined
          ? Math.min(prevSpeed.slowestTokensPerSecond, rate)
          : rate,
      lastTokensPerSecond: rate,
    },
  };
}

export function buildSessionDetail(
  managed: ProjectableSessionState,
  extras: {
    cachedCommands?: SlashCommandOption[];
    queue?: { queue: QueuedPromptItem[]; paused?: QueuePauseReason };
    options?: { limit?: number; before?: number; beforeId?: string };
  } = {},
): SessionDetail {
  const page = sliceVirtualMessages(managed, extras.options);
  const prefix = computeUnloadedPrefixCount(managed);
  const turns: SessionTurnSummary[] = [];
  for (let idx = 0; idx < managed.messages.length; idx += 1) {
    const msg = managed.messages[idx]!;
    if (msg.role === 'user') {
      turns.push({
        id: msg.id,
        text: formatTurnPreview(msg.text, msg.attachments),
        messageIndex: prefix + idx,
      });
    }
  }

  const segments: SessionSegmentSummary[] = recordSegments(managed.record).map(
    (seg) => ({
      engineId: seg.engine,
      sessionId: extractLegacyPiUuid(seg.sessionId) ?? seg.sessionId,
      ...(seg.modelId ? { modelId: seg.modelId } : {}),
      startedAt: new Date(seg.startedAt).toISOString(),
      ...(seg.endedAt !== undefined
        ? { endedAt: new Date(seg.endedAt).toISOString() }
        : {}),
      ...(seg.messageCount !== undefined
        ? { messageCount: seg.messageCount }
        : {}),
      ...(seg.handoff
        ? {
            handoff: {
              tier: seg.handoff.tier,
              estimatedTokens: seg.handoff.estimatedTokens,
              ...(seg.handoff.fallbackReason
                ? { fallbackReason: seg.handoff.fallbackReason }
                : {}),
            },
          }
        : {}),
    }),
  );

  const usage = computeSessionUsage(managed);
  const queueEntry = extras.queue;
  const pending = managed.pendingInteractions;

  return {
    ...toSessionSummary(managed.record, managed),
    messages: page.messages,
    totalMessages: page.totalMessages,
    hasMoreMessages: page.hasMoreMessages,
    firstMessageIndex: page.firstMessageIndex,
    turns,
    segments,
    usage,
    ...(managed.currentActivity &&
    (managed.streaming || managed.externalStreaming)
      ? { activity: managed.currentActivity }
      : {}),
    models: managed.engineSession ? [...managed.engineSession.models] : [],
    currentModelId:
      managed.engineSession?.currentModelId ?? managed.currentModelId,
    modes: managed.engineSession ? [...managed.engineSession.modes] : [],
    currentModeId:
      managed.engineSession?.currentModeId ?? managed.currentModeId,
    thinkingLevels: managed.engineSession
      ? [...managed.engineSession.thinkingLevels]
      : [],
    currentThinkingLevel:
      managed.engineSession?.currentThinkingLevel ??
      managed.currentThinkingLevel,
    commands:
      managed.engineSession && managed.engineSession.commands.length > 0
        ? [...managed.engineSession.commands]
        : (extras.cachedCommands ?? []),
    ...(queueEntry && (queueEntry.queue.length > 0 || queueEntry.paused)
      ? {
          queue: queueEntry.queue.map((item) => ({ ...item })),
          ...(queueEntry.paused ? { queuePaused: queueEntry.paused } : {}),
        }
      : {}),
    ...(pending && pending.size > 0
      ? {
          pendingInteractions: [...pending.values()].map((e) => e.interaction),
        }
      : {}),
  };
}
