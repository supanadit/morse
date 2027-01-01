import { randomUUID } from 'node:crypto';
import type {
  EngineEvent,
  EngineInteractionRequest,
} from '@morse/core';
import type {
  PendingInteraction,
  ResolveInteractionRequest,
  SessionActivity,
  SessionMessage,
  SessionMessageDelta,
  SessionTraceStep,
} from '@morse/protocol';
import type { EnginesRuntime } from '../engines/engines-runtime.js';
import type { EventChannel, RuntimeEvent } from '../errors.js';
import type { HotSession } from './hot-session.js';
import {
  appendAssistantText,
  appendThoughtStep,
  applyUsageUpdate,
  compactMessageForWire,
  extractUpdateImage,
  extractUpdateKind,
  extractUpdateText,
  markRunningThoughtsCompleted,
  upsertToolStep,
} from './session-event-parser.js';
import { namespaceSegmentMessageId } from './session-handoff.js';
import { computeActiveSegmentIndex } from './session-projection.js';

export const ACP_EXTERNAL_QUIESCENCE_MS = 2_500;
export const ACP_EXTERNAL_TOOL_MAX_QUIET_MS = 120_000;
export const SILENT_ACP_STREAM_QUIET_MS = 10_000;

export interface ToolTraceEvent {
  readonly session: HotSession;
  readonly phase: 'call' | 'update';
  readonly step: SessionTraceStep;
  readonly rawPayload: unknown;
}

export interface StreamHandlerDeps {
  enginesService: Pick<EnginesRuntime, 'cacheEngineCommands'>;
  sessions: ReadonlyMap<string, HotSession>;
  globalEvents$: EventChannel<RuntimeEvent>;
  emitActivity: (managed: HotSession, activity: SessionActivity) => void;
  emitUsage: (managed: HotSession) => void;
  emitSessionUpsert?: (managed: HotSession) => void;
  scheduleExternalSettle?: (managed: HotSession) => void;
  onToolEvent?: (event: ToolTraceEvent) => void;
}

export function hasActiveRunningToolStep(
  managed: Pick<HotSession, 'findMessage' | 'activeAssistantMessageId'>,
): boolean {
  const active = managed.findMessage(managed.activeAssistantMessageId);
  return Boolean(
    active?.steps?.some((s) => s.kind === 'tool' && s.status === 'running'),
  );
}

/**
 * Returns true when an unsolicited ACP wake stream is currently active and
 * should not be overwritten by background disk polling.
 */
export function isAcpExternalActive(
  managed: Pick<
    HotSession,
    | 'externalStreaming'
    | 'externalSource'
    | 'lastExternalEventAt'
    | 'findMessage'
    | 'activeAssistantMessageId'
  >,
  nowMs = Date.now(),
  quiescenceMs = ACP_EXTERNAL_QUIESCENCE_MS,
): boolean {
  if (!managed.externalStreaming || managed.externalSource !== 'acp') {
    return false;
  }
  const quietMs =
    managed.lastExternalEventAt !== undefined
      ? nowMs - managed.lastExternalEventAt
      : Number.POSITIVE_INFINITY;
  if (quietMs < quiescenceMs) {
    return true;
  }
  return hasActiveRunningToolStep(managed) && quietMs < ACP_EXTERNAL_TOOL_MAX_QUIET_MS;
}

/**
 * Returns true when an active OpenClaw ACP turn has received no live
 * content/tool/thought chunks for longer than `quietMs` (for example when
 * OpenClaw Gateway steers the prompt into an existing background wake run and
 * stops streaming live events to `openclaw acp`).
 */
export function isSilentStreamingTurn(
  managed: Pick<
    HotSession,
    'streaming' | 'record' | 'lastEngineEventAt' | 'turnStartedAtMs'
  >,
  nowMs = Date.now(),
  quietMs = SILENT_ACP_STREAM_QUIET_MS,
): boolean {
  if (!managed.streaming || managed.record.engineRef.engine !== 'openclaw') {
    return false;
  }
  const lastAt = managed.lastEngineEventAt ?? managed.turnStartedAtMs;
  if (lastAt === undefined) {
    return false;
  }
  return nowMs - lastAt >= quietMs;
}

/**
 * Matches an incoming ACP interaction request to the corresponding hot session.
 * Falls back to the sole streaming session when `engineSessionId` is omitted.
 */
export function findHotSessionByEngineSessionId<T extends HotSession>(
  sessions: ReadonlyMap<string, T>,
  engineSessionId: string | undefined,
): T | undefined {
  if (engineSessionId) {
    for (const managed of sessions.values()) {
      if (
        managed.engineSession?.id === engineSessionId ||
        managed.record.engineRef.sessionId === engineSessionId
      ) {
        return managed;
      }
    }
  }
  const streamingSessions = [...sessions.values()].filter((m) => m.streaming);
  return streamingSessions.length === 1 ? streamingSessions[0] : undefined;
}

