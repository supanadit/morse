import {
  Facet,
  StateEffect,
  StateField,
  type EditorState,
  type Extension,
  type Range,
} from '@codemirror/state';
import {
  Decoration,
  EditorView,
  GutterMarker,
  WidgetType,
  gutter,
  type BlockInfo,
  type DecorationSet,
  type ViewUpdate,
} from '@codemirror/view';
import {
  splitRows,
  unifiedRows,
  type DiffChangeRange,
  type DiffRow,
  type ParsedDiff,
} from '@features/workspace/utils/diff-parser';
import type { CodeRangePin, PinRangeRequest } from '@features/workspace/utils/pin';

export type DiffLineKind = 'context' | 'add' | 'del' | 'blank';
export type DiffSide = 'old' | 'new' | 'both';

export interface DiffLine {
  readonly kind: DiffLineKind;
  readonly text: string;
  readonly oldLine?: number;
  readonly newLine?: number;
  readonly newAnchor?: number;
  readonly change?: DiffChangeRange;
}

export interface DiffHunkLabel {
  readonly line: number;
  readonly text: string;
}

export interface DiffDocument {
  readonly lines: readonly DiffLine[];
  readonly hunks: readonly DiffHunkLabel[];
}

export const EMPTY_DIFF: DiffDocument = { lines: [], hunks: [] };

const BLANK_LINE: DiffLine = { kind: 'blank', text: '' };

function toDiffLine(row: DiffRow | undefined): DiffLine {
  if (!row) return BLANK_LINE;
  return {
    kind: row.kind,
    text: row.text,
    ...(row.oldLine !== undefined ? { oldLine: row.oldLine } : {}),
    ...(row.newLine !== undefined ? { newLine: row.newLine } : {}),
    ...(row.newAnchor !== undefined ? { newAnchor: row.newAnchor } : {}),
    ...(row.change !== undefined ? { change: row.change } : {}),
  };
}

export function buildUnifiedDocument(parsed: ParsedDiff): DiffDocument {
  const lines: DiffLine[] = [];
  const hunks: DiffHunkLabel[] = [];
  for (const row of unifiedRows(parsed)) {
    if (row.kind === 'hunk') {
      hunks.push({ line: lines.length, text: row.text });
    } else {
      lines.push(toDiffLine(row));
    }
  }
  return { lines, hunks };
}

export function buildSplitDocuments(parsed: ParsedDiff): {
  left: DiffDocument;
  right: DiffDocument;
} {
  const left: DiffLine[] = [];
  const right: DiffLine[] = [];
  const hunks: DiffHunkLabel[] = [];
  for (const row of splitRows(parsed)) {
    if (row.hunk !== undefined) {
      hunks.push({ line: left.length, text: row.hunk });
      continue;
    }
    left.push(toDiffLine(row.left));
    right.push(toDiffLine(row.right));
  }
  return {
    left: { lines: left, hunks },
    right: { lines: right, hunks },
  };
}

export function diffDocumentText(doc: DiffDocument): string {
  return doc.lines.map((line) => line.text).join('\n');
}

export function revealDiffLine(
  doc: DiffDocument,
  targetLine: number,
): number | undefined {
  const byNew = doc.lines.findIndex((row) => row.newAnchor === targetLine);
  if (byNew >= 0) return byNew + 1;
  const byOld = doc.lines.findIndex((row) => row.oldLine === targetLine);
  return byOld >= 0 ? byOld + 1 : undefined;
}

export interface BandCandidate {
  readonly startLine: number;
  readonly endLine: number;
  readonly rank: number;
}

