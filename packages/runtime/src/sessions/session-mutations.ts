import {
  deriveSessionId,
  type EngineSession,
  type MorseSessionRecord,
  type SessionStore,
} from '@morse/core';
import type {
  EditMessageRequest,
  EditMessageResponse,
  ForkMessageRequest,
  ForkMessageResponse,
  SendPromptRequest,
  SessionDetail,
  SessionMessage,
} from '@morse/protocol';
import type { EnginesRuntime } from '../engines/engines-runtime.js';
import { BadRequestError, NotFoundError } from '../errors.js';
import { stripSegmentIdPrefix } from './session-formatting.js';

export interface MutationSessionState {
  record: MorseSessionRecord;
  engineSession?: EngineSession;
  messages: SessionMessage[];
  activeSegmentStartIndex: number;
  unsubscribe: () => void;
  streaming: boolean;
  externalStreaming?: boolean;
  currentModelId?: string;
  currentModeId?: string;
  currentThinkingLevel?: string;
}

export interface MutationDeps {
  enginesService: Pick<EnginesRuntime, 'getOrStartEngine'>;
  store: Pick<SessionStore, 'write'>;
  defaultCwd: () => string;
  ensureHotSession: (id: string) => Promise<MutationSessionState>;
  refreshHotSessionFromDisk: (managed: MutationSessionState) => Promise<void>;
  attachHotSession: (
    record: MorseSessionRecord,
    engineSession: EngineSession,
  ) => MutationSessionState;
  emitSessionUpsert: (managed: MutationSessionState) => void;
  toDetail: (managed: MutationSessionState) => SessionDetail;
  sendPrompt: (id: string, dto: SendPromptRequest) => Promise<SessionMessage>;
}

/**
 * Forks a session from the specified user message (or creates a fresh session
 * when forking at the first message of the active segment).
 */
export async function forkSessionMessage(
  deps: MutationDeps,
  id: string,
  dto: ForkMessageRequest,
  origin: 'fork' | 'edit' = 'fork',
): Promise<ForkMessageResponse> {
  const messageId = dto.messageId?.trim();
  if (!messageId) {
    throw new BadRequestError('messageId is required');
  }

  const managed = await deps.ensureHotSession(id);
  await deps.refreshHotSessionFromDisk(managed);
  if (managed.streaming || managed.externalStreaming) {
    throw new BadRequestError(
      'Cannot fork while a turn is running in this session.',
    );
  }

  const targetIndex = managed.messages.findIndex(
    (msg) => msg.id === messageId && msg.role === 'user',
  );
  if (targetIndex === -1) {
    throw new NotFoundError(`User message not found: ${messageId}`);
  }
  if (targetIndex < managed.activeSegmentStartIndex) {
    throw new BadRequestError(
      'Only messages in the current engine segment can be forked.',
    );
  }

  const target = managed.messages[targetIndex]!;
  const activeRelativeIndex = targetIndex - managed.activeSegmentStartIndex;
  const prefixMessages = managed.messages.slice(0, targetIndex);
  const engine = await deps.enginesService.getOrStartEngine(
    managed.record.engineRef.engine,
  );
  const cwd = managed.record.cwd || deps.defaultCwd();

  let forkedEngineSession: EngineSession;
  if (activeRelativeIndex === 0) {
    forkedEngineSession = await engine.createSession({ cwd });
  } else {
    if (
      !engine.capabilities.messageFork ||
      typeof engine.forkSession !== 'function'
    ) {
      throw new BadRequestError(
        `${engine.name} does not support forking messages.`,
      );
    }
    const nativeMessageId = stripSegmentIdPrefix(messageId);
    try {
      forkedEngineSession = await engine.forkSession(
        managed.record.engineRef.sessionId,
        cwd,
        { messageId: nativeMessageId },
      );
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error);
      throw new BadRequestError(`Failed to fork session: ${msg}`);
    }
  }

  const desiredModel = managed.currentModelId;
  if (
    desiredModel &&
    desiredModel !== 'default' &&
    forkedEngineSession.setModel &&
    (forkedEngineSession.models.length === 0 ||
      forkedEngineSession.models.some((m) => m.id === desiredModel))
  ) {
    await forkedEngineSession.setModel(desiredModel).catch(() => {});
  }

  const desiredMode = managed.currentModeId;
  if (
    desiredMode &&
    forkedEngineSession.setMode &&
    forkedEngineSession.modes.some((m) => m.id === desiredMode)
  ) {
    await forkedEngineSession.setMode(desiredMode).catch(() => {});
  }

  const desiredThinking = managed.currentThinkingLevel;
  if (
    desiredThinking &&
    forkedEngineSession.setThinkingLevel &&
    forkedEngineSession.thinkingLevels.some((t) => t.id === desiredThinking)
  ) {
    await forkedEngineSession
      .setThinkingLevel(desiredThinking)
      .catch(() => {});
  }

  const nowMs = Date.now();
  const engineRef = {
    engine: engine.id,
    sessionId: forkedEngineSession.id,
  };
  const forkedId = deriveSessionId(engineRef);
  const record: MorseSessionRecord = {
    version: 2,
    id: forkedId,
    title: managed.record.title,
    ...(managed.record.titlePinned ? { titlePinned: true as const } : {}),
    cwd,
    parentId: managed.record.id,
    origin,
    engineRef,
    createdAt: nowMs,
    updatedAt: nowMs,
    messageCount: prefixMessages.length,
  };

  await deps.store.write(record);
  const forkedManaged = deps.attachHotSession(record, forkedEngineSession);
  forkedManaged.messages.push(...structuredClone(prefixMessages));
  if (desiredModel) forkedManaged.currentModelId = desiredModel;
  if (desiredMode) forkedManaged.currentModeId = desiredMode;
  if (desiredThinking) {
    forkedManaged.currentThinkingLevel = desiredThinking;
  }
  deps.emitSessionUpsert(forkedManaged);

  return {
    session: deps.toDetail(forkedManaged),
    seedText: target.text,
    ...(target.attachments?.length
      ? { seedAttachments: structuredClone(target.attachments) }
      : {}),
  };
}

