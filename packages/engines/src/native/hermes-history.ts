import { existsSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, extname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  appendAssistantStepSegment,
  appendAssistantTextSegment,
  deriveSessionId,
  type EngineSessionHistory,
} from '@morse/core';
import type {
  PromptAttachment,
  SessionBackgroundTask,
  SessionMessage,
  SessionTraceStep,
  SessionUsage,
} from '@morse/protocol';
import { resolveHermesTranscriptTarget } from './hermes-compaction.js';
import { resolveHermesHome } from './hermes-home.js';
import {
  asArray,
  asFiniteNumber,
  asObject,
  asString,
} from './shared/json.js';
import {
  extractBlockText,
  formatToolInput,
  formatToolTitle,
  summarizeText,
  summarizeToolInput,
} from './shared/transcript.js';

const HERMES_WAKE_DISPLAY_KINDS = new Set([
  'process_complete',
  'async_delegation_complete',
  'internal_notification',
]);

const HERMES_STEER_PREFIX_RE =
  /^\[(?:User steering(?: message)?|Steer)[^\]]*\]\s*/i;

const MAX_INLINE_IMAGE_BYTES = 10 * 1024 * 1024;
const HERMES_IMAGE_REF_LINE_RE = /^@image:(.+)$/;
const HERMES_SCREENSHOT_LINE_RE = /^\[screenshot\]$/;
const HERMES_IMAGE_MIME_BY_EXT: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
  '.svg': 'image/svg+xml',
  '.avif': 'image/avif',
};

interface RawHermesMessageRow {
  id: number;
  role: string | null;
  content: string | null;
  tool_call_id: string | null;
  tool_calls: string | null;
  tool_name: string | null;
  reasoning_content: string | null;
  reasoning: string | null;
  timestamp: number | string | null;
  display_kind: string | null;
  display_metadata: string | null;
  _compressed_summary: number | null;
}

/**
 * Reads a Hermes session transcript and async liveness snapshot from
 * `~/.hermes/state.db` without booting `hermes acp`.
 */
export function readHermesSessionHistory(
  sessionId: string,
  env: NodeJS.ProcessEnv = process.env,
): EngineSessionHistory | undefined {
  const dbPath = join(resolveHermesHome(env), 'state.db');
  if (!existsSync(dbPath)) {
    return undefined;
  }
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      db.exec('PRAGMA busy_timeout = 250');
    } catch {
      // Ignore pragma errors on read-only handles.
    }
    return readHermesSessionHistoryFromDb(db, sessionId, resolveHermesHome(env));
  } catch {
    return undefined;
  } finally {
    try {
      db?.close();
    } catch {
      // Ignore close failures for ephemeral read-only handles.
    }
  }
}

