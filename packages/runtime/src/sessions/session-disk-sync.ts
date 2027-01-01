import type { EngineSessionHistory } from '@morse/core';
import type {
  SessionBackgroundTask,
  SessionMessage,
  SessionTraceStep,
  SessionUsage,
} from '@morse/protocol';
import type { HotSession } from './hot-session.js';

export type ActiveSegmentDiff =
  | { kind: 'none' }
  | { kind: 'update_last'; message: SessionMessage }
  | { kind: 'append'; messages: SessionMessage[] }
  | { kind: 'replace' };

export interface ActiveSegmentBaseline {
  readonly messageCount: number;
  readonly lastTextLength: number;
  readonly lastStepCount: number;
}

/**
 * Captures the structural watermark of the active segment at stop/abort time
 * so disk polling cannot resurrect `externalStreaming` or overwrite finalized
 * `'failed'` steps until the transcript advances past the stopped snapshot.
 */
export function captureActiveSegmentBaseline(
  messages: readonly SessionMessage[],
  activeSegmentStartIndex: number,
): ActiveSegmentBaseline {
  const count = Math.max(0, messages.length - activeSegmentStartIndex);
  const last = count > 0 ? messages.at(-1) : undefined;
  return {
    messageCount: count,
    lastTextLength: last?.text.length ?? 0,
    lastStepCount: last?.steps?.length ?? 0,
  };
}

export function isSuppressedByStopBaseline(
  baseline: ActiveSegmentBaseline | undefined,
  nextActiveMessages: readonly SessionMessage[],
): boolean {
  if (!baseline) {
    return false;
  }
  if (nextActiveMessages.length > baseline.messageCount) {
    return false;
  }
  if (nextActiveMessages.length < baseline.messageCount) {
    return true;
  }
  if (nextActiveMessages.length === 0) {
    return true;
  }
  const last = nextActiveMessages.at(-1)!;
  return (
    last.text.length <= baseline.lastTextLength &&
    (last.steps?.length ?? 0) <= baseline.lastStepCount
  );
}

const MAX_INCREMENTAL_APPEND = 5;

function stepsSemanticallyEqual(
  a: readonly SessionTraceStep[] | undefined,
  b: readonly SessionTraceStep[] | undefined,
): boolean {
  const lenA = a?.length ?? 0;
  const lenB = b?.length ?? 0;
  if (lenA !== lenB) {
    return false;
  }
  for (let i = 0; i < lenA; i += 1) {
    const sa = a![i]!;
    const sb = b![i]!;
    if (
      sa.kind !== sb.kind ||
      sa.title !== sb.title ||
      sa.status !== sb.status ||
      (sa.preview ?? '') !== (sb.preview ?? '') ||
      (sa.input ?? '') !== (sb.input ?? '') ||
      (sa.output ?? '') !== (sb.output ?? '') ||
      (sa.content ?? '') !== (sb.content ?? '')
    ) {
      return false;
    }
  }
  return true;
}

function messagesSemanticallyEqual(
  a: SessionMessage,
  b: SessionMessage,
): boolean {
  if (
    a.role !== b.role ||
    a.systemKind !== b.systemKind ||
    a.text !== b.text ||
    (a.thinking ?? '') !== (b.thinking ?? '') ||
    (a.tokensBefore ?? 0) !== (b.tokensBefore ?? 0) ||
    (a.attachments?.length ?? 0) !== (b.attachments?.length ?? 0)
  ) {
    return false;
  }
  if (!stepsSemanticallyEqual(a.steps, b.steps)) {
    return false;
  }
  const segA = a.segments;
  const segB = b.segments;
  if ((segA?.length ?? 0) !== (segB?.length ?? 0)) {
    return false;
  }
  if (segA && segB) {
    for (let i = 0; i < segA.length; i += 1) {
      const sa = segA[i]!;
      const sb = segB[i]!;
      if (sa.kind !== sb.kind) {
        return false;
      }
      if (sa.kind === 'text' && sb.kind === 'text') {
        if (sa.text !== sb.text) {
          return false;
        }
      } else if (sa.kind === 'steps' && sb.kind === 'steps') {
        if (!stepsSemanticallyEqual(sa.steps, sb.steps)) {
          return false;
        }
      }
    }
  }
  return true;
}

/**
 * Classifies how a fresh disk history snapshot differs from the currently
 * loaded active segment, comparing semantic content (ignoring volatile IDs
 * so UUID-vs-DB-ID reconciliation after a turn does not trigger false reloads).
 */
export function diffActiveSegmentUpdate(
  activeMessages: readonly SessionMessage[],
  activeSegmentStartIndex: number,
  nextActiveMessages: readonly SessionMessage[],
): ActiveSegmentDiff {
  const prevLen = Math.max(0, activeMessages.length - activeSegmentStartIndex);
  const nextLen = nextActiveMessages.length;

  if (prevLen === 0 && nextLen === 0) {
    return { kind: 'none' };
  }

  if (nextLen === prevLen) {
    let firstDiff = -1;
    for (let i = 0; i < prevLen; i += 1) {
      if (
        !messagesSemanticallyEqual(
          activeMessages[activeSegmentStartIndex + i]!,
          nextActiveMessages[i]!,
        )
      ) {
        firstDiff = i;
        break;
      }
    }
    if (firstDiff === -1) {
      return { kind: 'none' };
    }
    if (firstDiff === prevLen - 1) {
      const prevLast = activeMessages[activeSegmentStartIndex + prevLen - 1]!;
      const nextLast = nextActiveMessages[nextLen - 1]!;
      if (prevLast.id === nextLast.id) {
        return { kind: 'update_last', message: nextLast };
      }
    }
    return { kind: 'replace' };
  }

  if (nextLen > prevLen) {
    const appendedCount = nextLen - prevLen;
    if (appendedCount <= MAX_INCREMENTAL_APPEND) {
      let prefixMatches = true;
      for (let i = 0; i < prevLen; i += 1) {
        if (
          !messagesSemanticallyEqual(
            activeMessages[activeSegmentStartIndex + i]!,
            nextActiveMessages[i]!,
          )
        ) {
          prefixMatches = false;
          break;
        }
      }
      if (prefixMatches) {
        return {
          kind: 'append',
          messages: nextActiveMessages.slice(prevLen),
        };
      }
    }
    return { kind: 'replace' };
  }

  return { kind: 'replace' };
}

