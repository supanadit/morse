import { describe, expect, it } from 'vitest';
import { formatToolTitle } from './tool-title.js';

describe('formatToolTitle', () => {
  it('maps common tool names and kinds to concise action titles', () => {
    expect(formatToolTitle('bash')).toBe('Run');
    expect(formatToolTitle('execute')).toBe('Run');
    expect(formatToolTitle('shell')).toBe('Run');
    expect(formatToolTitle('run_command')).toBe('Run');
    expect(formatToolTitle('read')).toBe('Read');
    expect(formatToolTitle('edit')).toBe('Edit');
    expect(formatToolTitle('write')).toBe('Write');
    expect(formatToolTitle('grep')).toBe('Search');
    expect(formatToolTitle('glob')).toBe('Find');
  });

  it('matches aliases case-insensitively and capitalizes unknown names', () => {
    expect(formatToolTitle('BASH')).toBe('Run');
    expect(formatToolTitle('notebook')).toBe('Notebook');
    expect(formatToolTitle('Notebook')).toBe('Notebook');
    expect(formatToolTitle('x')).toBe('X');
    expect(formatToolTitle('')).toBe('');
  });
});