export function bandCandidates(
  doc: DiffDocument,
  pin: Pick<CodeRangePin, 'startLine' | 'endLine'>,
): BandCandidate[] {
  const start = pin.startLine;
  const end = pin.endLine ?? pin.startLine;
  let first = -1;
  let last = -1;
  let firstChange = -1;
  let lastChange = -1;
  doc.lines.forEach((row, index) => {
    if (
      row.newAnchor === undefined ||
      row.newAnchor < start ||
      row.newAnchor > end
    ) {
      return;
    }
    if (first < 0) first = index;
    last = index;
    if (row.kind === 'add' || row.kind === 'del') {
      if (firstChange < 0) firstChange = index;
      lastChange = index;
    }
  });
  const out: BandCandidate[] = [];
  if (firstChange >= 0 && lastChange >= 0) {
    out.push({ startLine: firstChange + 1, endLine: lastChange + 1, rank: 0 });
  }
  if (
    first >= 0 &&
    last >= 0 &&
    (first !== firstChange || last !== lastChange)
  ) {
    out.push({ startLine: first + 1, endLine: last + 1, rank: 1 });
  }
  return out;
}

export function changePinned(
  pins: readonly CodeRangePin[],
  anchor: number | undefined,
): boolean {
  if (anchor === undefined) return false;
  return pins.some(
    (pin) => anchor >= pin.startLine && anchor <= (pin.endLine ?? pin.startLine),
  );
}

export function blockPinned(
  pins: readonly CodeRangePin[],
  change: DiffChangeRange | undefined,
): boolean {
  if (!change) return false;
  return pins.some(
    (pin) =>
      pin.startLine <= change.start &&
      (pin.endLine ?? pin.startLine) >= change.end,
  );
}

// --- CodeMirror diff extensions ---------------------------------------------

const diffDocFacet = Facet.define<DiffDocument, DiffDocument>({
  combine: (values) => values[0] ?? EMPTY_DIFF,
});

export const setDiffPinsEffect = StateEffect.define<readonly CodeRangePin[]>();

const diffPinsField = StateField.define<readonly CodeRangePin[]>({
  create: () => [],
  update(value, tr) {
    for (const effect of tr.effects) {
      if (effect.is(setDiffPinsEffect)) {
        return effect.value;
      }
    }
    return value;
  },
});

const DIFF_SIGNS: Readonly<Record<DiffLineKind, string>> = {
  add: '+',
  del: '−',
  context: ' ',
  blank: ' ',
};

const lineDecoCache = new Map<string, Decoration>();
function lineDeco(className: string): Decoration {
  let deco = lineDecoCache.get(className);
  if (!deco) {
    deco = Decoration.line({ class: className });
    lineDecoCache.set(className, deco);
  }
  return deco;
}

function computeDiffTints(state: EditorState): DecorationSet {
  const doc = state.facet(diffDocFacet);
  const pins = state.field(diffPinsField);
  const ranges: Range<Decoration>[] = [];
  for (let i = 0; i < doc.lines.length; i += 1) {
    const line = doc.lines[i];
    if (!line) continue;
    const classes = ['cv-diff-line', `cv-diff-${line.kind}`];
    if (line.change && !blockPinned(pins, line.change)) {
      classes.push('cv-diff-clickable');
    }
    if (changePinned(pins, line.newAnchor)) {
      classes.push('cv-diff-pinned');
    }
    ranges.push(lineDeco(classes.join(' ')).range(state.doc.line(i + 1).from));
  }
  return Decoration.set(ranges, true);
}

const diffTintsField = StateField.define<DecorationSet>({
  create: (state) => computeDiffTints(state),
  update(value, tr) {
    for (const effect of tr.effects) {
      if (effect.is(setDiffPinsEffect)) {
        return computeDiffTints(tr.state);
      }
    }
    return tr.docChanged ? computeDiffTints(tr.state) : value;
  },
  provide: (field) => EditorView.decorations.from(field),
});

class HunkHeaderWidget extends WidgetType {
  constructor(readonly text: string) {
    super();
  }
  override eq(other: HunkHeaderWidget): boolean {
    return other.text === this.text;
  }
  override toDOM(): HTMLElement {
    const el = document.createElement('div');
    el.className = 'cv-diff-hunk';
    el.textContent = this.text;
    return el;
  }
}

const diffHunksField = StateField.define<DecorationSet>({
  create: (state) => {
    const doc = state.facet(diffDocFacet);
    const ranges: Range<Decoration>[] = [];
    for (const hunk of doc.hunks) {
      const lineNum = Math.min(Math.max(1, hunk.line + 1), state.doc.lines);
      ranges.push(
        Decoration.widget({
          widget: new HunkHeaderWidget(hunk.text),
          block: true,
          side: -1,
        }).range(state.doc.line(lineNum).from),
      );
    }
    return Decoration.set(ranges, true);
  },
  update: (value) => value,
  provide: (field) => EditorView.decorations.from(field),
});

