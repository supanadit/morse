import * as vscode from 'vscode';
import type {
  CreateSessionRequest,
  EditMessageRequest,
  HostConfirmRequest,
  EnqueuePromptRequest,
  ForkMessageRequest,
  HostToWebviewMessage,
  MorseRpcMethod,
  PrepareSwitchEngineRequest,
  RenameSessionRequest,
  ReorderQueueRequest,
  ResolveInteractionRequest,
  SendPromptRequest,
  SetSessionModeRequest,
  SetSessionModelRequest,
  SetSessionThinkingRequest,
  SwitchEngineRequest,
  WebviewToHostMessage,
} from '@morse/protocol';
import {
  RuntimeError,
  listWorkspaceFiles,
  type ListSessionsFilter,
  type MorseRuntime,
} from '@morse/runtime';
import type { OutputChannelLogger } from './logger';

export interface WebviewHostCallbacks {
  onReady?: () => void;
  onActiveSessionChanged?: (sessionId?: string, title?: string) => void;
  onOpenSessionInTab?: (sessionId: string, title?: string) => void;
}

/**
 * Connects one VS Code webview to the shared in-process `MorseRuntime`.
 * Handles RPC requests, global/session event streams, and IDE host actions,
 * and cleans up all active subscriptions when the webview is disposed.
 */
export class WebviewRpcBridge implements vscode.Disposable {
  private readonly subscriptions = new Map<string, () => void>();
  private readonly messageListener: vscode.Disposable;
  private disposed = false;

  constructor(
    private readonly webview: vscode.Webview,
    private readonly runtime: MorseRuntime,
    private readonly logger: OutputChannelLogger,
    private readonly callbacks: WebviewHostCallbacks = {},
  ) {
    this.messageListener = this.webview.onDidReceiveMessage((raw: unknown) => {
      void this.handleMessage(raw);
    });
  }

