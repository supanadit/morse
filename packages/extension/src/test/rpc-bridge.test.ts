import * as assert from 'assert';
import type { HostToWebviewMessage } from '@morse/protocol';
import { NotFoundError, type MorseRuntime, type RuntimeEvent } from '@morse/runtime';
import * as vscode from 'vscode';
import type { OutputChannelLogger } from '../host/logger';
import { WebviewRpcBridge, type WebviewHostCallbacks } from '../host/rpc-bridge';

function createBridgeHarness(options?: {
  callbacks?: WebviewHostCallbacks;
  runtimeOverrides?: Partial<MorseRuntime>;
}) {
  let receiveListener: ((raw: unknown) => void) | undefined;
  const posted: HostToWebviewMessage[] = [];
  const warnings: string[] = [];
  let listenerDisposed = false;
  let globalUnsubscribed = 0;
  let globalListener: ((event: RuntimeEvent) => void) | undefined;

  const webview = {
    onDidReceiveMessage: (cb: (raw: unknown) => void) => {
      receiveListener = cb;
      return {
        dispose: () => {
          listenerDisposed = true;
        },
      };
    },
    postMessage: async (message: HostToWebviewMessage) => {
      posted.push(message);
      return true;
    },
  } as unknown as vscode.Webview;

  const runtime = {
    engines: {
      listEngines: async () => [{ id: 'opencode', name: 'OpenCode' }],
      getEngineModels: async () => ({ models: [] }),
      getEngineQuota: async () => undefined,
      getTuiActions: () => [],
      resolveTuiAction: () => undefined,
    },
    sessions: {
      listSessions: async () => [],
      reconcileAllSessions: async () => ({
        totalSessions: 0,
        engines: [],
        reconciledAt: '2026-12-27T00:00:00.000Z',
      }),
      renameSession: async (id: string, payload: { title: string }) => {
        if (id === 'missing') {
          throw new NotFoundError('Session not found');
        }
        return {
          id,
          engineId: 'opencode',
          cwd: '/tmp',
          title: payload.title,
          createdAt: '2026-12-27T00:00:00.000Z',
          updatedAt: '2026-12-27T00:00:00.000Z',
        };
      },
      subscribeGlobalEvents: (cb: (event: RuntimeEvent) => void) => {
        globalListener = cb;
        return () => {
          globalUnsubscribed += 1;
          globalListener = undefined;
        };
      },
      subscribeSessionEvents: () => () => {},
    },
    prompts: {
      list: () => [],
      save: (req: { name: string; scope: 'global' | 'project'; body: string }) => ({
        id: `${req.scope}:${req.name}`,
        name: req.name,
        scope: req.scope,
        body: req.body,
        args: [],
        source: 'morse',
        editable: true,
      }),
      delete: () => ({ deleted: true }),
      parse: () => {
        throw new Error('not implemented');
      },
      discover: () => [],
    },
    browseDirectories: async () => ({
      path: '/tmp',
      directories: [],
      isGitRepo: false,
      roots: [],
    }),
    ...options?.runtimeOverrides,
  } as unknown as MorseRuntime;

  const logger = {
    log: () => {},
    info: () => {},
    warn: (message: string) => {
      warnings.push(message);
    },
    error: () => {},
    debug: () => {},
    show: () => {},
    dispose: () => {},
  } as unknown as OutputChannelLogger;

  const bridge = new WebviewRpcBridge(
    webview,
    runtime,
    logger,
    options?.callbacks,
  );

  return {
    bridge,
    posted,
    warnings,
    isListenerDisposed: () => listenerDisposed,
    getGlobalUnsubscribed: () => globalUnsubscribed,
    emitGlobal: (event: RuntimeEvent) => globalListener?.(event),
    send: async (message: unknown) => {
      receiveListener?.(message);
      await new Promise((resolve) => setTimeout(resolve, 10));
    },
  };
}