/**
 * Registers an engine permission/elicitation prompt on the target hot session
 * and resolves when the user responds (or when canceled).
 */
export function handleEngineInteraction(
  deps: Pick<StreamHandlerDeps, 'sessions' | 'globalEvents$'>,
  request: EngineInteractionRequest,
): Promise<ResolveInteractionRequest> {
  const managed = findHotSessionByEngineSessionId(
    deps.sessions,
    request.sessionId,
  );
  if (!managed) {
    return Promise.resolve({ action: 'cancel' });
  }

  const interaction: PendingInteraction = {
    id: randomUUID(),
    sessionId: managed.record.id,
    kind: request.kind,
    title: request.title,
    ...(request.description ? { description: request.description } : {}),
    ...(request.toolCallId ? { toolCallId: request.toolCallId } : {}),
    ...(request.toolTitle ? { toolTitle: request.toolTitle } : {}),
    ...(request.toolKind ? { toolKind: request.toolKind } : {}),
    ...(request.rawInput !== undefined ? { rawInput: request.rawInput } : {}),
    ...(request.options ? { options: request.options } : {}),
    ...(request.fields ? { fields: request.fields } : {}),
    createdAt: new Date().toISOString(),
  };

  if (!managed.pendingInteractions) {
    managed.pendingInteractions = new Map();
  }

  return new Promise<ResolveInteractionRequest>((resolve) => {
    managed.pendingInteractions!.set(interaction.id, {
      interaction,
      resolve,
    });
    managed.events$.next({
      type: 'interaction/requested',
      data: interaction,
    });
    deps.globalEvents$.next({
      type: 'interaction/requested',
      data: interaction,
    });
  });
}

/**
 * Cancels every pending interaction on a session and emits resolved events.
 */
export function cancelPendingInteractions(managed: HotSession): void {
  const pending = managed.pendingInteractions;
  if (!pending || pending.size === 0) {
    return;
  }
  const entries = [...pending.entries()];
  pending.clear();
  for (const [interactionId, entry] of entries) {
    entry.resolve({ action: 'cancel' });
    managed.events$.next({
      type: 'interaction/resolved',
      data: { interactionId },
    });
  }
}

export function getOrCreateAssistantMessage(
  managed: HotSession,
  now: string,
): SessionMessage {
  const existing = managed.findMessage(managed.activeAssistantMessageId);
  if (existing) {
    return existing;
  }

  managed.activeUserMessageId = undefined;
  const activeModel =
    managed.engineSession?.currentModelId ?? managed.currentModelId;
  const activeThinking =
    managed.engineSession?.currentThinkingLevel ?? managed.currentThinkingLevel;
  const activeSegIdx = computeActiveSegmentIndex(managed.record);
  const created: SessionMessage = {
    id: namespaceSegmentMessageId(randomUUID(), activeSegIdx),
    role: 'assistant',
    text: '',
    engineId: managed.record.engineRef.engine,
    segmentIndex: activeSegIdx,
    ...(activeModel ? { model: activeModel } : {}),
    ...(activeThinking ? { thinkingLevel: activeThinking } : {}),
    createdAt: now,
  };
  managed.activeAssistantMessageId = created.id;
  managed.appendMessage(created);
  return created;
}

export function getOrCreateUserMessage(
  managed: HotSession,
  now: string,
): SessionMessage {
  const existing = managed.findMessage(managed.activeUserMessageId);
  if (existing) {
    return existing;
  }

  managed.activeAssistantMessageId = undefined;
  const activeSegIdx = computeActiveSegmentIndex(managed.record);
  const created: SessionMessage = {
    id: namespaceSegmentMessageId(randomUUID(), activeSegIdx),
    role: 'user',
    text: '',
    engineId: managed.record.engineRef.engine,
    segmentIndex: activeSegIdx,
    createdAt: now,
  };
  managed.activeUserMessageId = created.id;
  managed.appendMessage(created);
  return created;
}

/**
 * Applies a replay event while hydrating a session's transcript from an engine.
 */
