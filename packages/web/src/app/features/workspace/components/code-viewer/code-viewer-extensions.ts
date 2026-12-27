import {
  EditorState,
  StateEffect,
  StateField,
  type Extension,
  type Range,
} from '@codemirror/state';
import {
  bracketMatching,
  foldGutter,
  foldKeymap,
  indentOnInput,
  indentUnit,
  syntaxHighlighting,
  syntaxTree,
} from '@codemirror/language';
import { highlightTree } from '@lezer/highlight';
import {
  defaultKeymap,
  history,
  historyKeymap,
  indentWithTab,
} from '@codemirror/commands';
import {
  highlightSelectionMatches,
  search,
  searchKeymap,
} from '@codemirror/search';
import {
  Decoration,
  EditorView,
  GutterMarker,
  ViewPlugin,
  crosshairCursor,
  drawSelection,
  gutter,
  highlightActiveLineGutter,
  keymap,
  lineNumbers,
  rectangularSelection,
  scrollPastEnd,
  type DecorationSet,
  type ViewUpdate,
} from '@codemirror/view';
import type { FileDiffGutterEntry } from '@features/workspace/utils/diff-parser';
import { clampLine } from './code-viewer-selection';
import { morseHighlightStyle } from './code-viewer-theme';

const BRACKET_TINTS = 5;
const STICKY_MAX = 3;
const STICKY_MIN_SPAN_LINES = 3;

const STICKY_SKIP_NODES = new Set([
  'Program',
  'Script',
  'Document',
  'SourceFile',
  'Block',
  'StatementBlock',
  'ClassBody',
  'ObjectType',
  'ArgList',
  'ParamList',
  'TypeArgList',
  'TypeParamList',
  'ParenthesizedExpression',
  'ExpressionStatement',
  'ExportDeclaration',
  'ArrayExpression',
  'TemplateString',
  'String',
  'BinaryExpression',
  'AssignmentExpression',
  'MemberExpression',
  'ConditionalExpression',
  'SequenceExpression',
  'ReturnStatement',
]);

export interface ViewerSetupOptions {
  readonly sticky?: boolean;
  readonly wrap?: boolean;
  readonly gutters?: boolean;
}

// --- Active caret row -------------------------------------------------------

const caretRowDecoration = Decoration.line({ class: 'cv-caret-row' });

function computeCaretRows(view: EditorView): DecorationSet {
  const out: Range<Decoration>[] = [];
  let lastFrom = -1;
  for (const range of view.state.selection.ranges) {
    const from = view.lineBlockAt(range.head).from;
    if (from > lastFrom) {
      out.push(caretRowDecoration.range(from));
      lastFrom = from;
    }
  }
  return Decoration.set(out, true);
}

export const caretRowExtension = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;
    constructor(view: EditorView) {
      this.decorations = computeCaretRows(view);
    }
    update(update: ViewUpdate) {
      if (update.docChanged || update.selectionSet || update.geometryChanged) {
        this.decorations = computeCaretRows(update.view);
      }
    }
  },
  { decorations: (plugin) => plugin.decorations },
);

// --- Smooth caret glide -----------------------------------------------------

function isPosVisible(view: EditorView, pos: number): boolean {
  const coords = view.coordsAtPos(pos);
  if (!coords) return false;
  const box = view.scrollDOM.getBoundingClientRect();
  return coords.top >= box.top && coords.bottom <= box.bottom;
}

const caretGlideExtension = ViewPlugin.fromClass(
  class {
    private enabled = false;
    constructor(private readonly view: EditorView) {}
    update(update: ViewUpdate) {
      const from = update.startState.selection;
      const to = update.state.selection;
      if (
        !update.selectionSet ||
        update.docChanged ||
        update.geometryChanged ||
        from.ranges.length !== to.ranges.length
      ) {
        this.toggle(false);
        return;
      }
      update.view.requestMeasure({
        key: this,
        read: (v) =>
          isPosVisible(v, from.main.head) && isPosVisible(v, to.main.head),
        write: (ok) => this.toggle(ok),
      });
    }
    private toggle(on: boolean) {
      if (on === this.enabled) return;
      this.enabled = on;
      this.view.scrollDOM
        .querySelector(':scope > .cm-cursorLayer')
        ?.classList.toggle('cv-caret-glide', on);
    }
  },
);

