import type {
  EngineInfo,
  EngineModelsResponse,
  EngineQuota,
  EngineTuiAction,
} from './engine.js';
import type {
  DeletePromptTemplateRequest,
  DiscoveredPromptTemplate,
  ParsePromptTemplateRequest,
  PromptTemplate,
  SavePromptTemplateRequest,
} from './prompt-template.js';
import type { ResolveInteractionRequest } from './interaction.js';
import type {
  CreateSessionRequest,
  EditMessageRequest,
  EditMessageResponse,
  EnqueuePromptRequest,
  ForkMessageRequest,
  ForkMessageResponse,
  PrepareSwitchEngineRequest,
  PrepareSwitchEngineResponse,
  ReconcileSessionsResponse,
  RenameSessionRequest,
  ReorderQueueRequest,
  SendPromptRequest,
  SessionDetail,
  SessionListFilter,
  SessionMessage,
  SessionMessagesPage,
  SessionMessagesQuery,
  SessionQueueState,
  SessionSummary,
  SetSessionModeRequest,
  SetSessionModelRequest,
  SetSessionThinkingRequest,
  StopBackgroundTaskRequest,
  StopBackgroundTaskResponse,
  StopSessionRequest,
  StopSessionResponse,
  SwitchEngineRequest,
  SwitchEngineResponse,
} from './session.js';
import type { DirectoryListing, WorkspaceFilesListing } from './workspace.js';
import type { WorkbenchUiState } from './ui-state.js';

export interface HostConfirmRequest {
  message: string;
  title?: string;
  confirmLabel?: string;
  danger?: boolean;
}

export type HostSurface = 'browser' | 'sidebar' | 'tab' | 'promptTab';

export type HostNativeView = 'sessions' | 'prompts';

export type HostSessionsViewMode = 'native' | 'drawer';

export type HostPromptTabTarget =
  | { kind: 'template'; templateId: string }
  | { kind: 'new' }
  | { kind: 'import' };

export interface HostEnvironmentContext {
  host: 'browser' | 'vscode';
  surface: HostSurface;
  /** When `surface === 'tab'`, the session id pinned to this editor tab. */
  sessionId?: string;
  /** When `surface === 'promptTab'`, the prompt template target pinned to this editor tab. */
  promptTarget?: HostPromptTabTarget;
  /** Whether VS Code shows Sessions in a native TreeView or an in-chat drawer. */
  sessionsView?: HostSessionsViewMode;
  /** Primary active workspace folder path, if any. */
  workspaceCwd?: string;
  /** All open workspace folder paths. */
  workspaceRoots?: string[];
  /** Preferred default engine id from host settings, if configured. */
  defaultEngine?: string;
}

export type HostNotificationKind =
  | 'interaction'
  | 'error'
  | 'completed'
  | 'queue'
  | 'deleted'
  | 'reconciled';

export interface HostNotificationPayload {
  id: string;
  kind: HostNotificationKind;
  sessionId?: string;
  title: string;
  message?: string;
  /** Sticky toasts (interaction requests) stay until resolved or dismissed. */
  sticky: boolean;
}

export interface EditorSelectionPayload {
  filePath: string;
  relativePath: string;
  languageId?: string;
  startLine: number;
  endLine: number;
  startColumn?: number;
  endColumn?: number;
  text?: string;
}

/**
 * Strongly-typed contract for every RPC call between webview and VS Code host.
 * Params and results are shared by both sides to prevent unchecked casts.
 */
