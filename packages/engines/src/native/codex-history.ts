import {
  deriveSessionId,
  type EngineReadHistoryOptions,
  type EngineSessionHistory,
  type EngineSessionListOptions,
  type EngineSessionSummary,
} from '@morse/core';
import type {
  SessionMessage,
} from '@morse/protocol';
import { existsSync, readdirSync } from 'node:fs';
import { basename, join } from 'node:path';
import { resolveHomeDir } from './adapter.js';
import { JsonlSummaryCache, readJsonlHead } from './jsonl-head.js';
import { HistorySnapshotCache } from './shared/jsonl.js';
import { TranscriptBuilder } from './shared/transcript-builder.js';
import {
  asFiniteNumber as asNumber,
  asObject as asRecord,
  asString,
} from './shared/json.js';

const codexSummaryCache = new JsonlSummaryCache<EngineSessionSummary | undefined>();
const codexHistoryCache = new HistorySnapshotCache<EngineSessionHistory>();

const MAX_TOOL_OUTPUT_CHARS = 16_000;
const CODEX_ACTIVE_TOOL_WINDOW_MS = 10 * 60_000;
const ROLLOUT_UUID_RE =
  /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i;
const SYSTEM_USER_PREFIXES = [
  '<environment_context>',
  '<permissions instructions>',
  '<collaboration_mode>',
  '<INSTRUCTIONS>',
  '# AGENTS.md instructions',
  '<AGENTS.md',
  '<turn_aborted>',
];

export function resolveCodexSessionsRoot(
  env: NodeJS.ProcessEnv = process.env,
): string {
  const custom = env['CODEX_HOME']?.trim();
  const base = custom || join(resolveHomeDir(env), '.codex');
  return join(base, 'sessions');
}

export function resolveCodexSessionJsonlPath(
  sessionId: string,
  file?: string,
  env?: NodeJS.ProcessEnv,
): string | undefined {
  const direct = file ?? sessionId;
  if (direct && direct.endsWith('.jsonl') && existsSync(direct)) {
    return direct;
  }

  const root = resolveCodexSessionsRoot(env);
  if (!existsSync(root)) {
    return undefined;
  }

  const needle = `${sessionId.toLowerCase()}.jsonl`;
  for (const candidate of collectJsonlFiles(root)) {
    if (basename(candidate).toLowerCase().endsWith(needle)) {
      return candidate;
    }
  }
  return undefined;
}

/**
 * Lists persisted Codex CLI sessions from `$CODEX_HOME/sessions/YYYY/MM/DD/*.jsonl`.
 * Returns `undefined` when the Codex sessions directory does not exist so callers
 * can fall back to the transport.
 */
export function listCodexSessions(
  options?: EngineSessionListOptions,
  env?: NodeJS.ProcessEnv,
): EngineSessionSummary[] | undefined {
  const root = resolveCodexSessionsRoot(env);
  if (!existsSync(root)) {
    return undefined;
  }

  const filterCwd = options?.cwd?.trim();
  const summaries: EngineSessionSummary[] = [];

  for (const filePath of collectJsonlFiles(root)) {
    const summary = readCodexSessionSummary(filePath);
    if (!summary) continue;
    if (filterCwd && summary.cwd !== filterCwd) continue;
    summaries.push(summary);
  }

  summaries.sort((a, b) =>
    (b.updatedAt ?? '').localeCompare(a.updatedAt ?? ''),
  );
  return summaries;
}

/**
 * Reads a Codex CLI rollout JSONL transcript from `$CODEX_HOME/sessions/`
 * into a normalized {@link EngineSessionHistory} without starting `codex-acp`.
 */
export function readCodexSessionHistory(
  sessionId: string,
  options?: EngineReadHistoryOptions & { env?: NodeJS.ProcessEnv },
): EngineSessionHistory | undefined {
  const filePath = resolveCodexSessionJsonlPath(
    sessionId,
    options?.file,
    options?.env,
  );
  if (!filePath) {
    return undefined;
  }

  return codexHistoryCache.read(
    filePath,
    ({ mtimeMs }, raw) => parseCodexSessionHistory(raw, mtimeMs),
    (history) => history.streaming !== true,
  );
}

