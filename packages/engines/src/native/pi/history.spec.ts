import { mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { extractLegacyPiUuid, readPiSessionHistory } from './index.js';

describe('Pi history reader', () => {
  it('extracts Pi JSONL toolCall input, toolResult output, and duration', () => {
    const dir = mkdtempSync(join(tmpdir(), 'morse-pi-hist-'));
    try {
      const file = join(dir, '2026-12-14_pi-1.jsonl');
      const lines = [
        JSON.stringify({
          type: 'message',
          id: 'u1',
          timestamp: '2026-12-14T10:00:00.000Z',
          message: { role: 'user', content: 'Read file' },
        }),
        JSON.stringify({
          type: 'message',
          id: 'a1',
          timestamp: '2026-12-14T10:00:01.000Z',
          message: {
            role: 'assistant',
            timestamp: 1000,
            content: [
              {
                type: 'toolCall',
                id: 'tc-1',
                name: 'read',
                arguments: { path: '/tmp/foo.ts' },
              },
            ],
          },
        }),
        JSON.stringify({
          type: 'message',
          id: 'tr1',
          timestamp: '2026-12-14T10:00:02.250Z',
          message: {
            role: 'toolResult',
            toolCallId: 'tc-1',
            isError: false,
            timestamp: 2250,
            content: [{ type: 'text', text: 'export const x = 1;' }],
          },
        }),
      ];
      writeFileSync(file, lines.join('\n'), 'utf8');

      const history = readPiSessionHistory('pi-1', { file });
      expect(history).toBeDefined();
      const step = history!.messages[1]!.steps![0]!;
      expect(step).toMatchObject({
        id: 'tc-1',
        kind: 'tool',
        title: 'Read',
        preview: '/tmp/foo.ts',
        output: 'export const x = 1;',
        status: 'completed',
        startedAt: 1000,
        durationMs: 1250,
      });
      expect(step.input).toContain('"/tmp/foo.ts"');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('does not report streaming for a finished turn whose earlier tool call was never answered', () => {
    const dir = mkdtempSync(join(tmpdir(), 'morse-pi-steered-'));
    try {
      const file = join(dir, '2027-01-01_pi-steered.jsonl');
      const lines = [
        JSON.stringify({
          type: 'message',
          id: 'u1',
          timestamp: '2027-01-01T14:55:27.764Z',
          message: { role: 'user', content: [{ type: 'text', text: 'check jellyfin' }] },
        }),
        JSON.stringify({
          type: 'message',
          id: 'a1',
          timestamp: '2027-01-01T14:55:33.682Z',
          message: {
            role: 'assistant',
            timestamp: 1798815333682,
            content: [
              { type: 'thinking', thinking: 'Checking the quadlet.' },
              { type: 'toolCall', id: 'call-abandoned', name: 'bash', arguments: { command: 'systemctl status jellyfin' } },
            ],
          },
        }),
        // The user steers mid-tool: pi drops the call without writing a result.
        JSON.stringify({
          type: 'message',
          id: 'u2',
          timestamp: '2027-01-01T14:56:11.083Z',
          message: { role: 'user', content: [{ type: 'text', text: 'never mind' }] },
        }),
        JSON.stringify({
          type: 'message',
          id: 'a2',
          timestamp: '2027-01-01T14:56:57.552Z',
          message: {
            role: 'assistant',
            timestamp: 1798815417552,
            content: [{ type: 'text', text: 'Stopped.' }],
          },
        }),
      ];
      writeFileSync(file, lines.join('\n'), 'utf8');

      const history = readPiSessionHistory('pi-steered', { file });

      expect(history?.streaming).toBeUndefined();
      expect(
        history?.messages[1]?.steps?.find((step) => step.id === 'call-abandoned'),
      ).toMatchObject({
        id: 'call-abandoned',
        status: 'failed',
      });
      expect(history?.messages.at(-1)?.text).toBe('Stopped.');

      // Reading later must not change the answer: the transcript is the truth.
      const elevenMinutesLater = new Date(Date.now() + 11 * 60_000);
      utimesSync(file, elevenMinutesLater, elevenMinutesLater);
      expect(readPiSessionHistory('pi-steered', { file })).toEqual(history);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('extracts UUID from legacy Pi jsonl paths', () => {
    expect(
      extractLegacyPiUuid(
        '/home/user/.pi/agent/sessions/--proj--/2026-10-02T05-35-04-654Z_01a0fb1b-e5ce-713d-a5f4-c41571605d63.jsonl',
      ),
    ).toBe('01a0fb1b-e5ce-713d-a5f4-c41571605d63');
    expect(extractLegacyPiUuid('ses_abc123')).toBeUndefined();
  });
});