export function applyReplayEvent(
  managed: HotSession,
  event: EngineEvent,
): void {
  const updateKind = extractUpdateKind(event.payload);
  const now = new Date(managed.record.updatedAt).toISOString();

  if (updateKind === 'user_message_chunk') {
    const textChunk = extractUpdateText(event.payload);
    const imageAtt = extractUpdateImage(event.payload);
    if (textChunk !== undefined || imageAtt !== undefined) {
      const userMsg = getOrCreateUserMessage(managed, now);
      if (textChunk !== undefined) {
        userMsg.text += textChunk;
      }
      if (imageAtt !== undefined) {
        userMsg.attachments = [...(userMsg.attachments ?? []), imageAtt];
      }
    }
  } else if (updateKind === 'agent_message_chunk') {
    const textChunk = extractUpdateText(event.payload);
    if (textChunk !== undefined) {
      const assistantMsg = getOrCreateAssistantMessage(managed, now);
      appendAssistantText(assistantMsg, textChunk);
    }
  } else if (updateKind === 'agent_thought_chunk') {
    const thoughtChunk = extractUpdateText(event.payload);
    if (thoughtChunk !== undefined) {
      const assistantMsg = getOrCreateAssistantMessage(managed, now);
      assistantMsg.thinking = (assistantMsg.thinking ?? '') + thoughtChunk;
      appendThoughtStep(assistantMsg, thoughtChunk);
    }
  } else if (
    updateKind === 'tool_call' ||
    updateKind === 'tool_call_update'
  ) {
    const assistantMsg = getOrCreateAssistantMessage(managed, now);
    upsertToolStep(assistantMsg, event.payload, updateKind === 'tool_call');
  } else if (updateKind === 'usage_update') {
    applyUsageUpdate(managed, event.payload);
  }
}

/**
 * Handles a live streaming event emitted by an attached EngineSession.
 */