export function readHermesSessionHistoryFromDb(
  db: DatabaseSync,
  sessionId: string,
  hermesHome?: string,
): EngineSessionHistory | undefined {
  const trimmed = sessionId.trim();
  if (!trimmed) {
    return undefined;
  }

  const tables = readTableNames(db);
  if (!tables.has('messages')) {
    return undefined;
  }

  const target = tables.has('sessions')
    ? resolveHermesTranscriptTarget(db, trimmed)
    : trimmed;

  const msgColumns = readColumnNames(db, 'messages');
  if (!msgColumns.has('session_id') || !msgColumns.has('role')) {
    return undefined;
  }

  const selectCol = (name: string): string =>
    msgColumns.has(name) ? name : `NULL AS ${name}`;

  const whereActive = msgColumns.has('active')
    ? ' AND COALESCE(active, 1) = 1'
    : '';
  const orderCol = msgColumns.has('id') ? 'id ASC' : 'rowid ASC';

  const rows = db
    .prepare(
      `SELECT ${msgColumns.has('id') ? 'id' : 'rowid AS id'},
              role,
              ${selectCol('content')},
              ${selectCol('tool_call_id')},
              ${selectCol('tool_calls')},
              ${selectCol('tool_name')},
              ${selectCol('reasoning_content')},
              ${selectCol('reasoning')},
              ${selectCol('timestamp')},
              ${selectCol('display_kind')},
              ${selectCol('display_metadata')},
              ${selectCol('_compressed_summary')}
       FROM messages
       WHERE session_id = ?${whereActive}
       ORDER BY ${orderCol}`,
    )
    .all(target) as unknown as RawHermesMessageRow[];

  const sessionMeta = tables.has('sessions')
    ? readHermesSessionMeta(db, target, trimmed)
    : {};
  const liveness = readHermesLiveness(db, tables, trimmed, target);

  if (rows.length === 0) {
    if (
      !liveness.streaming &&
      !liveness.backgroundActive &&
      liveness.tasks.length === 0
    ) {
      return undefined;
    }
    return {
      messages: [],
      ...(sessionMeta.currentModelId
        ? { currentModelId: sessionMeta.currentModelId }
        : {}),
      ...(sessionMeta.usage ? { usage: sessionMeta.usage } : {}),
      ...(liveness.streaming ? { streaming: true } : {}),
      ...(liveness.backgroundActive ? { backgroundActive: true } : {}),
      ...(liveness.activeSubagents !== undefined
        ? { activeSubagents: liveness.activeSubagents }
        : {}),
      ...(liveness.tasks.length > 0
        ? { backgroundTasks: liveness.tasks }
        : {}),
    };
  }

  const messages: SessionMessage[] = [];
  let currentAssistant: SessionMessage | undefined;
  const toolStepById = new Map<string, SessionTraceStep>();
  const bgTasksById = new Map<string, SessionBackgroundTask>();
  const bgTaskByProcId = new Map<string, SessionBackgroundTask>();
  const bgToolCandidateById = new Map<
    string,
    { title: string; detail?: string; startedAt: string; forcedBg: boolean }
  >();
  for (const task of liveness.tasks) {
    bgTasksById.set(task.id, { ...task });
  }
  let thoughtCount = 0;

  const ensureAssistant = (createdAt: string, id: string): SessionMessage => {
    if (currentAssistant) {
      return currentAssistant;
    }
    const created: SessionMessage = {
      id,
      role: 'assistant',
      text: '',
      ...(sessionMeta.currentModelId
        ? { model: sessionMeta.currentModelId }
        : {}),
      createdAt,
    };
    currentAssistant = created;
    messages.push(created);
    return created;
  };

  for (const row of rows) {
    const role = (row.role ?? '').trim().toLowerCase();
    const displayKind = (row.display_kind ?? '').trim().toLowerCase();
    const createdAt = toHermesIsoTimestamp(row.timestamp);
    const msgId = `hermes-msg-${row.id}`;
    const metadata = parseJsonObject(row.display_metadata);

    if (displayKind === 'hidden') {
      continue;
    }

    if (row._compressed_summary === 1) {
      const summaryText = extractHermesText(row.content);
      if (summaryText) {
        currentAssistant = undefined;
        messages.push({
          id: msgId,
          role: 'assistant',
          text: summaryText,
          createdAt,
        });
      }
      continue;
    }

    if (displayKind === 'failed_turn') {
      const notice =
        extractDisplayText(metadata) ??
        extractHermesText(row.content) ??
        'Turn failed';
      currentAssistant = undefined;
      messages.push({
        id: msgId,
        role: 'system',
        systemKind: 'error',
        text: notice,
        createdAt,
      });
      continue;
    }

    if (HERMES_WAKE_DISPLAY_KINDS.has(displayKind)) {
      const notice =
        extractDisplayText(metadata) ??
        summarizeWakeContent(extractHermesText(row.content));
      if (
        displayKind === 'process_complete' ||
        displayKind === 'async_delegation_complete'
      ) {
        const expectedKind: SessionBackgroundTask['kind'] =
          displayKind === 'async_delegation_complete' ? 'subagent' : 'process';
        const match = [...bgTasksById.values()].find(
          (t) => t.kind === expectedKind && t.status === 'running',
        );
        if (match) {
          const exitCode = asFiniteNumber(metadata?.['exit_code']);
          match.status =
            exitCode !== undefined && exitCode !== 0 ? 'failed' : 'completed';
          match.completedAt = createdAt;
          if (exitCode !== undefined) {
            match.exitCode = exitCode;
          }
          match.currentActivity = undefined;
        }
      }
      if (notice) {
        currentAssistant = undefined;
        messages.push({
          id: msgId,
          role: 'system',
          systemKind: 'wake',
          text: notice,
          createdAt,
        });
      }
      continue;
    }

    if (role === 'user') {
      const rawText = extractHermesText(row.content);
      if (displayKind === 'steer') {
        const steered = unwrapHermesSteerText(rawText, metadata);
        const parsed = parseHermesUserContent(steered, msgId);
        if (parsed.text || parsed.attachments.length > 0) {
          currentAssistant = undefined;
          messages.push({
            id: msgId,
            role: 'user',
            text: parsed.text,
            ...(parsed.attachments.length > 0
              ? { attachments: parsed.attachments }
              : {}),
            createdAt,
          });
        }
        continue;
      }

      if (rawText && rawText.trimStart().startsWith('[System:')) {
        const notice =
          extractDisplayText(metadata) ?? summarizeWakeContent(rawText);
        if (notice) {
          currentAssistant = undefined;
          messages.push({
            id: msgId,
            role: 'system',
            systemKind: 'wake',
            text: notice,
            createdAt,
          });
        }
        continue;
      }

      if (rawText) {
        const parsed = parseHermesUserContent(rawText, msgId);
        if (parsed.text || parsed.attachments.length > 0) {
          currentAssistant = undefined;
          messages.push({
            id: msgId,
            role: 'user',
            text: parsed.text,
            ...(parsed.attachments.length > 0
              ? { attachments: parsed.attachments }
              : {}),
            createdAt,
          });
        }
      }
      continue;
    }

    if (role === 'assistant') {
      const thought =
        asString(row.reasoning_content)?.trim() ||
        asString(row.reasoning)?.trim() ||
        '';
      const parsedCalls = parseHermesToolCalls(row.tool_calls);
      const text = extractHermesText(row.content);

      if (!thought && parsedCalls.length === 0 && !text) {
        continue;
      }

      const assistant = ensureAssistant(createdAt, msgId);

      if (thought) {
        assistant.thinking = assistant.thinking
          ? `${assistant.thinking}\n\n${thought}`
          : thought;
        thoughtCount += 1;
        appendAssistantStepSegment(assistant, {
          id: `${assistant.id}-thought-${thoughtCount}`,
          kind: 'thought',
          title: 'Thinking',
          content: thought,
          preview: summarizeText(thought),
          status: 'completed',
        });
      }

      for (let i = 0; i < parsedCalls.length; i += 1) {
        const call = parsedCalls[i]!;
        const toolId =
          call.id ?? `${assistant.id}-tool-${assistant.steps?.length ?? 0}`;
        const input = formatToolInput(call.args);
        const preview = summarizeToolInput(call.args);
        const step: SessionTraceStep = {
          id: toolId,
          kind: 'tool',
          title: formatToolTitle(call.name),
          ...(preview ? { preview } : {}),
          ...(input ? { input } : {}),
          status: 'running',
        };
        toolStepById.set(toolId, step);
        appendAssistantStepSegment(assistant, step);

        const lowerName = call.name.toLowerCase();
        const argsObj = asObject(call.args);
        const isExplicitBg =
          argsObj?.['background'] === true ||
          argsObj?.['run_in_background'] === true ||
          argsObj?.['async'] === true;
        if (
          isExplicitBg ||
          lowerName.includes('terminal') ||
          lowerName.includes('process') ||
          lowerName === 'bash' ||
          lowerName === 'exec'
        ) {
          const cmd =
            asString(argsObj?.['command'])?.trim() ??
            asString(argsObj?.['cmd'])?.trim();
          const title =
            asString(argsObj?.['description'])?.trim() ??
            (cmd ? summarizeText(cmd) : undefined) ??
            formatToolTitle(call.name);
          bgToolCandidateById.set(toolId, {
            title,
            ...(cmd ? { detail: cmd } : {}),
            startedAt: createdAt,
            forcedBg: isExplicitBg,
          });
          if (isExplicitBg) {
            bgTasksById.set(`hermes-proc-${toolId}`, {
              id: `hermes-proc-${toolId}`,
              kind: 'process',
              title,
              ...(cmd ? { detail: cmd } : {}),
              status: 'running',
              startedAt: createdAt,
              engineTaskId: toolId,
              currentActivity: 'Running in background…',
            });
          }
        }
      }

      if (text) {
        appendAssistantTextSegment(assistant, text, {
          separateParagraphs: true,
        });
      }
      continue;
    }

    if (role === 'tool') {
      const callId = asString(row.tool_call_id)?.trim();
      const toolName = (row.tool_name ?? '').trim().toLowerCase();
      const output = extractHermesText(row.content);
      const parsedOut = parseJsonObject(output);

      if (stepOrExists(toolStepById, callId)) {
        const step = toolStepById.get(callId!)!;
        if (output) {
          step.output = output;
        }
        const failed = isHermesToolError(output, metadata);
        step.status = failed ? 'failed' : 'completed';

        const candidate = bgToolCandidateById.get(callId!);
        if (candidate) {
          const procSessionId = asString(parsedOut?.['session_id'])?.trim();
          const isBgStart =
            candidate.forcedBg ||
            (!failed &&
              Boolean(
                output &&
                  /running in background|started background|background process|still running/i.test(
                    output,
                  ),
              ));
          if (isBgStart) {
            const taskKey = `hermes-proc-${callId!}`;
            const pid = asFiniteNumber(parsedOut?.['pid']);
            const validPid =
              pid !== undefined && Number.isInteger(pid) && pid > 0
                ? pid
                : undefined;
            let task = bgTasksById.get(taskKey);
            if (!task) {
              task = {
                id: taskKey,
                kind: 'process',
                title: candidate.title,
                ...(candidate.detail ? { detail: candidate.detail } : {}),
                status: 'running',
                startedAt: candidate.startedAt,
                engineTaskId: procSessionId ?? callId!,
                ...(validPid !== undefined ? { pid: validPid } : {}),
                currentActivity: 'Running in background…',
              };
              bgTasksById.set(taskKey, task);
            } else {
              if (procSessionId) {
                task.engineTaskId = procSessionId;
              }
              if (validPid !== undefined) {
                task.pid = validPid;
              }
            }
            if (procSessionId) {
              bgTaskByProcId.set(procSessionId, task);
            }
          }
        }
      }

      if (parsedOut && (toolName === 'process_manage' || parsedOut['processes'])) {
        reconcileHermesProcessManageOutput(
          bgTasksById,
          bgTaskByProcId,
          parsedOut,
          createdAt,
        );
      }

      if (
        parsedOut &&
        toolName === 'delegate_task' &&
        asString(parsedOut['action']) === 'list' &&
        asFiniteNumber(parsedOut['count']) === 0
      ) {
        for (const task of bgTasksById.values()) {
          if (task.kind === 'subagent' && task.status === 'running') {
            task.status = 'completed';
            task.completedAt = createdAt;
            task.currentActivity = undefined;
          }
        }
      }
      continue;
    }
  }

  const hasUnmatchedRunningTool = messages.some(
    (m) =>
      m.role === 'assistant' &&
      m.steps?.some((s) => s.kind === 'tool' && s.status === 'running'),
  );
  const streaming = liveness.streaming;

  if (!streaming && hasUnmatchedRunningTool) {
    for (const msg of messages) {
      if (msg.steps) {
        for (const step of msg.steps) {
          if (step.status === 'running') {
            step.status = 'completed';
          }
        }
      }
    }
  }

  if (hermesHome) {
    reconcileHermesProcessResults(bgTaskByProcId, hermesHome);
  }

  const backgroundTasks = [...bgTasksById.values()];
  const runningBackgroundCount = backgroundTasks.filter(
    (t) => t.status === 'running',
  ).length;
  const backgroundActive = runningBackgroundCount > 0;

  if (messages.length === 0 && !streaming && !backgroundActive) {
    return undefined;
  }

  return {
    messages,
    ...(sessionMeta.currentModelId
      ? { currentModelId: sessionMeta.currentModelId }
      : {}),
    ...(sessionMeta.usage ? { usage: sessionMeta.usage } : {}),
    ...(streaming ? { streaming: true } : {}),
    ...(backgroundActive
      ? { backgroundActive: true, activeSubagents: runningBackgroundCount }
      : {}),
    ...(backgroundTasks.length > 0 ? { backgroundTasks } : {}),
  };
}