/**
 * Compares the currently loaded active segment messages against a fresh disk
 * history snapshot to decide whether the hot session needs splicing/syncing.
 */
export function hasActiveSegmentChanged(
  activeMessages: readonly SessionMessage[],
  activeSegmentStartIndex: number,
  nextActiveMessages: readonly SessionMessage[],
): boolean {
  return (
    diffActiveSegmentUpdate(
      activeMessages,
      activeSegmentStartIndex,
      nextActiveMessages,
    ).kind !== 'none'
  );
}

export function hasDiskUsageChanged(
  prev: Partial<SessionUsage> | undefined,
  next: Partial<SessionUsage> | undefined,
): boolean {
  if (!next) {
    return false;
  }
  const keys: Array<keyof SessionUsage> = [
    'contextTokens',
    'contextWindow',
    'outputLimit',
    'inputTokens',
    'outputTokens',
    'reasoningTokens',
    'cacheReadTokens',
    'cacheWriteTokens',
    'cost',
  ];
  for (const key of keys) {
    if (next[key] !== undefined && prev?.[key] !== next[key]) {
      return true;
    }
  }
  return false;
}

export function hasBackgroundTasksChanged(
  prev: readonly SessionBackgroundTask[] | undefined,
  next: readonly SessionBackgroundTask[] | undefined,
): boolean {
  const lenA = prev?.length ?? 0;
  const lenB = next?.length ?? 0;
  if (lenA !== lenB) {
    return true;
  }
  for (let i = 0; i < lenA; i += 1) {
    const a = prev![i]!;
    const b = next![i]!;
    if (
      a.id !== b.id ||
      a.kind !== b.kind ||
      a.title !== b.title ||
      a.status !== b.status ||
      (a.detail ?? '') !== (b.detail ?? '') ||
      (a.currentActivity ?? '') !== (b.currentActivity ?? '') ||
      a.exitCode !== b.exitCode ||
      a.pid !== b.pid ||
      a.stoppable !== b.stoppable ||
      a.childSessionId !== b.childSessionId ||
      a.completedAt !== b.completedAt
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Keeps only currently active (`status === 'running'`) processes/timers while
 * preserving subagents across both running and terminal states so users can
 * inspect completed subagent runs. Only running items count toward
 * `backgroundActive` and `activeSubagents`.
 */
export function filterActiveBackgroundTasks(
  diskTasks: readonly SessionBackgroundTask[] | undefined,
): {
  backgroundTasks?: SessionBackgroundTask[];
  backgroundActive?: true;
  activeSubagents?: number;
} {
  if (!diskTasks || diskTasks.length === 0) {
    return {};
  }
  const kept = diskTasks
    .filter((t) => t.status === 'running' || t.kind === 'subagent')
    .map((t) => ({ ...t }));
  if (kept.length === 0) {
    return {};
  }
  const running = kept.filter((t) => t.status === 'running').length;
  return {
    backgroundTasks: kept,
    ...(running > 0
      ? { backgroundActive: true as const, activeSubagents: running }
      : {}),
  };
}

/**
 * Splices updated active-segment messages and copies metadata from a local
 * disk history snapshot into a hot managed session.
 */
export function applyDiskHistorySnapshot(
  target: HotSession,
  local: Pick<
    EngineSessionHistory,
    | 'currentModelId'
    | 'currentModeId'
    | 'currentThinkingLevel'
    | 'usage'
    | 'backgroundActive'
    | 'activeSubagents'
    | 'backgroundTasks'
  >,
  nextActiveMessages: readonly SessionMessage[],
): void {
  target.replaceMessageRange(
    target.activeSegmentStartIndex,
    target.messages.length - target.activeSegmentStartIndex,
    nextActiveMessages,
  );
  if (local.currentModelId) target.currentModelId = local.currentModelId;
  if (local.currentModeId) target.currentModeId = local.currentModeId;
  if (local.currentThinkingLevel) {
    target.currentThinkingLevel = local.currentThinkingLevel;
  }
  if (local.usage) {
    target.usage = { ...(target.usage ?? {}), ...local.usage };
  }
  if (local.backgroundTasks && local.backgroundTasks.length > 0) {
    const activeBg = filterActiveBackgroundTasks(local.backgroundTasks);
    target.backgroundActive = activeBg.backgroundActive;
    target.activeSubagents = activeBg.activeSubagents;
    target.backgroundTasks = activeBg.backgroundTasks;
  } else {
    target.backgroundActive = local.backgroundActive ? true : undefined;
    target.activeSubagents =
      local.activeSubagents !== undefined && local.activeSubagents > 0
        ? local.activeSubagents
        : undefined;
    target.backgroundTasks = undefined;
  }
  target.activeAssistantMessageId = undefined;
  target.activeUserMessageId = undefined;
}
