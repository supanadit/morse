import { describe, expect, it } from 'vitest';
import { formatTurnPreview } from './attached-files';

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
});
