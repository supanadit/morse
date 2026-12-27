import * as vscode from 'vscode';
import type { EditorSelectionPayload } from '@morse/protocol';

const SELECTION_REPORT_INTERVAL_MS = 100;
const MAX_SELECTION_TEXT_CHARS = 200_000;

export function captureSelectionFromEditor(
  editor: vscode.TextEditor | undefined,
): EditorSelectionPayload | undefined {
  if (!editor) {
    return undefined;
  }

  const { document, selection } = editor;
  if (selection.isEmpty) {
    return undefined;
  }

  let endLineIdx = selection.end.line;
  let endCharIdx = selection.end.character;
  // Trim trailing empty edge when selection ends at column 0 of the next line,
  // matching CodeMirror's `pinFromText` normalization.
  if (endCharIdx === 0 && endLineIdx > selection.start.line) {
    endLineIdx -= 1;
    endCharIdx = document.lineAt(endLineIdx).text.length;
  }

  const normalizedRange = new vscode.Range(
    selection.start.line,
    selection.start.character,
    endLineIdx,
    endCharIdx,
  );
  const rawText = document.getText(normalizedRange).replace(/\r?\n$/, '');
  if (!rawText.trim()) {
    return undefined;
  }

  const filePath = document.uri.fsPath || document.fileName;
  const relativePath = vscode.workspace
    .asRelativePath(document.uri, false)
    .replace(/\\/g, '/');

  return {
    filePath,
    relativePath,
    languageId: document.languageId,
    startLine: selection.start.line + 1,
    endLine: endLineIdx + 1,
    startColumn: selection.start.character + 1,
    endColumn: endCharIdx,
    ...(rawText.length <= MAX_SELECTION_TEXT_CHARS ? { text: rawText } : {}),
  };
}

export function captureActiveSelection(): EditorSelectionPayload | undefined {
  return captureSelectionFromEditor(vscode.window.activeTextEditor);
}

/**
 * Watches the active VS Code text editor and streams live selection changes
 * with a leading + trailing throttle. Preserves the last highlighted selection
 * when focus moves into the Morse webview so the user can type and send their
 * prompt without losing the chip.
 */
export class SelectionPreviewTracker implements vscode.Disposable {
  private timer: ReturnType<typeof setTimeout> | undefined;
  private lastReportedAt = 0;
  private lastSelection: EditorSelectionPayload | null = null;
  private readonly disposables: vscode.Disposable[];

  constructor(
    private readonly onChange: (selection: EditorSelectionPayload | null) => void,
  ) {
    this.disposables = [
      vscode.window.onDidChangeTextEditorSelection((event) => {
        if (event.textEditor === vscode.window.activeTextEditor) {
          this.schedule();
        }
      }),
      vscode.window.onDidChangeActiveTextEditor((editor) => {
        // When focus moves into the Morse webview, activeTextEditor becomes
        // undefined even though the editor is still visible. Keep the chip
        // alive until the user selects/clears in an editor or closes all editors.
        if (!editor && vscode.window.visibleTextEditors.length > 0) {
          return;
        }
        this.schedule();
      }),
      vscode.window.onDidChangeVisibleTextEditors((editors) => {
        if (editors.length === 0) {
          this.emit(null);
        }
      }),
      vscode.workspace.onDidChangeTextDocument((event) => {
        const editor = vscode.window.activeTextEditor;
        if (editor && event.document === editor.document) {
          this.schedule();
        }
      }),
    ];
  }

  get current(): EditorSelectionPayload | null {
    const active = vscode.window.activeTextEditor;
    if (active) {
      return captureSelectionFromEditor(active) ?? null;
    }
    return this.lastSelection;
  }

  flush(): void {
    this.lastReportedAt = Date.now();
    const active = vscode.window.activeTextEditor;
    if (!active) {
      if (vscode.window.visibleTextEditors.length === 0) {
        this.emit(null);
      }
      return;
    }
    this.emit(captureSelectionFromEditor(active) ?? null);
  }

  dispose(): void {
    for (const disposable of this.disposables.splice(0)) {
      disposable.dispose();
    }
    if (this.timer !== undefined) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
  }

  private schedule(): void {
    const elapsed = Date.now() - this.lastReportedAt;
    if (elapsed >= SELECTION_REPORT_INTERVAL_MS) {
      this.flush();
      return;
    }
    if (this.timer !== undefined) {
      return;
    }
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.flush();
    }, SELECTION_REPORT_INTERVAL_MS - elapsed);
  }

  private emit(selection: EditorSelectionPayload | null): void {
    this.lastSelection = selection;
    this.onChange(selection);
  }
}
