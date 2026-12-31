import * as vscode from 'vscode';
import type { PromptTemplate, PromptTemplateScope } from '@morse/protocol';
import type { MorseRuntime } from '@morse/runtime';

export const PROMPTS_VIEW_ID = 'morse.prompts';

export type PromptTreeNode =
  | {
      kind: 'scope';
      scope: PromptTemplateScope;
      templates: PromptTemplate[];
    }
  | {
      kind: 'template';
      template: PromptTemplate;
    };

export interface PromptTemplatesTreeProviderDeps {
  runtime: MorseRuntime;
  getWorkspaceCwd: () => string | undefined;
  watchWorkspace?: boolean;
}

/**
 * Native VS Code TreeView for Morse prompt templates inside the `morse` view
 * container, mirroring Explorer's native collapsible sections (Outline /
 * Timeline) instead of rendering rail tabs inside the chat webview.
 */
export class PromptTemplatesTreeProvider
  implements vscode.TreeDataProvider<PromptTreeNode>, vscode.Disposable
{
  private readonly changeEmitter = new vscode.EventEmitter<
    PromptTreeNode | undefined
  >();
  readonly onDidChangeTreeData = this.changeEmitter.event;

  private readonly disposables: vscode.Disposable[] = [];
  private templates: PromptTemplate[] = [];
  private loaded = false;
  private disposed = false;

  constructor(private readonly deps: PromptTemplatesTreeProviderDeps) {
    if (deps.watchWorkspace !== false) {
      const watcher = vscode.workspace.createFileSystemWatcher(
        '**/.morse/prompts/**/*.md',
      );
      this.disposables.push(
        watcher,
        watcher.onDidCreate(() => this.refresh()),
        watcher.onDidChange(() => this.refresh()),
        watcher.onDidDelete(() => this.refresh()),
      );
    }
  }

  refresh(): void {
    if (this.disposed) {
      return;
    }
    this.loaded = false;
    this.changeEmitter.fire(undefined);
  }

  getChildren(element?: PromptTreeNode): PromptTreeNode[] {
    if (!this.loaded) {
      this.loadTemplates();
    }

    if (!element) {
      const project = this.templates.filter((t) => t.scope === 'project');
      const global = this.templates.filter((t) => t.scope === 'global');
      const groups: PromptTreeNode[] = [];
      if (project.length > 0) {
        groups.push({ kind: 'scope', scope: 'project', templates: project });
      }
      if (global.length > 0) {
        groups.push({ kind: 'scope', scope: 'global', templates: global });
      }
      return groups;
    }

    if (element.kind === 'scope') {
      return element.templates.map((template) => ({
        kind: 'template',
        template,
      }));
    }

    return [];
  }

  getTreeItem(element: PromptTreeNode): vscode.TreeItem {
    if (element.kind === 'scope') {
      const label = element.scope === 'project' ? 'Project' : 'Global';
      const item = new vscode.TreeItem(
        label,
        vscode.TreeItemCollapsibleState.Expanded,
      );
      item.id = `scope:${element.scope}`;
      item.description = `${element.templates.length}`;
      item.iconPath = new vscode.ThemeIcon(
        element.scope === 'project' ? 'folder' : 'globe',
      );
      item.contextValue = 'promptScope';
      return item;
    }

    const { template } = element;
    const item = new vscode.TreeItem(
      `/${template.name}`,
      vscode.TreeItemCollapsibleState.None,
    );
    item.id = `prompt:${template.id}`;
    const descParts = [
      template.source !== 'morse' ? template.source : undefined,
      template.description || template.argumentHint,
    ].filter((value): value is string => Boolean(value));
    if (descParts.length > 0) {
      item.description = descParts.join(' · ');
    }
    item.tooltip = buildTemplateTooltip(template);
    item.iconPath = new vscode.ThemeIcon('file-code');
    item.contextValue = template.filePath
      ? 'promptTemplate.withFile'
      : 'promptTemplate';
    item.command = {
      command: 'morse.editPromptTemplate',
      title: 'Edit Prompt Template',
      arguments: [template],
    };
    return item;
  }

  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    for (const disposable of this.disposables) {
      disposable.dispose();
    }
    this.disposables.length = 0;
    this.changeEmitter.dispose();
  }

  private loadTemplates(): void {
    try {
      this.templates = this.deps.runtime.prompts.list(
        this.deps.getWorkspaceCwd(),
      );
    } catch {
      this.templates = [];
    } finally {
      this.loaded = true;
    }
  }
}

function buildTemplateTooltip(template: PromptTemplate): vscode.MarkdownString {
  const md = new vscode.MarkdownString();
  const signature = template.argumentHint
    ? `/${template.name} ${template.argumentHint}`
    : `/${template.name}`;
  md.appendMarkdown(`**\`${signature}\`**  \n`);
  md.appendMarkdown(
    `Scope: \`${template.scope}\` · Source: \`${template.source}\``,
  );
  if (template.description) {
    md.appendMarkdown('\n\n');
    md.appendText(template.description);
  }
  if (template.filePath) {
    md.appendMarkdown(`\n\nFile: \`${template.filePath}\``);
  }
  return md;
}
