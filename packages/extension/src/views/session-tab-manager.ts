import * as vscode from 'vscode';
import type {
  EditorSelectionPayload,
  HostNotificationPayload,
} from '@morse/protocol';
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
  ready: boolean;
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

  pushNotificationToActiveTab(notification: HostNotificationPayload): boolean {
    const tab = this.activeTab;
    if (!tab || !tab.panel.active || !tab.panel.visible || !tab.ready) {
      return false;
    }
    tab.bridge.post({ type: 'host/notify', notification });
    return true;
  }

  pushNotificationToAnyVisibleTab(
    notification: HostNotificationPayload,
  ): boolean {
    let fallback: OpenTabEntry | undefined;
    for (const entry of this.tabsBySession.values()) {
      if (!entry.panel.visible || !entry.ready) {
        continue;
      }
      if (
        notification.sessionId &&
        entry.sessionId === notification.sessionId
      ) {
        entry.bridge.post({ type: 'host/notify', notification });
        return true;
      }
      fallback ??= entry;
    }
    if (!fallback) {
      return false;
    }
    fallback.bridge.post({ type: 'host/notify', notification });
    return true;
  }

  dismissNotification(id: string): void {
    for (const entry of this.tabsBySession.values()) {
      entry.bridge.post({ type: 'host/dismissNotification', id });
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
    let isReady = false;
    let entry: OpenTabEntry | undefined;
    const bridge = new WebviewRpcBridge(
      panel.webview,
      this.deps.runtime,
      this.deps.logger,
      {
        onReady: () => {
          isReady = true;
          if (entry) {
            entry.ready = true;
          }
        },
        onActiveSessionChanged: (nextId, nextTitle) => {
          if (nextTitle) {
            panel.title = formatTabTitle(nextTitle);
          }
          if (entry && nextId && nextId !== entry.sessionId) {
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

    const tabEntry: OpenTabEntry = { panel, bridge, sessionId, ready: isReady };
    entry = tabEntry;
    this.tabsBySession.set(sessionId, tabEntry);
    if (panel.active) {
      this.activeTab = tabEntry;
    }

    const viewStateListener = panel.onDidChangeViewState((event) => {
      if (event.webviewPanel.active) {
        this.activeTab = tabEntry;
      } else if (this.activeTab === tabEntry) {
        this.activeTab = undefined;
      }
    });

    panel.onDidDispose(() => {
      viewStateListener.dispose();
      bridge.dispose();
      if (this.tabsBySession.get(tabEntry.sessionId) === tabEntry) {
        this.tabsBySession.delete(tabEntry.sessionId);
      }
      if (this.activeTab === tabEntry) {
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
