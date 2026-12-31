import * as vscode from 'vscode';
import type {
  HostNativeView,
  HostPromptTabTarget,
  PromptTemplate,
} from '@morse/protocol';
import type { MorseRuntime } from '@morse/runtime';
import { buildHostContext } from '../host/config';
import type { OutputChannelLogger } from '../host/logger';
import { WebviewRpcBridge } from '../host/rpc-bridge';
import { renderFallbackHtml, renderWebviewHtml } from './webview-html';

export const PROMPT_TAB_VIEW_TYPE = 'morse.promptTab';
const PROMPT_TAB_STATE_KEY = 'morse.view.promptTab';

interface OpenPromptTabEntry {
  panel: vscode.WebviewPanel;
  bridge: WebviewRpcBridge;
  key: string;
  target: HostPromptTabTarget;
}

export interface PromptTabManagerDeps {
  runtime: MorseRuntime;
  logger: OutputChannelLogger;
  webviewRoot: vscode.Uri;
  iconPath: vscode.Uri;
  onPromptsChanged: () => void;
  onUsePromptTemplate: (template: PromptTemplate) => void;
  onFocusView: (view: HostNativeView) => void;
}

/**
 * Manages Morse prompt template editors as native VS Code Editor Tabs and
 * implements `WebviewPanelSerializer` so open editors restore across reloads.
 */
export class PromptTabManager
  implements vscode.WebviewPanelSerializer, vscode.Disposable
{
  private readonly tabsByKey = new Map<string, OpenPromptTabEntry>();

  constructor(private readonly deps: PromptTabManagerDeps) {}

  async openPromptTab(
    target: HostPromptTabTarget,
    title?: string,
  ): Promise<void> {
    const key = promptTargetKey(target);
    const existing = this.tabsByKey.get(key);
    if (existing) {
      existing.panel.reveal(
        existing.panel.viewColumn ?? vscode.ViewColumn.Active,
      );
      return;
    }

    const panel = vscode.window.createWebviewPanel(
      PROMPT_TAB_VIEW_TYPE,
      formatPromptTabTitle(target, title),
      vscode.ViewColumn.Active,
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: [this.deps.webviewRoot],
      },
    );
    panel.iconPath = this.deps.iconPath;

    await this.bindPanel(panel, target, title);
  }

  async deserializeWebviewPanel(
    webviewPanel: vscode.WebviewPanel,
    state: unknown,
  ): Promise<void> {
    const target = readRestoredPromptTarget(state);
    if (!target) {
      webviewPanel.dispose();
      return;
    }

    webviewPanel.webview.options = {
      enableScripts: true,
      localResourceRoots: [this.deps.webviewRoot],
    };
    webviewPanel.iconPath = this.deps.iconPath;

    await this.bindPanel(webviewPanel, target);
  }

  pushContextUpdate(): void {
    for (const entry of this.tabsByKey.values()) {
      entry.bridge.post({
        type: 'host/context',
        context: buildHostContext('promptTab', undefined, entry.target),
      });
    }
  }

  notifyPromptsChanged(): void {
    for (const entry of this.tabsByKey.values()) {
      entry.bridge.post({ type: 'host/promptsChanged' });
    }
  }

  closeTemplateTab(templateId: string): void {
    const entry = this.tabsByKey.get(`template:${templateId}`);
    if (entry) {
      entry.panel.dispose();
    }
  }

  dispose(): void {
    for (const entry of [...this.tabsByKey.values()]) {
      entry.bridge.dispose();
      entry.panel.dispose();
    }
    this.tabsByKey.clear();
  }

  private async bindPanel(
    panel: vscode.WebviewPanel,
    target: HostPromptTabTarget,
    title?: string,
  ): Promise<void> {
    let entry: OpenPromptTabEntry | undefined;
    const bridge = new WebviewRpcBridge(
      panel.webview,
      this.deps.runtime,
      this.deps.logger,
      {
        onPromptTabStateChanged: (nextTarget, nextTitle, dirty) => {
          panel.title = formatPromptTabTitle(nextTarget, nextTitle, dirty);
          if (!entry) {
            return;
          }
          const nextKey = promptTargetKey(nextTarget);
          entry.target = nextTarget;
          if (nextKey !== entry.key) {
            if (this.tabsByKey.get(entry.key) === entry) {
              this.tabsByKey.delete(entry.key);
            }
            entry.key = nextKey;
            this.tabsByKey.set(nextKey, entry);
          }
        },
        onPromptsChanged: () => {
          this.deps.onPromptsChanged();
        },
        onUsePromptTemplate: (template) => {
          this.deps.onUsePromptTemplate(template);
        },
        onFocusView: (view) => {
          this.deps.onFocusView(view);
        },
        onCloseSelf: () => {
          panel.dispose();
        },
      },
    );

    const key = promptTargetKey(target);
    const tabEntry: OpenPromptTabEntry = { panel, bridge, key, target };
    entry = tabEntry;
    this.tabsByKey.set(key, tabEntry);

    panel.onDidDispose(() => {
      bridge.dispose();
      if (this.tabsByKey.get(tabEntry.key) === tabEntry) {
        this.tabsByKey.delete(tabEntry.key);
      }
    });

    try {
      panel.webview.html = await renderWebviewHtml(
        panel.webview,
        this.deps.webviewRoot,
        {
          title: formatPromptTabTitle(target, title),
          context: buildHostContext('promptTab', undefined, target),
        },
      );
    } catch (error: unknown) {
      const detail = error instanceof Error ? error.message : String(error);
      this.deps.logger.error('Failed to render Morse prompt editor tab', error);
      panel.webview.html = renderFallbackHtml(
        'Morse webview bundle missing',
        `Could not load media/webview/index.html (${detail}).`,
      );
    }
  }
}

export function promptTargetKey(target: HostPromptTabTarget): string {
  return target.kind === 'template'
    ? `template:${target.templateId}`
    : target.kind;
}

function formatPromptTabTitle(
  target: HostPromptTabTarget,
  title?: string,
  dirty?: boolean,
): string {
  const trimmed = title?.trim();
  const base = trimmed
    ? trimmed
    : target.kind === 'new'
      ? 'New Prompt Template'
      : target.kind === 'import'
        ? 'Import Prompt Template'
        : 'Prompt Template';
  const shortened = base.length > 40 ? `${base.slice(0, 39)}…` : base;
  return dirty ? `● ${shortened}` : shortened;
}

function readRestoredPromptTarget(
  state: unknown,
): HostPromptTabTarget | undefined {
  if (!state || typeof state !== 'object') {
    return undefined;
  }
  const value = (state as Record<string, unknown>)[PROMPT_TAB_STATE_KEY];
  if (!value || typeof value !== 'object') {
    return undefined;
  }
  const candidate = value as Record<string, unknown>;
  if (candidate.kind === 'new' || candidate.kind === 'import') {
    return { kind: candidate.kind };
  }
  if (
    candidate.kind === 'template' &&
    typeof candidate.templateId === 'string' &&
    candidate.templateId.length > 0
  ) {
    return { kind: 'template', templateId: candidate.templateId };
  }
  return undefined;
}
