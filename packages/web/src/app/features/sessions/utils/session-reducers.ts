import type {
  CompletedThoughtDelta,
  FinalizedStepUpdate,
  SessionDetail,
  SessionMessage,
  SessionMessageDelta,
  SessionMessageSegment,
  SessionQueueState,
  SessionSummary,
  SessionTraceStep,
} from '@morse/protocol';
import { formatTurnPreview } from '@features/transcript/utils/attached-files';

export type SessionPendingInteraction = NonNullable<
  SessionDetail['pendingInteractions']
>[number];

/**
 * Inserts or replaces a session summary and returns a new array sorted
 * newest-first by `updatedAt`.
 */
export function upsertSessionSummaryInList(
  list: readonly SessionSummary[],
  session: SessionSummary,
): SessionSummary[] {
  const exists = list.some((s) => s.id === session.id);
  const next = exists
    ? list.map((s) => (s.id === session.id ? session : s))
    : [session, ...list];
  return [...next].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

/**
 * Updates the `streaming` flag for a single session summary, preserving the
 * input array reference when nothing changes.
 */
export function setSessionStreamingFlag(
  list: SessionSummary[],
  id: string,
  streaming: boolean,
): SessionSummary[] {
  let changed = false;
  const next = list.map((item) => {
    if (item.id !== id || Boolean(item.streaming) === streaming) {
      return item;
    }
    changed = true;
    return { ...item, streaming };
  });
  return changed ? next : list;
}

/**
 * Collects `rootId` and all descendant forked session IDs via BFS over
 * `parentId` links.
 */
export function collectSessionTreeIds(
  sessions: readonly SessionSummary[],
  rootId: string,
): Set<string> {
  const childrenByParent = new Map<string, string[]>();
  for (const item of sessions) {
    if (!item.parentId) continue;
    const bucket = childrenByParent.get(item.parentId);
    if (bucket) bucket.push(item.id);
    else childrenByParent.set(item.parentId, [item.id]);
  }
  const visited = new Set<string>([rootId]);
  const queue: string[] = [rootId];
  for (let i = 0; i < queue.length; i += 1) {
    const currentId = queue[i]!;
    for (const childId of childrenByParent.get(currentId) ?? []) {
      if (!visited.has(childId)) {
        visited.add(childId);
        queue.push(childId);
      }
    }
  }
  return visited;
}

/**
 * Merges control selections and non-empty option catalogs from an API update
 * onto the current session detail.
 */
export function mergeSessionControlsUpdate(
  session: SessionDetail,
  updated: SessionDetail,
): SessionDetail {
  return {
    ...session,
    currentModelId: updated.currentModelId ?? session.currentModelId,
    currentModeId: updated.currentModeId ?? session.currentModeId,
    currentThinkingLevel:
      updated.currentThinkingLevel ?? session.currentThinkingLevel,
    ...(updated.models?.length ? { models: updated.models } : {}),
    ...(updated.modes?.length ? { modes: updated.modes } : {}),
    ...(updated.thinkingLevels?.length
      ? { thinkingLevels: updated.thinkingLevels }
      : {}),
  };
}

/**
 * Appends a pending interaction unless an interaction with the same ID is
 * already present.
 */
export function applySessionInteractionRequested(
  session: SessionDetail,
  interaction: SessionPendingInteraction,
): SessionDetail {
  const existing = session.pendingInteractions ?? [];
  if (existing.some((item) => item.id === interaction.id)) {
    return session;
  }
  return {
    ...session,
    pendingInteractions: [...existing, interaction],
  };
}

/**
 * Removes a resolved pending interaction by ID, preserving the input reference
 * when no pending interactions exist.
 */
export function applySessionInteractionResolved(
  session: SessionDetail,
  interactionId: string,
): SessionDetail {
  const existing = session.pendingInteractions;
  if (!existing?.length) {
    return session;
  }
  return {
    ...session,
    pendingInteractions: existing.filter((item) => item.id !== interactionId),
  };
}

/**
 * Applies a queue state snapshot onto a session detail.
 */
export function applySessionQueueState(
  session: SessionDetail,
  state: SessionQueueState,
): SessionDetail {
  return {
    ...session,
    queue: state.queue,
    queuePaused: state.paused,
  };
}

/**
 * Removes an optimistic user message and its matching turn marker, decrementing
 * `totalMessages` when present.
 */
export function removeOptimisticUserMessage(
  session: SessionDetail,
  optimisticId: string,
): SessionDetail {
  if (!session.messages.some((m) => m.id === optimisticId)) {
    return session;
  }
  const messages = session.messages.filter((m) => m.id !== optimisticId);
  const turns = session.turns?.filter((t) => t.id !== optimisticId);
  const totalMessages =
    session.totalMessages !== undefined
      ? Math.max(0, session.totalMessages - 1)
      : messages.length;
  return {
    ...session,
    messages,
    totalMessages,
    turns,
  };
}

/**
 * Inserts or updates a message in a session detail. When a confirmed user
 * message arrives, it replaces the most recent optimistic user message (if any),
 * keeps turn metadata in sync, and promotes untitled sessions to the prompt
 * preview.
 */
export function upsertSessionMessage(
  session: SessionDetail,
  message: SessionMessage,
  optimisticPrefix: string,
): SessionDetail {
  let existingIndex = session.messages.findIndex((m) => m.id === message.id);
  let replacedOptimisticId: string | null = null;
  if (
    existingIndex < 0 &&
    message.role === 'user' &&
    !message.id.startsWith(optimisticPrefix)
  ) {
    for (let i = session.messages.length - 1; i >= 0; i -= 1) {
      const candidate = session.messages[i];
      if (
        candidate &&
        candidate.role === 'user' &&
        candidate.id.startsWith(optimisticPrefix)
      ) {
        existingIndex = i;
        replacedOptimisticId = candidate.id;
        break;
      }
    }
  }

  const messages =
    existingIndex >= 0
      ? session.messages.map((m, idx) => (idx === existingIndex ? message : m))
      : [...session.messages, message];

  const totalMessages =
    existingIndex >= 0
      ? session.totalMessages
      : (session.totalMessages ?? session.messages.length) + 1;

  let turns = session.turns;
  const turnPreview =
    message.role === 'user'
      ? formatTurnPreview(message.text, message.attachments)
      : '';
  if (replacedOptimisticId && turns) {
    turns = turns.map((t) =>
      t.id === replacedOptimisticId
        ? { ...t, id: message.id, text: turnPreview }
        : t,
    );
  } else if (existingIndex < 0 && message.role === 'user') {
    const nextTurn = {
      id: message.id,
      text: turnPreview,
      messageIndex: (totalMessages ?? messages.length) - 1,
    };
    turns = turns ? [...turns, nextTurn] : [nextTurn];
  }

  return {
    ...session,
    title:
      !session.titlePinned &&
      (session.title === 'Untitled session' ||
        session.title === 'New Session') &&
      message.role === 'user'
        ? turnPreview.slice(0, 64) || session.title
        : session.title,
    messages,
    totalMessages,
    turns,
  };
}

/**
 * Checks whether a message has any trace step currently in `'running'` state,
 * supporting both compacted (`segments`-only) and legacy (`steps`) wire shapes.
 */
export function hasRunningTraceStep(message: SessionMessage): boolean {
  if (message.steps?.some((s) => s.status === 'running')) {
    return true;
  }
  if (message.segments) {
    for (const seg of message.segments) {
      if (seg.kind === 'steps' && seg.steps.some((s) => s.status === 'running')) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Applies an incremental streaming delta to an existing message inside a
 * session detail, preserving object references for every untouched message,
 * segment, and completed trace step so Angular `OnPush` subtrees skip work.
 *
 * Returns `null` when `delta.messageId` is not yet present in `session.messages`.
 */
export function applySessionMessageDelta(
  session: SessionDetail,
  delta: SessionMessageDelta,
): SessionDetail | null {
  const msgIndex = session.messages.findIndex((m) => m.id === delta.messageId);
  if (msgIndex < 0) {
    return null;
  }
  const prev = session.messages[msgIndex]!;
  const nextMessage = applyMessageDelta(prev, delta);
  if (nextMessage === prev) {
    return session;
  }
  const messages = session.messages.slice();
  messages[msgIndex] = nextMessage;
  return {
    ...session,
    messages,
  };
}

function applyMessageDelta(
  prev: SessionMessage,
  delta: SessionMessageDelta,
): SessionMessage {
  switch (delta.kind) {
    case 'text_delta': {
      if (!delta.chunk && !delta.completedThoughts?.length) {
        return prev;
      }
      let segments: SessionMessageSegment[] = prev.segments
        ? applyCompletedThoughtsToSegments(
            prev.segments,
            delta.completedThoughts,
          )
        : [];
      let nextText = prev.text;
      if (delta.chunk) {
        const tail = segments.at(-1);
        const startingAfterSteps = tail?.kind === 'steps';
        if (
          nextText.length > 0 &&
          !nextText.endsWith('\n') &&
          !delta.chunk.startsWith('\n') &&
          startingAfterSteps &&
          nextText.trim().length > 0 &&
          delta.chunk.trim().length > 0
        ) {
          nextText += '\n\n';
        }
        nextText += delta.chunk;

        if (tail && tail.kind === 'text') {
          segments = segments.slice();
          segments[segments.length - 1] = {
            kind: 'text',
            text: tail.text + delta.chunk,
          };
        } else {
          segments = [...segments, { kind: 'text', text: delta.chunk }];
        }
      }
      const steps =
        prev.steps && delta.completedThoughts?.length
          ? applyCompletedThoughtsToSteps(prev.steps, delta.completedThoughts)
          : prev.steps;
      return {
        ...prev,
        text: nextText,
        segments,
        ...(steps !== undefined ? { steps } : {}),
      };
    }

    case 'thought_delta': {
      const baseSegments = prev.segments ?? [];
      let segments = baseSegments;
      const last = segments.at(-1);
      if (last && last.kind === 'text' && last.text.trim().length === 0) {
        segments = segments.slice(0, -1);
      }
      const tail = segments.at(-1);
      let nextSegments: SessionMessageSegment[];
      if (tail && tail.kind === 'steps') {
        const lastStep = tail.steps.at(-1);
        if (lastStep && lastStep.id === delta.stepId) {
          const nextSteps = tail.steps.slice();
          nextSteps[nextSteps.length - 1] = {
            ...lastStep,
            content: (lastStep.content ?? '') + delta.chunk,
            preview: delta.preview,
            status: delta.status,
            ...(lastStep.startedAt === undefined &&
            delta.startedAt !== undefined
              ? { startedAt: delta.startedAt }
              : {}),
          };
          nextSegments = segments.slice();
          nextSegments[nextSegments.length - 1] = {
            kind: 'steps',
            steps: nextSteps,
          };
        } else {
          const created: SessionTraceStep = {
            id: delta.stepId,
            kind: 'thought',
            title: 'Thinking',
            content: delta.chunk,
            preview: delta.preview,
            ...(delta.startedAt !== undefined
              ? { startedAt: delta.startedAt }
              : {}),
            status: delta.status,
          };
          nextSegments = segments.slice();
          nextSegments[nextSegments.length - 1] = {
            kind: 'steps',
            steps: [...tail.steps, created],
          };
        }
      } else {
        const created: SessionTraceStep = {
          id: delta.stepId,
          kind: 'thought',
          title: 'Thinking',
          content: delta.chunk,
          preview: delta.preview,
          ...(delta.startedAt !== undefined
            ? { startedAt: delta.startedAt }
            : {}),
          status: delta.status,
        };
        nextSegments = [...segments, { kind: 'steps', steps: [created] }];
      }

      let nextSteps = prev.steps;
      if (nextSteps) {
        const lastIdx = nextSteps.length - 1;
        const lastStep = nextSteps[lastIdx];
        if (lastStep && lastStep.id === delta.stepId) {
          nextSteps = nextSteps.slice();
          nextSteps[lastIdx] = {
            ...lastStep,
            content: (lastStep.content ?? '') + delta.chunk,
            preview: delta.preview,
            status: delta.status,
            ...(lastStep.startedAt === undefined &&
            delta.startedAt !== undefined
              ? { startedAt: delta.startedAt }
              : {}),
          };
        } else {
          nextSteps = [
            ...nextSteps,
            {
              id: delta.stepId,
              kind: 'thought',
              title: 'Thinking',
              content: delta.chunk,
              preview: delta.preview,
              ...(delta.startedAt !== undefined
                ? { startedAt: delta.startedAt }
                : {}),
              status: delta.status,
            },
          ];
        }
      }

      return {
        ...prev,
        ...(prev.thinking !== undefined
          ? { thinking: prev.thinking + delta.chunk }
          : {}),
        segments: nextSegments,
        ...(nextSteps !== undefined ? { steps: nextSteps } : {}),
      };
    }

    case 'step_upsert': {
      let segments = prev.segments
        ? applyCompletedThoughtsToSegments(
            prev.segments,
            delta.completedThoughts,
          )
        : [];
      let found = false;
      for (let segIdx = segments.length - 1; segIdx >= 0; segIdx -= 1) {
        const seg = segments[segIdx]!;
        if (seg.kind !== 'steps') continue;
        const stepIdx = seg.steps.findIndex((s) => s.id === delta.step.id);
        if (stepIdx >= 0) {
          const nextStepList = seg.steps.slice();
          nextStepList[stepIdx] = delta.step;
          segments = segments.slice();
          segments[segIdx] = { kind: 'steps', steps: nextStepList };
          found = true;
          break;
        }
      }
      if (!found) {
        const last = segments.at(-1);
        if (last && last.kind === 'text' && last.text.trim().length === 0) {
          segments = segments.slice(0, -1);
        }
        const tail = segments.at(-1);
        if (tail && tail.kind === 'steps') {
          segments = segments.slice();
          segments[segments.length - 1] = {
            kind: 'steps',
            steps: [...tail.steps, delta.step],
          };
        } else {
          segments = [...segments, { kind: 'steps', steps: [delta.step] }];
        }
      }

      let nextSteps = prev.steps;
      if (nextSteps) {
        const withCompleted = delta.completedThoughts?.length
          ? applyCompletedThoughtsToSteps(nextSteps, delta.completedThoughts)
          : nextSteps;
        const idx = withCompleted.findIndex((s) => s.id === delta.step.id);
        if (idx >= 0) {
          nextSteps = withCompleted.slice();
          nextSteps[idx] = delta.step;
        } else {
          nextSteps = [...withCompleted, delta.step];
        }
      }

      return {
        ...prev,
        segments,
        ...(nextSteps !== undefined ? { steps: nextSteps } : {}),
      };
    }

    case 'finalize_steps': {
      if (delta.updates.length === 0) {
        return prev;
      }
      const segments = prev.segments
        ? applyFinalizedUpdatesToSegments(prev.segments, delta.updates)
        : prev.segments;
      const steps = prev.steps
        ? applyFinalizedUpdatesToSteps(prev.steps, delta.updates)
        : prev.steps;
      if (segments === prev.segments && steps === prev.steps) {
        return prev;
      }
      return {
        ...prev,
        ...(segments !== undefined ? { segments } : {}),
        ...(steps !== undefined ? { steps } : {}),
      };
    }
  }
}

function applyCompletedThoughtsToSteps(
  steps: readonly SessionTraceStep[],
  completed: readonly CompletedThoughtDelta[],
): SessionTraceStep[] {
  const byId = new Map(completed.map((c) => [c.id, c]));
  let changed = false;
  const next = steps.map((step) => {
    const hit = byId.get(step.id);
    if (!hit) return step;
    changed = true;
    return {
      ...step,
      status: 'completed' as const,
      ...(hit.durationMs !== undefined ? { durationMs: hit.durationMs } : {}),
    };
  });
  return changed ? next : (steps as SessionTraceStep[]);
}

function applyCompletedThoughtsToSegments(
  segments: readonly SessionMessageSegment[],
  completed: readonly CompletedThoughtDelta[] | undefined,
): SessionMessageSegment[] {
  if (!completed?.length) {
    return segments as SessionMessageSegment[];
  }
  const byId = new Map(completed.map((c) => [c.id, c]));
  let changed = false;
  const next = segments.map((seg) => {
    if (seg.kind !== 'steps') return seg;
    let segChanged = false;
    const nextSteps = seg.steps.map((step) => {
      const hit = byId.get(step.id);
      if (!hit) return step;
      segChanged = true;
      return {
        ...step,
        status: 'completed' as const,
        ...(hit.durationMs !== undefined ? { durationMs: hit.durationMs } : {}),
      };
    });
    if (!segChanged) return seg;
    changed = true;
    return { kind: 'steps' as const, steps: nextSteps };
  });
  return changed ? next : (segments as SessionMessageSegment[]);
}

function applyFinalizedUpdatesToSteps(
  steps: readonly SessionTraceStep[],
  updates: readonly FinalizedStepUpdate[],
): SessionTraceStep[] {
  const byId = new Map(updates.map((u) => [u.id, u]));
  let changed = false;
  const next = steps.map((step) => {
    const hit = byId.get(step.id);
    if (!hit) return step;
    changed = true;
    return {
      ...step,
      status: hit.status,
      ...(hit.durationMs !== undefined ? { durationMs: hit.durationMs } : {}),
    };
  });
  return changed ? next : (steps as SessionTraceStep[]);
}

function applyFinalizedUpdatesToSegments(
  segments: readonly SessionMessageSegment[],
  updates: readonly FinalizedStepUpdate[],
): SessionMessageSegment[] {
  const byId = new Map(updates.map((u) => [u.id, u]));
  let changed = false;
  const next = segments.map((seg) => {
    if (seg.kind !== 'steps') return seg;
    let segChanged = false;
    const nextSteps = seg.steps.map((step) => {
      const hit = byId.get(step.id);
      if (!hit) return step;
      segChanged = true;
      return {
        ...step,
        status: hit.status,
        ...(hit.durationMs !== undefined ? { durationMs: hit.durationMs } : {}),
      };
    });
    if (!segChanged) return seg;
    changed = true;
    return { kind: 'steps' as const, steps: nextSteps };
  });
  return changed ? next : (segments as SessionMessageSegment[]);
}

/**
 * Sums total character length of assistant text and thinking output,
 * supporting both compacted (`segments`-only) and legacy (`thinking`) wire shapes.
 */
export function countAssistantOutputChars(
  messages: readonly SessionMessage[],
): number {
  let total = 0;
  for (const msg of messages) {
    if (msg.role !== 'assistant') continue;
    total += msg.text.length;
    if (msg.thinking !== undefined) {
      total += msg.thinking.length;
    } else if (msg.segments) {
      for (const seg of msg.segments) {
        if (seg.kind !== 'steps') continue;
        for (const step of seg.steps) {
          if (step.kind === 'thought' && step.content) {
            total += step.content.length;
          }
        }
      }
    }
  }
  return total;
}