function parseCodexSessionHistory(
  raw: string,
  mtimeMs: number,
): EngineSessionHistory | undefined {
  const transcript = new TranscriptBuilder({
    mtimeMs,
    streamingWindowMs: CODEX_ACTIVE_TOOL_WINDOW_MS,
  });
  const spawnCallToKey = new Map<string, string>();
  let latestContextTokens: number | undefined;
  let contextWindow: number | undefined;
  let hasUsage = false;
  let sawResponseItemMessages = false;

  const ensureAssistant = (createdAt: string, index: number): SessionMessage =>
    transcript.ensureAssistant({
      id: `codex-a-${index}`,
      createdAt,
      model: transcript.currentModelId,
      thinkingLevel: transcript.currentThinkingLevel,
    });

  const lines = raw.split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (!line.trim()) continue;
    let entry: Record<string, unknown>;
    try {
      entry = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }

    const type = asString(entry['type']);
    const timestamp = asString(entry['timestamp']) ?? new Date().toISOString();
    const payload = asRecord(entry['payload']);

    if (type === 'turn_context' && payload) {
      const model = asString(payload['model']);
      if (model) transcript.currentModelId = model;
      const effort =
        asString(payload['effort']) ??
        asString(asRecord(payload['collaboration_mode'])?.['reasoning_effort']);
      if (effort) transcript.currentThinkingLevel = effort;
      continue;
    }

    if (type === 'compacted') {
      transcript.pushCompaction({
        id: `codex-compact-${i}`,
        text: asString(payload?.['message']) ?? asString(entry['message']) ?? '',
        createdAt: timestamp,
      });
      continue;
    }

    if (type === 'event_msg' && payload) {
      const evType = asString(payload['type']);
      if (evType === 'token_count') {
        const info = asRecord(payload['info']);
        const total = asRecord(info?.['total_token_usage']);
        const last = asRecord(info?.['last_token_usage']);
        const cw = asNumber(info?.['model_context_window']);
        if (cw !== undefined && cw > 0) contextWindow = cw;
        if (total) {
          hasUsage = true;
          transcript.setCumulativeUsage({
            inputTokens: asNumber(total['input_tokens']),
            cacheReadTokens: asNumber(total['cached_input_tokens']),
            outputTokens: asNumber(total['output_tokens']),
            reasoningTokens: asNumber(total['reasoning_output_tokens']),
          });
        }
        if (last) {
          const lastIn = asNumber(last['input_tokens']) ?? 0;
          const lastCr = asNumber(last['cached_input_tokens']) ?? 0;
          const ctx = lastIn + lastCr;
          if (ctx > 0) latestContextTokens = ctx;
        }
        continue;
      }

      if (evType === 'context_compacted') {
        transcript.pushCompaction({
          id: `codex-compact-${i}`,
          text: asString(payload['message']) ?? '',
          createdAt: timestamp,
        });
        continue;
      }

      if (evType === 'user_message' && !sawResponseItemMessages) {
        const text = asString(payload['message']);
        if (text && !isCodexSystemWrapper(text)) {
          transcript.pushUser({ id: `codex-ev-u-${i}`, text, createdAt: timestamp });
        }
      }
      continue;
    }

    if (type !== 'response_item' || !payload) {
      continue;
    }

    const itemType = asString(payload['type']);

    if (itemType === 'message') {
      const role = asString(payload['role']);
      const text = extractCodexMessageText(payload['content']);
      if (!text) continue;

      if (role === 'user') {
        const subagentNotice = parseCodexSubagentNotification(text);
        if (subagentNotice) {
          const target =
            (subagentNotice.agentId
              ? transcript.backgroundTask(subagentNotice.agentId)
              : undefined) ??
            (subagentNotice.agentName
              ? transcript
                  .backgroundTaskValues()
                  .find(
                    (t) =>
                      t.status === 'running' &&
                      t.title.toLowerCase() ===
                        subagentNotice.agentName!.toLowerCase(),
                  )
              : undefined) ??
            transcript
              .backgroundTaskValues()
              .find((t) => t.status === 'running');
          if (target) {
            const st = subagentNotice.status?.toLowerCase() ?? '';
            target.status =
              st === 'failed' || st === 'errored' || st === 'error'
                ? 'failed'
                : st === 'killed' || st === 'cancelled'
                  ? 'killed'
                  : 'completed';
            target.completedAt = timestamp;
            target.currentActivity = undefined;
          }
          sawResponseItemMessages = true;
          transcript.pushSystem({
            id: `codex-wake-${i}`,
            systemKind: 'wake',
            text: subagentNotice.text,
            createdAt: timestamp,
          });
          continue;
        }
        if (isCodexSystemWrapper(text)) continue;
        sawResponseItemMessages = true;
        transcript.pushUser({ id: `codex-u-${i}`, text, createdAt: timestamp });
      } else if (role === 'assistant') {
        sawResponseItemMessages = true;
        ensureAssistant(timestamp, i);
        transcript.appendAssistantText(text);
      }
      continue;
    }

    if (itemType === 'reasoning') {
      const summary = extractCodexReasoningSummary(payload['summary']);
      if (summary) {
        ensureAssistant(timestamp, i);
        transcript.appendAssistantThought(summary, {
          id: `codex-thought-${i}`,
          joinWith: '\n\n',
        });
      }
      continue;
    }

    if (
      itemType === 'function_call' ||
      itemType === 'custom_tool_call' ||
      itemType === 'local_shell_call'
    ) {
      ensureAssistant(timestamp, i);
      const callId = asString(payload['call_id']) ?? `codex-call-${i}`;
      const name =
        asString(payload['name']) ??
        (itemType === 'local_shell_call' ? 'shell' : 'Tool');
      const rawArgs =
        payload['arguments'] ?? payload['input'] ?? payload['action'];
      const parsedArgs = parseMaybeJson(rawArgs);
      const input = formatToolInput(parsedArgs);
      const preview = summarizeToolArgs(parsedArgs);

      transcript.addToolStep(callId, {
        id: callId,
        kind: 'tool',
        title: name,
        ...(preview ? { preview } : {}),
        ...(input ? { input } : {}),
        status: 'running',
      });
      if (name === 'spawn_agent') {
        const argsRec = asRecord(parsedArgs);
        const nickname =
          asString(argsRec?.['nickname']) ??
          asString(argsRec?.['agent_type']) ??
          'Codex Subagent';
        const prompt = asString(argsRec?.['message']);
        transcript.addBackgroundTask(callId, {
          id: `codex-sub-${callId}`,
          kind: 'subagent',
          title: nickname,
          ...(prompt ? { detail: summarize(prompt) } : {}),
          status: 'running',
          startedAt: timestamp,
          engineTaskId: callId,
          currentActivity: 'Running subagent\u2026',
        });
        spawnCallToKey.set(callId, callId);
      }
      continue;
    }

    if (
      itemType === 'function_call_output' ||
      itemType === 'custom_tool_call_output'
    ) {
      const callId = asString(payload['call_id']);
      if (!callId) continue;
      const step = transcript.resolveToolStep(callId);
      if (!step) continue;
      const out = extractCodexToolOutput(payload['output']);
      if (out.text) {
        step.output =
          out.text.length > MAX_TOOL_OUTPUT_CHARS
            ? `${out.text.slice(0, MAX_TOOL_OUTPUT_CHARS)}\u2026`
            : out.text;
      }
      step.status = out.failed ? 'failed' : 'completed';
      const spawnKey = spawnCallToKey.get(callId);
      const task = spawnKey ? transcript.backgroundTask(spawnKey) : undefined;
      if (task) {
        if (out.failed) {
          task.status = 'failed';
          task.completedAt = timestamp;
          task.currentActivity = undefined;
        } else if (out.text) {
          const parsedOut = asRecord(parseMaybeJson(out.text));
          const agentId = asString(parsedOut?.['agent_id']);
          const nickname = asString(parsedOut?.['nickname']);
          if (nickname) task.title = nickname;
          if (agentId) {
            task.engineTaskId = agentId;
            task.childSessionId = deriveSessionId({
              engine: 'codex',
              sessionId: agentId,
            });
            transcript.addBackgroundTask(agentId, task);
          }
        }
      }
    }
  }

  if (hasUsage) {
    transcript.setContext({
      tokens: latestContextTokens,
      window: contextWindow,
    });
  }
  return transcript.build();
}