suite('WebviewRpcBridge', () => {
  test('dispatches RPC requests and returns typed results', async () => {
    const h = createBridgeHarness();
    await h.send({
      type: 'rpc/request',
      id: 'req-1',
      method: 'sessions/rename',
      params: { id: 's1', payload: { title: 'Renamed' } },
    });

    assert.strictEqual(h.posted.length, 1);
    assert.deepStrictEqual(h.posted[0], {
      type: 'rpc/response',
      id: 'req-1',
      ok: true,
      result: {
        id: 's1',
        engineId: 'opencode',
        cwd: '/tmp',
        title: 'Renamed',
        createdAt: '2026-12-27T00:00:00.000Z',
        updatedAt: '2026-12-27T00:00:00.000Z',
      },
    });
    h.bridge.dispose();
  });

  test('propagates RuntimeError code and message on RPC failure', async () => {
    const h = createBridgeHarness();
    await h.send({
      type: 'rpc/request',
      id: 'req-2',
      method: 'sessions/rename',
      params: { id: 'missing', payload: { title: 'X' } },
    });

    assert.strictEqual(h.warnings.length, 1);
    assert.deepStrictEqual(h.posted[0], {
      type: 'rpc/response',
      id: 'req-2',
      ok: false,
      error: 'Session not found',
      code: 'NOT_FOUND',
    });
    h.bridge.dispose();
  });

  test('returns error response for unknown RPC methods', async () => {
    const h = createBridgeHarness();
    await h.send({
      type: 'rpc/request',
      id: 'req-3',
      method: 'nonexistent/method',
    });

    assert.strictEqual(h.posted.length, 1);
    assert.strictEqual(h.posted[0]?.type, 'rpc/response');
    if (h.posted[0]?.type === 'rpc/response') {
      assert.strictEqual(h.posted[0].ok, false);
      if (!h.posted[0].ok) {
        assert.match(h.posted[0].error, /Unknown RPC method/);
      }
    }
    h.bridge.dispose();
  });

  test('manages stream subscriptions and unsubscribes on dispose', async () => {
    const h = createBridgeHarness();
    await h.send({
      type: 'stream/subscribe',
      subscriptionId: 'sub-1',
      channel: 'global',
    });

    assert.deepStrictEqual(h.posted[0], {
      type: 'stream/opened',
      subscriptionId: 'sub-1',
    });

    h.emitGlobal({ type: 'turn/done', data: { sessionId: 's1' } });
    assert.deepStrictEqual(h.posted[1], {
      type: 'stream/event',
      subscriptionId: 'sub-1',
      event: { type: 'turn/done', data: { sessionId: 's1' } },
    });

    h.bridge.dispose();
    assert.strictEqual(h.isListenerDisposed(), true);
    assert.strictEqual(h.getGlobalUnsubscribed(), 1);

    // Messages posted after dispose are ignored
    const countBefore = h.posted.length;
    h.bridge.post({ type: 'stream/opened', subscriptionId: 'sub-after' });
    assert.strictEqual(h.posted.length, countBefore);
  });

  test('forwards host lifecycle and native view callbacks', async () => {
    const events: string[] = [];
    const h = createBridgeHarness({
      callbacks: {
        onReady: () => events.push('ready'),
        onActiveSessionChanged: (id, title) =>
          events.push(`active:${id}:${title}`),
        onOpenSessionInTab: (id, title) => events.push(`tab:${id}:${title}`),
        onFocusView: (view) => events.push(`focus:${view}`),
        onOpenPromptTab: (target, title) =>
          events.push(`promptTab:${target.kind}:${title ?? ''}`),
        onUsePromptTemplate: (tpl) => events.push(`use:${tpl.name}`),
        onPromptTabStateChanged: (target, title, dirty) =>
          events.push(`promptState:${target.kind}:${title}:${Boolean(dirty)}`),
        onCloseSelf: () => events.push('closeSelf'),
        onPromptsChanged: () => events.push('promptsChanged'),
      },
    });

    await h.send({ type: 'host/ready' });
    await h.send({
      type: 'host/activeSessionChanged',
      sessionId: 's1',
      title: 'Alpha',
    });
    await h.send({
      type: 'host/openSessionInTab',
      sessionId: 's1',
      title: 'Alpha',
    });
    await h.send({ type: 'host/focusView', view: 'prompts' });
    await h.send({
      type: 'host/openPromptTab',
      target: { kind: 'new' },
      title: 'New Prompt',
    });
    await h.send({
      type: 'host/usePromptTemplate',
      template: {
        id: 'global:fix',
        name: 'fix',
        args: [],
        body: 'Fix bug',
        source: 'morse',
        scope: 'global',
        editable: true,
      },
    });
    await h.send({
      type: 'host/promptTabStateChanged',
      target: { kind: 'template', templateId: 'global:fix' },
      title: '/fix',
      dirty: true,
    });
    await h.send({ type: 'host/closeSelf' });
    await h.send({
      type: 'rpc/request',
      id: 'req-save',
      method: 'prompts/save',
      params: { name: 'fix', scope: 'global', args: [], body: 'Fix bug' },
    });
    await h.send({
      type: 'rpc/request',
      id: 'req-del',
      method: 'prompts/delete',
      params: { name: 'fix', scope: 'global' },
    });

    assert.deepStrictEqual(events, [
      'ready',
      'active:s1:Alpha',
      'tab:s1:Alpha',
      'focus:prompts',
      'promptTab:new:New Prompt',
      'use:fix',
      'promptState:template:/fix:true',
      'closeSelf',
      'promptsChanged',
      'promptsChanged',
    ]);
    h.bridge.dispose();
  });
});
