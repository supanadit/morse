import {
  appendAssistantStepSegment,
  appendAssistantTextSegment,
  deriveSessionId,
  type EngineSessionHistory,
  formatToolTitle,
} from '@morse/core';
import type {
  SessionBackgroundTask,
  SessionMessage,
  TraceStepStatus,
} from '@morse/protocol';
import type { DatabaseSync } from 'node:sqlite';
import { asFiniteNumber as asNumber, asString } from '../shared/json.js';
import {
  extractBlockText as extractText,
  formatToolInput,
  summarizeText as summarize,
  summarizeToolInput as summarizeInput,
} from '../shared/transcript.js';
import { getOpenCodeDb, getOpenCodeTableColumns } from './db.js';
import { resolveOpenCodeModelLimits } from './models.js';

export function readOpenCodeBackgroundTasks(
  sessionId: string,
  env: NodeJS.ProcessEnv = process.env,
): SessionBackgroundTask[] | undefined {
  const db = getOpenCodeDb(env);
  if (!db) {
    return undefined;
  }
  try {
    return readOpenCodeSubagentsFromDb(db, sessionId);
  } catch {
    return undefined;
  }
}

export function readOpenCodeSubagentsFromDb(
  db: DatabaseSync,
  sessionId: string,
): SessionBackgroundTask[] {
  const v2Cols = getOpenCodeTableColumns(db, 'session_v2');
  const col = (name: string): string =>
    v2Cols.has(name) ? name : `NULL AS ${name}`;
  const orderBy = v2Cols.has('time_updated')
    ? 'COALESCE(time_updated, time_busy, 0) DESC'
    : 'COALESCE(time_busy, 0) DESC';
  const runningExpr = `((COALESCE(time_busy, 0) > 0 AND COALESCE(time_busy, 0) > COALESCE(time_idle, 0)) OR (COALESCE(time_compacting, 0) > 0 AND COALESCE(time_compacting, 0) > COALESCE(time_idle, 0)))`;
  const subRows = db
    .prepare(
      `SELECT id,
              ${col('title')},
              ${col('time_busy')},
              ${col('time_idle')},
              ${col('time_compacting')},
              ${col('time_created')},
              ${col('time_updated')}
       FROM session_v2
       WHERE parent_id = ?
       ORDER BY CASE WHEN ${runningExpr} THEN 0 ELSE 1 END ASC, ${orderBy}
       LIMIT 30`,
    )
    .all(sessionId) as Array<{
    id: string;
    title: string | null;
    time_busy: number | null;
    time_idle: number | null;
    time_compacting: number | null;
    time_created: number | null;
    time_updated: number | null;
  }>;

  const toIso = (ms: number | null): string | undefined =>
    ms && ms > 0
      ? new Date(ms < 1e12 ? ms * 1000 : ms).toISOString()
      : undefined;

  return subRows.map((child) => {
    const cBusy = child.time_busy ?? 0;
    const cIdle = child.time_idle ?? 0;
    const cCompacting = child.time_compacting ?? 0;
    const isRunning =
      (cBusy > 0 && cBusy > cIdle) || (cCompacting > 0 && cCompacting > cIdle);
    const startedAt = toIso(child.time_created ?? child.time_busy);
    const completedAt = !isRunning
      ? toIso(child.time_idle ?? child.time_updated)
      : undefined;
    return {
      id: `opencode-sub-${child.id}`,
      kind: 'subagent',
      title: child.title?.trim() || 'OpenCode Subagent',
      status: isRunning ? 'running' : 'completed',
      ...(startedAt ? { startedAt } : {}),
      ...(completedAt ? { completedAt } : {}),
      childSessionId: deriveSessionId({
        engine: 'opencode',
        sessionId: child.id,
      }),
      engineTaskId: child.id,
      ...(isRunning
        ? {
            currentActivity:
              cCompacting > cIdle ? 'Compacting context…' : 'Working…',
          }
        : {}),
    };
  });
}

export function readOpenCodeSessionHistory(
  sessionId: string,
  env: NodeJS.ProcessEnv = process.env,
): EngineSessionHistory | undefined {
  const db = getOpenCodeDb(env);
  if (!db) {
    return undefined;
  }
  return readOpenCodeSessionHistoryFromDb(db, sessionId);
}