function readCodexSessionSummary(
  filePath: string,
): EngineSessionSummary | undefined {
  const cached = codexSummaryCache.get(filePath);
  if (cached.hit) {
    return cached.value;
  }

  const head = readJsonlHead(filePath);
  if (!head) {
    return undefined;
  }
  const mtimeIso = new Date(head.mtimeMs).toISOString();

  let sessionId: string | undefined;
  let cwd = '';
  let title: string | undefined;
  let lastTimestamp: string | undefined;
  let parentSessionId: string | undefined;
  let subagent = false;

  for (const line of head.lines) {
    if (!line.trim()) continue;
    let entry: Record<string, unknown>;
    try {
      entry = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }

    const ts = asString(entry['timestamp']);
    if (ts) lastTimestamp = ts;

    const type = asString(entry['type']);
    const payload = asRecord(entry['payload']);

    if (type === 'session_meta' && payload) {
      sessionId = asString(payload['id']) ?? sessionId;
      cwd = asString(payload['cwd']) ?? cwd;
      const source = asRecord(payload['source']);
      const sub = asRecord(source?.['subagent']);
      const threadSpawn = asRecord(sub?.['thread_spawn']);
      const parentId = asString(threadSpawn?.['parent_thread_id']);
      if (parentId) {
        parentSessionId = parentId;
        subagent = true;
      }
      continue;
    }

    if (!cwd && type === 'turn_context' && payload) {
      cwd = asString(payload['cwd']) ?? cwd;
    }

    if (!title && type === 'event_msg' && payload) {
      if (asString(payload['type']) === 'user_message') {
        const msg = asString(payload['message']);
        if (msg && !isCodexSystemWrapper(msg)) {
          title = summarizeTitle(msg);
        }
      }
    }

    if (!title && type === 'response_item' && payload) {
      if (
        asString(payload['type']) === 'message' &&
        asString(payload['role']) === 'user'
      ) {
        const text = extractCodexMessageText(payload['content']);
        if (text && !isCodexSystemWrapper(text)) {
          title = summarizeTitle(text);
        }
      }
    }

    if (sessionId && cwd && title) {
      break;
    }
  }

  if (!sessionId) {
    const match = ROLLOUT_UUID_RE.exec(basename(filePath));
    sessionId = match?.[1];
  }
  if (!sessionId) {
    codexSummaryCache.set(filePath, head.mtimeMs, head.size, undefined);
    return undefined;
  }

  const summary: EngineSessionSummary = {
    sessionId,
    cwd,
    ...(title ? { title } : {}),
    updatedAt: mtimeIso ?? lastTimestamp,
    ...(parentSessionId
      ? {
          parentSessionId,
          ...(subagent ? { subagent: true, origin: 'subagent' as const } : {}),
        }
      : {}),
  };
  codexSummaryCache.set(filePath, head.mtimeMs, head.size, summary);
  return summary;
}

