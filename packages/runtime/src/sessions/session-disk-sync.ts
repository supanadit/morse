import type { EngineSessionHistory } from '@morse/core';
import type { SessionMessage } from '@morse/protocol';

/**
 * Compares the currently loaded active segment messages against a fresh disk
 * history snapshot to decide whether the hot session needs splicing/syncing.
 */
export function hasActiveSegmentChanged(
  activeMessages: readonly SessionMessage[],
  activeSegmentStartIndex: number,
  nextActiveMessages: readonly SessionMessage[],
): boolean {
  const activePrevLen = activeMessages.length - activeSegmentStartIndex;
  const prevLast = activePrevLen > 0 ? activeMessages.at(-1) : undefined;
  const nextLast = nextActiveMessages.at(-1);
  const prevLastStep = prevLast?.steps?.at(-1);
  const nextLastStep = nextLast?.steps?.at(-1);
  return (
    nextActiveMessages.length !== activePrevLen ||
    prevLast?.text !== nextLast?.text ||
    (prevLast?.steps?.length ?? 0) !== (nextLast?.steps?.length ?? 0) ||
    prevLastStep?.status !== nextLastStep?.status ||
    prevLastStep?.output !== nextLastStep?.output
  );
}

export interface DiskHistoryTarget {
  messages: SessionMessage[];
  activeSegmentStartIndex: number;
  currentModelId?: string;
  currentModeId?: string;
  currentThinkingLevel?: string;
  usage?: EngineSessionHistory['usage'];
  activeAssistantMessageId?: string;
  activeUserMessageId?: string;
}

/**
 * Splices updated active-segment messages and copies metadata from a local
 * disk history snapshot into a hot managed session.
 */
export function applyDiskHistorySnapshot(
  target: DiskHistoryTarget,
  local: Pick<
    EngineSessionHistory,
    'currentModelId' | 'currentModeId' | 'currentThinkingLevel' | 'usage'
  >,
  nextActiveMessages: readonly SessionMessage[],
): void {
  const activePrevLen = target.messages.length - target.activeSegmentStartIndex;
  target.messages.splice(
    target.activeSegmentStartIndex,
    activePrevLen,
    ...nextActiveMessages,
  );
  if (local.currentModelId) target.currentModelId = local.currentModelId;
  if (local.currentModeId) target.currentModeId = local.currentModeId;
  if (local.currentThinkingLevel) {
    target.currentThinkingLevel = local.currentThinkingLevel;
  }
  if (local.usage) target.usage = local.usage;
  target.activeAssistantMessageId = undefined;
  target.activeUserMessageId = undefined;
}