export function readOpenCodeSessionHistoryFromDb(
  db: DatabaseSync,
  sessionId: string,
): EngineSessionHistory | undefined {
  const rows = db
    .prepare(
      `SELECT id, type, time_created, data
       FROM session_message
       WHERE session_id = ? AND type IN ('user', 'assistant', 'model-switched', 'compaction')
       ORDER BY seq ASC`,
    )
    .all(sessionId) as Array<{
    id: string;
    type: string;
    time_created: number;
    data: string;
  }>;

  if (rows.length === 0) {
    try {
      const exists = db
        .prepare(
          `SELECT time_busy, time_idle, time_compacting
           FROM session_v2
           WHERE id = ?`,
        )
        .get(sessionId) as
        | {
            time_busy: number | null;
            time_idle: number | null;
            time_compacting: number | null;
          }
        | undefined;
      if (exists) {
        const busy = exists.time_busy ?? 0;
        const idle = exists.time_idle ?? 0;
        const compacting = exists.time_compacting ?? 0;
        const isRunning =
          (busy > 0 && busy > idle) || (compacting > 0 && compacting > idle);
        return {
          messages: [],
          ...(isRunning ? { streaming: true } : {}),
        };
      }
    } catch {
      // Older/in-memory DBs may not have session_v2
    }
    return undefined;
  }

  const partRows = db
    .prepare(
      `SELECT message_id, type, call_id, data
       FROM session_part
       WHERE session_id = ?
       ORDER BY time_created ASC, ordinal ASC`,
    )
    .all(sessionId) as Array<{
    message_id: string;
    type: string;
    call_id: string | null;
    data: string;
  }>;

  const partsByMsg = new Map<string, typeof partRows>();
  for (const part of partRows) {
    const bucket = partsByMsg.get(part.message_id);
    if (bucket) bucket.push(part);
    else partsByMsg.set(part.message_id, [part]);
  }

  const messages: SessionMessage[] = [];
  let currentAssistant: SessionMessage | undefined;
  let currentModelId: string | undefined;
  let currentModeId: string | undefined;
  let currentThinkingLevel: string | undefined;
  let totalInput = 0;
  let totalOutput = 0;
  let totalReasoning = 0;
  let totalCacheRead = 0;
  let totalCacheWrite = 0;
  let totalCost = 0;
  let lastContextTokens: number | undefined;
  let hasUsage = false;
  let speedTokens = 0;
  let speedSeconds = 0;
  const speedRates: number[] = [];

  for (const row of rows) {
    let data: Record<string, unknown>;
    try {
      data = JSON.parse(row.data) as Record<string, unknown>;
    } catch {
      continue;
    }

    const createdAt = new Date(row.time_created || Date.now()).toISOString();

    if (row.type === 'model-switched') {
      const model = data['model'] as Record<string, unknown> | undefined;
      if (model) {
        const provider = asString(model['providerID']);
        const id = asString(model['id']);
        if (id) currentModelId = provider ? `${provider}/${id}` : id;
      }
      continue;
    }

    if (row.type === 'compaction') {
      const summary = asString(data['summary']);
      if (data['status'] === 'completed' && summary && summary.length > 0) {
        const tokens = data['tokens'] as Record<string, unknown> | undefined;
        const tokensBefore = asNumber(tokens?.['input']);
        currentAssistant = undefined;
        messages.push({
          id: row.id,
          role: 'compaction',
          text: summary,
          ...(tokensBefore !== undefined ? { tokensBefore } : {}),
          createdAt,
        });
      }
      continue;
    }

    if (row.type === 'user') {
      const text = asString(data['text']) ?? extractText(data['content']);
      if (text) {
        currentAssistant = undefined;
        messages.push({ id: row.id, role: 'user', text, createdAt });
      }
      continue;
    }

    if (row.type === 'assistant') {
      const tokens = data['tokens'] as Record<string, unknown> | undefined;
      if (tokens && typeof tokens === 'object') {
        const inp = asNumber(tokens['input']);
        const out = asNumber(tokens['output']);
        const reas = asNumber(tokens['reasoning']);
        const cache = tokens['cache'] as Record<string, unknown> | undefined;
        const cr = asNumber(cache?.['read']);
        const cw = asNumber(cache?.['write']);
        if (inp !== undefined) {
          totalInput += inp;
          hasUsage = true;
        }
        if (out !== undefined) {
          totalOutput += out;
          hasUsage = true;
        }
        if (reas !== undefined) {
          totalReasoning += reas;
          hasUsage = true;
        }
        if (cr !== undefined) {
          totalCacheRead += cr;
          hasUsage = true;
        }
        if (cw !== undefined) {
          totalCacheWrite += cw;
          hasUsage = true;
        }
        const ctx = (inp ?? 0) + (cr ?? 0) + (cw ?? 0);
        if (ctx > 0) {
          lastContextTokens = ctx;
          hasUsage = true;
        }
      }
      const rowCost = asNumber(data['cost']);
      if (rowCost !== undefined) {
        totalCost += rowCost;
        hasUsage = true;
      }

      const time = data['time'] as Record<string, unknown> | undefined;
      const outTokens = asNumber(tokens?.['output']) ?? 0;
      const tCreated = asNumber(time?.['created']);
      const tCompleted = asNumber(time?.['completed']);
      if (
        outTokens >= 25 &&
        tCreated !== undefined &&
        tCompleted !== undefined &&
        tCompleted > tCreated
      ) {
        const secs = (tCompleted - tCreated) / 1000;
        speedTokens += outTokens;
        speedSeconds += secs;
        speedRates.push(outTokens / secs);
      }

      const agent = asString(data['agent']);
      if (agent) currentModeId = agent;
      const model = data['model'] as Record<string, unknown> | undefined;
      if (model) {
        const provider = asString(model['providerID']);
        const id = asString(model['id']);
        const variant = asString(model['variant']);
        if (id) currentModelId = provider ? `${provider}/${id}` : id;
        if (variant) currentThinkingLevel = variant;
      }

      if (!currentAssistant) {
        currentAssistant = {
          id: row.id,
          role: 'assistant',
          text: '',
          ...(currentModelId ? { model: currentModelId } : {}),
          ...(currentThinkingLevel
            ? { thinkingLevel: currentThinkingLevel }
            : {}),
          createdAt,
        };
        messages.push(currentAssistant);
      } else {
        if (currentModelId && !currentAssistant.model) {
          currentAssistant.model = currentModelId;
        }
        if (currentThinkingLevel && !currentAssistant.thinkingLevel) {
          currentAssistant.thinkingLevel = currentThinkingLevel;
        }
      }

      const content = data['content'];
      if (Array.isArray(content)) {
        for (const block of content) {
          if (!block || typeof block !== 'object') continue;
          const b = block as Record<string, unknown>;
          const bType = b['type'];
          if (bType === 'text' && typeof b['text'] === 'string') {
            appendAssistantTextSegment(currentAssistant, b['text'], {
              separateParagraphs: true,
            });
          } else if (bType === 'reasoning' || bType === 'thinking') {
            const thought = asString(b['text']) ?? asString(b['thinking']);
            if (thought) {
              const timing = extractToolTiming(b, undefined);
              currentAssistant.thinking =
                (currentAssistant.thinking
                  ? `${currentAssistant.thinking}\n`
                  : '') + thought;
              appendAssistantStepSegment(currentAssistant, {
                id: `${row.id}-thought-${currentAssistant.steps?.length ?? 0}`,
                kind: 'thought',
                title: 'Thinking',
                preview: summarize(thought),
                content: thought,
                ...(timing.startedAt !== undefined
                  ? { startedAt: timing.startedAt }
                  : {}),
                ...(timing.durationMs !== undefined
                  ? { durationMs: timing.durationMs }
                  : {}),
                status: 'completed',
              });
            }
          } else if (bType === 'tool' || bType === 'tool-call') {
            const toolName =
              asString(b['tool']) ?? asString(b['name']) ?? 'Tool';
            const state = b['state'] as Record<string, unknown> | undefined;
            const status = mapStatus(asString(state?.['status'] ?? b['status']));
            const rawInput = state?.['input'] ?? b['input'];
            const preview = summarizeInput(rawInput);
            const input = formatToolInput(rawInput);
            const output = extractToolOutput(state);
            const timing = extractToolTiming(b, state);
            appendAssistantStepSegment(currentAssistant, {
              id:
                asString(b['callID']) ??
                asString(b['id']) ??
                `${row.id}-tool-${currentAssistant.steps?.length ?? 0}`,
              kind: 'tool',
              title: formatToolTitle(toolName),
              ...(preview ? { preview } : {}),
              ...(input ? { input } : {}),
              ...(output ? { output } : {}),
              ...(timing.startedAt !== undefined
                ? { startedAt: timing.startedAt }
                : {}),
              ...(timing.durationMs !== undefined
                ? { durationMs: timing.durationMs }
                : {}),
              status,
            });
          }
        }
      }

      let lastStepContextTokens: number | undefined;
      for (const part of partsByMsg.get(row.id) ?? []) {
        let pData: Record<string, unknown>;
        try {
          pData = JSON.parse(part.data) as Record<string, unknown>;
        } catch {
          continue;
        }
        if (part.type === 'text' && typeof pData['text'] === 'string') {
          appendAssistantTextSegment(currentAssistant, pData['text'], {
            separateParagraphs: true,
          });
        } else if (
          (part.type === 'reasoning' || part.type === 'thinking') &&
          typeof pData['text'] === 'string'
        ) {
          const timing = extractToolTiming(pData, undefined);
          appendAssistantStepSegment(currentAssistant, {
            id: `${row.id}-part-thought-${currentAssistant.steps?.length ?? 0}`,
            kind: 'thought',
            title: 'Thinking',
            preview: summarize(pData['text']),
            content: pData['text'],
            ...(timing.startedAt !== undefined
              ? { startedAt: timing.startedAt }
              : {}),
            ...(timing.durationMs !== undefined
              ? { durationMs: timing.durationMs }
              : {}),
            status: 'completed',
          });
        } else if (part.type === 'tool') {
          const toolName = asString(pData['tool']) ?? 'Tool';
          const state = pData['state'] as Record<string, unknown> | undefined;
          const status = mapStatus(asString(state?.['status']));
          const rawInput = state?.['input'];
          const preview = summarizeInput(rawInput);
          const input = formatToolInput(rawInput);
          const output = extractToolOutput(state);
          const timing = extractToolTiming(pData, state);
          appendAssistantStepSegment(currentAssistant, {
            id:
              part.call_id ??
              `${row.id}-part-tool-${currentAssistant.steps?.length ?? 0}`,
            kind: 'tool',
            title: formatToolTitle(toolName),
            ...(preview ? { preview } : {}),
            ...(input ? { input } : {}),
            ...(output ? { output } : {}),
            ...(timing.startedAt !== undefined
              ? { startedAt: timing.startedAt }
              : {}),
            ...(timing.durationMs !== undefined
              ? { durationMs: timing.durationMs }
              : {}),
            status,
          });
        } else if (part.type === 'step-finish') {
          const stepTokens = pData['tokens'] as
            | Record<string, unknown>
            | undefined;
          if (stepTokens && typeof stepTokens === 'object') {
            const sInp = asNumber(stepTokens['input']) ?? 0;
            const sCache = stepTokens['cache'] as
              | Record<string, unknown>
              | undefined;
            const sCr = asNumber(sCache?.['read']) ?? 0;
            const sCw = asNumber(sCache?.['write']) ?? 0;
            const sCtx = sInp + sCr + sCw;
            if (sCtx > 0) {
              lastStepContextTokens = sCtx;
            }
          }
        }
      }
      if (lastStepContextTokens !== undefined) {
        lastContextTokens = lastStepContextTokens;
        hasUsage = true;
      }
    }
  }

  const limits = resolveOpenCodeModelLimits(currentModelId);
  const speed =
    speedRates.length > 0 && speedSeconds > 0
      ? {
          avgTokensPerSecond: speedTokens / speedSeconds,
          peakTokensPerSecond: Math.max(...speedRates),
          slowestTokensPerSecond: Math.min(...speedRates),
          lastTokensPerSecond: speedRates[speedRates.length - 1],
        }
      : undefined;

  let streaming = false;
  let activeSubagents = 0;
  const backgroundTasks: SessionBackgroundTask[] = [];
  try {
    const statusRow = db
      .prepare(
        `SELECT time_busy, time_idle, time_compacting
         FROM session_v2
         WHERE id = ?`,
      )
      .get(sessionId) as
      | {
          time_busy: number | null;
          time_idle: number | null;
          time_compacting: number | null;
        }
      | undefined;
    if (statusRow) {
      const busy = statusRow.time_busy ?? 0;
      const idle = statusRow.time_idle ?? 0;
      const compacting = statusRow.time_compacting ?? 0;
      if ((busy > 0 && busy > idle) || (compacting > 0 && compacting > idle)) {
        streaming = true;
      }
    }
    backgroundTasks.push(...readOpenCodeSubagentsFromDb(db, sessionId));
    activeSubagents = backgroundTasks.filter(
      (task) => task.status === 'running',
    ).length;
  } catch {
    // Older/in-memory DBs may not have session_v2
  }
  if (!streaming) {
    const lastMsg = messages[messages.length - 1];
    if (
      lastMsg?.role === 'assistant' &&
      lastMsg.steps?.some((s) => s.status === 'running')
    ) {
      streaming = true;
    }
  }

  return {
    messages,
    currentModelId,
    currentModeId,
    currentThinkingLevel,
    ...(streaming ? { streaming: true } : {}),
    ...(activeSubagents > 0
      ? { backgroundActive: true, activeSubagents }
      : {}),
    ...(backgroundTasks.length > 0 ? { backgroundTasks } : {}),
    ...(hasUsage || limits || speed
      ? {
          usage: {
            contextTokens: lastContextTokens,
            contextWindow: limits?.contextWindow,
            outputLimit: limits?.outputLimit,
            inputTokens: totalInput || undefined,
            outputTokens: totalOutput || undefined,
            reasoningTokens: totalReasoning || undefined,
            cacheReadTokens: totalCacheRead || undefined,
            cacheWriteTokens: totalCacheWrite || undefined,
            cost: totalCost || undefined,
            ...(speed ? { speed } : {}),
          },
        }
      : {}),
  };
}

