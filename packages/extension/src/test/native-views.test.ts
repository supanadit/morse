import * as assert from 'assert';
import type { PromptTemplate, SessionSummary } from '@morse/protocol';
import type { MorseRuntime, RuntimeEvent } from '@morse/runtime';
import * as vscode from 'vscode';
import { PromptTemplatesTreeProvider } from '../views/prompt-templates-tree-provider';
import {
  SessionsTreeProvider,
  matchesWorkspaceRoots,
} from '../views/sessions-tree-provider';

function makeSession(overrides: Partial<SessionSummary>): SessionSummary {
  return {
    id: 's1',
    engineId: 'claude',
    cwd: '/repo/a',
    title: 'Session 1',
    createdAt: '2026-12-30T10:00:00.000Z',
    updatedAt: '2026-12-30T10:00:00.000Z',
    messageCount: 2,
    streaming: false,
    ...overrides,
  };
}

function makeTemplate(overrides: Partial<PromptTemplate>): PromptTemplate {
  return {
    id: 'global:review',
    name: 'review',
    description: 'Review changes',
    args: [],
    body: 'Review {{target}}',
    source: 'morse',
    scope: 'global',
    filePath: '/home/user/.morse/prompts/review.md',
    editable: true,
    ...overrides,
  };
}

suite('Native VS Code TreeViews', () => {
  test('matchesWorkspaceRoots scopes sessions to workspace folders cleanly', () => {
    assert.strictEqual(matchesWorkspaceRoots('/repo/a', ['/repo/a']), true);
    assert.strictEqual(
      matchesWorkspaceRoots('/repo/a/packages/web', ['/repo/a']),
      true,
    );
    assert.strictEqual(matchesWorkspaceRoots('/repo/ab', ['/repo/a']), false);
    assert.strictEqual(matchesWorkspaceRoots(undefined, ['/repo/a']), false);
    assert.strictEqual(matchesWorkspaceRoots('/anywhere', []), true);
  });

  test('SessionsTreeProvider renders flat root sessions for single workspace with nested children', async () => {
    let globalListener: ((event: RuntimeEvent) => void) | undefined;
    let unsubscribed = 0;

    const sessions: SessionSummary[] = [
      makeSession({
        id: 'root-old',
        title: 'Older Session',
        cwd: '/repo/a',
        updatedAt: '2026-12-30T08:00:00.000Z',
      }),
      makeSession({
        id: 'root-run',
        title: 'Running Session',
        cwd: '/repo/a',
        streaming: true,
        updatedAt: '2026-12-30T07:00:00.000Z',
      }),
      makeSession({
        id: 'child-sub',
        parentId: 'root-old',
        subagent: true,
        title: 'Subagent Task',
        cwd: '/repo/a',
        updatedAt: '2026-12-30T09:00:00.000Z',
      }),
      makeSession({
        id: 'other-workspace',
        title: 'Outside Repo',
        cwd: '/repo/other',
        updatedAt: '2026-12-30T11:00:00.000Z',
      }),
    ];

    const runtime = {
      sessions: {
        listSessions: async () => sessions,
        subscribeGlobalEvents: (cb: (event: RuntimeEvent) => void) => {
          globalListener = cb;
          return () => {
            unsubscribed += 1;
            globalListener = undefined;
          };
        },
      },
    } as unknown as MorseRuntime;

    const provider = new SessionsTreeProvider({
      runtime,
      getWorkspaceRoots: () => ['/repo/a'],
    });

    const roots = await provider.getChildren();
    assert.strictEqual(roots.length, 2);
    assert.strictEqual(roots[0]?.kind, 'session');
    if (roots[0]?.kind === 'session') {
      assert.strictEqual(roots[0].session.id, 'root-run');
      const runningItem = provider.getTreeItem(roots[0]);
      assert.strictEqual(runningItem.contextValue, 'session');
      assert.strictEqual(runningItem.command?.command, 'morse.openSession');
      assert.deepStrictEqual(runningItem.command?.arguments, ['root-run']);
    }

    assert.strictEqual(roots[1]?.kind, 'session');
    if (roots[1]?.kind === 'session') {
      assert.strictEqual(roots[1].session.id, 'root-old');
      const parentItem = provider.getTreeItem(roots[1]);
      assert.strictEqual(
        parentItem.collapsibleState,
        vscode.TreeItemCollapsibleState.Collapsed,
      );

      const children = await provider.getChildren(roots[1]);
      assert.strictEqual(children.length, 1);
      assert.strictEqual(children[0]?.kind, 'session');
      if (children[0]?.kind === 'session') {
        assert.strictEqual(children[0].session.id, 'child-sub');
        const subItem = provider.getTreeItem(children[0]);
        assert.strictEqual(subItem.contextValue, 'session.subagent');
      }
    }

    // Coalesced refresh fires when global runtime event arrives
    let refreshCount = 0;
    const listener = provider.onDidChangeTreeData(() => {
      refreshCount += 1;
    });
    globalListener?.({ type: 'session/updated', data: {} });
    globalListener?.({ type: 'session/updated', data: {} });
    await new Promise((resolve) => setTimeout(resolve, 160));
    assert.strictEqual(refreshCount, 1);

    listener.dispose();
    provider.dispose();
    assert.strictEqual(unsubscribed, 1);
  });

  test('SessionsTreeProvider groups by project when multiple workspace roots exist', async () => {
    const runtime = {
      sessions: {
        listSessions: async () => [
          makeSession({ id: 'a1', cwd: '/repo/alpha', title: 'Alpha' }),
          makeSession({ id: 'b1', cwd: '/repo/beta', title: 'Beta' }),
        ],
        subscribeGlobalEvents: () => () => {},
      },
    } as unknown as MorseRuntime;

    const provider = new SessionsTreeProvider({
      runtime,
      getWorkspaceRoots: () => ['/repo/alpha', '/repo/beta'],
    });

    const groups = await provider.getChildren();
    assert.strictEqual(groups.length, 2);
    assert.strictEqual(groups[0]?.kind, 'project');
    assert.strictEqual(groups[1]?.kind, 'project');
    if (groups[0]?.kind === 'project') {
      const groupItem = provider.getTreeItem(groups[0]);
      assert.strictEqual(groupItem.contextValue, 'sessionProject');
      const groupChildren = await provider.getChildren(groups[0]);
      assert.strictEqual(groupChildren.length, 1);
    }

    provider.dispose();
  });

  test('PromptTemplatesTreeProvider groups templates into Project and Global scopes', () => {
    const templates: PromptTemplate[] = [
      makeTemplate({
        id: 'project:fix',
        name: 'fix',
        scope: 'project',
        description: 'Fix root cause',
        filePath: '/repo/.morse/prompts/fix.md',
      }),
      makeTemplate({
        id: 'global:review',
        name: 'review',
        scope: 'global',
        source: 'pi',
        description: 'Code review',
        filePath: undefined,
      }),
    ];

    const runtime = {
      prompts: {
        list: () => templates,
      },
    } as unknown as MorseRuntime;

    const provider = new PromptTemplatesTreeProvider({
      runtime,
      getWorkspaceCwd: () => '/repo',
      watchWorkspace: false,
    });

    const scopes = provider.getChildren();
    assert.strictEqual(scopes.length, 2);
    assert.strictEqual(scopes[0]?.kind, 'scope');
    assert.strictEqual(scopes[1]?.kind, 'scope');

    if (scopes[0]?.kind === 'scope') {
      assert.strictEqual(scopes[0].scope, 'project');
      const projectItems = provider.getChildren(scopes[0]);
      assert.strictEqual(projectItems.length, 1);
      const item = provider.getTreeItem(projectItems[0]!);
      assert.strictEqual(item.label, '/fix');
      assert.strictEqual(item.contextValue, 'promptTemplate.withFile');
      assert.strictEqual(item.command?.command, 'morse.editPromptTemplate');
    }

    if (scopes[1]?.kind === 'scope') {
      assert.strictEqual(scopes[1].scope, 'global');
      const globalItems = provider.getChildren(scopes[1]);
      assert.strictEqual(globalItems.length, 1);
      const item = provider.getTreeItem(globalItems[0]!);
      assert.strictEqual(item.label, '/review');
      assert.strictEqual(item.contextValue, 'promptTemplate');
      assert.strictEqual(item.description, 'pi · Code review');
    }

    provider.dispose();
  });
});
