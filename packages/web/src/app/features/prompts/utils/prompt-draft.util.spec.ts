import { describe, expect, it } from 'vitest';
import type { EditablePromptArg } from '@features/prompts/services/prompt-tabs.service';
import {
  findPlaceholderNames,
  findUnusedArgs,
  syncEditableArgsFromBody,
} from './prompt-draft.util';

function arg(name: string, key = name): EditablePromptArg {
  return {
    key,
    name,
    label: name,
    description: '',
    defaultValue: '',
    hasDefault: false,
    required: true,
    placeholder: '',
    variadic: false,
  };
}

describe('prompt-draft utils', () => {
  it('collects placeholder names from the body', () => {
    const names = findPlaceholderNames('Hi {{name}} and {{ team? }} and {{x:1}}');
    expect([...names].sort()).toEqual(['name', 'team', 'x']);
  });

  it('flags args not referenced in the body', () => {
    const args = [arg('name'), arg('unused'), arg('  spaced  ')];
    const unused = findUnusedArgs('Hello {{name}}', args);
    expect(unused.map((a) => a.key)).toEqual(['unused', '  spaced  ']);
  });

  it('reports removed unused args when syncing placeholders from body', () => {
    const args = [arg('name'), arg('stale')];
    const result = syncEditableArgsFromBody('Hi {{name}}', args);
    expect(result.found).toBe(1);
    expect(result.args.map((a) => a.name)).toEqual(['name']);
    expect(result.removed.map((a) => a.name)).toEqual(['stale']);
  });

  it('keeps args untouched when the body has no placeholders', () => {
    const args = [arg('name')];
    const result = syncEditableArgsFromBody('No placeholders here', args);
    expect(result.found).toBe(0);
    expect(result.args.map((a) => a.name)).toEqual(['name']);
    expect(result.removed).toEqual([]);
  });
});