function readHermesSessionMeta(
  db: DatabaseSync,
  targetId: string,
  rootId: string,
): { currentModelId?: string; usage?: Partial<SessionUsage> } {
  const cols = readColumnNames(db, 'sessions');
  if (!cols.has('id')) {
    return {};
  }
  const col = (name: string): string =>
    cols.has(name) ? name : `NULL AS ${name}`;
  const row = db
    .prepare(
      `SELECT ${col('model')},
              ${col('provider')},
              ${col('model_config')},
              ${col('input_tokens')},
              ${col('output_tokens')},
              ${col('cache_read_tokens')},
              ${col('cache_write_tokens')},
              ${col('reasoning_tokens')},
              ${col('last_prompt_tokens')},
              ${col('context_tokens')},
              ${col('estimated_cost_usd')},
              ${col('cost_usd')},
              ${col('cost')}
       FROM sessions
       WHERE id = ?
       LIMIT 1`,
    )
    .get(targetId) as Record<string, unknown> | undefined;

  const fallbackRow =
    !row && rootId !== targetId
      ? (db
          .prepare(
            `SELECT ${col('model')}, ${col('provider')}, ${col('model_config')}
             FROM sessions WHERE id = ? LIMIT 1`,
          )
          .get(rootId) as Record<string, unknown> | undefined)
      : undefined;

  const source = row ?? fallbackRow;
  if (!source) {
    return {};
  }

  const modelConfig = parseJsonObject(asString(source['model_config']));
  const rawModel =
    asString(source['model'])?.trim() ??
    asString(modelConfig?.['model'])?.trim();
  const rawProvider =
    asString(source['provider'])?.trim() ??
    asString(modelConfig?.['provider'])?.trim();
  const currentModelId = formatHermesModelId(rawProvider, rawModel);

  const usage: Partial<SessionUsage> = {};
  const inputTokens = asFiniteNumber(source['input_tokens']);
  const outputTokens = asFiniteNumber(source['output_tokens']);
  const cacheReadTokens = asFiniteNumber(source['cache_read_tokens']);
  const cacheWriteTokens = asFiniteNumber(source['cache_write_tokens']);
  const reasoningTokens = asFiniteNumber(source['reasoning_tokens']);
  const contextTokens =
    asFiniteNumber(source['last_prompt_tokens']) ??
    asFiniteNumber(source['context_tokens']);
  const cost =
    asFiniteNumber(source['estimated_cost_usd']) ??
    asFiniteNumber(source['cost_usd']) ??
    asFiniteNumber(source['cost']);

  if (inputTokens !== undefined && inputTokens > 0) {
    usage.inputTokens = inputTokens;
  }
  if (outputTokens !== undefined && outputTokens > 0) {
    usage.outputTokens = outputTokens;
  }
  if (cacheReadTokens !== undefined && cacheReadTokens > 0) {
    usage.cacheReadTokens = cacheReadTokens;
  }
  if (cacheWriteTokens !== undefined && cacheWriteTokens > 0) {
    usage.cacheWriteTokens = cacheWriteTokens;
  }
  if (reasoningTokens !== undefined && reasoningTokens > 0) {
    usage.reasoningTokens = reasoningTokens;
  }
  if (contextTokens !== undefined && contextTokens > 0) {
    usage.contextTokens = contextTokens;
  }
  if (cost !== undefined && cost > 0) {
    usage.cost = cost;
  }

  return {
    ...(currentModelId ? { currentModelId } : {}),
    ...(Object.keys(usage).length > 0 ? { usage } : {}),
  };
}