// --- Indent guides ----------------------------------------------------------

const guideCache = new Map<number, Decoration>();

function guideForDepth(depth: number): Decoration {
  let deco = guideCache.get(depth);
  if (!deco) {
    deco = Decoration.line({
      class: 'cv-guides',
      attributes: { style: `--cv-guides-depth:${depth}` },
    });
    guideCache.set(depth, deco);
  }
  return deco;
}

function computeGuides(view: EditorView): DecorationSet {
  const out: Range<Decoration>[] = [];
  const unit = Math.max(1, view.state.tabSize);
  for (const { from, to } of view.visibleRanges) {
    let pos = from;
    while (pos <= to) {
      const line = view.state.doc.lineAt(pos);
      const indent = /^[ \t]*/.exec(line.text)?.[0] ?? '';
      const depth = indent.includes('\t')
        ? indent.length
        : Math.floor(indent.length / unit);
      if (depth > 0) {
        out.push(guideForDepth(depth).range(line.from));
      }
      pos = line.to + 1;
    }
  }
  return Decoration.set(out, true);
}

const indentGuidesExtension = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;
    constructor(view: EditorView) {
      this.decorations = computeGuides(view);
    }
    update(update: ViewUpdate) {
      if (update.docChanged || update.viewportChanged) {
        this.decorations = computeGuides(update.view);
      }
    }
  },
  { decorations: (plugin) => plugin.decorations },
);

// --- Rainbow brackets -------------------------------------------------------

const bracketMarks = Array.from({ length: BRACKET_TINTS }, (_, i) =>
  Decoration.mark({ class: `cv-bracket-${i + 1}` }),
);
const OPENERS = '([{';
const CLOSERS = ')]}';
const LITERAL_NODE = /comment|string|regexp|template|character|quote/i;

export function computeBracketDecorations(state: EditorState): DecorationSet {
  const out: Range<Decoration>[] = [];
  let depth = 0;
  syntaxTree(state).iterate({
    enter: (node) => {
      if (node.to - node.from !== 1) return;
      const parent = node.node.parent;
      if (parent && LITERAL_NODE.test(parent.name)) return;
      const ch = state.sliceDoc(node.from, node.to);
      if (OPENERS.includes(ch)) {
        out.push(bracketMarks[depth % BRACKET_TINTS]!.range(node.from, node.to));
        depth += 1;
      } else if (CLOSERS.includes(ch)) {
        depth = Math.max(0, depth - 1);
        out.push(bracketMarks[depth % BRACKET_TINTS]!.range(node.from, node.to));
      }
    },
  });
  return Decoration.set(out, true);
}

const rainbowBracketsExtension = StateField.define<DecorationSet>({
  create: (state) => computeBracketDecorations(state),
  update: (value, tr) =>
    tr.docChanged ? computeBracketDecorations(tr.state) : value,
  provide: (field) => EditorView.decorations.from(field),
});

// --- Sticky scroll ----------------------------------------------------------

export interface StickyLine {
  readonly number: number;
  readonly endLine: number;
  readonly text: string;
}

