import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { resolvePromptMentions } from './workspace-mentions.js';

describe('resolvePromptMentions', () => {
  let root: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'morse-mentions-'));
    await mkdir(join(root, 'packages', 'core'), { recursive: true });
    await writeFile(
      join(root, 'packages', 'core', 'index.ts'),
      'export const ok = true;\n',
      'utf8',
    );
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it('resolves existing workspace files and directories while skipping unknown or escaping tokens', async () => {
    const prompt =
      'Inspect @packages/core/index.ts:1-10 and @packages/core/, ignore @morse/core and @../secret.txt';
    const mentions = await resolvePromptMentions(root, prompt);

    expect(mentions).toEqual([
      {
        path: 'packages/core/index.ts',
        absolutePath: join(root, 'packages', 'core', 'index.ts'),
        kind: 'file',
        startLine: 1,
        endLine: 10,
        mimeType: 'text/typescript',
      },
      {
        path: 'packages/core',
        absolutePath: join(root, 'packages', 'core'),
        kind: 'dir',
      },
    ]);
  });
});