function readHermesLiveness(
  db: DatabaseSync,
  tables: ReadonlySet<string>,
  rootId: string,
  targetId: string,
): {
  streaming: boolean;
  backgroundActive: boolean;
  activeSubagents?: number;
  tasks: SessionBackgroundTask[];
} {
  const sessionIds = rootId === targetId ? [rootId] : [rootId, targetId];
  const placeholders = sessionIds.map(() => '?').join(', ');
  let streaming = false;
  const tasks: SessionBackgroundTask[] = [];
  const seenChildIds = new Set<string>();

  if (tables.has('session_admissions')) {
    try {
      const cols = readColumnNames(db, 'session_admissions');
      if (cols.has('session_id') && cols.has('status')) {
        const row = db
          .prepare(
            `SELECT COUNT(*) AS cnt
             FROM session_admissions
             WHERE session_id IN (${placeholders})
               AND LOWER(status) IN ('started', 'unknown', 'running')`,
          )
          .get(...sessionIds) as { cnt?: number } | undefined;
        if ((row?.cnt ?? 0) > 0) {
          streaming = true;
        }
      }
    } catch {
      // Ignore schema mismatch in older Hermes databases.
    }
  }

  if (tables.has('worker_executions')) {
    try {
      const cols = readColumnNames(db, 'worker_executions');
      const idCol = cols.has('parent_session_id')
        ? 'parent_session_id'
        : cols.has('session_id')
          ? 'session_id'
          : undefined;
      if (idCol && cols.has('status')) {
        const col = (name: string): string =>
          cols.has(name) ? name : `NULL AS ${name}`;
        const whereSession =
          cols.has('parent_session_id') && cols.has('session_id')
            ? `(parent_session_id IN (${placeholders}) OR session_id IN (${placeholders}))`
            : `${idCol} IN (${placeholders})`;
        const params =
          cols.has('parent_session_id') && cols.has('session_id')
            ? [...sessionIds, ...sessionIds]
            : sessionIds;
        const rows = db
          .prepare(
            `SELECT ${cols.has('id') ? 'id' : 'rowid AS id'},
                    status,
                    ${col('session_id')},
                    ${col('child_session_id')},
                    ${col('task')},
                    ${col('description')},
                    ${col('title')},
                    ${col('label')},
                    ${col('worker_name')},
                    ${col('started_at')},
                    ${col('created_at')},
                    ${col('ended_at')},
                    ${col('completed_at')}
             FROM worker_executions
             WHERE ${whereSession}
             ORDER BY ${cols.has('id') ? 'id DESC' : 'rowid DESC'}
             LIMIT 30`,
          )
          .all(...params) as Array<Record<string, unknown>>;

        for (const r of rows) {
          const rawStatus = (asString(r['status']) ?? '').toLowerCase();
          const status: SessionBackgroundTask['status'] =
            rawStatus === 'running' ||
            rawStatus === 'pending' ||
            rawStatus === 'queued' ||
            rawStatus === 'started' ||
            rawStatus === 'in_progress'
              ? 'running'
              : rawStatus === 'killed' || rawStatus === 'cancelled' || rawStatus === 'canceled'
                ? 'killed'
                : rawStatus === 'failed' || rawStatus === 'error' || rawStatus === 'timeout'
                  ? 'failed'
                  : 'completed';
          const rawChildId =
            asString(r['child_session_id'])?.trim() ??
            (asString(r['session_id'])?.trim() !== rootId &&
            asString(r['session_id'])?.trim() !== targetId
              ? asString(r['session_id'])?.trim()
              : undefined);
          if (rawChildId) {
            seenChildIds.add(rawChildId);
          }
          const title =
            asString(r['title'])?.trim() ??
            asString(r['label'])?.trim() ??
            asString(r['worker_name'])?.trim() ??
            (asString(r['task'])?.trim()
              ? summarizeText(asString(r['task'])!.trim())
              : undefined) ??
            'Background worker';
          const detail =
            asString(r['description'])?.trim() ?? asString(r['task'])?.trim();
          const startedRaw = r['started_at'] ?? r['created_at'];
          const endedRaw = r['ended_at'] ?? r['completed_at'];
          const startedAt =
            startedRaw !== null && startedRaw !== undefined
              ? toHermesIsoTimestamp(startedRaw as number | string)
              : undefined;
          const completedAt =
            endedRaw !== null && endedRaw !== undefined
              ? toHermesIsoTimestamp(endedRaw as number | string)
              : undefined;
          tasks.push({
            id: `hermes-worker-${String(r['id'])}`,
            kind: 'subagent',
            title,
            ...(detail && detail !== title ? { detail } : {}),
            status,
            ...(startedAt && startedAt !== new Date(0).toISOString()
              ? { startedAt }
              : {}),
            ...(completedAt && completedAt !== new Date(0).toISOString()
              ? { completedAt }
              : {}),
            ...(rawChildId
              ? {
                  childSessionId: deriveSessionId({
                    engine: 'hermes',
                    sessionId: rawChildId,
                  }),
                  engineTaskId: rawChildId,
                }
              : { engineTaskId: String(r['id']) }),
          });
        }
      }
    } catch {
      // Ignore schema mismatch in older Hermes databases.
    }
  }

  if (tables.has('sessions')) {
    try {
      const cols = readColumnNames(db, 'sessions');
      if (cols.has('id') && cols.has('parent_session_id')) {
        const col = (name: string): string =>
          cols.has(name) ? name : `NULL AS ${name}`;
        const rows = db
          .prepare(
            `SELECT id,
                    ${col('source')},
                    ${col('title')},
                    ${col('model_config')},
                    ${col('started_at')},
                    ${col('ended_at')}
             FROM sessions
             WHERE parent_session_id IN (${placeholders})
               AND (
                 COALESCE(${cols.has('source') ? 'source' : "''"}, '') IN ('tool', 'subagent')
                 OR json_extract(${cols.has('model_config') ? 'model_config' : "'{}'"}, '$._delegate_from') IS NOT NULL
               )
             ORDER BY ${cols.has('started_at') ? 'started_at DESC' : 'rowid DESC'}
             LIMIT 20`,
          )
          .all(...sessionIds) as Array<Record<string, unknown>>;

        for (const r of rows) {
          const childId = asString(r['id'])?.trim();
          if (!childId || seenChildIds.has(childId)) continue;
          seenChildIds.add(childId);
          const ended = r['ended_at'] !== null && r['ended_at'] !== undefined;
          const startedAt =
            r['started_at'] !== null && r['started_at'] !== undefined
              ? toHermesIsoTimestamp(r['started_at'] as number | string)
              : undefined;
          const completedAt = ended
            ? toHermesIsoTimestamp(r['ended_at'] as number | string)
            : undefined;
          tasks.push({
            id: `hermes-sub-${childId}`,
            kind: 'subagent',
            title: sanitizeHermesSubagentTitle(asString(r['title'])),
            status: ended ? 'completed' : 'running',
            ...(startedAt && startedAt !== new Date(0).toISOString()
              ? { startedAt }
              : {}),
            ...(completedAt && completedAt !== new Date(0).toISOString()
              ? { completedAt }
              : {}),
            childSessionId: deriveSessionId({
              engine: 'hermes',
              sessionId: childId,
            }),
            engineTaskId: childId,
          });
        }
      }
    } catch {
      // Ignore schema mismatch in older Hermes databases.
    }
  }

  const runningWorkers = tasks.filter((t) => t.status === 'running').length;

  return {
    streaming,
    backgroundActive: runningWorkers > 0,
    ...(runningWorkers > 0 ? { activeSubagents: runningWorkers } : {}),
    tasks,
  };
}