export function handleEngineEvent(
  deps: Pick<
    StreamHandlerDeps,
    | 'enginesService'
    | 'emitActivity'
    | 'emitUsage'
    | 'emitSessionUpsert'
    | 'scheduleExternalSettle'
    | 'onToolEvent'
  >,
  managed: HotSession,
  event: EngineEvent,
): void {
  const updateKind = extractUpdateKind(event.payload);
  const nowMs = Date.now();
  const now = new Date(nowMs).toISOString();

  if (updateKind === 'usage_update') {
    applyUsageUpdate(managed, event.payload);
    deps.emitUsage(managed);
    return;
  }

  if (updateKind === 'available_commands_update') {
    const commands = managed.engineSession?.commands ?? [];
    deps.enginesService.cacheEngineCommands?.(
      managed.record.engineRef.engine,
      commands,
    );
    managed.events$.next({
      type: 'commands',
      data: { commands },
    });
    return;
  }

  // Hidden handoff compaction turn: collect assistant text silently without
  // polluting the visible transcript.
  if (managed.handoffCapture) {
    if (updateKind === 'agent_message_chunk') {
      const textChunk = extractUpdateText(event.payload);
      if (textChunk !== undefined) {
        managed.handoffCapture.text += textChunk;
      }
    }
    return;
  }

  // Drop trailing chunks emitted while an explicit stop/cancel is in flight or
  // waiting for the cancelled prompt promise to settle, so engines with
  // `unsolicitedUpdates: true` cannot resurrect `externalStreaming`.
  if (managed.turn.shouldDropLiveUpdate()) {
    return;
  }

  const isUnsolicited = !managed.streaming;
  if (isUnsolicited) {
    const allowsUnsolicited =
      managed.allowUnsolicitedUpdates ??
      Boolean(managed.engineSession?.engine.capabilities.unsolicitedUpdates);
    // Ignore unsolicited startup banners (e.g. pi-acp's Skills/Prompts/Extensions
    // splash emitted right after session/new) on engines that do not advertise
    // unsolicited async updates.
    if (!allowsUnsolicited) {
      return;
    }
  }

  const beginUnsolicitedIfNeeded = (): void => {
    if (!isUnsolicited) {
      return;
    }
    const wasExternal = Boolean(managed.externalStreaming);
    managed.externalStreaming = true;
    managed.externalSource = 'acp';
    managed.lastExternalEventAt = nowMs;
    if (!wasExternal) {
      managed.activeAssistantMessageId = undefined;
      managed.activeUserMessageId = undefined;
      deps.emitSessionUpsert?.(managed);
    }
    deps.scheduleExternalSettle?.(managed);
  };

  if (isUnsolicited && updateKind === 'user_message_chunk') {
    const textChunk = extractUpdateText(event.payload);
    const imageAtt = extractUpdateImage(event.payload);
    if (
      (textChunk !== undefined && textChunk.length > 0) ||
      imageAtt !== undefined
    ) {
      beginUnsolicitedIfNeeded();
      const userMsg = getOrCreateUserMessage(managed, now);
      if (textChunk !== undefined) {
        userMsg.text += textChunk;
      }
      if (imageAtt !== undefined) {
        userMsg.attachments = [...(userMsg.attachments ?? []), imageAtt];
      }
      managed.record.updatedAt = nowMs;
      managed.events$.next({
        type: 'session/message',
        data: compactMessageForWire(userMsg),
      });
    }
    return;
  }

  if (
    !isUnsolicited &&
    (updateKind === 'agent_message_chunk' ||
      updateKind === 'agent_thought_chunk' ||
      updateKind === 'tool_call' ||
      updateKind === 'tool_call_update')
  ) {
    managed.lastEngineEventAt = nowMs;
  }

  if (updateKind === 'agent_message_chunk') {
    const textChunk = extractUpdateText(event.payload);
    if (textChunk !== undefined && (!isUnsolicited || textChunk.length > 0)) {
      beginUnsolicitedIfNeeded();
      const hadActive = managed.findMessage(managed.activeAssistantMessageId) !== undefined;
      const assistantMsg = getOrCreateAssistantMessage(managed, now);
      const completedThoughts = markRunningThoughtsCompleted(
        assistantMsg,
        nowMs,
      );
      appendAssistantText(assistantMsg, textChunk);
      managed.record.updatedAt = nowMs;
      deps.emitActivity(managed, {
        sessionId: managed.record.id,
        status: 'typing',
        detail: 'Writing...',
      });
      if (!hadActive) {
        managed.events$.next({
          type: 'session/message',
          data: compactMessageForWire(assistantMsg),
        });
      } else {
        const delta: SessionMessageDelta = {
          kind: 'text_delta',
          messageId: assistantMsg.id,
          chunk: textChunk,
          ...(completedThoughts.length > 0 ? { completedThoughts } : {}),
        };
        managed.events$.next({
          type: 'session/message-delta',
          data: delta,
        });
      }
    }
  } else if (updateKind === 'agent_thought_chunk') {
    const thoughtChunk = extractUpdateText(event.payload);
    if (
      thoughtChunk !== undefined &&
      (!isUnsolicited || thoughtChunk.length > 0)
    ) {
      beginUnsolicitedIfNeeded();
      const hadActive =
        managed.findMessage(managed.activeAssistantMessageId) !== undefined;
      const assistantMsg = getOrCreateAssistantMessage(managed, now);
      assistantMsg.thinking = (assistantMsg.thinking ?? '') + thoughtChunk;
      const step = appendThoughtStep(
        assistantMsg,
        thoughtChunk,
        'running',
        nowMs,
      );
      managed.record.updatedAt = nowMs;
      deps.emitActivity(managed, {
        sessionId: managed.record.id,
        status: 'thinking',
        detail: 'Thinking...',
      });
      if (!hadActive) {
        managed.events$.next({
          type: 'session/message',
          data: compactMessageForWire(assistantMsg),
        });
      } else {
        const delta: SessionMessageDelta = {
          kind: 'thought_delta',
          messageId: assistantMsg.id,
          stepId: step.id,
          chunk: thoughtChunk,
          preview: step.preview ?? '',
          ...(step.startedAt !== undefined
            ? { startedAt: step.startedAt }
            : {}),
          status: step.status ?? 'running',
        };
        managed.events$.next({
          type: 'session/message-delta',
          data: delta,
        });
      }
    }
  } else if (
    updateKind === 'tool_call' ||
    updateKind === 'tool_call_update'
  ) {
    beginUnsolicitedIfNeeded();
    const hadActive =
      managed.findMessage(managed.activeAssistantMessageId) !== undefined;
    const assistantMsg = getOrCreateAssistantMessage(managed, now);
    const completedThoughts = markRunningThoughtsCompleted(assistantMsg, nowMs);
    const step = upsertToolStep(
      assistantMsg,
      event.payload,
      updateKind === 'tool_call',
      nowMs,
    );
    managed.record.updatedAt = nowMs;
    deps.emitActivity(managed, {
      sessionId: managed.record.id,
      status: 'tool',
      detail: step.title ? `Running ${step.title}...` : 'Running tool...',
    });
    if (!hadActive) {
      managed.events$.next({
        type: 'session/message',
        data: compactMessageForWire(assistantMsg),
      });
    } else {
      const delta: SessionMessageDelta = {
        kind: 'step_upsert',
        messageId: assistantMsg.id,
        step: { ...step },
        ...(completedThoughts.length > 0 ? { completedThoughts } : {}),
      };
      managed.events$.next({
        type: 'session/message-delta',
        data: delta,
      });
    }
    if (updateKind === 'tool_call') {
      deps.emitUsage(managed);
    }
    deps.onToolEvent?.({
      session: managed,
      phase: updateKind === 'tool_call' ? 'call' : 'update',
      step: { ...step },
      rawPayload: event.payload,
    });
  }
}
