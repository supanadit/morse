import { randomUUID } from 'node:crypto';
import type { Engine, EngineSession, MorseSessionRecord } from '@morse/core';
import {
  resolveAcpCompactCommand,
  type SessionActivity,
  type SessionHandoffTier,
  type SessionMessage,
  type SessionUsage,
  type SwitchEngineRequest,
} from '@morse/protocol';
import type { EnginesRuntime } from '../engines/engines-runtime.js';
import type { RuntimeEvent, RuntimeLogger } from '../errors.js';
import { cloneMessage } from './session-event-parser.js';
import {
  buildCompactDigest,
  buildCompactionPlusDigest,
  decorateSegmentMessages,
  namespaceSegmentMessageId,
  scanCompactions,
} from './session-handoff.js';

export interface CompactionSessionState {
  record: MorseSessionRecord;
  engineSession?: EngineSession;
  messages: SessionMessage[];
  turnSeq?: number;
  activeAssistantMessageId?: string;
  currentModelId?: string;
  currentModeId?: string;
  currentThinkingLevel?: string;
  usage?: Partial<SessionUsage>;
  unsubscribe: () => void;
  events$: { next: (event: RuntimeEvent) => void };
}

export interface CompactionDeps {
  enginesService: EnginesRuntime;
  logger: RuntimeLogger;
  defaultCwd: () => string;
  activeSegmentIndex: (managed: CompactionSessionState) => number;
  ensureLiveEngineSession: (
    managed: CompactionSessionState,
  ) => Promise<EngineSession>;
  emitActivity: (
    managed: CompactionSessionState,
    activity: SessionActivity,
  ) => void;
  runHiddenHandoffPrompt: (
    managed: CompactionSessionState,
    targetEngineId: string,
    instructions?: string,
    options?: { reuseTurn?: boolean },
  ) => Promise<string>;
  relayToEngineSegment: (
    managed: CompactionSessionState,
    dto: SwitchEngineRequest,
  ) => Promise<SessionMessage>;
}

/**
 * 3-Tier Compaction Pipeline:
 * - Tier 1: ACP native compaction (`/compact`, or an engine alias such as
 *   Hermes `/compress`) when the engine exposes it over ACP.
 * - Tier 2: Engine-native non-ACP CLI hook (`engine.compactSession`) after
 *   detaching the live ACP session to avoid file locks / stale state.
 * - Tier 3: Universal Morse same-engine fresh session relay (summarizes
 *   context and appends a new clean segment on the same engine).
 */
