import {
  deriveSessionId,
  recordSegments,
  type EngineEvent,
  type EngineSession,
  type MorseSessionRecord,
  type SessionHandoffTier,
  type SessionSegmentRecord,
  type SessionStore,
} from '@morse/core';
import { extractLegacyPiUuid } from '@morse/engines';
import type {
  PrepareSwitchEngineRequest,
  PrepareSwitchEngineResponse,
  SessionDetail,
  SessionMessage,
  SessionUsage,
  SwitchEngineContextMode,
  SwitchEngineRequest,
  SwitchEngineResponse,
} from '@morse/protocol';
import type { EnginesRuntime } from '../engines/engines-runtime.js';
import {
  BadRequestError,
  type EventChannel,
  type RuntimeEvent,
  type RuntimeLogger,
} from '../errors.js';
import { cloneMessage } from './session-event-parser.js';
import {
  buildCompactDigest,
  buildCompactionPlusDigest,
  buildFullTranscriptHandoff,
  buildHandoffRequestPrompt,
  createHandoffDividerMessage,
  estimateTokens,
  handoffTierLabel,
  isHighCostHandoff,
  scanCompactions,
} from './session-handoff.js';

export interface EngineSwitchSessionState {
  record: MorseSessionRecord;
  engineSession?: EngineSession;
  messages: SessionMessage[];
  loadedFromSegment: number;
  activeSegmentStartIndex: number;
  segmentEstimatedCounts: number[];
  events$: EventChannel<RuntimeEvent>;
  unsubscribe: () => void;
  streaming: boolean;
  externalStreaming?: boolean;
  currentModelId?: string;
  currentModeId?: string;
  currentThinkingLevel?: string;
  usage?: Partial<SessionUsage>;
  activeAssistantMessageId?: string;
  activeUserMessageId?: string;
  turnSeq?: number;
  handoffCapture?: { text: string };
}

export interface EngineSwitchDeps {
  enginesService: Pick<EnginesRuntime, 'getOrStartEngine'>;
  store: Pick<SessionStore, 'write' | 'read' | 'remove' | 'markContinuation'>;
  logger: RuntimeLogger;
  defaultCwd: () => string;
  ensureHotSession: (id: string) => Promise<EngineSwitchSessionState>;
  refreshHotSessionFromDisk: (
    managed: EngineSwitchSessionState,
  ) => Promise<void>;
  loadAllRemainingSegments: (
    managed: EngineSwitchSessionState,
  ) => Promise<void>;
  ensureLiveEngineSession: (
    managed: EngineSwitchSessionState,
  ) => Promise<EngineSession>;
  cancelPendingInteractions: (managed: EngineSwitchSessionState) => void;
  handleEngineEvent: (
    managed: EngineSwitchSessionState,
    event: EngineEvent,
  ) => void;
  syncRecordMessageCounts: (managed: EngineSwitchSessionState) => void;
  emitUsage: (managed: EngineSwitchSessionState) => void;
  emitSessionUpsert: (managed: EngineSwitchSessionState) => void;
  toDetail: (managed: EngineSwitchSessionState) => SessionDetail;
}

