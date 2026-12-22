import { expect, it } from 'vitest';
import { resolveCodexSpawn } from './index.js';

it('prefers explicit paths, rejecting missing paths and directories', () => {
  const env = { MORSE_CODEX_PATH: process.execPath, PATH: '' };
  expect(resolveCodexSpawn(process.execPath, env)).toMatchObject({ found: true, source: 'config' });
  expect(resolveCodexSpawn(undefined, env)).toMatchObject({
    binaryPath: process.execPath,
    source: 'env',
  });
  for (const bad of [process.cwd(), 'package.json', '/missing/binary']) {
    expect(resolveCodexSpawn(bad, { PATH: '' }).found).toBe(false);
  }
  expect(resolveCodexSpawn(undefined, { PATH: '' }).found).toBe(false);
});
