import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import * as vscode from 'vscode';
import type { HostEnvironmentContext } from '@morse/protocol';

export interface RenderWebviewOptions {
  title: string;
  context: HostEnvironmentContext;
}

/**
 * Loads the built Angular bundle from `media/webview/index.html`, rewrites
 * `<base>` to the webview URI, injects a strict CSP with a cryptographic nonce,
 * and embeds the initial `HostEnvironmentContext`.
 */
export async function renderWebviewHtml(
  webview: vscode.Webview,
  webviewRoot: vscode.Uri,
  options: RenderWebviewOptions,
): Promise<string> {
  const indexUri = vscode.Uri.joinPath(webviewRoot, 'index.html');
  const raw = await readFile(indexUri.fsPath, 'utf8');
  const nonce = createNonce();
  const base = webview.asWebviewUri(webviewRoot).toString().replace(/\/+$/, '');
  const cspSource = webview.cspSource;

  const csp = [
    `default-src 'none'`,
    `img-src ${cspSource} data: blob: https:`,
    `media-src ${cspSource} data: blob:`,
    `font-src ${cspSource} data:`,
    `style-src ${cspSource} 'unsafe-inline'`,
    `script-src 'nonce-${nonce}' 'strict-dynamic' ${cspSource}`,
    `connect-src ${cspSource}`,
  ].join('; ');

  const serializedContext = JSON.stringify(options.context).replace(
    /</g,
    '\\u003c',
  );
  const bootstrapScript = `<script nonce="${nonce}">window.__MORSE_HOST_CONTEXT__ = ${serializedContext};</script>`;

  const withBase = /<base\s+href=/i.test(raw)
    ? raw.replace(/<base\s+href="[^"]*"\s*\/?>/i, `<base href="${base}/">`)
    : raw.replace(/<head>/i, `<head>\n  <base href="${base}/">`);

  return withBase
    .replace(/<script\b/gi, `<script nonce="${nonce}"`)
    .replace(
      /<title>.*?<\/title>/i,
      `<title>${escapeHtml(options.title)}</title>`,
    )
    .replace(
      /<head>/i,
      `<head>\n  <meta http-equiv="Content-Security-Policy" content="${csp}">\n  ${bootstrapScript}`,
    );
}

export function renderFallbackHtml(title: string, detail: string): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline';">
  <title>${escapeHtml(title)}</title>
  <style>
    body {
      margin: 0;
      padding: 20px;
      font-family: var(--vscode-font-family, sans-serif);
      color: var(--vscode-foreground, #cccccc);
      background: var(--vscode-sideBar-background, #1e1e1e);
      line-height: 1.5;
    }
    h3 { margin: 0 0 8px; font-size: 14px; }
    p { margin: 0 0 12px; font-size: 13px; color: var(--vscode-descriptionForeground, #999); }
    code {
      font-family: var(--vscode-editor-font-family, monospace);
      background: var(--vscode-textCodeBlock-background, rgba(255,255,255,0.08));
      padding: 2px 5px;
      border-radius: 3px;
    }
  </style>
</head>
<body>
  <h3>${escapeHtml(title)}</h3>
  <p>${escapeHtml(detail)}</p>
</body>
</html>`;
}

function createNonce(): string {
  return randomBytes(16).toString('base64url');
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}
