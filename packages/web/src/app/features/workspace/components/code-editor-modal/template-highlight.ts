import { RangeSetBuilder } from '@codemirror/state';
import {
  Decoration,
  type DecorationSet,
  type EditorView,
  ViewPlugin,
  type ViewUpdate,
} from '@codemirror/view';

const MORSE_VAR_RE = /\{\{\s*[A-Za-z0-9_-]+(?:\?|:[^}]*)?\s*\}\}/g;
const EXTERNAL_VAR_RE =
  /\$\{(?:@(?::\d+(?::\d+)?)?(?::-([^}]*))?|ARGUMENTS(?::-([^}]*))?|\d+(?::-([^}]*))?)\}|\$(?:ARGUMENTS|@|\d+)\b/g;

const morseMark = Decoration.mark({ class: 'cm-tpl-var' });
const morseBraceMark = Decoration.mark({ class: 'cm-tpl-brace' });
const morseNameMark = Decoration.mark({ class: 'cm-tpl-name' });
const morseDefaultMark = Decoration.mark({ class: 'cm-tpl-default' });
const externalMark = Decoration.mark({ class: 'cm-tpl-var-ext' });

function collectTemplateDecorations(view: EditorView): DecorationSet {
  const ranges: Array<{ from: number; to: number; deco: Decoration }> = [];

  for (const { from, to } of view.visibleRanges) {
    const text = view.state.doc.sliceString(from, to);

    MORSE_VAR_RE.lastIndex = 0;
    for (const match of text.matchAll(MORSE_VAR_RE)) {
      const start = from + (match.index ?? 0);
      const raw = match[0];
      const end = start + raw.length;
      ranges.push({ from: start, to: end, deco: morseMark });

      // Inner parts: braces muted, identifier bright, default/optional emerald.
      ranges.push({ from: start, to: start + 2, deco: morseBraceMark });
      ranges.push({ from: end - 2, to: end, deco: morseBraceMark });

      const inner = raw.slice(2, -2);
      const colonIdx = inner.indexOf(':');
      const qIdx = inner.endsWith('?') ? inner.length - 1 : -1;
      const innerStart = start + 2;

      if (colonIdx >= 0) {
        ranges.push({
          from: innerStart,
          to: innerStart + colonIdx,
          deco: morseNameMark,
        });
        ranges.push({
          from: innerStart + colonIdx,
          to: end - 2,
          deco: morseDefaultMark,
        });
      } else if (qIdx >= 0) {
        ranges.push({
          from: innerStart,
          to: innerStart + qIdx,
          deco: morseNameMark,
        });
        ranges.push({
          from: innerStart + qIdx,
          to: end - 2,
          deco: morseDefaultMark,
        });
      } else {
        ranges.push({
          from: innerStart,
          to: end - 2,
          deco: morseNameMark,
        });
      }
    }

    EXTERNAL_VAR_RE.lastIndex = 0;
    for (const match of text.matchAll(EXTERNAL_VAR_RE)) {
      const start = from + (match.index ?? 0);
      const end = start + match[0].length;
      ranges.push({ from: start, to: end, deco: externalMark });
    }
  }

  // RangeSetBuilder requires ascending (from, startSide, to).
  ranges.sort((a, b) => a.from - b.from || b.to - a.to);

  const builder = new RangeSetBuilder<Decoration>();
  for (const r of ranges) {
    if (r.to > r.from) {
      builder.add(r.from, r.to, r.deco);
    }
  }
  return builder.finish();
}

/**
 * CodeMirror 6 extension that renders prompt template placeholders
 * (`{{name}}`, `{{name:default}}`, `{{name?}}`, and Pi/OpenCode `$1`,
 * `${1:-default}`, `$@`, `$ARGUMENTS`) as distinct inline pill tokens.
 */
export const templatePlaceholderHighlight = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;

    constructor(view: EditorView) {
      this.decorations = collectTemplateDecorations(view);
    }

    update(update: ViewUpdate): void {
      if (update.docChanged || update.viewportChanged) {
        this.decorations = collectTemplateDecorations(update.view);
      }
    }
  },
  {
    decorations: (v) => v.decorations,
  },
);
