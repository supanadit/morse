import * as vscode from 'vscode';

const SELECTION_DOCUMENT_SELECTOR: vscode.DocumentSelector = [
  { scheme: 'file' },
  { scheme: 'untitled' },
];

const SHORTCUT_LABEL =
  process.platform === 'darwin' ? 'Cmd+Alt+M' : 'Ctrl+Alt+M';

/**
 * Registers standard VS Code editor affordances (Lightbulb Quick Fix +
 * Hover action) that work across VS Code, VSCodium, Antigravity IDE, and
 * other VS Code derivatives without relying on private or proposed APIs.
 */
export function registerSelectionActions(): vscode.Disposable {
  const codeActionProvider: vscode.CodeActionProvider = {
    provideCodeActions(
      document: vscode.TextDocument,
      range: vscode.Range | vscode.Selection,
    ): vscode.CodeAction[] | undefined {
      if (range.isEmpty) {
        return undefined;
      }
      if (!document.getText(range).trim()) {
        return undefined;
      }

      const action = new vscode.CodeAction(
        `Ask Morse about selection (${SHORTCUT_LABEL})`,
        vscode.CodeActionKind.QuickFix,
      );
      action.command = {
        command: 'morse.attachSelection',
        title: 'Ask Morse about selection',
      };
      return [action];
    },
  };

  const hoverProvider: vscode.HoverProvider = {
    provideHover(
      document: vscode.TextDocument,
      position: vscode.Position,
    ): vscode.Hover | undefined {
      const editor = vscode.window.activeTextEditor;
      if (!editor || editor.document !== document) {
        return undefined;
      }

      const { selection } = editor;
      if (selection.isEmpty || !selection.contains(position)) {
        return undefined;
      }
      if (!document.getText(selection).trim()) {
        return undefined;
      }

      const md = new vscode.MarkdownString(
        `[$(comment-discussion) Ask Morse](command:morse.attachSelection "Attach selection to Morse chat") \`${SHORTCUT_LABEL}\``,
      );
      md.supportThemeIcons = true;
      md.isTrusted = { enabledCommands: ['morse.attachSelection'] };

      return new vscode.Hover(md, selection);
    },
  };

  const disposables: vscode.Disposable[] = [
    vscode.languages.registerCodeActionsProvider(
      SELECTION_DOCUMENT_SELECTOR,
      codeActionProvider,
      { providedCodeActionKinds: [vscode.CodeActionKind.QuickFix] },
    ),
    vscode.languages.registerHoverProvider(
      SELECTION_DOCUMENT_SELECTOR,
      hoverProvider,
    ),
  ];

  return vscode.Disposable.from(...disposables);
}