export async function prepareSwitchEngineForSession(
  deps: EngineSwitchDeps,
  id: string,
  dto: PrepareSwitchEngineRequest,
): Promise<PrepareSwitchEngineResponse> {
  const targetEngineId = dto.targetEngineId?.trim();
  if (!targetEngineId) {
    throw new BadRequestError('targetEngineId is required');
  }

  const managed = await deps.ensureHotSession(id);
  await deps.refreshHotSessionFromDisk(managed);
  if (managed.record.subagent === true) {
    throw new BadRequestError('Subagent sessions are read-only.');
  }
  if (managed.streaming || managed.externalStreaming) {
    throw new BadRequestError(
      'Cannot switch engine while a turn is currently running.',
    );
  }

  const contextMode: SwitchEngineContextMode = dto.contextMode ?? 'auto';
  const fromEngineId = managed.record.engineRef.engine;

  // Ensure full transcript is loaded when building full-transcript or when
  // the active segment has no turns yet (e.g., consecutive switches).
  const activeSegmentHasTurns = managed.messages
    .slice(managed.activeSegmentStartIndex)
    .some((m) => m.role === 'user' || m.role === 'assistant');
  if (
    contextMode === 'full-transcript' ||
    (!activeSegmentHasTurns && managed.loadedFromSegment > 0)
  ) {
    await deps.loadAllRemainingSegments(managed);
  }

  const digestOptions = {
    title: managed.record.title,
    cwd: managed.record.cwd,
    instructions: dto.instructions,
  };

  const fullTranscriptText = buildFullTranscriptHandoff(
    managed.messages,
    digestOptions,
  );
  const fullTranscriptTokens = estimateTokens(fullTranscriptText);
  const compactionScan = scanCompactions(managed.messages);
  const hasExistingCompaction = Boolean(compactionScan.latest);

  const buildResponse = (
    tier: SessionHandoffTier,
    summary: string,
    fallbackReason?: string,
  ): PrepareSwitchEngineResponse => {
    const estimatedTokens = estimateTokens(summary);
    return {
      fromEngineId,
      toEngineId: targetEngineId,
      contextMode,
      tier,
      tierLabel: handoffTierLabel(tier),
      summary,
      estimatedTokens,
      fullTranscriptTokens,
      hasExistingCompaction,
      ...(fallbackReason ? { fallbackReason } : {}),
      ...(isHighCostHandoff(estimatedTokens) ||
      (tier === 'full-transcript' && estimatedTokens >= 2_000)
        ? { highCostWarning: true }
        : {}),
    };
  };

  if (contextMode === 'none' || managed.messages.length === 0) {
    return buildResponse('none', '');
  }

  if (contextMode === 'full-transcript') {
    return buildResponse('full-transcript', fullTranscriptText);
  }

  const buildOfflineDigestFallback = (
    fallbackReason?: string,
  ): PrepareSwitchEngineResponse => {
    if (compactionScan.latest) {
      if (compactionScan.isAtTip) {
        return buildResponse(
          'existing-compaction',
          compactionScan.latest.text.trim(),
          fallbackReason,
        );
      }
      const combined = buildCompactionPlusDigest(
        compactionScan.latest.text,
        compactionScan.afterLatest,
        digestOptions,
      );
      return buildResponse('compaction-plus-digest', combined, fallbackReason);
    }
    const digest = buildCompactDigest(managed.messages, digestOptions);
    return buildResponse('transcript-digest', digest, fallbackReason);
  };

  if (contextMode === 'digest') {
    return buildOfflineDigestFallback();
  }

  // Tier 1 (Auto only): reuse an existing compaction at the tip of the transcript
  if (
    contextMode === 'auto' &&
    compactionScan.isAtTip &&
    compactionScan.latest
  ) {
    return buildResponse(
      'existing-compaction',
      compactionScan.latest.text.trim(),
    );
  }

  // Tier 2: ask the outgoing engine for a structured compact handoff summary
  try {
    const summary = await runHiddenHandoffPrompt(
      deps,
      managed,
      targetEngineId,
      dto.instructions,
    );
    if (summary.trim().length > 0) {
      return buildResponse('handoff-prompt', summary.trim());
    }
    return buildOfflineDigestFallback(
      `${fromEngineId} returned an empty handoff summary`,
    );
  } catch (error: unknown) {
    const reason =
      error instanceof Error ? error.message : 'Outgoing engine unavailable';
    deps.logger.warn(
      `Switch-engine Tier 2 handoff failed for ${fromEngineId} -> ${targetEngineId}: ${reason}`,
    );
    return buildOfflineDigestFallback(reason);
  }
}