class TextMarker extends GutterMarker {
  constructor(
    readonly text: string,
    readonly className?: string,
  ) {
    super();
  }
  override eq(other: TextMarker): boolean {
    return other.text === this.text && other.className === this.className;
  }
  override toDOM(): HTMLElement {
    const el = document.createElement('span');
    el.textContent = this.text;
    if (this.className) {
      el.className = this.className;
    }
    return el;
  }
}

function lineForBlock(view: EditorView, block: BlockInfo): DiffLine | undefined {
  const index = view.state.doc.lineAt(block.from).number - 1;
  return view.state.facet(diffDocFacet).lines[index];
}

function buildDiffGutters(side: DiffSide): Extension {
  const makeNumberGutter = (which: 'old' | 'new') =>
    gutter({
      class: `cv-diff-gutter cv-diff-gutter-${which}`,
      lineMarker: (view, block) => {
        const line = lineForBlock(view, block);
        const value = which === 'old' ? line?.oldLine : line?.newLine;
        return new TextMarker(value !== undefined ? String(value) : '');
      },
      lineMarkerChange: (update: ViewUpdate) => update.docChanged,
      initialSpacer: () => new TextMarker('9999'),
    });

  const signGutter = gutter({
    class: 'cv-diff-gutter cv-diff-gutter-sign',
    lineMarker: (view, block) => {
      const line = lineForBlock(view, block);
      const kind = line?.kind ?? 'blank';
      return new TextMarker(DIFF_SIGNS[kind], `cv-sign-${kind}`);
    },
    lineMarkerChange: (update: ViewUpdate) => update.docChanged,
    initialSpacer: () => new TextMarker('+'),
  });

  if (side === 'both') {
    return [makeNumberGutter('old'), makeNumberGutter('new'), signGutter];
  }
  return [makeNumberGutter(side), signGutter];
}

function clickToPinDiffBlock(
  onPin: (request: PinRangeRequest) => void,
): Extension {
  return EditorView.domEventHandlers({
    click: (event, view) => {
      if (event.defaultPrevented) return false;
      const selection = view.state.selection.main;
      if (selection.from !== selection.to) return false;
      const pos = view.posAtCoords({ x: event.clientX, y: event.clientY });
      if (pos === null) return false;
      const index = view.state.doc.lineAt(pos).number - 1;
      const doc = view.state.facet(diffDocFacet);
      const line = doc.lines[index];
      if (!line?.change) return false;
      const pins = view.state.field(diffPinsField);
      if (blockPinned(pins, line.change)) return false;

      const textLines = doc.lines
        .filter(
          (row) =>
            row.change &&
            row.change.start === line.change!.start &&
            row.change.end === line.change!.end &&
            (row.kind === 'add' || row.kind === 'del'),
        )
        .map((row) => `${DIFF_SIGNS[row.kind]} ${row.text}`);

      onPin({
        startLine: line.change.start,
        ...(line.change.end !== line.change.start
          ? { endLine: line.change.end }
          : {}),
        text: textLines.join('\n'),
      });
      return true;
    },
  });
}

export interface DiffExtensionsOptions {
  readonly document: DiffDocument;
  readonly side: DiffSide;
  readonly pins: readonly CodeRangePin[];
  readonly onPin: (request: PinRangeRequest) => void;
}

export function buildDiffExtensions(options: DiffExtensionsOptions): Extension {
  return [
    diffDocFacet.of(options.document),
    diffPinsField.init(() => options.pins),
    diffTintsField,
    diffHunksField,
    buildDiffGutters(options.side),
    clickToPinDiffBlock(options.onPin),
  ];
}

export function repinDiffView(
  view: EditorView,
  pins: readonly CodeRangePin[],
): void {
  view.dispatch({ effects: setDiffPinsEffect.of(pins) });
}
