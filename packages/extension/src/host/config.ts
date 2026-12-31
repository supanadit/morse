import { homedir } from 'node:os';
import * as vscode from 'vscode';
import type {
  HostEnvironmentContext,
  HostPromptTabTarget,
  HostSessionsViewMode,
  HostSurface,
} from '@morse/protocol';

function normalizeWorkspacePath(fsPath: string): string {
  // VS Code's Uri.fsPath uses a lowercase drive letter on Windows (`f:\...`),
  // while Node/OpenCode/Pi report uppercase (`F:\...`). Normalize to uppercase
  // so sessions created from the extension match existing CLI/web sessions.
  return /^[a-z]:[\\/]/.test(fsPath)
    ? `${fsPath[0].toUpperCase()}${fsPath.slice(1)}`
    : fsPath;
}

export function readWorkspaceRoots(): string[] {
  return (vscode.workspace.workspaceFolders ?? [])
    .filter((folder) => folder.uri.scheme === 'file')
    .map((folder) => normalizeWorkspacePath(folder.uri.fsPath));
}

export function readPrimaryWorkspaceCwd(): string {
  const roots = readWorkspaceRoots();
  if (roots.length > 0) {
    return roots[0];
  }
  const activeEditor = vscode.window.activeTextEditor;
  if (activeEditor?.document.uri.scheme === 'file') {
    const folder = vscode.workspace.getWorkspaceFolder(
      activeEditor.document.uri,
    );
    if (folder) {
      return normalizeWorkspacePath(folder.uri.fsPath);
    }
  }
  return normalizeWorkspacePath(homedir());
}

export function readDefaultEngine(): string | undefined {
  const value = vscode.workspace
    .getConfiguration('morse')
    .get<string>('engine')
    ?.trim();
  return value && value.length > 0 ? value : undefined;
}

export function readSessionsViewMode(): HostSessionsViewMode {
  const value = vscode.workspace
    .getConfiguration('morse')
    .get<string>('sessionsView')
    ?.trim();
  return value === 'drawer' ? 'drawer' : 'native';
}

export function buildHostContext(
  surface: HostSurface,
  sessionId?: string,
  promptTarget?: HostPromptTabTarget,
): HostEnvironmentContext {
  const roots = readWorkspaceRoots();
  return {
    host: 'vscode',
    surface,
    ...(sessionId ? { sessionId } : {}),
    ...(promptTarget ? { promptTarget } : {}),
    sessionsView: readSessionsViewMode(),
    workspaceCwd: roots[0],
    workspaceRoots: roots,
    defaultEngine: readDefaultEngine(),
  };
}
