import * as vscode from 'vscode';
import type {
  EditorSelectionPayload,
  HostNativeView,
  HostNotificationPayload,
  HostPromptTabTarget,
  PromptTemplate,
} from '@morse/protocol';
import type { MorseRuntime } from '@morse/runtime';
import { buildHostContext } from '../host/config';
import type { OutputChannelLogger } from '../host/logger';
import { WebviewRpcBridge } from '../host/rpc-bridge';
import { renderFallbackHtml, renderWebviewHtml } from './webview-html';

export const CHAT_VIEW_ID = 'morse.chat';

export interface ChatSidebarDeps {
  runtime: MorseRuntime;
  logger: OutputChannelLogger;
  webviewRoot: vscode.Uri;
  onOpenSessionInTab: (sessionId: string, title?: string) => void;
  onActiveSessionChanged?: (sessionId?: string, title?: string) => void;
  onFocusView?: (view: HostNativeView) => void;
  onOpenPromptTab?: (target: HostPromptTabTarget, title?: string) => void;
  onPromptsChanged?: () => void;
}

export class ChatSidebarProvider
  implements vscode.WebviewViewProvider, vscode.Disposable
{
  private view?: vscode.WebviewView;
  private bridge?: WebviewRpcBridge;
  private activeSessionId?: string;
  private activeSessionTitle?: string;
  private ready = false;
  private pendingActions: Array<() => void> = [];

  constructor(private readonly deps: ChatSidebarDeps) {}

  get isVisible(): boolean {
    return Boolean(this.view?.visible && this.ready && this.bridge);
  }

  get currentSession(): { id: string; title?: string } | undefined {
    if (!this.activeSessionId) {
      return undefined;
    }
    return { id: this.activeSessionId, title: this.activeSessionTitle };
  }

  async resolveWebviewView(webviewView: vscode.WebviewView): Promise<void> {
    this.bridge?.dispose();
    this.view = webviewView;
    this.ready = false;

    webviewView.webview.options = {
      enableScripts: true,
      localResourceRoots: [this.deps.webviewRoot],
    };

    const bridge = new WebviewRpcBridge(
      webviewView.webview,
      this.deps.runtime,
      this.deps.logger,
      {
        onReady: () => {
          this.ready = true;
          this.flushPendingActions();
        },
        onActiveSessionChanged: (sessionId, title) => {
          this.activeSessionId = sessionId;
          this.activeSessionTitle = title;
          this.deps.onActiveSessionChanged?.(sessionId, title);
        },
        onOpenSessionInTab: (sessionId, title) => {
          this.deps.onOpenSessionInTab(sessionId, title);
        },
        onFocusView: (view) => {
          this.deps.onFocusView?.(view);
        },
        onOpenPromptTab: (target, title) => {
          this.deps.onOpenPromptTab?.(target, title);
        },
        onPromptsChanged: () => {
          this.deps.onPromptsChanged?.();
        },
      },
    );
    this.bridge = bridge;

    webviewView.onDidDispose(() => {
      if (this.bridge === bridge) {
        this.bridge.dispose();
        this.bridge = undefined;
      }
      if (this.view === webviewView) {
        this.view = undefined;
      }
      this.ready = false;
    });

    try {
      webviewView.webview.html = await renderWebviewHtml(
        webviewView.webview,
        this.deps.webviewRoot,
        {
          title: 'Morse',
          context: buildHostContext('sidebar'),
        },
      );
    } catch (error: unknown) {
      const detail = error instanceof Error ? error.message : String(error);
      this.deps.logger.error('Failed to render Morse sidebar webview', error);
      webviewView.webview.html = renderFallbackHtml(
        'Morse webview bundle missing',
        `Could not load media/webview/index.html (${detail}). Run "npm run build" or "npm run sync-webview" in packages/extension.`,
      );
    }
  }

  async reveal(): Promise<void> {
    if (this.view) {
      this.view.show(false);
      return;
    }
    await vscode.commands.executeCommand(`${CHAT_VIEW_ID}.focus`);
  }

  async startNewSession(): Promise<void> {
    await this.reveal();
    this.whenReady(() => {
      this.bridge?.post({ type: 'host/command', command: 'newSession' });
    });
  }

  async openSession(sessionId: string): Promise<void> {
    await this.reveal();
    this.whenReady(() => {
      this.bridge?.post({
        type: 'host/command',
        command: 'openSession',
        sessionId,
      });
    });
  }

  async usePromptTemplate(template: PromptTemplate): Promise<void> {
    await this.reveal();
    this.whenReady(() => {
      this.bridge?.post({ type: 'host/usePromptTemplate', template });
    });
  }

  notifyPromptsChanged(): void {
    this.bridge?.post({ type: 'host/promptsChanged' });
  }

  async attachSelection(selection: EditorSelectionPayload): Promise<void> {
    await this.reveal();
    this.whenReady(() => {
      this.bridge?.post({ type: 'host/attachSelection', selection });
    });
  }

  pushContextUpdate(): void {
    this.bridge?.post({
      type: 'host/context',
      context: buildHostContext('sidebar'),
    });
  }

  pushSelectionPreview(selection: EditorSelectionPayload | null): void {
    this.bridge?.post({ type: 'host/selectionPreview', selection });
  }

  pushNotification(notification: HostNotificationPayload): boolean {
    if (!this.isVisible || !this.bridge) {
      return false;
    }
    this.bridge.post({ type: 'host/notify', notification });
    return true;
  }

  dismissNotification(id: string): void {
    this.bridge?.post({ type: 'host/dismissNotification', id });
  }

  dispose(): void {
    this.bridge?.dispose();
    this.bridge = undefined;
    this.view = undefined;
    this.pendingActions = [];
  }

  private whenReady(action: () => void): void {
    if (this.ready && this.bridge) {
      action();
      return;
    }
    this.pendingActions.push(action);
  }

  private flushPendingActions(): void {
    const queue = this.pendingActions;
    this.pendingActions = [];
    for (const action of queue) {
      action();
    }
  }
}
