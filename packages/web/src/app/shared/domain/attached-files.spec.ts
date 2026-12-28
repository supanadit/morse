import { describe, expect, it } from 'vitest';
import { formatTurnPreview, parseUserMessage } from './attached-files';
import { formatPinBlock } from '@shared/domain/pin';

describe('formatTurnPreview', () => {
  it('strips self-closing attached_file tags and returns clean prompt text', () => {
    const raw =
      '<attached_file name="packages/server/src/app.module.ts:L1:1-L15:1" mime="text/plain" size="0" />\n\nJelaskan isi file ini';
    expect(formatTurnPreview(raw)).toBe('Jelaskan isi file ini');
  });

  it('strips attached_file blocks with body content', () => {
    const raw =
      '<attached_file name="packages/extension/src/views/webview-html.ts:L92-94" mime="text/plain">\nfunction createNonce() {\n  return "abc";\n}\n</attached_file>\n\nTau ini code apa ?';
    expect(formatTurnPreview(raw)).toBe('Tau ini code apa ?');
  });

  it('strips multiple attached_file tags and leading display badges', () => {
    const raw =
      '`📎 packages/server/README.md` `📎 packages/web/src/styles.css`\n\nBandingkan keduanya';
    expect(formatTurnPreview(raw)).toBe('Bandingkan keduanya');
  });

  it('handles truncated attached_file tags safely', () => {
    const raw = '<attached_file name="packages/extension/src/views/we';
    expect(formatTurnPreview(raw)).toBe('');
  });

  it('returns a concise fallback for file-only turns', () => {
    const single =
      '<attached_file name="packages/server/src/app.module.ts:L1:1-L15:1" mime="text/plain" size="0" />';
    expect(formatTurnPreview(single)).toBe('app.module.ts:L1:1-L15:1');

    const multi =
      '<attached_file name="packages/server/src/app.module.ts" mime="text/plain" size="0" />\n<attached_file name="packages/server/README.md" mime="text/plain" size="0" />';
    expect(formatTurnPreview(multi)).toBe('app.module.ts +1');
  });

  it('returns a concise fallback for image-only and mixed turns', () => {
    expect(
      formatTurnPreview('', [
        {
          id: 'img-1',
          name: 'screenshot.png',
          mimeType: 'image/png',
          size: 1024,
          dataUrl: 'data:image/png;base64,AAA',
        },
      ]),
    ).toBe('1 image');

    expect(
      formatTurnPreview(
        '<attached_file name="packages/server/README.md" mime="text/plain" size="0" />',
        [
          {
            id: 'img-1',
            name: 'a.png',
            mimeType: 'image/png',
            size: 100,
            dataUrl: 'data:image/png;base64,AAA',
          },
          {
            id: 'img-2',
            name: 'b.png',
            mimeType: 'image/png',
            size: 100,
            dataUrl: 'data:image/png;base64,BBB',
          },
        ],
      ),
    ).toBe('2 images, 1 file');
  });

  it('strips attached_pin tags and returns a fallback label for pin-only turns', () => {
    const pin = formatPinBlock({
      id: 'p1',
      sessionId: 's1',
      cwd: '/r',
      path: 'README.md',
      startLine: 120,
      startColumn: 1,
      endColumn: 275,
      text: '- **Web workspace** — built with Angular 22',
      note: 'Perbaiki bagian ini',
    });
    expect(formatTurnPreview(`${pin}\n\nPerhatikan itu`)).toBe(
      'Perhatikan itu',
    );
    expect(formatTurnPreview(pin)).toBe('README.md (L120:1-275)');
  });
});