/**
 * Reverts a session in place to the given user message and re-submits the
 * edited prompt text.
 */
export async function editSessionMessage(
  deps: MutationDeps,
  id: string,
  dto: EditMessageRequest,
): Promise<EditMessageResponse> {
  const messageId = dto.messageId?.trim();
  if (!messageId) {
    throw new BadRequestError('messageId is required');
  }
  const text = dto.text?.trim() ?? '';

  const managed = await deps.ensureHotSession(id);
  if (managed.record.subagent === true) {
    throw new BadRequestError('Subagent sessions are read-only.');
  }
  if (managed.streaming) {
    throw new BadRequestError('A turn is already running in this session.');
  }

  const engine = await deps.enginesService.getOrStartEngine(
    managed.record.engineRef.engine,
  );
  if (
    !engine.capabilities.messageEdit ||
    typeof engine.revertSession !== 'function'
  ) {
    throw new BadRequestError(
      `${engine.name} does not support in-place message editing.`,
    );
  }

  const preRefreshIdx = managed.messages.findIndex(
    (msg) => msg.id === messageId && msg.role === 'user',
  );
  const userOrdinal =
    preRefreshIdx >= 0
      ? managed.messages
          .slice(0, preRefreshIdx + 1)
          .filter((m) => m.role === 'user').length - 1
      : -1;

  await deps.refreshHotSessionFromDisk(managed);

  let targetIndex = managed.messages.findIndex(
    (msg) => msg.id === messageId && msg.role === 'user',
  );
  if (targetIndex === -1 && userOrdinal >= 0) {
    let seenUsers = 0;
    targetIndex = managed.messages.findIndex((msg) => {
      if (msg.role !== 'user') return false;
      const match = seenUsers === userOrdinal;
      seenUsers += 1;
      return match;
    });
  }
  if (targetIndex === -1) {
    throw new NotFoundError(`User message not found: ${messageId}`);
  }
  if (targetIndex < managed.activeSegmentStartIndex) {
    throw new BadRequestError(
      'Only messages in the current engine segment can be edited.',
    );
  }

  const target = managed.messages[targetIndex]!;
  if (!text && !target.attachments?.length) {
    throw new BadRequestError('text is required');
  }

  const cwd = managed.record.cwd || deps.defaultCwd();
  const nativeTargetId = stripSegmentIdPrefix(target.id);
  let engineMessageId = nativeTargetId;
  if (typeof engine.readHistory === 'function') {
    const history = await engine
      .readHistory(managed.record.engineRef.sessionId, {
        ...(managed.record.engineRef.file
          ? { file: managed.record.engineRef.file }
          : {}),
        cwd,
      })
      .catch(() => undefined);
    if (history?.messages?.length) {
      const byId = history.messages.find(
        (msg) => msg.id === nativeTargetId && msg.role === 'user',
      );
      if (byId) {
        engineMessageId = byId.id;
      } else {
        const targetOrdinal =
          managed.messages
            .slice(managed.activeSegmentStartIndex, targetIndex + 1)
            .filter((m) => m.role === 'user').length - 1;
        const historyUsers = history.messages.filter((m) => m.role === 'user');
        const byOrdinal = historyUsers[targetOrdinal];
        if (byOrdinal) {
          engineMessageId = byOrdinal.id;
        }
      }
    }
  }

  try {
    await engine.revertSession(
      managed.record.engineRef.sessionId,
      engineMessageId,
      cwd,
    );
  } catch (error: unknown) {
    const msg = error instanceof Error ? error.message : String(error);
    throw new BadRequestError(`Failed to edit message: ${msg}`);
  }

  managed.messages.splice(targetIndex);
  managed.record.messageCount = managed.messages.length;
  managed.record.updatedAt = Date.now();
  await deps.store.write(managed.record);

  managed.unsubscribe();
  managed.unsubscribe = () => {};
  if (managed.engineSession) {
    await managed.engineSession.close().catch(() => {});
    managed.engineSession = undefined;
  }

  await deps.sendPrompt(id, {
    text,
    ...(target.attachments?.length
      ? { attachments: structuredClone(target.attachments) }
      : {}),
  });
  return {
    session: deps.toDetail(managed),
  };
}