export function enclosingDeclarations(
  state: EditorState,
  lineNumber: number,
): StickyLine[] {
  const line = state.doc.line(clampLine(lineNumber, state.doc.lines));
  if (line.number <= 1) return [];
  const indent = line.text.search(/\S/);
  const probePos = indent >= 0 ? line.from + indent : line.from;
  const byStart = new Map<number, StickyLine>();
  let node: ReturnType<ReturnType<typeof syntaxTree>['resolveInner']> | null =
    syntaxTree(state).resolveInner(probePos, 1);

  while (node) {
    if (!STICKY_SKIP_NODES.has(node.name) && node.to > probePos) {
      const start = state.doc.lineAt(node.from);
      const end = state.doc.lineAt(Math.max(node.from, node.to - 1));
      if (
        start.number < line.number &&
        end.number > line.number &&
        end.number - start.number >= STICKY_MIN_SPAN_LINES &&
        !/^[\s{}()[\],;]*$/.test(start.text)
      ) {
        const prev = byStart.get(start.number);
        if (!prev || end.number > prev.endLine) {
          byStart.set(start.number, {
            number: start.number,
            endLine: end.number,
            text: start.text,
          });
        }
      }
    }
    node = node.parent;
  }

  return [...byStart.values()]
    .sort((a, b) => a.number - b.number)
    .slice(0, STICKY_MAX);
}

function appendHighlightedLine(
  target: HTMLElement,
  state: EditorState,
  lineNumber: number,
): void {
  const line = state.doc.line(clampLine(lineNumber, state.doc.lines));
  const tree = syntaxTree(state);
  let cursor = line.from;
  highlightTree(
    tree,
    morseHighlightStyle,
    (from, to, classes) => {
      const start = Math.max(from, line.from);
      const end = Math.min(to, line.to);
      if (end <= start) return;
      if (start > cursor) {
        target.append(document.createTextNode(state.sliceDoc(cursor, start)));
      }
      const span = document.createElement('span');
      span.className = classes;
      span.textContent = state.sliceDoc(start, end);
      target.append(span);
      cursor = end;
    },
    line.from,
    line.to,
  );
  if (cursor < line.to) {
    target.append(document.createTextNode(state.sliceDoc(cursor, line.to)));
  }
}

