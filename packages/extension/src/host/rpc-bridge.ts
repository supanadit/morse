import * as vscode from 'vscode';
import type {
  HostNativeView,
  HostPromptTabTarget,
  HostToWebviewMessage,
  MorseRpcMethod,
  MorseRpcParams,
  MorseRpcResult,
  PromptTemplate,
  WebviewToHostMessage,
} from '@morse/protocol';
import {
  RuntimeError,
  listWorkspaceFiles,
  type MorseRuntime,
} from '@morse/runtime';
import type { OutputChannelLogger } from './logger';

type RpcHandlerMap = {
  [M in MorseRpcMethod]: (
    params: MorseRpcParams<M>,
  ) => MorseRpcResult<M> | Promise<MorseRpcResult<M>>;
};

export interface WebviewHostCallbacks {
  onReady?: () => void;
  onActiveSessionChanged?: (sessionId?: string, title?: string) => void;
  onOpenSessionInTab?: (sessionId: string, title?: string) => void;
  onFocusView?: (view: HostNativeView) => void;
  onOpenPromptTab?: (target: HostPromptTabTarget, title?: string) => void;
  onUsePromptTemplate?: (template: PromptTemplate) => void;
  onPromptTabStateChanged?: (
    target: HostPromptTabTarget,
    title: string,
    dirty?: boolean,
  ) => void;
  onCloseSelf?: () => void;
  onPromptsChanged?: () => void;
}

/**
 * Connects one VS Code webview to the shared in-process `MorseRuntime`.
 * Handles RPC requests, global/session event streams, and IDE host actions,
 * and cleans up all active subscriptions and timers when the webview is disposed.
 */
export class WebviewRpcBridge implements vscode.Disposable {
  private readonly subscriptions = new Map<string, () => void>();
  private readonly pendingTimers = new Set<ReturnType<typeof setTimeout>>();
  private readonly messageListener: vscode.Disposable;
  private readonly handlers: RpcHandlerMap;
  private disposed = false;

