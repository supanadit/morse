import { Injectable, OnDestroy } from '@angular/core';
import type {
  EditorSelectionPayload,
  HostEnvironmentContext,
  HostNotificationPayload,
  HostToWebviewMessage,
  MorseRpcMethod,
  WebviewToHostMessage,
} from '@morse/protocol';

interface VsCodeApi {
  postMessage(message: unknown): void;
  getState<T = unknown>(): T | undefined;
  setState<T = unknown>(state: T): T;
}

declare global {
  interface Window {
    acquireVsCodeApi?: () => VsCodeApi;
    __MORSE_HOST_CONTEXT__?: HostEnvironmentContext;
  }
}

interface PendingRpc {
  resolve: (value: unknown) => void;
  reject: (reason: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface ActiveStream {
  onEvent: (event: { type: string; data?: unknown }) => void;
  onOpen?: () => void;
  onError?: (error: string) => void;
}

const RPC_TIMEOUT_MS = 120_000;
const SESSION_TAB_STATE_KEY = 'morse.view.sessionTab';

let cachedVsCodeApi: VsCodeApi | null | undefined;

function getVsCodeApi(): VsCodeApi | null {
  if (cachedVsCodeApi !== undefined) {
    return cachedVsCodeApi;
  }
  if (
    typeof window !== 'undefined' &&
    typeof window.acquireVsCodeApi === 'function'
  ) {
    try {
      cachedVsCodeApi = window.acquireVsCodeApi();
      return cachedVsCodeApi;
    } catch {
      cachedVsCodeApi = null;
      return null;
    }
  }
  cachedVsCodeApi = null;
  return null;
}

@Injectable({ providedIn: 'root' })
export class VsCodeBridgeService implements OnDestroy {
  private readonly vscodeApi = getVsCodeApi();
  private readonly pendingRpcs = new Map<string, PendingRpc>();
  private readonly streams = new Map<string, ActiveStream>();
  private readonly contextListeners = new Set<
    (context: HostEnvironmentContext) => void
  >();
  private readonly commandListeners = new Set<
    (command: 'newSession' | 'openSession', sessionId?: string) => void
  >();
  private readonly selectionListeners = new Set<
    (selection: EditorSelectionPayload) => void
  >();
  private readonly selectionPreviewListeners = new Set<
    (selection: EditorSelectionPayload | null) => void
  >();
  private readonly notificationListeners = new Set<
    (notification: HostNotificationPayload) => void
  >();
  private readonly dismissNotificationListeners = new Set<
    (id: string) => void
  >();
  private nextSeq = 1;
  private hostContext: HostEnvironmentContext;

  private readonly onWindowMessage = (event: MessageEvent<unknown>): void => {
    const msg = event.data as HostToWebviewMessage | undefined;
    if (!msg || typeof msg !== 'object' || typeof msg.type !== 'string') {
      return;
    }

    switch (msg.type) {
      case 'rpc/response': {
        const pending = this.pendingRpcs.get(msg.id);
        if (!pending) return;
        this.pendingRpcs.delete(msg.id);
        clearTimeout(pending.timer);
        if (msg.ok) {
          pending.resolve(msg.result);
        } else {
          const err = new Error(msg.error || 'Request failed');
          (err as Error & { code?: string }).code = msg.code;
          pending.reject(err);
        }
        break;
      }
      case 'stream/opened': {
        this.streams.get(msg.subscriptionId)?.onOpen?.();
        break;
      }
      case 'stream/event': {
        this.streams.get(msg.subscriptionId)?.onEvent(msg.event);
        break;
      }
      case 'stream/error': {
        this.streams.get(msg.subscriptionId)?.onError?.(msg.error);
        break;
      }
      case 'host/context': {
        this.hostContext = msg.context;
        this.persistSessionTabState(msg.context);
        for (const listener of [...this.contextListeners]) {
          listener(msg.context);
        }
        break;
      }
      case 'host/command': {
        for (const listener of [...this.commandListeners]) {
          listener(msg.command, msg.sessionId);
        }
        break;
      }
      case 'host/attachSelection': {
        for (const listener of [...this.selectionListeners]) {
          listener(msg.selection);
        }
        break;
      }
      case 'host/selectionPreview': {
        for (const listener of [...this.selectionPreviewListeners]) {
          listener(msg.selection);
        }
        break;
      }
      case 'host/notify': {
        for (const listener of [...this.notificationListeners]) {
          listener(msg.notification);
        }
        break;
      }
      case 'host/dismissNotification': {
        for (const listener of [...this.dismissNotificationListeners]) {
          listener(msg.id);
        }
        break;
      }
    }
  };

  constructor() {
    const injected =
      typeof window !== 'undefined' ? window.__MORSE_HOST_CONTEXT__ : undefined;
    this.hostContext = injected ?? {
      host: this.vscodeApi ? 'vscode' : 'browser',
      surface: this.vscodeApi ? 'sidebar' : 'browser',
    };
    this.persistSessionTabState(this.hostContext);

    if (this.vscodeApi && typeof window !== 'undefined') {
      window.addEventListener('message', this.onWindowMessage);
    }
  }

  get isVsCode(): boolean {
    return this.vscodeApi !== null;
  }

  get context(): HostEnvironmentContext {
    return this.hostContext;
  }

  notifyReady(): void {
    this.post({ type: 'host/ready' });
  }

  notifyActiveSession(sessionId?: string, title?: string): void {
    if (this.hostContext.surface === 'tab' && sessionId) {
      this.setPinnedSessionState(sessionId);
    }
    this.post({ type: 'host/activeSessionChanged', sessionId, title });
  }

  requestOpenSessionInTab(sessionId: string, title?: string): void {
    this.post({ type: 'host/openSessionInTab', sessionId, title });
  }

  openExternal(url: string): void {
    this.post({ type: 'host/openExternal', url });
  }

  onContext(
    listener: (context: HostEnvironmentContext) => void,
  ): () => void {
    this.contextListeners.add(listener);
    return () => {
      this.contextListeners.delete(listener);
    };
  }

  onCommand(
    listener: (
      command: 'newSession' | 'openSession',
      sessionId?: string,
    ) => void,
  ): () => void {
    this.commandListeners.add(listener);
    return () => {
      this.commandListeners.delete(listener);
    };
  }

  onAttachSelection(
    listener: (selection: EditorSelectionPayload) => void,
  ): () => void {
    this.selectionListeners.add(listener);
    return () => {
      this.selectionListeners.delete(listener);
    };
  }

  onSelectionPreview(
    listener: (selection: EditorSelectionPayload | null) => void,
  ): () => void {
    this.selectionPreviewListeners.add(listener);
    return () => {
      this.selectionPreviewListeners.delete(listener);
    };
  }

  onNotify(
    listener: (notification: HostNotificationPayload) => void,
  ): () => void {
    this.notificationListeners.add(listener);
    return () => {
      this.notificationListeners.delete(listener);
    };
  }

  onDismissNotification(listener: (id: string) => void): () => void {
    this.dismissNotificationListeners.add(listener);
    return () => {
      this.dismissNotificationListeners.delete(listener);
    };
  }

  rpc<T>(method: MorseRpcMethod, params?: unknown): Promise<T> {
    if (!this.vscodeApi) {
      return Promise.reject(new Error('VS Code bridge is not available'));
    }
    const id = `rpc-${this.nextSeq++}`;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingRpcs.delete(id);
        reject(new Error(`RPC timeout: ${method}`));
      }, RPC_TIMEOUT_MS);
      this.pendingRpcs.set(id, {
        resolve: (value) => resolve(value as T),
        reject,
        timer,
      });
      this.post({ type: 'rpc/request', id, method, params });
    });
  }

  subscribeStream(
    channel: 'global' | 'session',
    options: {
      sessionId?: string;
      onEvent: (event: { type: string; data?: unknown }) => void;
      onOpen?: () => void;
      onError?: (error: string) => void;
    },
  ): () => void {
    if (!this.vscodeApi) {
      return () => {};
    }
    const subscriptionId = `sub-${this.nextSeq++}`;
    this.streams.set(subscriptionId, {
      onEvent: options.onEvent,
      onOpen: options.onOpen,
      onError: options.onError,
    });
    this.post({
      type: 'stream/subscribe',
      subscriptionId,
      channel,
      ...(options.sessionId ? { sessionId: options.sessionId } : {}),
    });
    return () => {
      if (!this.streams.delete(subscriptionId)) {
        return;
      }
      this.post({ type: 'stream/unsubscribe', subscriptionId });
    };
  }

  getStateValue<T>(key: string): T | undefined {
    const state = this.vscodeApi?.getState<Record<string, unknown>>();
    if (!state || typeof state !== 'object') {
      return undefined;
    }
    return state[key] as T | undefined;
  }

  setStateValue(key: string, value: unknown): void {
    if (!this.vscodeApi) return;
    const prev = this.vscodeApi.getState<Record<string, unknown>>();
    const next: Record<string, unknown> =
      prev && typeof prev === 'object' ? { ...prev } : {};
    if (value === undefined) {
      delete next[key];
    } else {
      next[key] = value;
    }
    this.vscodeApi.setState(next);
  }

  ngOnDestroy(): void {
    if (typeof window !== 'undefined') {
      window.removeEventListener('message', this.onWindowMessage);
    }
    for (const pending of this.pendingRpcs.values()) {
      clearTimeout(pending.timer);
      pending.reject(new Error('VS Code bridge destroyed'));
    }
    this.pendingRpcs.clear();
    this.streams.clear();
  }

  private post(message: WebviewToHostMessage): void {
    this.vscodeApi?.postMessage(message);
  }

  private persistSessionTabState(context: HostEnvironmentContext): void {
    if (context.surface === 'tab' && context.sessionId) {
      this.setPinnedSessionState(context.sessionId);
    }
  }

  private setPinnedSessionState(sessionId: string): void {
    this.setStateValue(SESSION_TAB_STATE_KEY, sessionId);
  }
}