const stickyScrollExtension = ViewPlugin.fromClass(
  class {
    readonly dom: HTMLElement;
    private lastKey = '';
    private lastTree: ReturnType<typeof syntaxTree> | null = null;
    private readonly onScroll = () => this.measure(this.view);

    constructor(readonly view: EditorView) {
      this.dom = document.createElement('div');
      this.dom.className = 'cv-sticky';
      this.dom.setAttribute('aria-label', 'Enclosing scopes');
      view.dom.appendChild(this.dom);
      view.scrollDOM.addEventListener('scroll', this.onScroll, { passive: true });
      this.measure(view);
    }

    update(update: ViewUpdate) {
      if (
        update.docChanged ||
        update.viewportChanged ||
        update.geometryChanged ||
        syntaxTree(update.startState) !== syntaxTree(update.state)
      ) {
        this.measure(update.view);
      }
    }

    private measure(view: EditorView) {
      view.requestMeasure({
        key: this,
        read: (cur) => {
          const scrollTop = cur.scrollDOM.scrollTop;
          if (scrollTop <= 1) {
            return [] as StickyLine[];
          }
          const rowHeight = Math.max(16, cur.defaultLineHeight);
          const lineAtY = (y: number) =>
            cur.state.doc.lineAt(cur.lineBlockAtHeight(Math.max(0, y)).from)
              .number;

          let scopes = enclosingDeclarations(cur.state, lineAtY(scrollTop + 2));
          if (scopes.length > 0) {
            const refined = enclosingDeclarations(
              cur.state,
              lineAtY(scrollTop + scopes.length * rowHeight + 2),
            );
            if (refined.length >= scopes.length) {
              scopes = refined;
            }
          }

          // Drop any scope whose opening line is still visible below the
          // preceding sticky rows, or whose closing line has scrolled up past
          // the sticky slot.
          const visible: StickyLine[] = [];
          for (const scope of scopes) {
            const slotTop = scrollTop + visible.length * rowHeight;
            const slotBottom = slotTop + rowHeight;
            const startBlock = cur.lineBlockAt(
              cur.state.doc.line(scope.number).from,
            );
            const endBlock = cur.lineBlockAt(
              cur.state.doc.line(scope.endLine).from,
            );
            if (startBlock.top < slotTop && endBlock.bottom > slotBottom) {
              visible.push(scope);
            }
          }
          return visible;
        },
        write: (lines) => this.paint(lines),
      });
    }

    private paint(lines: readonly StickyLine[]) {
      const numbers = this.dom.parentElement?.querySelector('.cm-lineNumbers');
      if (numbers) {
        this.dom.style.setProperty(
          '--cv-number-width',
          `${Math.round(numbers.getBoundingClientRect().width)}px`,
        );
      }
      const gitGutter = this.dom.parentElement?.querySelector('.cv-git-gutter');
      this.dom.style.setProperty(
        '--cv-git-width',
        gitGutter ? `${Math.round(gitGutter.getBoundingClientRect().width)}px` : '0px',
      );
      const fold = this.dom.parentElement?.querySelector('.cm-foldGutter');
      if (fold) {
        this.dom.style.setProperty(
          '--cv-fold-width',
          `${Math.round(fold.getBoundingClientRect().width)}px`,
        );
      }

      const tree = syntaxTree(this.view.state);
      const key = lines.map((line) => `${line.number}:${line.text}`).join('\n');
      if (key === this.lastKey && tree === this.lastTree) {
        return;
      }
      this.lastKey = key;
      this.lastTree = tree;

      if (lines.length === 0) {
        this.dom.replaceChildren();
        this.dom.style.display = 'none';
        return;
      }
      this.dom.style.display = '';
      this.dom.replaceChildren(
        ...lines.map((line) => {
          const row = document.createElement('button');
          row.type = 'button';
          row.className = 'cv-sticky-line';
          row.title = `Jump to line ${line.number}`;
          row.addEventListener('click', () => {
            const from = this.view.state.doc.line(
              clampLine(line.number, this.view.state.doc.lines),
            ).from;
            this.view.dispatch({
              effects: EditorView.scrollIntoView(from, {
                y: 'start',
                yMargin: 0,
              }),
            });
          });
          const num = document.createElement('span');
          num.className = 'cv-sticky-number';
          num.textContent = String(line.number);
          const text = document.createElement('span');
          text.className = 'cv-sticky-text';
          appendHighlightedLine(text, this.view.state, line.number);
          row.append(num, text);
          return row;
        }),
      );
    }

    destroy() {
      this.view.scrollDOM.removeEventListener('scroll', this.onScroll);
      this.dom.remove();
    }
  },
);

// --- Jump-to-line / range highlight -----------------------------------------

export interface JumpHighlightRange {
  readonly startLine: number;
  readonly endLine: number;
  readonly pulse: boolean;
}

const jumpLineDeco = Decoration.line({ class: 'cv-jump-line' });
const jumpLinePulseDeco = Decoration.line({
  class: 'cv-jump-line cv-jump-pulse',
});

export const setJumpHighlightEffect =
  StateEffect.define<JumpHighlightRange | null>();

function buildJumpDecorations(
  state: EditorState,
  range: JumpHighlightRange | null,
): DecorationSet {
  if (!range || state.doc.lines === 0) {
    return Decoration.none;
  }
  const start = clampLine(range.startLine, state.doc.lines);
  const end = clampLine(Math.max(start, range.endLine), state.doc.lines);
  const deco = range.pulse ? jumpLinePulseDeco : jumpLineDeco;
  const out: Range<Decoration>[] = [];
  for (let num = start; num <= end; num += 1) {
    out.push(deco.range(state.doc.line(num).from));
  }
  return Decoration.set(out, true);
}

export const flashExtension = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(value, tr) {
    for (const effect of tr.effects) {
      if (effect.is(setJumpHighlightEffect)) {
        return buildJumpDecorations(tr.state, effect.value);
      }
    }
    return value.map(tr.changes);
  },
  provide: (field) => EditorView.decorations.from(field),
});

