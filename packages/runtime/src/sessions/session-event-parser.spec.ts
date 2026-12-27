import type { SessionMessage } from '@morse/protocol';
import { describe, expect, it } from 'vitest';
import {
  appendThoughtStep,
  applyUsageUpdate,
  compactMessageForWire,
  extractUpdateImage,
  extractUpdateKind,
  extractUpdateText,
  markRunningThoughtsCompleted,
  upsertToolStep,
  type UsageUpdateTarget,
} from './session-event-parser.js';
import {
  canonicalCwdKey,
  extractEnginePromptMedia,
  formatDisplayPrompt,
  formatEnginePrompt,
  formatTurnPreview,
  normalizeDisplayCwd,
  stripSegmentIdPrefix,
} from './session-formatting.js';

const baseAssistant = (): SessionMessage => ({
  id: 'a1',
  role: 'assistant',
  text: '',
  createdAt: '2026-12-27T00:00:00.000Z',
});

describe('session-event-parser', () => {
  it('extracts update kind, text, and inline images', () => {
    expect(extractUpdateKind({ sessionUpdate: 'tool_call' })).toBe('tool_call');
    expect(extractUpdateKind({ type: 'agent_message_chunk' })).toBe(
      'agent_message_chunk',
    );
    expect(extractUpdateText({ text: 'hello' })).toBe('hello');
    expect(extractUpdateText({ content: { text: 'nested' } })).toBe('nested');
    const img = extractUpdateImage({
      content: { type: 'image', mimeType: 'image/webp', data: 'AAAA' },
    });
    expect(img).toMatchObject({
      mimeType: 'image/webp',
      name: 'image.webp',
      dataUrl: 'data:image/webp;base64,AAAA',
    });
  });

  it('tracks thought and tool step lifecycle including exit codes', () => {
    const msg = baseAssistant();
    appendThoughtStep(msg, 'Checking ', 'running', 100);
    appendThoughtStep(msg, 'files', 'running', 120);
    markRunningThoughtsCompleted(msg, 250);
    expect(msg.steps?.[0]).toMatchObject({
      kind: 'thought',
      content: 'Checking files',
      status: 'completed',
      durationMs: 150,
    });

    upsertToolStep(
      msg,
      {
        toolCallId: 't1',
        kind: 'execute',
        title: 'run npm test',
        rawInput: { command: 'npm test' },
      },
      true,
      1000,
    );
    upsertToolStep(
      msg,
      {
        toolCallId: 't1',
        status: 'failed',
        _meta: {
          terminal_output: { data: 'boom' },
          terminal_exit: { exit_code: 1 },
        },
      },
      false,
      1400,
    );

    const tool = msg.steps?.find((s) => s.id === 't1');
    expect(tool).toMatchObject({
      title: 'Run',
      preview: 'npm test',
      status: 'failed',
      durationMs: 400,
    });
    expect(tool?.output).toContain('boom');
    expect(tool?.output).toContain('Command exited with code 1');
  });

  it('accumulates usage updates and cost metrics', () => {
    const target: UsageUpdateTarget = {};
    applyUsageUpdate(target, { used: 1200, size: 100000, cost: { amount: 0.05 } });
    applyUsageUpdate(target, { usage: { inputTokens: 100, outputTokens: 50 } });
    applyUsageUpdate(target, { usage: { inputTokens: 20, outputTokens: 10 } });
    expect(target.usage).toEqual({
      contextTokens: 1200,
      contextWindow: 100000,
      cost: 0.05,
      inputTokens: 120,
      outputTokens: 60,
    });
    expect(target.sawContextUsedInTurn).toBe(true);
  });

  it('compacts messages with segments for wire transport without losing data', () => {
    const msg = baseAssistant();
    msg.thinking = 'pondering';
    appendThoughtStep(msg, 'pondering', 'completed', 100);
    upsertToolStep(msg, { toolCallId: 't1', title: 'Read', status: 'completed' }, true, 200);

    const compacted = compactMessageForWire(msg);
    expect(compacted.steps).toBeUndefined();
    expect(compacted.thinking).toBeUndefined();
    expect(compacted.segments).toHaveLength(1);
    expect(compacted.segments?.[0]).toMatchObject({
      kind: 'steps',
      steps: [
        { kind: 'thought', content: 'pondering' },
        { id: 't1', kind: 'tool', title: 'Read' },
      ],
    });

    // Messages without segments keep legacy steps/thinking intact.
    const legacy: SessionMessage = {
      ...baseAssistant(),
      thinking: 'raw thought',
      steps: [{ id: 's1', kind: 'tool', title: 'Run', status: 'completed' }],
    };
    const legacyWire = compactMessageForWire(legacy);
    expect(legacyWire.thinking).toBe('raw thought');
    expect(legacyWire.steps).toHaveLength(1);
  });
});

describe('session-formatting', () => {
  it('formats display prompts, engine prompts, media, and turn previews', () => {
    const attachments = [
      {
        id: '1',
        name: 'shot.png',
        mimeType: 'image/png',
        size: 12,
        dataUrl: 'data:image/png;base64,QUJD',
      },
      {
        id: '2',
        name: 'src/index.ts',
        mimeType: 'text/typescript',
        size: 20,
        textContent: 'export const x = 1;',
      },
    ];

    expect(formatDisplayPrompt('Check this', attachments)).toBe(
      '`📎 src/index.ts`\n\nCheck this',
    );
    expect(extractEnginePromptMedia(attachments)).toEqual([
      {
        kind: 'image',
        mimeType: 'image/png',
        data: 'QUJD',
        name: 'shot.png',
      },
    ]);
    expect(formatEnginePrompt('Check this', attachments)).toContain(
      '<attached_file name="src/index.ts"',
    );
    expect(formatTurnPreview('', attachments)).toBe('1 image, 1 file');
    expect(formatTurnPreview('`📎 src/a.ts` Fix bug')).toBe('Fix bug');
  });

  it('normalizes Windows/POSIX cwds and strips segment id prefixes', () => {
    expect(normalizeDisplayCwd('/f:/repo/app/')).toBe('F:\\repo\\app');
    expect(normalizeDisplayCwd('/home/dev/repo/')).toBe('/home/dev/repo');
    expect(canonicalCwdKey('F:\\Repo\\App\\')).toBe('f:/repo/app');
    expect(canonicalCwdKey('/f:/repo/app')).toBe('f:/repo/app');
    expect(stripSegmentIdPrefix('seg2:abc')).toBe('abc');
  });
});
