import { describe, expect, it } from 'vitest';
import {
  findMissingRequiredArgs,
  mapInlineArgsToValues,
  renderPromptTemplate,
  splitShellArgs,
} from '@morse/protocol';
import {
  detectPromptTemplateSource,
  normalizeMorseTemplate,
  normalizeOpenCodeTemplate,
  normalizePiTemplate,
  normalizePromptTemplate,
  parseArgumentHint,
  parseFrontmatter,
  serializePromptTemplate,
} from './normalize.js';

describe('prompt template normalization & rendering', () => {
  it('splits shell-style arguments with quotes and escapes', () => {
    expect(splitShellArgs('Button "click handler" \'dark mode\' a\\ b')).toEqual([
      'Button',
      'click handler',
      'dark mode',
      'a b',
    ]);
    expect(splitShellArgs('')).toEqual([]);
    expect(splitShellArgs('   ')).toEqual([]);
  });

  it('parses frontmatter with description, argument-hint, and arguments', () => {
    const raw = `---
description: "Review: pull request #1"
argument-hint: "<PR-URL> [focus]"
arguments:
  - name: pr_url
    label: PR URL
    description: Full URL of the PR
    required: true
    position: 1
  - name: focus
    label: Focus Area
    default: "5"
    required: false
    variadic: true
    inputType: code
    codeLanguage: bash
    position: 2
---
Review {{pr_url}} with focus {{focus}}.`;
    const parsed = parseFrontmatter(raw);
    expect(parsed.description).toBe('Review: pull request #1');
    expect(parsed.argumentHint).toBe('<PR-URL> [focus]');
    expect(parsed.args).toEqual([
      {
        name: 'pr_url',
        label: 'PR URL',
        description: 'Full URL of the PR',
        required: true,
        position: 1,
      },
      {
        name: 'focus',
        label: 'Focus Area',
        defaultValue: '5',
        required: false,
        variadic: true,
        inputType: 'code',
        codeLanguage: 'bash',
        position: 2,
      },
    ]);
    expect(parsed.body).toBe('Review {{pr_url}} with focus {{focus}}.');
  });

  it('round-trips templates through serializePromptTemplate', () => {
    const original = normalizeMorseTemplate(
      `---
description: "Summarize: concise output"
arguments:
  - name: count
    label: Bullet Count
    default: "5"
    required: false
  - name: topic
    label: Topic
    required: true
    description: Subject to summarize
---
Summarize {{topic}} in {{count}} bullet points.`,
      { name: 'summary', scope: 'global' },
    );

    const serialized = serializePromptTemplate(original);
    const reparsed = normalizeMorseTemplate(serialized, {
      name: 'summary',
      scope: 'global',
    });

    expect(reparsed.description).toBe(original.description);
    expect(reparsed.body).toBe(original.body);
    expect(reparsed.args).toEqual(original.args);
    expect(reparsed.argumentHint).toBe('[Bullet Count] <Topic>');
  });

  it('parses Pi argument-hint tokens into required/optional/variadic metadata', () => {
    expect(parseArgumentHint('<PR-URL> [focus] [extra...]')).toEqual([
      { label: 'PR-URL', required: true, variadic: false },
      { label: 'focus', required: false, variadic: false },
      { label: 'extra', required: false, variadic: true },
    ]);
  });

  it('normalizes Pi templates with defaults, slices, and argument hints', () => {
    const raw = `---
description: Summarize the current context
argument-hint: "[count] [directives...]"
---
Please summarize in \${1:-5} bullet points.
Repeat count: $1.
Additional directives: \${@:2:-none}.`;

    const normalized = normalizePiTemplate(raw, {
      name: 'summary',
      scope: 'global',
    });

    expect(normalized.source).toBe('pi');
    expect(normalized.id).toBe('pi:global:summary');
    expect(normalized.body).toBe(
      'Please summarize in {{count}} bullet points.\nRepeat count: {{count}}.\nAdditional directives: {{directives}}.',
    );
    expect(normalized.args).toEqual([
      {
        name: 'count',
        label: 'count',
        defaultValue: '5',
        required: false,
        position: 1,
      },
      {
        name: 'directives',
        label: 'directives',
        defaultValue: 'none',
        required: false,
        variadic: true,
        position: 2,
      },
    ]);

    expect(renderPromptTemplate(normalized, {})).toBe(
      'Please summarize in 5 bullet points.\nRepeat count: 5.\nAdditional directives: none.',
    );
    expect(
      renderPromptTemplate(normalized, { count: '   ', directives: 'focus on auth' }),
    ).toBe(
      'Please summarize in 5 bullet points.\nRepeat count: 5.\nAdditional directives: focus on auth.',
    );
  });

  it('handles Pi slice length ${@:N:L} when mapping inline args', () => {
    const normalized = normalizePiTemplate(
      'First: $1 | Pair: ${@:2:2:-n/a} | Tail: ${@:4:-end}',
      { name: 'slice' },
    );
    const values = mapInlineArgsToValues(normalized, 'one two three four five');
    expect(values).toEqual({
      arg_1: 'one',
      args_2: 'two three',
      args_4: 'four five',
    });
    expect(renderPromptTemplate(normalized, values)).toBe(
      'First: one | Pair: two three | Tail: four five',
    );
  });

  it('normalizes OpenCode templates with $ARGUMENTS', () => {
    const raw = `---
description: Review code for correctness
agent: plan
---
Review $ARGUMENTS. Report bugs first.`;
    expect(detectPromptTemplateSource(raw)).toBe('opencode');
    const normalized = normalizeOpenCodeTemplate(raw, { name: 'review' });
    expect(normalized.source).toBe('opencode');
    expect(normalized.body).toBe('Review {{arguments}}. Report bugs first.');
    expect(normalized.args).toEqual([
      {
        name: 'arguments',
        label: 'Arguments',
        required: true,
        variadic: true,
        position: 1,
      },
    ]);
  });

  it('auto-normalizes pasted Pi syntax through normalizePromptTemplate and normalizeMorseTemplate', () => {
    const raw = `---
description: Component generator
argument-hint: "<name> [behavior]"
---
Create component $1 with behavior \${2:-default click}.`;
    const viaAuto = normalizePromptTemplate(raw, {
      name: 'component',
      source: 'auto',
    });
    const viaMorse = normalizeMorseTemplate(raw, { name: 'component' });
    expect(viaAuto.source).toBe('pi');
    expect(viaMorse.source).toBe('pi');
    expect(viaAuto.body).toBe(
      'Create component {{name}} with behavior {{behavior}}.',
    );
    expect(viaAuto.args).toHaveLength(2);
    expect(findMissingRequiredArgs(viaAuto, {})).toHaveLength(1);
    expect(findMissingRequiredArgs(viaAuto, { name: 'Button' })).toHaveLength(0);
  });

  it('normalizes inline Morse placeholder defaults and optional markers', () => {
    const normalized = normalizeMorseTemplate(
      'Check {{target}} for {{focus:correctness}} {{extra?}}.',
      { name: 'check' },
    );
    expect(normalized.source).toBe('morse');
    expect(normalized.body).toBe('Check {{target}} for {{focus}} {{extra}}.');
    expect(normalized.args).toEqual([
      { name: 'target', label: 'Target', required: true, position: 1 },
      {
        name: 'focus',
        label: 'Focus',
        defaultValue: 'correctness',
        required: false,
        position: 2,
      },
      { name: 'extra', label: 'Extra', required: false, position: 3 },
    ]);
    // Ensure `$&` in user values is treated literally, not as a regex replacement pattern.
    expect(
      renderPromptTemplate(normalized, { target: 'a$&b', focus: '' }),
    ).toBe('Check a$&b for correctness .');
  });
});
