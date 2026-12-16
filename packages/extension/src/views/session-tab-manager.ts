import * as vscode from 'vscode';
import type { EditorSelectionPayload } from '@morse/protocol';
import type { MorseRuntime } from '@morse/runtime';
import { buildHostContext } from '../host/config';
import type { OutputChannelLogger } from '../host/logger';
import { WebviewRpcBridge } from '../host/rpc-bridge';
import { renderFallbackHtml, renderWebviewHtml } from './webview-html';

export const SESSION_TAB_VIEW_TYPE = 'morse.sessionTab';
const SESSION_TAB_STATE_KEY = 'morse.view.sessionTab';

interface OpenTabEntry {
  panel: vscode.WebviewPanel;
  bridge: WebviewRpcBridge;
  sessionId: string;
}

export interface SessionTabManagerDeps {
  runtime: MorseRuntime;
  logger: OutputChannelLogger;
  webviewRoot: vscode.Uri;
  iconPath: vscode.Uri;
}

/**
 * Manages Morse sessions opened as full VS Code Editor Tabs and implements
 * `WebviewPanelSerializer` so pinned session tabs survive IDE reloads.
 */
export class SessionTabManager
  implements vscode.WebviewPanelSerializer, vscode.Disposable
{
  private readonly tabsBySession = new Map<string, OpenTabEntry>();
  private activeTab?: OpenTabEntry;

  constructor(private readonly deps: SessionTabManagerDeps) {}

  async openSessionTab(sessionId: string, title?: string): Promise<void> {
    const existing = this.tabsBySession.get(sessionId);
    if (existing) {
      existing.panel.reveal(existing.panel.viewColumn ?? vscode.ViewColumn.Active);
      return;
    }

    const panel = vscode.window.createWebviewPanel(
      SESSION_TAB_VIEW_TYPE,
      formatTabTitle(title),
      vscode.ViewColumn.Active,
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: [this.deps.webviewRoot],
      },
    );
    panel.iconPath = this.deps.iconPath;

    await this.bindPanel(panel, sessionId, title);
  }

  async deserializeWebviewPanel(
    webviewPanel: vscode.WebviewPanel,
    state: unknown,
  ): Promise<void> {
    const sessionId = readRestoredSessionId(state);
    if (!sessionId) {
      webviewPanel.dispose();
      return;
    }

    webviewPanel.webview.options = {
      enableScripts: true,
      localResourceRoots: [this.deps.webviewRoot],
    };
    webviewPanel.iconPath = this.deps.iconPath;

    await this.bindPanel(webviewPanel, sessionId);
  }

  attachSelectionToActiveTab(selection: EditorSelectionPayload): boolean {
    if (!this.activeTab || !this.activeTab.panel.active) {
      return false;
    }
    this.activeTab.bridge.post({ type: 'host/attachSelection', selection });
    return true;
  }

  pushContextUpdate(): void {
    for (const entry of this.tabsBySession.values()) {
      entry.bridge.post({
        type: 'host/context',
        context: buildHostContext('tab', entry.sessionId),
      });
    }
  }

  pushSelectionPreview(selection: EditorSelectionPayload | null): void {
    for (const entry of this.tabsBySession.values()) {
      entry.bridge.post({ type: 'host/selectionPreview', selection });
    }
  }

  dispose(): void {
    for (const entry of [...this.tabsBySession.values()]) {
      entry.bridge.dispose();
      entry.panel.dispose();
    }
    this.tabsBySession.clear();
    this.activeTab = undefined;
  }

  private async bindPanel(
    panel: vscode.WebviewPanel,
    sessionId: string,
    title?: string,
  ): Promise<void> {
    const bridge = new WebviewRpcBridge(
      panel.webview,
      this.deps.runtime,
      this.deps.logger,
      {
        onActiveSessionChanged: (nextId, nextTitle) => {
          if (nextTitle) {
            panel.title = formatTabTitle(nextTitle);
          }
          if (nextId && nextId !== entry.sessionId) {
            this.tabsBySession.delete(entry.sessionId);
            entry.sessionId = nextId;
            this.tabsBySession.set(nextId, entry);
          }
        },
        onOpenSessionInTab: (targetId, targetTitle) => {
          void this.openSessionTab(targetId, targetTitle);
        },
      },
    );

    const entry: OpenTabEntry = { panel, bridge, sessionId };
    this.tabsBySession.set(sessionId, entry);
    if (panel.active) {
      this.activeTab = entry;
    }

    const viewStateListener = panel.onDidChangeViewState((event) => {
      if (event.webviewPanel.active) {
        this.activeTab = entry;
      } else if (this.activeTab === entry) {
        this.activeTab = undefined;
      }
    });

    panel.onDidDispose(() => {
      viewStateListener.dispose();
      bridge.dispose();
      if (this.tabsBySession.get(entry.sessionId) === entry) {
        this.tabsBySession.delete(entry.sessionId);
      }
      if (this.activeTab === entry) {
        this.activeTab = undefined;
      }
    });

    try {
      panel.webview.html = await renderWebviewHtml(
        panel.webview,
        this.deps.webviewRoot,
        {
          title: formatTabTitle(title),
          context: buildHostContext('tab', sessionId),
        },
      );
    } catch (error: unknown) {
      const detail = error instanceof Error ? error.message : String(error);
      this.deps.logger.error('Failed to render Morse session tab', error);
      panel.webview.html = renderFallbackHtml(
        'Morse webview bundle missing',
        `Could not load media/webview/index.html (${detail}).`,
      );
    }
  }
}

function formatTabTitle(title?: string): string {
  const trimmed = title?.trim();
  if (!trimmed) {
    return 'Morse Session';
  }
  return trimmed.length > 40 ? `${trimmed.slice(0, 39)}…` : trimmed;
}

function readRestoredSessionId(state: unknown): string | undefined {
  if (!state || typeof state !== 'object') {
    return undefined;
  }
  const value = (state as Record<string, unknown>)[SESSION_TAB_STATE_KEY];
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}