function stepOrExists(
  map: ReadonlyMap<string, SessionTraceStep>,
  callId: string | undefined,
): boolean {
  return Boolean(callId && map.has(callId));
}

function sanitizeHermesSubagentTitle(raw: string | undefined): string {
  const trimmed = raw?.trim() ?? '';
  if (!trimmed || /^subagent:\s*(?:context|prompt|task)?:?\s*$/i.test(trimmed)) {
    return 'Delegated subagent';
  }
  return trimmed;
}

function applyHermesProcessStatus(
  task: SessionBackgroundTask,
  rawStatus: string,
  exitCode: number | undefined,
  completedAt: string,
  uptimeSeconds?: number,
): void {
  if (rawStatus === 'running') {
    task.status = 'running';
    if (uptimeSeconds !== undefined) {
      task.currentActivity = `Running (${Math.floor(uptimeSeconds)}s)`;
    }
    return;
  }

  if (
    rawStatus === 'exited' ||
    rawStatus === 'already_exited' ||
    rawStatus === 'completed' ||
    rawStatus === 'finished' ||
    rawStatus === 'done'
  ) {
    task.status =
      exitCode !== undefined && exitCode !== 0 ? 'failed' : 'completed';
    task.completedAt = completedAt;
    if (exitCode !== undefined) {
      task.exitCode = exitCode;
    }
    task.currentActivity = undefined;
    return;
  }

  if (
    rawStatus === 'killed' ||
    rawStatus === 'cancelled' ||
    rawStatus === 'canceled' ||
    rawStatus === 'stopped'
  ) {
    task.status = 'killed';
    task.completedAt = completedAt;
    if (exitCode !== undefined) {
      task.exitCode = exitCode;
    }
    task.currentActivity = undefined;
    return;
  }

  if (
    rawStatus === 'failed' ||
    rawStatus === 'error' ||
    rawStatus === 'timeout'
  ) {
    task.status = 'failed';
    task.completedAt = completedAt;
    if (exitCode !== undefined) {
      task.exitCode = exitCode;
    }
    task.currentActivity = undefined;
  }
}