export interface MorseRpcMap {
  'host/confirm': {
    params: HostConfirmRequest;
    result: boolean;
  };
  'engines/list': {
    params: undefined;
    result: EngineInfo[];
  };
  'engines/models': {
    params: { id: string; refresh?: boolean };
    result: EngineModelsResponse;
  };
  'engines/quota': {
    params: { id: string; refresh?: boolean };
    result: EngineQuota | null;
  };
  'engines/tui-actions': {
    params: { id: string };
    result: EngineTuiAction[];
  };
  'terminals/open': {
    params: { engineId: string; actionId: string; cwd?: string };
    result: { opened: boolean };
  };
  'workspace/directories': {
    params: { path?: string } | undefined;
    result: DirectoryListing;
  };
  'workspace/files': {
    params: { cwd?: string; fresh?: boolean } | undefined;
    result: WorkspaceFilesListing;
  };
  'sessions/list': {
    params: SessionListFilter | undefined;
    result: SessionSummary[];
  };
  'sessions/reconcile': {
    params: undefined;
    result: ReconcileSessionsResponse;
  };
  'sessions/rename': {
    params: { id: string; payload: RenameSessionRequest };
    result: SessionSummary;
  };
  'sessions/get': {
    params: { id: string; options?: SessionMessagesQuery };
    result: SessionDetail;
  };
  'sessions/messages': {
    params: { id: string; options?: SessionMessagesQuery };
    result: SessionMessagesPage;
  };
  'sessions/create': {
    params: CreateSessionRequest;
    result: SessionDetail;
  };
  'sessions/prompt': {
    params: { id: string; payload: SendPromptRequest };
    result: SessionMessage;
  };
  'sessions/fork': {
    params: { id: string; payload: ForkMessageRequest };
    result: ForkMessageResponse;
  };
  'sessions/edit': {
    params: { id: string; payload: EditMessageRequest };
    result: EditMessageResponse;
  };
  'sessions/compact': {
    params: { id: string; instructions?: string };
    result: { started: boolean };
  };
  'sessions/switch-engine/prepare': {
    params: { id: string; payload: PrepareSwitchEngineRequest };
    result: PrepareSwitchEngineResponse;
  };
  'sessions/switch-engine': {
    params: { id: string; payload: SwitchEngineRequest };
    result: SwitchEngineResponse;
  };
  'sessions/queue/get': {
    params: { id: string };
    result: SessionQueueState;
  };
  'sessions/queue/enqueue': {
    params: { id: string; payload: EnqueuePromptRequest };
    result: SessionQueueState;
  };
  'sessions/queue/remove': {
    params: { id: string; itemId: string };
    result: SessionQueueState;
  };
  'sessions/queue/reorder': {
    params: { id: string; payload: ReorderQueueRequest };
    result: SessionQueueState;
  };
  'sessions/queue/sendNow': {
    params: { id: string; itemId: string };
    result: SessionQueueState;
  };
  'sessions/queue/continue': {
    params: { id: string };
    result: SessionQueueState;
  };
  'sessions/queue/continueAnswer': {
    params: { id: string };
    result: SessionQueueState;
  };
  'sessions/queue/resume': {
    params: { id: string };
    result: SessionQueueState;
  };
  'sessions/model': {
    params: { id: string; payload: SetSessionModelRequest };
    result: SessionDetail;
  };
  'sessions/mode': {
    params: { id: string; payload: SetSessionModeRequest };
    result: SessionDetail;
  };
  'sessions/thinking': {
    params: { id: string; payload: SetSessionThinkingRequest };
    result: SessionDetail;
  };
  'sessions/abort': {
    params: { id: string; payload?: StopSessionRequest };
    result: StopSessionResponse;
  };
  'sessions/backgroundTask/stop': {
    params: {
      id: string;
      taskId: string;
      payload?: StopBackgroundTaskRequest;
    };
    result: StopBackgroundTaskResponse;
  };
  'sessions/interactions/resolve': {
    params: {
      id: string;
      interactionId: string;
      payload: ResolveInteractionRequest;
    };
    result: { ok: true };
  };
  'sessions/delete': {
    params: { id: string };
    result: void;
  };
  'sessions/deleteProject': {
    params: { cwd: string };
    result: { deletedCount: number; deletedIds: string[] };
  };
  'prompts/list': {
    params: { cwd?: string } | undefined;
    result: PromptTemplate[];
  };
  'prompts/save': {
    params: SavePromptTemplateRequest;
    result: PromptTemplate;
  };
  'prompts/delete': {
    params: DeletePromptTemplateRequest;
    result: { deleted: boolean };
  };
  'prompts/parse': {
    params: ParsePromptTemplateRequest;
    result: PromptTemplate;
  };
  'prompts/discover': {
    params: { cwd?: string } | undefined;
    result: DiscoveredPromptTemplate[];
  };
  'ui-state/get': {
    params: undefined;
    result: WorkbenchUiState | null;
  };
  'ui-state/save': {
    params: WorkbenchUiState;
    result: WorkbenchUiState;
  };
}

export type MorseRpcMethod = keyof MorseRpcMap;
export type MorseRpcParams<M extends MorseRpcMethod> = MorseRpcMap[M]['params'];
export type MorseRpcResult<M extends MorseRpcMethod> = MorseRpcMap[M]['result'];

export type WebviewToHostMessage =
  | {
      type: 'rpc/request';
      id: string;
      method: MorseRpcMethod;
      params?: unknown;
    }
  | {
      type: 'stream/subscribe';
      subscriptionId: string;
      channel: 'global' | 'session';
      sessionId?: string;
    }
  | {
      type: 'stream/unsubscribe';
      subscriptionId: string;
    }
  | {
      type: 'host/ready';
    }
  | {
      type: 'host/activeSessionChanged';
      sessionId?: string;
      title?: string;
    }
  | {
      type: 'host/openSessionInTab';
      sessionId: string;
      title?: string;
    }
  | {
      type: 'host/focusView';
      view: HostNativeView;
    }
  | {
      type: 'host/openPromptTab';
      target: HostPromptTabTarget;
      title?: string;
    }
  | {
      type: 'host/usePromptTemplate';
      template: PromptTemplate;
    }
  | {
      type: 'host/promptTabStateChanged';
      target: HostPromptTabTarget;
      title: string;
      dirty?: boolean;
    }
  | {
      type: 'host/closeSelf';
    }
  | {
      type: 'host/openExternal';
      url: string;
    };

export type HostToWebviewMessage =
  | {
      type: 'rpc/response';
      id: string;
      ok: true;
      result: unknown;
    }
  | {
      type: 'rpc/response';
      id: string;
      ok: false;
      error: string;
      code?: string;
    }
  | {
      type: 'stream/opened';
      subscriptionId: string;
    }
  | {
      type: 'stream/event';
      subscriptionId: string;
      event: { type: string; data?: unknown };
    }
  | {
      type: 'stream/error';
      subscriptionId: string;
      error: string;
    }
  | {
      type: 'host/context';
      context: HostEnvironmentContext;
    }
  | {
      type: 'host/command';
      command: 'newSession' | 'openSession';
      sessionId?: string;
    }
  | {
      type: 'host/attachSelection';
      selection: EditorSelectionPayload;
    }
  | {
      type: 'host/selectionPreview';
      selection: EditorSelectionPayload | null;
    }
  | {
      type: 'host/notify';
      notification: HostNotificationPayload;
    }
  | {
      type: 'host/dismissNotification';
      id: string;
    }
  | {
      type: 'host/usePromptTemplate';
      template: PromptTemplate;
    }
  | {
      type: 'host/promptsChanged';
    };