export async function runTieredCompactionPipeline(
  deps: CompactionDeps,
  managed: CompactionSessionState,
  myTurn: number,
  instructions?: string,
): Promise<void> {
  const id = managed.record.id;
  const engineId = managed.record.engineRef.engine;
  const cwd = managed.record.cwd || deps.defaultCwd();
  const trimmed = instructions?.trim();
  const engine: Engine = await deps.enginesService.getOrStartEngine(engineId);

  const activeCommands =
    managed.engineSession && managed.engineSession.commands.length > 0
      ? managed.engineSession.commands
      : (deps.enginesService.getCachedCommands?.(engineId) ?? []);
  const acpCompactCommand = resolveAcpCompactCommand(engineId, activeCommands);

  let lastFailureReason: string | undefined;

  // Tier 1: ACP native `/compact` (or engine alias such as Hermes `/compress`)
  if (acpCompactCommand) {
    try {
      const engineSession = await deps.ensureLiveEngineSession(managed);
      if (managed.turnSeq !== myTurn) return;
      const promptText = trimmed
        ? `/${acpCompactCommand} ${trimmed}`
        : `/${acpCompactCommand}`;
      await engineSession.prompt(promptText);
      if (managed.turnSeq !== myTurn) return;
      const resolved = await engine.readCompactionSummary?.(
        managed.record.engineRef.sessionId,
        activeAssistantText(managed),
      );
      if (managed.turnSeq !== myTurn) return;
      await finalizeInPlaceCompaction(deps, managed, {
        ...(resolved?.summary ? { summary: resolved.summary } : {}),
        ...(resolved?.tokensBefore !== undefined
          ? { tokensBefore: resolved.tokensBefore }
          : {}),
        fallbackText: `Context compacted via ACP (${engine.name}).`,
      });
      return;
    } catch (error: unknown) {
      if (managed.turnSeq !== myTurn) return;
      lastFailureReason =
        error instanceof Error ? error.message : 'ACP compaction failed';
      deps.logger.warn(
        `Tier 1 ACP compaction failed for ${engineId} (${id}), trying fallback: ${lastFailureReason}`,
      );
      if (managed.activeAssistantMessageId) {
        const idx = managed.messages.findIndex(
          (m) => m.id === managed.activeAssistantMessageId,
        );
        if (idx !== -1) {
          managed.messages.splice(idx, 1);
        }
        managed.activeAssistantMessageId = undefined;
      }
    }
  }

  // Tier 2: Engine-native non-ACP compaction hook (`engine.compactSession`)
  if (typeof engine.compactSession === 'function') {
    try {
      deps.emitActivity(managed, {
        sessionId: id,
        status: 'thinking',
        detail: `Compacting via native ${engine.name} CLI...`,
      });

      const prevModelId =
        managed.engineSession?.currentModelId ?? managed.currentModelId;
      if (managed.engineSession) {
        managed.unsubscribe();
        managed.unsubscribe = () => {};
        const oldSession = managed.engineSession;
        managed.engineSession = undefined;
        await oldSession.close().catch(() => {});
      }
      if (managed.turnSeq !== myTurn) return;

      const nativeResult = await engine.compactSession(
        managed.record.engineRef.sessionId,
        cwd,
        {
          ...(trimmed ? { instructions: trimmed } : {}),
          ...(managed.record.engineRef.file
            ? { file: managed.record.engineRef.file }
            : {}),
          ...(prevModelId ? { modelId: prevModelId } : {}),
        },
      );
      if (managed.turnSeq !== myTurn) return;

      await finalizeInPlaceCompaction(deps, managed, {
        summary: nativeResult?.summary,
        tokensBefore: nativeResult?.tokensBefore,
        fallbackText: `Context compacted via native ${engine.name} CLI.`,
      });
      return;
    } catch (error: unknown) {
      if (managed.turnSeq !== myTurn) return;
      lastFailureReason =
        error instanceof Error ? error.message : 'Native CLI compaction failed';
      deps.logger.warn(
        `Tier 2 native compaction failed for ${engineId} (${id}), falling back to fresh session relay: ${lastFailureReason}`,
      );
    }
  }

  // Tier 3: Universal Morse same-engine fresh session relay
  deps.emitActivity(managed, {
    sessionId: id,
    status: 'thinking',
    detail: 'Compacting context (fresh session relay)...',
  });

  const digestOptions = {
    title: managed.record.title,
    cwd: managed.record.cwd,
    instructions: trimmed,
  };
  const compactionScan = scanCompactions(managed.messages);

  let summary = '';
  let tier: SessionHandoffTier = 'transcript-digest';
  let fallbackReason = lastFailureReason;

  if (compactionScan.isAtTip && compactionScan.latest) {
    summary = compactionScan.latest.text.trim();
    tier = 'existing-compaction';
  } else {
    try {
      const generated = await deps.runHiddenHandoffPrompt(
        managed,
        engineId,
        trimmed,
        { reuseTurn: true },
      );
      if (managed.turnSeq !== myTurn) return;
      if (generated.trim().length > 0) {
        summary = generated.trim();
        tier = 'handoff-prompt';
      }
    } catch (error: unknown) {
      if (managed.turnSeq !== myTurn) return;
      const reason =
        error instanceof Error ? error.message : 'Summary prompt failed';
      fallbackReason = fallbackReason ? `${fallbackReason}; ${reason}` : reason;
    }

    if (!summary) {
      if (compactionScan.latest) {
        summary = buildCompactionPlusDigest(
          compactionScan.latest.text,
          compactionScan.afterLatest,
          digestOptions,
        );
        tier = 'compaction-plus-digest';
      } else {
        summary = buildCompactDigest(managed.messages, digestOptions);
        tier = 'transcript-digest';
      }
    }
  }

  if (managed.turnSeq !== myTurn) return;

  await deps.relayToEngineSegment(managed, {
    targetEngineId: engineId,
    summary,
    tier,
    fallbackReason,
    model: managed.currentModelId,
    mode: managed.currentModeId,
    thinkingLevel: managed.currentThinkingLevel,
  });
}