function reconcileHermesProcessResults(
  bgTaskByProcId: Map<string, SessionBackgroundTask>,
  hermesHome: string,
): void {
  if (bgTaskByProcId.size === 0) {
    return;
  }
  const resultsDir = join(hermesHome, 'logs', 'process-results');
  for (const [procId, task] of bgTaskByProcId) {
    if (task.status !== 'running' || !/^[a-zA-Z0-9_-]+$/.test(procId)) {
      continue;
    }
    const resultPath = join(resultsDir, `${procId}.json`);
    if (!existsSync(resultPath)) {
      continue;
    }
    try {
      const parsed = parseJsonObject(readFileSync(resultPath, 'utf8'));
      if (!parsed) {
        continue;
      }
      const exitCode = asFiniteNumber(parsed['exit_code']);
      const rawReason = (
        asString(parsed['completion_reason']) ??
        asString(parsed['status']) ??
        ''
      ).toLowerCase();
      const effectiveStatus =
        rawReason ||
        (exitCode !== undefined
          ? exitCode === 0
            ? 'completed'
            : 'failed'
          : 'completed');
      const endedRaw = parsed['ended_at'] ?? parsed['completed_at'];
      const completedAt =
        endedRaw !== null && endedRaw !== undefined
          ? toHermesIsoTimestamp(endedRaw as number | string)
          : toHermesIsoTimestamp(statSync(resultPath).mtimeMs / 1000);
      applyHermesProcessStatus(task, effectiveStatus, exitCode, completedAt);
    } catch {
      // Ignore unreadable or partially written process result files.
    }
  }
}