/**
 * Scroll `startLine` into view and highlight the entire `[startLine..endLine]`
 * range with an initial pulse that settles into a readable line band.
 */
export function revealAndHighlightRange(
  view: EditorView,
  startLine: number,
  endLine?: number,
): JumpHighlightRange {
  const start = clampLine(startLine, view.state.doc.lines);
  const end = clampLine(
    Math.max(start, endLine ?? start),
    view.state.doc.lines,
  );
  const from = view.state.doc.line(start).from;
  const range: JumpHighlightRange = { startLine: start, endLine: end, pulse: true };
  view.dispatch({
    effects: [
      EditorView.scrollIntoView(from, { y: 'center' }),
      setJumpHighlightEffect.of(range),
    ],
  });
  return range;
}

// --- File-mode git diff gutter ----------------------------------------------

export const setGitGutterEffect =
  StateEffect.define<ReadonlyMap<number, FileDiffGutterEntry>>();

const gitGutterField = StateField.define<ReadonlyMap<number, FileDiffGutterEntry>>({
  create: () => new Map(),
  update(value, tr) {
    for (const effect of tr.effects) {
      if (effect.is(setGitGutterEffect)) {
        return effect.value;
      }
    }
    return value;
  },
});

class GitGutterMarker extends GutterMarker {
  constructor(readonly entry: FileDiffGutterEntry) {
    super();
  }

  override eq(other: GitGutterMarker): boolean {
    return (
      other.entry.change === this.entry.change &&
      other.entry.deletedAbove === this.entry.deletedAbove &&
      other.entry.deletedBelow === this.entry.deletedBelow
    );
  }

  override toDOM(): HTMLElement {
    const el = document.createElement('span');
    el.className = 'cv-git-marker';
    const tips: string[] = [];

    if (this.entry.change === 'added') {
      el.classList.add('cv-git-added');
      tips.push('Added lines');
    } else if (this.entry.change === 'modified') {
      el.classList.add('cv-git-modified');
      tips.push('Changed lines');
    }

    if (this.entry.deletedAbove) {
      el.classList.add('cv-git-del-above');
      const count = this.entry.deletedAbove;
      tips.push(count === 1 ? '1 removed line above' : `${count} removed lines above`);
    }

    if (this.entry.deletedBelow) {
      el.classList.add('cv-git-del-below');
      const count = this.entry.deletedBelow;
      tips.push(count === 1 ? '1 removed line' : `${count} removed lines`);
    }

    if (tips.length > 0) {
      el.title = tips.join(' · ');
      el.setAttribute('aria-label', el.title);
    }
    return el;
  }
}

const HAS_GIT_GUTTER_ATTRS: Record<string, string> = {
  class: 'cv-has-git-gutter',
};
const NO_GIT_GUTTER_ATTRS: Record<string, string> = {};

export const gitDiffGutterExtension: Extension = [
  gitGutterField,
  EditorView.editorAttributes.compute([gitGutterField], (state) =>
    state.field(gitGutterField).size > 0
      ? HAS_GIT_GUTTER_ATTRS
      : NO_GIT_GUTTER_ATTRS,
  ),
  gutter({
    class: 'cv-git-gutter',
    renderEmptyElements: false,
    lineMarker: (view, block) => {
      const markers = view.state.field(gitGutterField);
      if (markers.size === 0) return null;
      const lineNum = view.state.doc.lineAt(block.from).number;
      const entry = markers.get(lineNum);
      return entry ? new GitGutterMarker(entry) : null;
    },
    lineMarkerChange: (update: ViewUpdate) =>
      update.docChanged ||
      update.transactions.some((tr) =>
        tr.effects.some((effect) => effect.is(setGitGutterEffect)),
      ),
  }),
];

// --- In-file search highlights ----------------------------------------------

export const searchMatchDeco = Decoration.mark({ class: 'cv-find-match' });
export const searchCurrentMatchDeco = Decoration.mark({
  class: 'cv-find-match cv-find-match-current',
});
export const setSearchMatchesEffect = StateEffect.define<DecorationSet>();