export async function switchEngineForSession(
  deps: EngineSwitchDeps,
  id: string,
  dto: SwitchEngineRequest,
): Promise<SwitchEngineResponse> {
  const targetEngineId = dto.targetEngineId?.trim();
  if (!targetEngineId) {
    throw new BadRequestError('targetEngineId is required');
  }

  const managed = await deps.ensureHotSession(id);
  await deps.refreshHotSessionFromDisk(managed);
  if (managed.record.subagent === true) {
    throw new BadRequestError('Subagent sessions are read-only.');
  }
  if (managed.streaming || managed.externalStreaming) {
    throw new BadRequestError(
      'Cannot switch engine while a turn is currently running.',
    );
  }

  const handoffMessage = await relayToEngineSegment(deps, managed, {
    ...dto,
    targetEngineId,
  });

  return {
    session: deps.toDetail(managed),
    handoffMessage,
  };
}

export async function relayToEngineSegment(
  deps: EngineSwitchDeps,
  managed: EngineSwitchSessionState,
  dto: SwitchEngineRequest,
): Promise<SessionMessage> {
  const id = managed.record.id;
  const targetEngineId = dto.targetEngineId.trim();
  const cwd = managed.record.cwd || deps.defaultCwd();
  const targetEngine =
    await deps.enginesService.getOrStartEngine(targetEngineId);
  const newEngineSession = await targetEngine.createSession({ cwd });

  try {
    if (
      dto.model &&
      dto.model !== 'default' &&
      newEngineSession.setModel &&
      (newEngineSession.models.length === 0 ||
        newEngineSession.models.some((m) => m.id === dto.model))
    ) {
      await newEngineSession.setModel(dto.model);
    }
    if (
      dto.mode &&
      newEngineSession.setMode &&
      newEngineSession.modes.some((m) => m.id === dto.mode)
    ) {
      await newEngineSession.setMode(dto.mode);
    }
    if (
      dto.thinkingLevel &&
      newEngineSession.setThinkingLevel &&
      newEngineSession.thinkingLevels.some(
        (t) => t.id === dto.thinkingLevel,
      )
    ) {
      await newEngineSession.setThinkingLevel(dto.thinkingLevel);
    }
  } catch {
    // Best-effort initial preference selection on the target engine.
  }

  const nowMs = Date.now();
  const trimmedSummary = dto.summary?.trim() ?? '';
  const tier: SessionHandoffTier =
    dto.tier ?? (trimmedSummary ? 'handoff-prompt' : 'none');
  const estimatedTokens = estimateTokens(trimmedSummary);
  const prevEngineId = managed.record.engineRef.engine;
  const prevModelId =
    managed.engineSession?.currentModelId ?? managed.currentModelId;
  const activeSegMsgCount =
    managed.messages.length - managed.activeSegmentStartIndex;

  const existingSegments = recordSegments(managed.record).map((seg) => ({
    ...seg,
  }));
  const outgoingSegIdx = existingSegments.length - 1;
  const outgoingSegment = existingSegments[outgoingSegIdx]!;
  outgoingSegment.endedAt = nowMs;
  outgoingSegment.messageCount = activeSegMsgCount;
  if (prevModelId) {
    outgoingSegment.modelId = prevModelId;
  }
  outgoingSegment.handoff = {
    summary: trimmedSummary,
    tier,
    ...(dto.fallbackReason ? { fallbackReason: dto.fallbackReason } : {}),
    estimatedTokens,
    createdAt: nowMs,
  };

  const incomingModelId =
    newEngineSession.currentModelId ??
    (dto.model && dto.model !== 'default' ? dto.model : undefined);
  const incomingSegment: SessionSegmentRecord = {
    engine: targetEngine.id,
    sessionId: newEngineSession.id,
    ...(incomingModelId ? { modelId: incomingModelId } : {}),
    startedAt: nowMs,
    messageCount: 0,
    ...(trimmedSummary
      ? {
          pendingHandoff: trimmedSummary,
          handoffFromEngine: prevEngineId,
          handoffInjected: false,
        }
      : {}),
  };
  existingSegments.push(incomingSegment);

  // Tear down old live engine session after the target session is ready.
  deps.cancelPendingInteractions(managed);
  managed.unsubscribe();
  managed.unsubscribe = () => {};
  const oldEngineSession = managed.engineSession;
  managed.engineSession = newEngineSession;
  managed.unsubscribe = newEngineSession.onEvent((event) => {
    deps.handleEngineEvent(managed, event);
  });
  if (oldEngineSession) {
    void oldEngineSession.close().catch(() => {});
  }

  managed.record.engineRef = {
    engine: targetEngine.id,
    sessionId: newEngineSession.id,
  };
  managed.record.segments = existingSegments;
  managed.record.updatedAt = nowMs;
  managed.segmentEstimatedCounts = existingSegments.map((seg) =>
    Math.max(0, seg.messageCount ?? 0),
  );

  const handoffMessage = createHandoffDividerMessage(
    outgoingSegIdx,
    outgoingSegment,
    incomingSegment,
  );
  managed.messages.push(handoffMessage);
  managed.activeSegmentStartIndex = managed.messages.length;

  managed.currentModelId = newEngineSession.currentModelId ?? incomingModelId;
  managed.currentModeId = newEngineSession.currentModeId ?? dto.mode;
  managed.currentThinkingLevel =
    newEngineSession.currentThinkingLevel ?? dto.thinkingLevel;
  managed.usage = undefined;
  managed.activeAssistantMessageId = undefined;
  managed.activeUserMessageId = undefined;
  managed.externalStreaming = false;
  deps.syncRecordMessageCounts(managed);

  await registerSegmentContinuation(deps.store, outgoingSegment, id);
  await registerSegmentContinuation(deps.store, incomingSegment, id);
  await deps.store.write(managed.record);
  managed.events$.next({
    type: 'session/message',
    data: cloneMessage(handoffMessage),
  });
  deps.emitUsage(managed);
  managed.events$.next({
    type: 'session/sync',
    data: { sessionId: id },
  });
  deps.emitSessionUpsert(managed);

  return handoffMessage;
}