function reconcileHermesProcessManageOutput(
  bgTasksById: Map<string, SessionBackgroundTask>,
  bgTaskByProcId: Map<string, SessionBackgroundTask>,
  parsed: Record<string, unknown>,
  timestamp: string,
): void {
  const applyStatus = (
    entry: Record<string, unknown>,
    fallbackSingle: boolean,
  ): void => {
    const procId = asString(entry['session_id'])?.trim();
    const rawStatus = (asString(entry['status']) ?? '').toLowerCase();
    const exitCode = asFiniteNumber(entry['exit_code']);

    let task = procId ? bgTaskByProcId.get(procId) : undefined;
    if (!task && procId) {
      task = [...bgTasksById.values()].find(
        (t) => t.kind === 'process' && t.engineTaskId === procId,
      );
    }
    if (!task && fallbackSingle) {
      const running = [...bgTasksById.values()].filter(
        (t) => t.kind === 'process' && t.status === 'running',
      );
      if (running.length === 1) {
        task = running[0];
      }
    }
    if (!task) {
      return;
    }
    if (procId) {
      task.engineTaskId = procId;
      bgTaskByProcId.set(procId, task);
    }
    const entryPid = asFiniteNumber(entry['pid']);
    if (entryPid !== undefined && Number.isInteger(entryPid) && entryPid > 0) {
      task.pid = entryPid;
    }

    applyHermesProcessStatus(
      task,
      rawStatus,
      exitCode,
      timestamp,
      asFiniteNumber(entry['uptime_seconds']),
    );
  };

  const processes = asArray(parsed['processes']);
  if (processes) {
    for (const item of processes) {
      const rec = asObject(item);
      if (rec) {
        applyStatus(rec, false);
      }
    }
    return;
  }

  if (asString(parsed['status'])) {
    applyStatus(parsed, true);
  }
}