  post(message: HostToWebviewMessage): void {
    if (this.disposed) {
      return;
    }
    void this.webview.postMessage(message);
  }

  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.messageListener.dispose();
    for (const unsubscribe of this.subscriptions.values()) {
      try {
        unsubscribe();
      } catch {
        // Ignore cleanup errors
      }
    }
    this.subscriptions.clear();
  }

  private async handleMessage(raw: unknown): Promise<void> {
    if (!raw || typeof raw !== 'object') {
      return;
    }
    const msg = raw as WebviewToHostMessage;
    if (typeof msg.type !== 'string') {
      return;
    }

    switch (msg.type) {
      case 'rpc/request':
        await this.handleRpc(msg.id, msg.method, msg.params);
        break;
      case 'stream/subscribe':
        this.handleSubscribe(msg.subscriptionId, msg.channel, msg.sessionId);
        break;
      case 'stream/unsubscribe':
        this.handleUnsubscribe(msg.subscriptionId);
        break;
      case 'host/ready':
        this.callbacks.onReady?.();
        break;
      case 'host/activeSessionChanged':
        this.callbacks.onActiveSessionChanged?.(msg.sessionId, msg.title);
        break;
      case 'host/openSessionInTab':
        this.callbacks.onOpenSessionInTab?.(msg.sessionId, msg.title);
        break;
      case 'host/openExternal':
        if (typeof msg.url === 'string' && /^https?:\/\//i.test(msg.url)) {
          void vscode.env.openExternal(vscode.Uri.parse(msg.url));
        }
        break;
    }
  }

  private async handleRpc(
    id: string,
    method: MorseRpcMethod,
    params: unknown,
  ): Promise<void> {
    try {
      const result = await this.dispatchRpc(method, params);
      this.post({ type: 'rpc/response', id, ok: true, result });
    } catch (error: unknown) {
      const message =
        error instanceof Error ? error.message : String(error ?? 'Unknown error');
      const code = error instanceof RuntimeError ? error.code : undefined;
      this.logger.warn(`RPC ${method} failed: ${message}`);
      this.post({
        type: 'rpc/response',
        id,
        ok: false,
        error: message,
        ...(code ? { code } : {}),
      });
    }
  }

  private async dispatchRpc(
    method: MorseRpcMethod,
    params: unknown,
  ): Promise<unknown> {
    const p = (params ?? {}) as Record<string, unknown>;
    switch (method) {
      case 'host/confirm': {
        const request = p as unknown as HostConfirmRequest;
        const label = request.confirmLabel?.trim() || 'OK';
        const message = request.title?.trim()
          ? `${request.title}\n\n${request.message}`
          : request.message;
        const choice = request.danger
          ? await vscode.window.showWarningMessage(
              message,
              { modal: true },
              label,
            )
          : await vscode.window.showInformationMessage(
              message,
              { modal: true },
              label,
            );
        return choice === label;
      }
      case 'engines/list':
        return this.runtime.engines.listEngines();
      case 'engines/models':
        return this.runtime.engines.getEngineModels(
          String(p['id'] ?? ''),
          Boolean(p['refresh']),
        );
      case 'engines/quota':
        return (
          (await this.runtime.engines.getEngineQuota(
            String(p['id'] ?? ''),
            Boolean(p['refresh']),
          )) ?? null
        );
      case 'engines/tui-actions':
        return this.runtime.engines.getTuiActions(String(p['id'] ?? ''));
      case 'terminals/open': {
        const engineId = String(p['engineId'] ?? '');
        const actionId = String(p['actionId'] ?? '');
        const action = this.runtime.engines.resolveTuiAction(engineId, actionId);
        if (!action) {
          throw new Error(
            `Unknown TUI action "${actionId}" for engine "${engineId}"`,
          );
        }
        const cwd = typeof p['cwd'] === 'string' && p['cwd'].trim() ? p['cwd'].trim() : undefined;
        const terminal = vscode.window.createTerminal({
          name: action.label,
          cwd,
          shellPath: action.command,
          shellArgs: action.args ? [...action.args] : undefined,
        });
        terminal.show();
        if (action.initialInput) {
          const delayMs = action.initialInputDelayMs ?? 1200;
          setTimeout(() => {
            terminal.sendText(action.initialInput!.replace(/\r?\n?$/, ''), true);
          }, delayMs);
        }
        return { opened: true };
      }
      case 'workspace/directories':
        return this.runtime.browseDirectories(
          typeof p['path'] === 'string' ? p['path'] : undefined,
        );
      case 'workspace/files': {
        const cwd =
          typeof p['cwd'] === 'string' && p['cwd'].trim()
            ? p['cwd'].trim()
            : vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ??
              process.cwd();
        return listWorkspaceFiles(cwd, { fresh: Boolean(p['fresh']) });
      }
      case 'sessions/list':
        return this.runtime.sessions.listSessions(p as ListSessionsFilter);
      case 'sessions/reconcile':
        return this.runtime.sessions.reconcileAllSessions();
      case 'sessions/rename':
        return this.runtime.sessions.renameSession(
          String(p['id'] ?? ''),
          p['payload'] as RenameSessionRequest,
        );
      case 'sessions/get':
        return this.runtime.sessions.getSession(
          String(p['id'] ?? ''),
          p['options'] as
            | { limit?: number; before?: number; beforeId?: string }
            | undefined,
        );
      case 'sessions/messages':
        return this.runtime.sessions.getSessionMessages(
          String(p['id'] ?? ''),
          p['options'] as
            | { limit?: number; before?: number; beforeId?: string }
            | undefined,
        );
      case 'sessions/create':
        return this.runtime.sessions.createSession(
          p as unknown as CreateSessionRequest,
        );
      case 'sessions/prompt':
        return this.runtime.sessions.sendPrompt(
          String(p['id'] ?? ''),
          p['payload'] as SendPromptRequest,
        );
      case 'sessions/fork':
        return this.runtime.sessions.forkMessage(
          String(p['id'] ?? ''),
          p['payload'] as ForkMessageRequest,
        );
      case 'sessions/edit':
        return this.runtime.sessions.editMessage(
          String(p['id'] ?? ''),
          p['payload'] as EditMessageRequest,
        );
      case 'sessions/compact':
        return this.runtime.sessions.compactSession(
          String(p['id'] ?? ''),
          typeof p['instructions'] === 'string' ? p['instructions'] : undefined,
        );
      case 'sessions/switch-engine/prepare':
        return this.runtime.sessions.prepareSwitchEngine(
          String(p['id'] ?? ''),
          p['payload'] as PrepareSwitchEngineRequest,
        );
      case 'sessions/switch-engine':
        return this.runtime.sessions.switchEngine(
          String(p['id'] ?? ''),
          p['payload'] as SwitchEngineRequest,
        );
      case 'sessions/queue/get':
        return this.runtime.sessions.getQueueState(String(p['id'] ?? ''));
      case 'sessions/queue/enqueue':
        return this.runtime.sessions.enqueuePrompt(
          String(p['id'] ?? ''),
          p['payload'] as EnqueuePromptRequest,
        );
      case 'sessions/queue/remove':
        return this.runtime.sessions.removeQueuedPrompt(
          String(p['id'] ?? ''),
          String(p['itemId'] ?? ''),
        );
      case 'sessions/queue/reorder': {
        const payload = p['payload'] as ReorderQueueRequest;
        return this.runtime.sessions.reorderQueue(
          String(p['id'] ?? ''),
          payload.itemId,
          payload.targetId,
        );
      }
      case 'sessions/queue/sendNow':
        return this.runtime.sessions.sendQueuedNow(
          String(p['id'] ?? ''),
          String(p['itemId'] ?? ''),
        );
      case 'sessions/queue/continue':
        return this.runtime.sessions.continueQueue(String(p['id'] ?? ''));
      case 'sessions/queue/continueAnswer':
        return this.runtime.sessions.continueInterruptedAnswer(
          String(p['id'] ?? ''),
        );
      case 'sessions/queue/resume':
        return this.runtime.sessions.resumeQueue(String(p['id'] ?? ''));
      case 'sessions/model':
        return this.runtime.sessions.setModel(
          String(p['id'] ?? ''),
          p['payload'] as SetSessionModelRequest,
        );
      case 'sessions/mode':
        return this.runtime.sessions.setMode(
          String(p['id'] ?? ''),
          p['payload'] as SetSessionModeRequest,
        );
      case 'sessions/thinking':
        return this.runtime.sessions.setThinkingLevel(
          String(p['id'] ?? ''),
          p['payload'] as SetSessionThinkingRequest,
        );
      case 'sessions/abort':
        return this.runtime.sessions.abortSession(String(p['id'] ?? ''));
      case 'sessions/interactions/resolve':
        return this.runtime.sessions.resolveInteraction(
          String(p['id'] ?? ''),
          String(p['interactionId'] ?? ''),
          p['payload'] as ResolveInteractionRequest,
        );
      case 'sessions/delete':
        return this.runtime.sessions.deleteSession(String(p['id'] ?? ''));
      case 'sessions/deleteProject':
        return this.runtime.sessions.deleteProject(String(p['cwd'] ?? ''));
      default: {
        const exhaustive: never = method;
        throw new Error(`Unknown RPC method: ${String(exhaustive)}`);
      }
    }
  }

  private handleSubscribe(
    subscriptionId: string,
    channel: 'global' | 'session',
    sessionId?: string,
  ): void {
    this.handleUnsubscribe(subscriptionId);
    try {
      const unsubscribe =
        channel === 'global'
          ? this.runtime.sessions.subscribeGlobalEvents((event) => {
              this.post({
                type: 'stream/event',
                subscriptionId,
                event: { type: event.type, data: event.data },
              });
            })
          : this.runtime.sessions.subscribeSessionEvents(
              sessionId ?? '',
              (event) => {
                this.post({
                  type: 'stream/event',
                  subscriptionId,
                  event: { type: event.type, data: event.data },
                });
              },
            );

      this.subscriptions.set(subscriptionId, unsubscribe);
      this.post({ type: 'stream/opened', subscriptionId });
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      this.post({ type: 'stream/error', subscriptionId, error: message });
    }
  }

  private handleUnsubscribe(subscriptionId: string): void {
    const existing = this.subscriptions.get(subscriptionId);
    if (!existing) {
      return;
    }
    this.subscriptions.delete(subscriptionId);
    try {
      existing();
    } catch {
      // Ignore unsubscribe errors
    }
  }
}