function activeAssistantText(
  managed: CompactionSessionState,
): string | undefined {
  const id = managed.activeAssistantMessageId;
  if (!id) return undefined;
  return managed.messages.find((m) => m.id === id)?.text;
}

async function finalizeInPlaceCompaction(
  deps: CompactionDeps,
  managed: CompactionSessionState,
  nativeResult?: {
    summary?: string;
    tokensBefore?: number;
    fallbackText?: string;
  },
): Promise<void> {
  const assistantId = managed.activeAssistantMessageId;
  managed.activeAssistantMessageId = undefined;
  const activeSegIdx = deps.activeSegmentIndex(managed);
  const engineId = managed.record.engineRef.engine;

  let emittedCompaction = false;
  const local = await deps.enginesService.readSessionHistory?.(
    engineId,
    managed.record.engineRef.sessionId,
    { file: managed.record.engineRef.file, cwd: managed.record.cwd },
  );
  if (local) {
    const decorated = decorateSegmentMessages(
      local.messages,
      activeSegIdx,
      engineId,
    );
    const knownIds = new Set(managed.messages.map((m) => m.id));
    for (const msg of decorated) {
      if (msg.role === 'compaction' && !knownIds.has(msg.id)) {
        managed.messages.push(msg);
        managed.events$.next({
          type: 'session/message',
          data: cloneMessage(msg),
        });
        emittedCompaction = true;
      }
    }
    if (local.usage) {
      managed.usage = { ...managed.usage, ...local.usage };
    }
  }

  if (!emittedCompaction && assistantId) {
    const idx = managed.messages.findIndex((m) => m.id === assistantId);
    if (idx !== -1) {
      const existing = managed.messages[idx];
      if (existing) {
        const resolvedSummary = nativeResult?.summary?.trim();
        const compacted: SessionMessage = {
          id: existing.id,
          role: 'compaction',
          text: resolvedSummary || existing.text,
          engineId,
          segmentIndex: activeSegIdx,
          ...(nativeResult?.tokensBefore !== undefined
            ? { tokensBefore: nativeResult.tokensBefore }
            : {}),
          createdAt: existing.createdAt,
        };
        managed.messages[idx] = compacted;
        managed.events$.next({
          type: 'session/message',
          data: cloneMessage(compacted),
        });
        emittedCompaction = true;
      }
    }
  }

  if (!emittedCompaction && nativeResult) {
    const text =
      nativeResult.summary?.trim() || nativeResult.fallbackText || '';
    const compacted: SessionMessage = {
      id: namespaceSegmentMessageId(randomUUID(), activeSegIdx),
      role: 'compaction',
      text,
      engineId,
      segmentIndex: activeSegIdx,
      ...(nativeResult.tokensBefore !== undefined
        ? { tokensBefore: nativeResult.tokensBefore }
        : {}),
      createdAt: new Date().toISOString(),
    };
    managed.messages.push(compacted);
    managed.events$.next({
      type: 'session/message',
      data: cloneMessage(compacted),
    });
  }
}