function collectJsonlFiles(dir: string): string[] {
  const out: string[] = [];
  const stack: string[] = [dir];
  while (stack.length > 0) {
    const current = stack.pop()!;
    let entries;
    try {
      entries = readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = join(current, entry.name);
      if (entry.isDirectory()) {
        stack.push(full);
      } else if (entry.isFile() && entry.name.endsWith('.jsonl')) {
        out.push(full);
      }
    }
  }
  return out;
}

function extractCodexMessageText(content: unknown): string {
  if (typeof content === 'string') return content.trim();
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const item of content) {
    const rec = asRecord(item);
    if (!rec) continue;
    const itemType = asString(rec['type']);
    if (
      itemType === 'input_text' ||
      itemType === 'output_text' ||
      itemType === 'text'
    ) {
      const text = asString(rec['text']);
      if (text) parts.push(text);
    }
  }
  return parts.join('\n').trim();
}

function extractCodexReasoningSummary(summary: unknown): string {
  if (!Array.isArray(summary)) return '';
  const parts: string[] = [];
  for (const item of summary) {
    if (typeof item === 'string' && item.trim()) {
      parts.push(item.trim());
      continue;
    }
    const rec = asRecord(item);
    const text = asString(rec?.['text']);
    if (text) parts.push(text);
  }
  return parts.join('\n').trim();
}