export async function registerSegmentContinuation(
  store: Pick<SessionStore, 'read' | 'remove' | 'markContinuation'>,
  segment: Pick<SessionSegmentRecord, 'engine' | 'sessionId' | 'file'>,
  parentSessionId: string,
): Promise<void> {
  const directId = deriveSessionId({
    engine: segment.engine,
    sessionId: segment.sessionId,
  });
  if (directId !== parentSessionId) {
    await store.markContinuation?.(directId, parentSessionId);
    if (await store.read(directId)) {
      await store.remove(directId);
    }
  }
  if (segment.engine === 'pi') {
    const uuid =
      extractLegacyPiUuid(segment.sessionId) ??
      (segment.file ? extractLegacyPiUuid(segment.file) : undefined);
    if (uuid) {
      const uuidDerived = deriveSessionId({
        engine: 'pi',
        sessionId: uuid,
      });
      if (uuidDerived !== parentSessionId) {
        await store.markContinuation?.(uuidDerived, parentSessionId);
        if (await store.read(uuidDerived)) {
          await store.remove(uuidDerived);
        }
      }
    }
  }
}

export async function runHiddenHandoffPrompt(
  deps: Pick<EngineSwitchDeps, 'ensureLiveEngineSession'>,
  managed: EngineSwitchSessionState,
  targetEngineId: string,
  instructions?: string,
  options?: { reuseTurn?: boolean },
): Promise<string> {
  const promptText = buildHandoffRequestPrompt(
    managed.record.engineRef.engine,
    targetEngineId,
    instructions,
  );
  const engineSession = await deps.ensureLiveEngineSession(managed);
  const capture = { text: '' };
  const reuseTurn = options?.reuseTurn === true;
  const myTurn = reuseTurn ? managed.turnSeq : (managed.turnSeq ?? 0) + 1;
  if (!reuseTurn) {
    managed.turnSeq = myTurn;
    managed.streaming = true;
  }
  managed.handoffCapture = capture;

  const TIMEOUT_MS = 45_000;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      engineSession.prompt(promptText),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          void engineSession.abort().catch(() => {});
          reject(new Error('Handoff compaction timed out'));
        }, TIMEOUT_MS);
      }),
    ]);
    return capture.text.trim();
  } finally {
    if (timer) clearTimeout(timer);
    managed.handoffCapture = undefined;
    if (!reuseTurn && managed.turnSeq === myTurn) {
      managed.streaming = false;
    }
  }
}
