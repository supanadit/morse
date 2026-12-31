import * as vscode from 'vscode';
import type { HostNativeView, PromptTemplate } from '@morse/protocol';
import { MorseRuntime } from '@morse/runtime';
import {
  readPrimaryWorkspaceCwd,
  readSessionsViewMode,
  readWorkspaceRoots,
} from './host/config';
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
  PROMPT_TAB_VIEW_TYPE,
  PromptTabManager,
} from './views/prompt-tab-manager';
import {
  PROMPTS_VIEW_ID,
  PromptTemplatesTreeProvider,
  type PromptTreeNode,
} from './views/prompt-templates-tree-provider';
import {
  SESSION_TAB_VIEW_TYPE,
  SessionTabManager,
} from './views/session-tab-manager';
import {
  SESSIONS_VIEW_ID,
  SessionsTreeProvider,
  type SessionTreeNode,
} from './views/sessions-tree-provider';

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

    const sessionsTree = new SessionsTreeProvider({
      runtime,
      getWorkspaceRoots: readWorkspaceRoots,
    });

    const promptsTree = new PromptTemplatesTreeProvider({
      runtime,
      getWorkspaceCwd: () => readWorkspaceRoots()[0],
    });

    const focusNativeView = (view: HostNativeView): void => {
      if (view === 'sessions' && readSessionsViewMode() === 'drawer') {
        void sidebar.reveal();
        return;
      }
      const viewId = view === 'prompts' ? PROMPTS_VIEW_ID : SESSIONS_VIEW_ID;
      void vscode.commands.executeCommand(`${viewId}.focus`);
    };

    const broadcastPromptsChanged = (): void => {
      promptsTree.refresh();
      sidebar.notifyPromptsChanged();
      tabManager.notifyPromptsChanged();
      promptTabManager.notifyPromptsChanged();
    };

    const routeUsePromptTemplate = (template: PromptTemplate): void => {
      if (tabManager.usePromptTemplateInActiveTab(template)) {
        return;
      }
      void sidebar.usePromptTemplate(template);
    };

    const promptTabManager = new PromptTabManager({
      runtime,
      logger,
      webviewRoot,
      iconPath,
      onPromptsChanged: broadcastPromptsChanged,
      onUsePromptTemplate: routeUsePromptTemplate,
      onFocusView: focusNativeView,
    });

    const tabManager = new SessionTabManager({
      runtime,
      logger,
      webviewRoot,
      iconPath,
      onFocusView: focusNativeView,
      onOpenPromptTab: (target, title) => {
        void promptTabManager.openPromptTab(target, title);
      },
      onPromptsChanged: broadcastPromptsChanged,
    });

    const sidebar = new ChatSidebarProvider({
      runtime,
      logger,
      webviewRoot,
      onOpenSessionInTab: (sessionId, title) => {
        void tabManager.openSessionTab(sessionId, title);
      },
      onActiveSessionChanged: (sessionId) => {
        sessionsTree.setActiveSession(sessionId);
      },
      onFocusView: focusNativeView,
      onOpenPromptTab: (target, title) => {
        void promptTabManager.openPromptTab(target, title);
      },
      onPromptsChanged: broadcastPromptsChanged,
    });

    const sessionsTreeView = vscode.window.createTreeView(SESSIONS_VIEW_ID, {
      treeDataProvider: sessionsTree,
      showCollapseAll: true,
    });

    const promptsTreeView = vscode.window.createTreeView(PROMPTS_VIEW_ID, {
      treeDataProvider: promptsTree,
      showCollapseAll: true,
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
      promptTabManager,
      sessionsTree,
      promptsTree,
      sessionsTreeView,
      promptsTreeView,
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
      vscode.window.registerWebviewPanelSerializer(
        PROMPT_TAB_VIEW_TYPE,
        promptTabManager,
      ),
      vscode.workspace.onDidChangeWorkspaceFolders(() => {
        sidebar.pushContextUpdate();
        tabManager.pushContextUpdate();
        promptTabManager.pushContextUpdate();
        sessionsTree.refresh();
        promptsTree.refresh();
      }),
      vscode.workspace.onDidChangeConfiguration((event) => {
        if (event.affectsConfiguration('morse')) {
          sidebar.pushContextUpdate();
          tabManager.pushContextUpdate();
          promptTabManager.pushContextUpdate();
        }
      }),
      vscode.commands.registerCommand('morse.openChat', async () => {
        await sidebar.reveal();
      }),
      vscode.commands.registerCommand('morse.newSession', async () => {
        await sidebar.startNewSession();
      }),
      vscode.commands.registerCommand('morse.newSessionTab', async () => {
        await tabManager.openNewSessionTab();
      }),
      vscode.commands.registerCommand(
        'morse.openSession',
        async (target?: string | SessionTreeNode) => {
          const sessionId =
            typeof target === 'string'
              ? target
              : target?.kind === 'session'
                ? target.session.id
                : undefined;
          if (!sessionId) {
            return;
          }
          await sidebar.openSession(sessionId);
        },
      ),
      vscode.commands.registerCommand(
        'morse.openSessionInTabFromTree',
        async (node?: SessionTreeNode) => {
          if (!node || node.kind !== 'session') {
            return;
          }
          await tabManager.openSessionTab(node.session.id, node.session.title);
        },
      ),
      vscode.commands.registerCommand('morse.reconcileSessions', async () => {
        try {
          await runtime.sessions.reconcileAllSessions();
        } finally {
          sessionsTree.refresh();
        }
      }),
      vscode.commands.registerCommand(
        'morse.renameSession',
        async (node?: SessionTreeNode) => {
          if (!node || node.kind !== 'session' || node.session.subagent) {
            return;
          }
          const nextTitle = await vscode.window.showInputBox({
            prompt: 'Rename Morse session',
            value: node.session.title,
            validateInput: (val) =>
              val.trim().length === 0 ? 'Title cannot be empty' : undefined,
          });
          if (!nextTitle?.trim()) {
            return;
          }
          await runtime.sessions.renameSession(node.session.id, {
            title: nextTitle.trim(),
          });
          sessionsTree.refresh();
        },
      ),
      vscode.commands.registerCommand(
        'morse.deleteSession',
        async (node?: SessionTreeNode) => {
          if (!node || node.kind !== 'session') {
            return;
          }
          const choice = await vscode.window.showWarningMessage(
            `Delete session "${node.session.title || node.session.id}"?`,
            { modal: true },
            'Delete',
          );
          if (choice !== 'Delete') {
            return;
          }
          await runtime.sessions.deleteSession(node.session.id);
          sessionsTree.refresh();
        },
      ),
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
      vscode.commands.registerCommand('morse.newPromptTemplate', async () => {
        await promptTabManager.openPromptTab({ kind: 'new' });
      }),
      vscode.commands.registerCommand('morse.importPromptTemplate', async () => {
        await promptTabManager.openPromptTab({ kind: 'import' });
      }),
      vscode.commands.registerCommand('morse.refreshPromptTemplates', () => {
        broadcastPromptsChanged();
      }),
      vscode.commands.registerCommand(
        'morse.editPromptTemplate',
        async (target?: PromptTemplate | PromptTreeNode) => {
          const template = resolvePromptTemplateArg(target);
          if (!template) {
            return;
          }
          await promptTabManager.openPromptTab(
            { kind: 'template', templateId: template.id },
            `/${template.name}`,
          );
        },
      ),
      vscode.commands.registerCommand(
        'morse.usePromptTemplate',
        (target?: PromptTemplate | PromptTreeNode) => {
          const template = resolvePromptTemplateArg(target);
          if (!template) {
            return;
          }
          routeUsePromptTemplate(template);
        },
      ),
      vscode.commands.registerCommand(
        'morse.openPromptTemplateFile',
        async (target?: PromptTemplate | PromptTreeNode) => {
          const template = resolvePromptTemplateArg(target);
          if (!template?.filePath) {
            return;
          }
          const doc = await vscode.workspace.openTextDocument(
            vscode.Uri.file(template.filePath),
          );
          await vscode.window.showTextDocument(doc);
        },
      ),
      vscode.commands.registerCommand(
        'morse.deletePromptTemplate',
        async (target?: PromptTemplate | PromptTreeNode) => {
          const template = resolvePromptTemplateArg(target);
          if (!template) {
            return;
          }
          const choice = await vscode.window.showWarningMessage(
            `Delete prompt template "/${template.name}" (${template.scope})?`,
            { modal: true },
            'Delete',
          );
          if (choice !== 'Delete') {
            return;
          }
          runtime.prompts.delete({
            name: template.name,
            scope: template.scope,
            cwd:
              template.scope === 'project'
                ? readWorkspaceRoots()[0]
                : undefined,
          });
          promptTabManager.closeTemplateTab(template.id);
          broadcastPromptsChanged();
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

function resolvePromptTemplateArg(
  target: PromptTemplate | PromptTreeNode | undefined,
): PromptTemplate | undefined {
  if (!target) {
    return undefined;
  }
  if ('kind' in target) {
    return target.kind === 'template' ? target.template : undefined;
  }
  return target;
}