function extractCodexToolOutput(rawOutput: unknown): {
  text?: string;
  failed: boolean;
} {
  let text: string | undefined;
  let failed = false;

  if (typeof rawOutput === 'string') {
    const parsed = parseMaybeJson(rawOutput);
    const rec = asRecord(parsed);
    if (rec) {
      const inner = asString(rec['output']);
      const meta = asRecord(rec['metadata']);
      const exitCode = asNumber(meta?.['exit_code']);
      if (exitCode !== undefined && exitCode !== 0) failed = true;
      text = inner ?? rawOutput;
    } else {
      text = rawOutput;
      const exitMatch = /Process exited with code (\d+)/.exec(rawOutput);
      if (exitMatch && Number(exitMatch[1]) !== 0) {
        failed = true;
      }
    }
  } else if (Array.isArray(rawOutput)) {
    text = extractCodexMessageText(rawOutput);
  } else if (rawOutput && typeof rawOutput === 'object') {
    text = formatToolInput(rawOutput);
  }

  return { text: text?.trim() || undefined, failed };
}

function parseCodexSubagentNotification(text: string):
  | { text: string; agentId?: string; agentName?: string; status?: string }
  | undefined {
  const match =
    /<subagent_notification>\s*([\s\S]*?)\s*<\/subagent_notification>/i.exec(
      text,
    );
  if (!match) {
    return undefined;
  }
  const inner = match[1]?.trim() ?? '';
  if (!inner) {
    return { text: 'Subagent completed' };
  }
  const parsed = asRecord(parseMaybeJson(inner));
  if (parsed) {
    const agentId = asString(parsed['agent_id']);
    const agentName =
      asString(parsed['agent_nickname']) ?? asString(parsed['agent_role']);
    const agent = agentName ?? agentId;
    const status = asRecord(parsed['status']);
    const statusKind =
      asString(parsed['status']) ??
      (status ? Object.keys(status)[0] : undefined);
    const formatted =
      agent && statusKind
        ? `Subagent ${agent}: ${statusKind}`
        : agent
          ? `Subagent ${agent} update`
          : summarize(inner) || 'Subagent completed';
    return {
      text: formatted,
      ...(agentId ? { agentId } : {}),
      ...(agentName ? { agentName } : {}),
      ...(statusKind ? { status: statusKind } : {}),
    };
  }
  return { text: summarize(inner) || 'Subagent completed' };
}

function isCodexSystemWrapper(text: string): boolean {
  const trimmed = text.trimStart();
  return SYSTEM_USER_PREFIXES.some((prefix) => trimmed.startsWith(prefix));
}

function parseMaybeJson(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  const trimmed = value.trim();
  if (
    (trimmed.startsWith('{') && trimmed.endsWith('}')) ||
    (trimmed.startsWith('[') && trimmed.endsWith(']'))
  ) {
    try {
      return JSON.parse(trimmed) as unknown;
    } catch {
      return value;
    }
  }
  return value;
}

function formatToolInput(args: unknown): string | undefined {
  if (args === undefined || args === null) return undefined;
  if (typeof args === 'string') return args.trim() || undefined;
  try {
    const json = JSON.stringify(args, null, 2);
    return json && json !== '{}'
      ? json.length > 4_000
        ? `${json.slice(0, 4_000)}\n…`
        : json
      : undefined;
  } catch {
    return undefined;
  }
}

function summarizeToolArgs(args: unknown): string | undefined {
  if (typeof args === 'string' && args.trim()) return summarize(args);
  const rec = asRecord(args);
  if (!rec) return undefined;
  for (const key of ['cmd', 'command', 'path', 'file_path', 'query']) {
    const val = rec[key];
    if (typeof val === 'string' && val.trim()) {
      return summarize(val);
    }
    if (Array.isArray(val) && val.every((x) => typeof x === 'string')) {
      return summarize(val.join(' '));
    }
  }
  return undefined;
}

function summarize(text: string): string {
  return text.replace(/\s+/g, ' ').trim().slice(0, 120);
}

function summarizeTitle(text: string): string {
  return text.replace(/\s+/g, ' ').trim().slice(0, 80);
}