function readTableNames(db: DatabaseSync): Set<string> {
  const rows = db
    .prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`)
    .all() as Array<{ name: string }>;
  return new Set(rows.map((r) => r.name));
}

function readColumnNames(db: DatabaseSync, table: string): Set<string> {
  const rows = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{
    name: string;
  }>;
  return new Set(rows.map((r) => r.name));
}

function formatHermesModelId(
  provider?: string,
  model?: string,
): string | undefined {
  if (!model) {
    return undefined;
  }
  if (model.includes(':') || model.includes('/')) {
    return model;
  }
  return provider ? `${provider}:${model}` : model;
}

function parseJsonObject(
  raw: string | null | undefined,
): Record<string, unknown> | undefined {
  if (!raw || !raw.trim()) {
    return undefined;
  }
  try {
    return asObject(JSON.parse(raw));
  } catch {
    return undefined;
  }
}

function extractDisplayText(
  metadata: Record<string, unknown> | undefined,
): string | undefined {
  if (!metadata) {
    return undefined;
  }
  const direct =
    asString(metadata['display_text'])?.trim() ??
    asString(metadata['title'])?.trim() ??
    asString(metadata['summary'])?.trim();
  return direct || undefined;
}

function extractHermesText(raw: string | null | undefined): string {
  if (!raw) {
    return '';
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return '';
  }
  if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      const extracted = extractBlockText(parsed);
      if (extracted) {
        return extracted;
      }
    } catch {
      // Treat as plain text.
    }
  }
  return trimmed;
}

function unwrapHermesSteerText(
  raw: string,
  metadata: Record<string, unknown> | undefined,
): string {
  const fromMeta = extractDisplayText(metadata);
  if (fromMeta) {
    return fromMeta;
  }
  return raw.replace(HERMES_STEER_PREFIX_RE, '').trim();
}

function parseHermesUserContent(
  rawText: string,
  messageId: string,
): { text: string; attachments: PromptAttachment[] } {
  if (!rawText.includes('@image:')) {
    return { text: rawText, attachments: [] };
  }
  const attachments: PromptAttachment[] = [];
  const keptLines: string[] = [];
  let lifted = false;
  for (const line of rawText.split(/\r?\n/)) {
    const match = HERMES_IMAGE_REF_LINE_RE.exec(line.trim());
    if (!match) {
      keptLines.push(line);
      continue;
    }
    lifted = true;
    const refPath = resolveHermesImageRefPath(match[1]!);
    if (refPath) {
      attachments.push(
        buildHermesImageAttachment(
          refPath,
          `${messageId}-image-${attachments.length}`,
        ),
      );
    }
  }
  if (!lifted) {
    return { text: rawText, attachments: [] };
  }
  const text = keptLines
    .filter((line) => !HERMES_SCREENSHOT_LINE_RE.test(line.trim()))
    .join('\n')
    .trim();
  return { text, attachments };
}

function resolveHermesImageRefPath(raw: string): string {
  const trimmed = raw.trim();
  let value = trimmed;
  if (trimmed.length >= 2) {
    const head = trimmed[0];
    const tail = trimmed[trimmed.length - 1];
    if (
      (head === '"' && tail === '"') ||
      (head === "'" && tail === "'") ||
      (head === '`' && tail === '`')
    ) {
      value = trimmed.slice(1, -1);
    }
  }
  if (value === trimmed) {
    value = value.replace(/[,.;!?]+$/, '');
  }
  if (value.startsWith('file://')) {
    value = value.slice('file://'.length);
  }
  if (value.startsWith('~/')) {
    return join(homedir(), value.slice(2));
  }
  return value;
}

function buildHermesImageAttachment(
  filePath: string,
  id: string,
): PromptAttachment {
  const mimeType =
    HERMES_IMAGE_MIME_BY_EXT[extname(filePath).toLowerCase()] ?? 'image/png';
  let size = 0;
  let dataUrl: string | undefined;
  if (existsSync(filePath)) {
    try {
      const stats = statSync(filePath);
      size = stats.size;
      if (
        mimeType.startsWith('image/') &&
        size > 0 &&
        size <= MAX_INLINE_IMAGE_BYTES
      ) {
        const buffer = readFileSync(filePath);
        dataUrl = `data:${mimeType};base64,${buffer.toString('base64')}`;
      }
    } catch {
      // Best-effort local image hydration.
    }
  }
  return {
    id,
    name: basename(filePath) || 'image',
    mimeType,
    size,
    ...(dataUrl ? { dataUrl } : {}),
  };
}

function summarizeWakeContent(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) {
    return '';
  }
  const firstLine = trimmed.split('\n').find((line) => line.trim().length > 0);
  if (!firstLine) {
    return '';
  }
  return firstLine.length > 180 ? `${firstLine.slice(0, 177)}...` : firstLine;
}

function parseHermesToolCalls(
  raw: string | null | undefined,
): Array<{ id?: string; name: string; args?: unknown }> {
  if (!raw || !raw.trim()) {
    return [];
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  const items = asArray(parsed);
  if (!items) {
    return [];
  }
  const result: Array<{ id?: string; name: string; args?: unknown }> = [];
  for (const item of items) {
    const rec = asObject(item);
    if (!rec) continue;
    const fn = asObject(rec['function']);
    const id =
      asString(rec['id'])?.trim() ?? asString(rec['call_id'])?.trim();
    const name =
      asString(fn?.['name'])?.trim() ??
      asString(rec['name'])?.trim() ??
      'Tool';
    const rawArgs =
      fn?.['arguments'] ?? rec['arguments'] ?? rec['input'] ?? rec['args'];
    let args: unknown = rawArgs;
    if (typeof rawArgs === 'string' && rawArgs.trim()) {
      try {
        args = JSON.parse(rawArgs);
      } catch {
        args = rawArgs;
      }
    }
    result.push({
      ...(id ? { id } : {}),
      name,
      ...(args !== undefined ? { args } : {}),
    });
  }
  return result;
}

function isHermesToolError(
  output: string,
  metadata: Record<string, unknown> | undefined,
): boolean {
  if (metadata?.['is_error'] === true || metadata?.['error'] === true) {
    return true;
  }
  if (!output) {
    return false;
  }
  const parsed = parseJsonObject(output);
  if (parsed) {
    if (parsed['error'] && parsed['ok'] !== true) {
      return true;
    }
    const exitCode = asFiniteNumber(parsed['exit_code']);
    if (exitCode !== undefined && exitCode !== 0) {
      return true;
    }
  }
  return false;
}

function toHermesIsoTimestamp(value: number | string | null | undefined): string {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    const ms = value < 1e12 ? value * 1000 : value;
    const d = new Date(ms);
    if (!Number.isNaN(d.getTime())) {
      return d.toISOString();
    }
  }
  if (typeof value === 'string' && value.trim()) {
    const num = Number(value);
    if (Number.isFinite(num) && num > 0) {
      const ms = num < 1e12 ? num * 1000 : num;
      const d = new Date(ms);
      if (!Number.isNaN(d.getTime())) {
        return d.toISOString();
      }
    }
    const parsed = Date.parse(value);
    if (!Number.isNaN(parsed)) {
      return new Date(parsed).toISOString();
    }
  }
  return new Date(0).toISOString();
}