describe('parseUserMessage', () => {
  it('extracts attached_pin blocks into pin chips and keeps user text separate', () => {
    const pin1 = formatPinBlock({
      id: 'p1',
      sessionId: 's1',
      cwd: '/r',
      path: 'README.md',
      startLine: 120,
      startColumn: 1,
      endColumn: 275,
      text: '- **Web workspace** — built with Angular 22',
      note: 'Untuk bagian ini perlu diperbaiki',
    });
    const pin2 = formatPinBlock({
      id: 'p2',
      sessionId: 's1',
      cwd: '/r',
      path: 'README.md',
      startLine: 124,
      endLine: 139,
      text: '## Repository Layout\n\n> Note: keep this line',
      note: 'Bagian ini sepertinya tidak perlu',
    });

    const parsed = parseUserMessage({
      id: 'm1',
      role: 'user',
      text: `${pin1}\n\n${pin2}\n\nPerhatikan itu`,
      createdAt: '2026-12-24T00:00:00.000Z',
    });

    expect(parsed.text).toBe('Perhatikan itu');
    expect(parsed.pins).toHaveLength(2);
    expect(parsed.pins[0]).toMatchObject({
      path: 'README.md',
      range: 'L120:1-275',
      lang: 'md',
      code: '- **Web workspace** — built with Angular 22',
      note: 'Untuk bagian ini perlu diperbaiki',
    });
    expect(parsed.pins[1]).toMatchObject({
      path: 'README.md',
      range: 'L124-139',
      lang: 'md',
      code: '## Repository Layout\n\n> Note: keep this line',
      note: 'Bagian ini sepertinya tidak perlu',
    });
  });

  it('handles code-only, note-only, nested fences, and literal closing tags inside code', () => {
    const nested = formatPinBlock({
      id: 'p1',
      sessionId: 's1',
      cwd: '/r',
      path: 'src/pin.ts',
      startLine: 10,
      endLine: 14,
      text: 'const tag = "</attached_pin>";\nconst md = "```ts";',
      note: '```bash\necho check\n```',
    });
    const codeOnly = formatPinBlock({
      id: 'p2',
      sessionId: 's1',
      cwd: '/r',
      path: 'src/a.ts',
      startLine: 3,
      text: 'export const x = 1;',
    });
    const noteOnly = formatPinBlock({
      id: 'p3',
      sessionId: 's1',
      cwd: '/r',
      path: 'src/b.ts',
      startLine: 7,
      note: 'Remember this line',
    });

    const parsed = parseUserMessage({
      id: 'm2',
      role: 'user',
      text: `${nested}\n\n${codeOnly}\n\n${noteOnly}\n\nCheck all three`,
      createdAt: '2026-12-24T00:00:00.000Z',
    });

    expect(parsed.text).toBe('Check all three');
    expect(parsed.pins).toHaveLength(3);
    expect(parsed.pins[0]?.code).toBe(
      'const tag = "</attached_pin>";\nconst md = "```ts";',
    );
    expect(parsed.pins[0]?.note).toBe('```bash\necho check\n```');
    expect(parsed.pins[1]?.code).toBe('export const x = 1;');
    expect(parsed.pins[1]?.note).toBeUndefined();
    expect(parsed.pins[2]?.code).toBeUndefined();
    expect(parsed.pins[2]?.note).toBe('Remember this line');
  });

  it('extracts file and directory pins with kind and formats dir turn previews', () => {
    const fileBlock = formatPinBlock({
      id: 'p1',
      sessionId: 's1',
      cwd: '/r',
      path: 'packages/core/src/session/reconcile.ts',
      kind: 'file',
      note: 'Review reconciliation',
    });
    const dirBlock = formatPinBlock({
      id: 'p2',
      sessionId: 's1',
      cwd: '/r',
      path: 'packages/core/src/session',
      kind: 'dir',
    });

    expect(formatTurnPreview(dirBlock)).toBe('session/');
    expect(formatTurnPreview(fileBlock)).toBe('reconcile.ts');

    const parsed = parseUserMessage({
      id: 'm3',
      role: 'user',
      text: `${fileBlock}\n\n${dirBlock}\n\nExplain these`,
      createdAt: '2026-12-24T00:00:00.000Z',
    });

    expect(parsed.text).toBe('Explain these');
    expect(parsed.pins).toHaveLength(2);
    expect(parsed.pins[0]).toMatchObject({
      path: 'packages/core/src/session/reconcile.ts',
      kind: 'file',
      note: 'Review reconciliation',
    });
    expect(parsed.pins[0]?.range).toBeUndefined();
    expect(parsed.pins[1]).toMatchObject({
      path: 'packages/core/src/session',
      kind: 'dir',
    });
    expect(parsed.pins[1]?.range).toBeUndefined();
    expect(parsed.pins[1]?.note).toBeUndefined();
  });

  it('strips leading [Working directory: ...] prefixes injected by OpenClaw ACP', () => {
    const parsed = parseUserMessage({
      id: 'm4',
      role: 'user',
      text: '[Working directory: ~]\n\nDid you know i write morse ?',
      createdAt: '2026-12-28T01:42:00.000Z',
    });
    expect(parsed.text).toBe('Did you know i write morse ?');
    expect(
      formatTurnPreview('[Working directory: ~]\n\nDid you know i write morse ?'),
    ).toBe('Did you know i write morse ?');

    const withAttachment = parseUserMessage({
      id: 'm5',
      role: 'user',
      text: '[Working directory: ~/Workspaces/morse]\n\n<attached_file name="README.md" mime="text/plain" size="0" />',
      createdAt: '2026-12-28T01:42:00.000Z',
    });
    expect(withAttachment.text).toBe('');
    expect(withAttachment.files).toHaveLength(1);
  });
});