function extractToolOutput(
  state: Record<string, unknown> | undefined,
): string | undefined {
  if (!state) return undefined;
  let output = asString(state['output']);
  if (!output && state['content'] !== undefined) {
    const extracted = extractText(state['content']);
    if (extracted) {
      output = extracted;
    }
  }
  if (!output) {
    const err = state['error'];
    if (typeof err === 'string' && err.trim()) {
      output = err.trim();
    } else if (err && typeof err === 'object') {
      try {
        const json = JSON.stringify(err, null, 2);
        if (json && json !== '{}') {
          output = json;
        }
      } catch {
        // ignore
      }
    }
  }
  const metadata = state['metadata'] as Record<string, unknown> | undefined;
  const exit = metadata ? asNumber(metadata['exit']) : undefined;
  if (exit !== undefined && exit !== 0) {
    if (!output) {
      return `Command exited with code ${exit}`;
    }
    if (!output.includes('exited with code')) {
      return `${output}\n\nCommand exited with code ${exit}`;
    }
  }
  return output;
}

function extractToolTiming(
  block: Record<string, unknown>,
  state: Record<string, unknown> | undefined,
): { startedAt?: number; durationMs?: number } {
  const time = (block['time'] ?? state?.['time']) as
    | Record<string, unknown>
    | undefined;
  if (!time || typeof time !== 'object') {
    return {};
  }
  const startedAt =
    asNumber(time['ran']) ?? asNumber(time['created']) ?? asNumber(time['start']);
  const completedAt = asNumber(time['completed']) ?? asNumber(time['end']);
  const durationMs =
    startedAt !== undefined &&
    completedAt !== undefined &&
    completedAt >= startedAt
      ? completedAt - startedAt
      : undefined;
  return {
    ...(startedAt !== undefined ? { startedAt } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
  };
}

function mapStatus(raw: string | undefined): TraceStepStatus {
  if (!raw) return 'completed';
  const lower = raw.toLowerCase();
  if (lower === 'error' || lower === 'failed' || lower === 'cancelled') {
    return 'failed';
  }
  if (lower === 'running' || lower === 'pending' || lower === 'in_progress') {
    return 'running';
  }
  return 'completed';
}
