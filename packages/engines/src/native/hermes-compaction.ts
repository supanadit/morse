import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { EngineCompactResult } from '@morse/core';
import { resolveHermesHome } from './hermes-home.js';

const TOKEN_SIZE_RE =
  /Approx request size:\s*~([\d,]+)(?:\s*→\s*~([\d,]+))?\s*tokens/i;
const COMPRESSION_SUCCESS_RE = /^Compressed(?::| and saved\b| with fallback:)/;
const PRIOR_CONTEXT_DELIMITER =
  '[END OF PRIOR CONTEXT — COMPACTION SUMMARY BELOW]';
const SUMMARY_END_MARKER =
  '--- END OF CONTEXT SUMMARY — respond to the message below, not the summary above ---';

export interface HermesCompressionFeedback {
  readonly success: boolean;
  readonly tokensBefore?: number;
  readonly tokensAfter?: number;
}

/**
 * Parses the user-facing text Hermes replies with for `/compress`
 * (e.g. "Compressed: 105 → 102 messages\nApprox request size: ~66,157 → ~37,180 tokens").
 */
export function parseHermesCompressionFeedback(
  text: string | undefined,
): HermesCompressionFeedback | undefined {
  const trimmed = text?.trim();
  if (!trimmed) return undefined;
  const match = TOKEN_SIZE_RE.exec(trimmed);
  if (!match) return undefined;
  const tokensBefore = parseTokenCount(match[1]);
  const tokensAfter = parseTokenCount(match[2]);
  return {
    success: COMPRESSION_SUCCESS_RE.test(trimmed),
    ...(tokensBefore !== undefined ? { tokensBefore } : {}),
    ...(tokensAfter !== undefined ? { tokensAfter } : {}),
  };
}

/**
 * Extracts the compaction summary body from a persisted Hermes summary row,
 * dropping the merged-tail wrapper and the trailing handoff end marker.
 */
export function extractHermesCompactionSummary(raw: string): string {
  let text = raw.trim();
  const delimiterIdx = text.indexOf(PRIOR_CONTEXT_DELIMITER);
  if (delimiterIdx !== -1) {
    text = text.slice(delimiterIdx + PRIOR_CONTEXT_DELIMITER.length).trim();
  }
  const endIdx = text.indexOf(SUMMARY_END_MARKER);
  if (endIdx !== -1) {
    text = text.slice(0, endIdx).trim();
  }
  const lines = text.split('\n');
  if (lines[0]?.startsWith('[CONTEXT COMPACTION')) {
    const headingIdx = lines.findIndex((line) => line.startsWith('## '));
    if (headingIdx > 0) {
      text = lines.slice(headingIdx).join('\n').trim();
    }
  }
  return text;
}

/**
 * Reads Hermes's latest persisted compaction summary and merges in the
 * token counts reported by the `/compress` reply.
 */
export function readHermesCompactionSummary(
  sessionId: string,
  replyText?: string,
  env: NodeJS.ProcessEnv = process.env,
): EngineCompactResult | undefined {
  const feedback = parseHermesCompressionFeedback(replyText);
  if (feedback && !feedback.success) {
    return undefined;
  }
  const summary = readHermesLatestSummaryFromDb(sessionId, env);
  const tokensBefore = feedback?.tokensBefore;
  if (!summary && tokensBefore === undefined) {
    return undefined;
  }
  return {
    ...(summary ? { summary } : {}),
    ...(tokensBefore !== undefined ? { tokensBefore } : {}),
  };
}

function readHermesLatestSummaryFromDb(
  sessionId: string,
  env: NodeJS.ProcessEnv,
): string | undefined {
  const dbPath = join(resolveHermesHome(env), 'state.db');
  if (!existsSync(dbPath)) return undefined;
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const target = resolveHermesTranscriptTarget(db, sessionId);
    const row = db
      .prepare(
        `SELECT content FROM messages
         WHERE session_id = ? AND _compressed_summary = 1
         ORDER BY id DESC LIMIT 1`,
      )
      .get(target) as { content?: unknown } | undefined;
    if (typeof row?.content !== 'string') return undefined;
    const summary = extractHermesCompactionSummary(row.content);
    return summary || undefined;
  } catch {
    return undefined;
  } finally {
    try {
      db?.close();
    } catch {
      // Ignore close errors on the ephemeral read-only handle.
    }
  }
}

/**
 * Follows Hermes compression-continuation children to the physical transcript
 * that currently holds the compacted history.
 */
export function resolveHermesTranscriptTarget(
  db: DatabaseSync,
  sessionId: string,
): string {
  let current = sessionId;
  const seen = new Set([current]);
  for (let step = 0; step < 100; step += 1) {
    const row = db
      .prepare(`SELECT end_reason FROM sessions WHERE id = ?`)
      .get(current) as { end_reason?: unknown } | undefined;
    if (row?.end_reason !== 'compression') break;
    const child = db
      .prepare(
        `SELECT child.id
         FROM sessions parent
         JOIN sessions child ON child.parent_session_id = parent.id
         WHERE parent.id = ?
           AND parent.end_reason = 'compression'
           AND COALESCE(child.source, '') != 'tool'
           AND json_extract(child.model_config, '$._branched_from') IS NULL
           AND json_extract(child.model_config, '$._delegate_from') IS NULL
           AND json_extract(child.model_config, '$._reset_from') IS NULL
         ORDER BY
           CASE
             WHEN child.end_reason = 'compression' THEN 0
             WHEN child.ended_at IS NULL THEN 1
             ELSE 2
           END,
           child.started_at DESC,
           child.id DESC
         LIMIT 1`,
      )
      .get(current) as { id?: unknown } | undefined;
    if (typeof child?.id !== 'string' || !child.id || seen.has(child.id)) {
      break;
    }
    seen.add(child.id);
    current = child.id;
  }
  return current;
}

function parseTokenCount(raw: string | undefined): number | undefined {
  if (!raw) return undefined;
  const value = Number(raw.replace(/,/g, ''));
  return Number.isFinite(value) && value >= 0 ? value : undefined;
}
