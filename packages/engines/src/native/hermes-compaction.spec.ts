import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import {
  extractHermesCompactionSummary,
  parseHermesCompressionFeedback,
  readHermesCompactionSummary,
} from './hermes-compaction.js';

const COMPRESSED_REPLY =
  'Compressed: 105 → 102 messages\nApprox request size: ~66,157 → ~37,180 tokens';
const SUMMARY_ROW = [
  '[PRIOR CONTEXT — for reference only; not a new message]',
  '',
  '[END OF PRIOR CONTEXT — COMPACTION SUMMARY BELOW]',
  '',
  '[CONTEXT COMPACTION — REFERENCE ONLY] Earlier turns were compacted into the summary below.',
  '## Goal',
  'Verify TLS',
  '',
  '--- END OF CONTEXT SUMMARY — respond to the message below, not the summary above ---',
].join('\n');

describe('parseHermesCompressionFeedback', () => {
  it('parses token counts and success from the /compress reply', () => {
    expect(parseHermesCompressionFeedback(COMPRESSED_REPLY)).toEqual({
      success: true,
      tokensBefore: 66157,
      tokensAfter: 37180,
    });
  });

  it('parses unchanged and failed replies', () => {
    expect(
      parseHermesCompressionFeedback(
        'No changes from compression: 4 messages\nApprox request size: ~1,500 tokens (unchanged)',
      ),
    ).toEqual({ success: false, tokensBefore: 1500 });
    expect(
      parseHermesCompressionFeedback(
        'Compression aborted: 105 messages preserved\nApprox request size: ~66,157 tokens (unchanged)',
      ),
    ).toEqual({ success: false, tokensBefore: 66157 });
    expect(parseHermesCompressionFeedback('Context compressed.')).toBeUndefined();
  });
});

describe('extractHermesCompactionSummary', () => {
  it('strips the merged-tail wrapper, preamble, and end marker', () => {
    expect(extractHermesCompactionSummary(SUMMARY_ROW)).toBe(
      '## Goal\nVerify TLS',
    );
  });
});

describe('readHermesCompactionSummary', () => {
  it('reads the latest persisted summary and follows compression continuations', () => {
    const home = mkdtempSync(join(tmpdir(), 'hermes-compaction-'));
    try {
      const db = new DatabaseSync(join(home, 'state.db'));
      db.exec(`
        CREATE TABLE sessions (
          id TEXT PRIMARY KEY,
          parent_session_id TEXT,
          end_reason TEXT,
          source TEXT,
          model_config TEXT,
          started_at REAL,
          ended_at REAL
        );
        CREATE TABLE messages (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          session_id TEXT,
          content TEXT,
          _compressed_summary INTEGER DEFAULT 0
        );
      `);
      db.prepare(
        `INSERT INTO sessions (id, end_reason, source, started_at)
         VALUES (?, ?, ?, ?)`,
      ).run('local-root', 'compression', 'acp', 1);
      db.prepare(
        `INSERT INTO sessions (id, parent_session_id, end_reason, source, started_at)
         VALUES (?, ?, ?, ?, ?)`,
      ).run('local-tip', 'local-root', null, 'acp', 2);
      db.prepare(
        `INSERT INTO messages (session_id, content, _compressed_summary)
         VALUES (?, ?, 1)`,
      ).run('local-tip', SUMMARY_ROW);
      db.close();

      expect(
        readHermesCompactionSummary('local-root', COMPRESSED_REPLY, {
          HERMES_HOME: home,
        }),
      ).toEqual({
        summary: '## Goal\nVerify TLS',
        tokensBefore: 66157,
      });

      expect(
        readHermesCompactionSummary(
          'local-root',
          'Compression aborted: 105 messages preserved\nApprox request size: ~66,157 tokens (unchanged)',
          { HERMES_HOME: home },
        ),
      ).toBeUndefined();
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