  constructor(
    private readonly webview: vscode.Webview,
    private readonly runtime: MorseRuntime,
    private readonly logger: OutputChannelLogger,
    private readonly callbacks: WebviewHostCallbacks = {},
  ) {
    this.handlers = this.createHandlers();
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
    for (const timer of this.pendingTimers) {
      clearTimeout(timer);
    }
    this.pendingTimers.clear();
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
      case 'host/focusView':
        this.callbacks.onFocusView?.(msg.view);
        break;
      case 'host/openPromptTab':
        this.callbacks.onOpenPromptTab?.(msg.target, msg.title);
        break;
      case 'host/usePromptTemplate':
        this.callbacks.onUsePromptTemplate?.(msg.template);
        break;
      case 'host/promptTabStateChanged':
        this.callbacks.onPromptTabStateChanged?.(
          msg.target,
          msg.title,
          msg.dirty,
        );
        break;
      case 'host/closeSelf':
        this.callbacks.onCloseSelf?.();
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

  private dispatchRpc(
    method: MorseRpcMethod,
    params: unknown,
  ): unknown {
    const handler = this.handlers[method] as
      | ((value: unknown) => unknown)
      | undefined;
    if (!handler) {
      throw new Error(`Unknown RPC method: ${String(method)}`);
    }
    return handler(params ?? {});
  }

  private createHandlers(): RpcHandlerMap {
    return {
      'host/confirm': async (request) => {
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
      },
      'engines/list': () => this.runtime.engines.listEngines(),
      'engines/models': (params) =>
        this.runtime.engines.getEngineModels(
          String(params.id ?? ''),
          Boolean(params.refresh),
        ),
      'engines/quota': async (params) =>
        (await this.runtime.engines.getEngineQuota(
          String(params.id ?? ''),
          Boolean(params.refresh),
        )) ?? null,
      'engines/tui-actions': (params) =>
        this.runtime.engines.getTuiActions(String(params.id ?? '')),
      'terminals/open': (params) => {
        const engineId = String(params.engineId ?? '');
        const actionId = String(params.actionId ?? '');
        const action = this.runtime.engines.resolveTuiAction(engineId, actionId);
        if (!action) {
          throw new Error(
            `Unknown TUI action "${actionId}" for engine "${engineId}"`,
          );
        }
        const cwd =
          typeof params.cwd === 'string' && params.cwd.trim()
            ? params.cwd.trim()
            : undefined;
        const terminal = vscode.window.createTerminal({
          name: action.label,
          cwd,
          shellPath: action.command,
          shellArgs: action.args ? [...action.args] : undefined,
        });
        terminal.show();
        if (action.initialInput) {
          const delayMs = action.initialInputDelayMs ?? 1200;
          const initialInput = action.initialInput.replace(/\r?\n?$/, '');
          const timer = setTimeout(() => {
            this.pendingTimers.delete(timer);
            if (!this.disposed) {
              terminal.sendText(initialInput, true);
            }
          }, delayMs);
          this.pendingTimers.add(timer);
        }
        return { opened: true };
      },
      'workspace/directories': (params) =>
        this.runtime.browseDirectories(
          typeof params?.path === 'string' ? params.path : undefined,
        ),
      'workspace/files': (params) => {
        const cwd =
          typeof params?.cwd === 'string' && params.cwd.trim()
            ? params.cwd.trim()
            : vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ??
              process.cwd();
        return listWorkspaceFiles(cwd, { fresh: Boolean(params?.fresh) });
      },
      'sessions/list': (params) =>
        this.runtime.sessions.listSessions(params),
      'sessions/reconcile': () =>
        this.runtime.sessions.reconcileAllSessions(),
      'sessions/rename': (params) =>
        this.runtime.sessions.renameSession(
          String(params.id ?? ''),
          params.payload,
        ),
      'sessions/get': (params) =>
        this.runtime.sessions.getSession(
          String(params.id ?? ''),
          params.options,
        ),
      'sessions/messages': (params) =>
        this.runtime.sessions.getSessionMessages(
          String(params.id ?? ''),
          params.options,
        ),
      'sessions/create': (params) =>
        this.runtime.sessions.createSession(params),
      'sessions/prompt': (params) =>
        this.runtime.sessions.sendPrompt(
          String(params.id ?? ''),
          params.payload,
        ),
      'sessions/fork': (params) =>
        this.runtime.sessions.forkMessage(
          String(params.id ?? ''),
          params.payload,
        ),
      'sessions/edit': (params) =>
        this.runtime.sessions.editMessage(
          String(params.id ?? ''),
          params.payload,
        ),
      'sessions/compact': (params) =>
        this.runtime.sessions.compactSession(
          String(params.id ?? ''),
          typeof params.instructions === 'string'
            ? params.instructions
            : undefined,
        ),
      'sessions/switch-engine/prepare': (params) =>
        this.runtime.sessions.prepareSwitchEngine(
          String(params.id ?? ''),
          params.payload,
        ),
      'sessions/switch-engine': (params) =>
        this.runtime.sessions.switchEngine(
          String(params.id ?? ''),
          params.payload,
        ),
      'sessions/queue/get': (params) =>
        this.runtime.sessions.getQueueState(String(params.id ?? '')),
      'sessions/queue/enqueue': (params) =>
        this.runtime.sessions.enqueuePrompt(
          String(params.id ?? ''),
          params.payload,
        ),
      'sessions/queue/remove': (params) =>
        this.runtime.sessions.removeQueuedPrompt(
          String(params.id ?? ''),
          String(params.itemId ?? ''),
        ),
      'sessions/queue/reorder': (params) =>
        this.runtime.sessions.reorderQueue(
          String(params.id ?? ''),
          params.payload.itemId,
          params.payload.targetId,
        ),
      'sessions/queue/sendNow': (params) =>
        this.runtime.sessions.sendQueuedNow(
          String(params.id ?? ''),
          String(params.itemId ?? ''),
        ),
      'sessions/queue/continue': (params) =>
        this.runtime.sessions.continueQueue(String(params.id ?? '')),
      'sessions/queue/continueAnswer': (params) =>
        this.runtime.sessions.continueInterruptedAnswer(
          String(params.id ?? ''),
        ),
      'sessions/queue/resume': (params) =>
        this.runtime.sessions.resumeQueue(String(params.id ?? '')),
      'sessions/model': (params) =>
        this.runtime.sessions.setModel(
          String(params.id ?? ''),
          params.payload,
        ),
      'sessions/mode': (params) =>
        this.runtime.sessions.setMode(
          String(params.id ?? ''),
          params.payload,
        ),
      'sessions/thinking': (params) =>
        this.runtime.sessions.setThinkingLevel(
          String(params.id ?? ''),
          params.payload,
        ),
      'sessions/abort': (params) =>
        this.runtime.sessions.abortSession(
          String(params.id ?? ''),
          params.payload,
        ),
      'sessions/backgroundTask/stop': (params) =>
        this.runtime.sessions.stopBackgroundTask(
          String(params.id ?? ''),
          String(params.taskId ?? ''),
          params.payload,
        ),
      'sessions/interactions/resolve': (params) =>
        this.runtime.sessions.resolveInteraction(
          String(params.id ?? ''),
          String(params.interactionId ?? ''),
          params.payload,
        ),
      'sessions/delete': (params) =>
        this.runtime.sessions.deleteSession(String(params.id ?? '')),
      'sessions/deleteProject': (params) =>
        this.runtime.sessions.deleteProject(String(params.cwd ?? '')),
      'prompts/list': (params) => this.runtime.prompts.list(params?.cwd),
      'prompts/save': (params) => {
        const saved = this.runtime.prompts.save(params);
        this.callbacks.onPromptsChanged?.();
        return saved;
      },
      'prompts/delete': (params) => {
        const result = this.runtime.prompts.delete(params);
        if (result.deleted) {
          this.callbacks.onPromptsChanged?.();
        }
        return result;
      },
      'prompts/parse': (params) => this.runtime.prompts.parse(params),
      'prompts/discover': (params) => this.runtime.prompts.discover(params?.cwd),
      'ui-state/get': () => this.runtime.uiState.get(),
      'ui-state/save': (params) => this.runtime.uiState.save(params),
    };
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
