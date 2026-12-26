import { HighlightStyle } from '@codemirror/language';
import { tags as t } from '@lezer/highlight';

/** CSS custom properties consumed by the CodeMirror highlight theme. */
export const VIEWER_THEME_TOKENS = [
  '--syntax-keyword',
  '--syntax-string',
  '--syntax-number',
  '--syntax-type',
  '--syntax-fn',
  '--syntax-comment',
  '--syntax-punct',
  '--text-primary',
  '--danger',
] as const;

/**
 * CodeMirror highlight style mapped directly onto Morse CSS tokens so file tabs
 * and transcript highlight.js blocks share one cohesive palette in dark & light modes.
 */
export const morseHighlightStyle = HighlightStyle.define([
  {
    tag: [
      t.keyword,
      t.controlKeyword,
      t.moduleKeyword,
      t.operatorKeyword,
      t.definitionKeyword,
      t.modifier,
      t.bool,
      t.null,
      t.unit,
      t.tagName,
      t.angleBracket,
      t.annotation,
      t.macroName,
      t.processingInstruction,
    ],
    color: 'var(--syntax-keyword)',
  },
  { tag: [t.heading], color: 'var(--syntax-keyword)', fontWeight: '600' },
  {
    tag: [
      t.string,
      t.special(t.string),
      t.character,
      t.attributeValue,
      t.regexp,
      t.escape,
    ],
    color: 'var(--syntax-string)',
  },
  {
    tag: [t.number, t.integer, t.float, t.atom, t.constant(t.variableName), t.labelName],
    color: 'var(--syntax-number)',
  },
  {
    tag: [
      t.typeName,
      t.className,
      t.namespace,
      t.definition(t.typeName),
      t.standard(t.typeName),
    ],
    color: 'var(--syntax-type)',
  },
  {
    tag: [
      t.function(t.variableName),
      t.function(t.propertyName),
      t.definition(t.function(t.variableName)),
      t.function(t.definition(t.variableName)),
      t.standard(t.function(t.variableName)),
      t.url,
    ],
    color: 'var(--syntax-fn)',
  },
  {
    tag: [t.comment, t.lineComment, t.blockComment, t.docComment, t.quote],
    color: 'var(--syntax-comment)',
    fontStyle: 'italic',
  },
  {
    tag: [t.punctuation, t.bracket, t.separator, t.operator, t.derefOperator, t.meta],
    color: 'var(--syntax-punct)',
  },
  {
    tag: [
      t.variableName,
      t.propertyName,
      t.definition(t.variableName),
      t.definition(t.propertyName),
    ],
    color: 'var(--text-primary)',
  },
  { tag: [t.invalid], color: 'var(--danger)' },
  { tag: t.emphasis, fontStyle: 'italic' },
  { tag: t.strong, fontWeight: '600' },
  { tag: t.strikethrough, textDecoration: 'line-through' },
]);
