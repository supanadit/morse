import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SessionMessage } from '@morse/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import { SessionAttachmentStore } from './session-attachment-store.js';

const tempDirs: string[] = [];

function makeStore(): { store: SessionAttachmentStore; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), 'morse-attachments-'));
  tempDirs.push(dir);
  return { store: new SessionAttachmentStore(dir), dir };
}

const image = {
  id: 'img-1',
  name: 'shot.png',
  mimeType: 'image/png',
  size: 3,
  dataUrl: 'data:image/png;base64,AAA=',
};

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('SessionAttachmentStore', () => {
  it('hydrates saved user attachments onto the matching user message', async () => {
    const { store } = makeStore();
    await store.append('s1', { userIndex: 1, text: 'second', attachments: [image] });

    const messages: SessionMessage[] = [
      { id: 'u1', role: 'user', text: 'first', createdAt: '2026-01-01T00:00:00.000Z' },
      { id: 'u2', role: 'user', text: 'second', createdAt: '2026-01-01T00:00:01.000Z' },
    ];
    await store.hydrate('s1', messages);

    expect(messages[0]?.attachments).toBeUndefined();
    expect(messages[1]?.attachments).toEqual([image]);
  });

  it('re-reads the file when another process rewrites it', async () => {
    const { store, dir } = makeStore();
    await store.append('s1', { userIndex: 0, text: 'first', attachments: [image] });
    expect((await store.load('s1'))[0]?.attachments).toEqual([image]);

    writeFileSync(
      join(dir, 's1.json'),
      JSON.stringify([{ userIndex: 0, text: 'rewritten', attachments: [] }]),
    );

    const reloaded = await store.load('s1');
    expect(reloaded[0]?.text).toBe('rewritten');
    expect(readFileSync(join(dir, 's1.json'), 'utf8')).toContain('rewritten');
  });

  it('drops cached entries when the session attachments are removed', async () => {
    const { store } = makeStore();
    await store.append('s1', { userIndex: 0, text: 'first', attachments: [image] });

    await store.remove('s1');
    expect(await store.load('s1')).toEqual([]);
  });
});
