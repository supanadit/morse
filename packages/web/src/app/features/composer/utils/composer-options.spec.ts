import { describe, expect, it } from 'vitest';
import {
  buildModelDropdownOptions,
  computeAttachmentWarnings,
  filterPaletteCommands,
  formatContextLimit,
  mediaKindOf,
  mergePaletteCommands,
} from './composer-options';

describe('composer-options', () => {
  it('detects attachment media kinds and formats context limits', () => {
    expect(mediaKindOf({ id: '1', name: 'a.png', mimeType: 'image/png', size: 10, dataUrl: '' })).toBe('image');
    expect(mediaKindOf({ id: '2', name: 'a.txt', mimeType: 'text/plain', size: 10, dataUrl: '' })).toBeUndefined();
    expect(formatContextLimit(200_000)).toBe('200k');
    expect(formatContextLimit(1_500_000)).toBe('1.5M');
    expect(formatContextLimit(0)).toBeUndefined();
  });

  it('warns when model or ACP agent rejects attached media', () => {
    const warnings = computeAttachmentWarnings(
      [{ id: '1', name: 'a.png', mimeType: 'image/png', size: 10, dataUrl: '' }],
      { id: 'm1', label: 'Model One', capabilities: ['image'] },
      { promptMedia: { image: false } } as never,
      'Codex',
    );
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('Codex ACP agent does not support image input');
  });

  it('strips provider prefix from model labels when grouping', () => {
    const options = buildModelDropdownOptions([
      { id: 'openai/gpt-5', label: 'openai/gpt-5', contextWindow: 128_000 },
    ]);
    expect(options[0]?.group).toBe('openai');
    expect(options[0]?.label).toBe('gpt-5');
    expect(options[0]?.meta).toBe('128k');
  });

  it('ranks slash commands by prefix, name substring, then description', () => {
    const commands = [
      { name: 'help', description: 'Show compact tips' },
      { name: 'recompact', description: 'Redo' },
      { name: 'compact', description: 'Shrink context' },
    ];
    expect(filterPaletteCommands(commands, 'compact').map((c) => c.name)).toEqual([
      'compact',
      'recompact',
      'help',
    ]);
  });

  it('merges prompt templates ahead of engine commands with project overriding global', () => {
    const merged = mergePaletteCommands(
      [],
      [{ name: 'review', description: 'Engine review' }],
      [
        {
          id: 'global:review',
          name: 'review',
          description: 'Global review',
          argumentHint: '<target>',
          args: [],
          body: 'global',
          source: 'morse',
          scope: 'global',
          editable: true,
        },
        {
          id: 'project:review',
          name: 'review',
          description: 'Project review',
          argumentHint: '<pr>',
          args: [],
          body: 'project',
          source: 'pi',
          scope: 'project',
          editable: true,
        },
      ],
    );
    const review = merged.find((c) => c.name === 'review');
    expect(review?.description).toBe('Project review');
    expect(review?.inputHint).toBe('<pr>');
    expect(review?.template?.scope).toBe('project');
  });
});
