import * as assert from 'assert';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as vscode from 'vscode';
import { renderFallbackHtml, renderWebviewHtml } from '../views/webview-html';

function createFakeWebview(): vscode.Webview {
  return {
    cspSource: 'https://webview.example.test',
    asWebviewUri: (uri: vscode.Uri) =>
      vscode.Uri.parse(`https://webview.example.test${uri.path}`),
  } as unknown as vscode.Webview;
}

suite('webview-html rendering', () => {
  let tempDir: string;

  setup(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'morse-webview-html-'));
    await writeFile(
      join(tempDir, 'index.html'),
      '<!doctype html><html><head><base href="/"><title>Old</title></head><body><script src="main.js"></script></body></html>',
      'utf8',
    );
  });

  teardown(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  test('injects CSP nonce, rewrites base href, and nonces script tags', async () => {
    const webview = createFakeWebview();
    const root = vscode.Uri.file(tempDir);

    const html1 = await renderWebviewHtml(webview, root, {
      title: 'Morse <Chat> & "More"',
      context: {
        host: 'vscode',
        surface: 'sidebar',
        workspaceCwd: '/tmp/project',
        workspaceRoots: ['/tmp/project'],
      },
    });
    const html2 = await renderWebviewHtml(webview, root, {
      title: 'Morse',
      context: { host: 'vscode', surface: 'sidebar' },
    });

    const nonceMatch1 = /nonce-([A-Za-z0-9_-]+)/.exec(html1);
    const nonceMatch2 = /nonce-([A-Za-z0-9_-]+)/.exec(html2);
    assert.ok(nonceMatch1?.[1], 'Expected CSP nonce in rendered HTML');
    assert.ok(nonceMatch2?.[1], 'Expected CSP nonce in second render');
    assert.notStrictEqual(nonceMatch1[1], nonceMatch2[1], 'Nonces must be unique per render');

    const nonce = nonceMatch1[1];
    assert.ok(html1.includes(`<script nonce="${nonce}" src="main.js"></script>`));
    assert.ok(html1.includes('<title>Morse &lt;Chat&gt; &amp; &quot;More&quot;</title>'));
    assert.ok(html1.includes('https://webview.example.test'));
    assert.ok(!html1.includes('<base href="/">'));
  });

  test('escapes closing script tags embedded in host context JSON', async () => {
    const webview = createFakeWebview();
    const root = vscode.Uri.file(tempDir);

    const html = await renderWebviewHtml(webview, root, {
      title: 'Morse',
      context: {
        host: 'vscode',
        surface: 'tab',
        workspaceCwd: '/tmp/</script><script>alert(1)</script>',
      },
    });

    assert.ok(!html.includes('</script><script>alert(1)</script>'));
    assert.ok(html.includes('\\u003c/script>'));
  });

  test('escapes title and detail in renderFallbackHtml', () => {
    const html = renderFallbackHtml('<b>Oops</b>', 'Bad "detail" & <tag>');
    assert.ok(html.includes('&lt;b&gt;Oops&lt;/b&gt;'));
    assert.ok(html.includes('Bad &quot;detail&quot; &amp; &lt;tag&gt;'));
  });
});