export const searchMatchField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(value, tr) {
    for (const effect of tr.effects) {
      if (effect.is(setSearchMatchesEffect)) {
        return effect.value;
      }
    }
    return value.map(tr.changes);
  },
  provide: (field) => EditorView.decorations.from(field),
});

// --- Pin line tints ---------------------------------------------------------

export const pinLineDeco = Decoration.line({ class: 'cv-pin-line' });
export const pinMarkDeco = Decoration.mark({ class: 'cv-pin-mark' });
export const setPinTintsEffect = StateEffect.define<DecorationSet>();

export const pinTintField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(value, tr) {
    for (const effect of tr.effects) {
      if (effect.is(setPinTintsEffect)) {
        return effect.value;
      }
    }
    return value.map(tr.changes);
  },
  provide: (field) => EditorView.decorations.from(field),
});

// --- Composed setup ---------------------------------------------------------

export function buildViewerExtensions(
  options: ViewerSetupOptions = {},
): Extension {
  return [
    EditorState.readOnly.of(true),
    EditorView.editable.of(false),
    options.wrap === false ? [] : EditorView.lineWrapping,
    syntaxHighlighting(morseHighlightStyle),
    drawSelection({ cursorBlinkRate: 1200 }),
    caretGlideExtension,
    caretRowExtension,
    highlightActiveLineGutter(),
    options.gutters === false ? [] : lineNumbers(),
    options.gutters === false ? [] : gitDiffGutterExtension,
    options.gutters === false ? [] : foldGutter(),
    keymap.of([...defaultKeymap, ...foldKeymap]),
    searchMatchField,
    scrollPastEnd(),
    options.sticky === false ? [] : stickyScrollExtension,
    indentGuidesExtension,
    rainbowBracketsExtension,
    EditorView.contentAttributes.of({
      spellcheck: 'false',
      autocorrect: 'off',
      autocapitalize: 'off',
    }),
  ];
}

export interface EditableCodeSetupOptions {
  readonly tabSize?: number;
  readonly wrap?: boolean;
  readonly sticky?: boolean;
  readonly onApply?: () => boolean;
}

/**
 * Editable CodeMirror 6 setup sharing the same highlight palette, indent guides,
 * rainbow brackets, sticky scroll, and search bar as `buildViewerExtensions`,
 * plus full undo/redo, auto-indent, bracket matching, and Tab indentation.
 */
export function buildEditableCodeExtensions(
  options: EditableCodeSetupOptions = {},
): Extension {
  const tabSize = Math.max(1, options.tabSize ?? 2);
  const applyBindings = options.onApply
    ? [
        { key: 'Mod-Enter', run: () => options.onApply!() },
        { key: 'Mod-s', run: () => options.onApply!() },
      ]
    : [];

  return [
    EditorState.tabSize.of(tabSize),
    indentUnit.of(' '.repeat(tabSize)),
    options.wrap === false ? [] : EditorView.lineWrapping,
    history(),
    indentOnInput(),
    bracketMatching(),
    highlightSelectionMatches(),
    rectangularSelection(),
    crosshairCursor(),
    syntaxHighlighting(morseHighlightStyle),
    drawSelection({ cursorBlinkRate: 1000 }),
    caretGlideExtension,
    caretRowExtension,
    highlightActiveLineGutter(),
    lineNumbers(),
    foldGutter(),
    keymap.of([
      ...applyBindings,
      indentWithTab,
      ...defaultKeymap,
      ...historyKeymap,
      ...searchKeymap,
      ...foldKeymap,
    ]),
    search({ top: true }),
    scrollPastEnd(),
    options.sticky === false ? [] : stickyScrollExtension,
    indentGuidesExtension,
    rainbowBracketsExtension,
    EditorView.contentAttributes.of({
      spellcheck: 'false',
      autocorrect: 'off',
      autocapitalize: 'off',
    }),
  ];
}
