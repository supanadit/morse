import * as vscode from 'vscode';
import { MorseRuntime } from '@morse/runtime';
import { readPrimaryWorkspaceCwd, readWorkspaceRoots } from './host/config';
import { resolveEngineEnv } from './host/env';
import { OutputChannelLogger } from './host/logger';
import { RuntimeNotifications } from './host/notifications';
import {
  SelectionPreviewTracker,
  captureActiveSelection,
} from './host/selection';
import { registerSelectionActions } from './host/selection-actions';
import {
  CHAT_VIEW_ID,
  ChatSidebarProvider,
} from './views/chat-sidebar-provider';
import {
  SESSION_TAB_VIEW_TYPE,
  SessionTabManager,
} from './views/session-tab-manager';

let activeRuntime: MorseRuntime | undefined;

export async function activate(
  context: vscode.ExtensionContext,
): Promise<void> {
  const logger = new OutputChannelLogger('Morse');
  context.subscriptions.push(logger);

  context.subscriptions.push(
    vscode.commands.registerCommand('morse.showOutput', () => {
      logger.show();
    }),
  );

  if (!vscode.workspace.isTrusted) {
    logger.info('Morse is waiting for workspace trust before starting.');
    const trustListener = vscode.workspace.onDidGrantWorkspaceTrust(() => {
      trustListener.dispose();
      void startHost(context, logger);
    });
    context.subscriptions.push(trustListener);
    return;
  }

  await startHost(context, logger);
}

async function startHost(
  context: vscode.ExtensionContext,
  logger: OutputChannelLogger,
): Promise<void> {
  try {
    const webviewRoot = vscode.Uri.joinPath(
      context.extensionUri,
      'media',
      'webview',
    );
    const iconPath = vscode.Uri.joinPath(
      context.extensionUri,
      'media',
      'icon.svg',
    );

    const runtime = new MorseRuntime({
      logger,
      defaultCwd: readPrimaryWorkspaceCwd,
      workspaceRoots: readWorkspaceRoots,
      engineEnv: () => resolveEngineEnv(logger),
    });
    activeRuntime = runtime;
    runtime.init();

    const tabManager = new SessionTabManager({
      runtime,
      logger,
      webviewRoot,
      iconPath,
    });

    const sidebar = new ChatSidebarProvider({
      runtime,
      logger,
      webviewRoot,
      onOpenSessionInTab: (sessionId, title) => {
        void tabManager.openSessionTab(sessionId, title);
      },
    });

    const selectionTracker = new SelectionPreviewTracker((selection) => {
      sidebar.pushSelectionPreview(selection);
      tabManager.pushSelectionPreview(selection);
    });

    const notifications = new RuntimeNotifications({
      runtime,
      openSession: (sessionId, title) => {
        void tabManager.openSessionTab(sessionId, title);
      },
      deliverInApp: (notification) => {
        if (tabManager.pushNotificationToActiveTab(notification)) {
          return true;
        }
        if (sidebar.pushNotification(notification)) {
          return true;
        }
        return tabManager.pushNotificationToAnyVisibleTab(notification);
      },
      dismissInApp: (id) => {
        sidebar.dismissNotification(id);
        tabManager.dismissNotification(id);
      },
      iconPath: vscode.Uri.joinPath(context.extensionUri, 'media', 'icon.png')
        .fsPath,
    });

    context.subscriptions.push(
      sidebar,
      tabManager,
      selectionTracker,
      notifications,
      registerSelectionActions(),
      vscode.window.registerWebviewViewProvider(CHAT_VIEW_ID, sidebar, {
        webviewOptions: { retainContextWhenHidden: true },
      }),
      vscode.window.registerWebviewPanelSerializer(
        SESSION_TAB_VIEW_TYPE,
        tabManager,
      ),
      vscode.workspace.onDidChangeWorkspaceFolders(() => {
        sidebar.pushContextUpdate();
        tabManager.pushContextUpdate();
      }),
      vscode.workspace.onDidChangeConfiguration((event) => {
        if (event.affectsConfiguration('morse')) {
          sidebar.pushContextUpdate();
          tabManager.pushContextUpdate();
        }
      }),
      vscode.commands.registerCommand('morse.openChat', async () => {
        await sidebar.reveal();
      }),
      vscode.commands.registerCommand('morse.newSession', async () => {
        await sidebar.startNewSession();
      }),
      vscode.commands.registerCommand(
        'morse.openSessionTab',
        async (sessionId?: string, title?: string) => {
          const targetId = sessionId ?? sidebar.currentSession?.id;
          const targetTitle = title ?? sidebar.currentSession?.title;
          if (!targetId) {
            void vscode.window.showInformationMessage(
              'Open or select a Morse session first.',
            );
            return;
          }
          await tabManager.openSessionTab(targetId, targetTitle);
        },
      ),
      vscode.commands.registerCommand('morse.attachSelection', async () => {
        const selection = captureActiveSelection();
        if (!selection) {
          void vscode.window.showInformationMessage(
            'Select text in an editor first to attach it to Morse.',
          );
          return;
        }
        if (tabManager.attachSelectionToActiveTab(selection)) {
          return;
        }
        await sidebar.attachSelection(selection);
      }),
      {
        dispose: () => {
          if (activeRuntime === runtime) {
            activeRuntime = undefined;
          }
          void runtime.dispose();
        },
      },
    );

    logger.info('Morse extension activated.');
  } catch (error: unknown) {
    logger.error('Morse failed to activate', error);
    const action = await vscode.window.showErrorMessage(
      `Morse could not start: ${error instanceof Error ? error.message : String(error)}`,
      'Show log',
    );
    if (action === 'Show log') {
      logger.show();
    }
  }
}

export async function deactivate(): Promise<void> {
  const runtime = activeRuntime;
  activeRuntime = undefined;
  if (runtime) {
    await runtime.dispose();
  }
}
