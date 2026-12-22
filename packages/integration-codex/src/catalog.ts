import type { AgentSessionInfo } from '@morse/agent';
import { AgentProtocolError, type SessionCatalog } from '@morse/system';
import { object, type CodexRpc } from './rpc.js';

export class CodexSessionCatalog implements SessionCatalog {
  constructor(private rpc: CodexRpc) {}
  async scan() {
    const results = new Map<string, AgentSessionInfo>();
    const cursors = new Set<string>();
    let cursor: string | undefined;
    do {
      const page = await this.rpc.call('thread/list', {
        cursor,
        limit: 100,
        archived: false,
        modelProviders: [],
        sourceKinds: ['cli', 'vscode', 'appServer', 'exec'],
      });
      if (!Array.isArray(page.data)) throw new AgentProtocolError('Incomplete Codex scan');
      for (const row of page.data) {
        const { id, cwd, updatedAt, createdAt, name, preview, forkedFromId } = object(row);
        if (
          typeof id !== 'string' ||
          !id ||
          typeof cwd !== 'string' ||
          !cwd ||
          typeof updatedAt !== 'number'
        )
          throw new AgentProtocolError('Invalid Codex thread');
        const title = String(name || preview || '')
          .split('\n')[0]
          ?.slice(0, 160);
        results.set(id, {
          sessionId: id,
          cwd,
          title,
          updatedAt: updatedAt * 1000,
          createdAt: typeof createdAt === 'number' ? createdAt * 1000 : undefined,
          parentSessionId: typeof forkedFromId === 'string' ? forkedFromId : undefined,
          messageCount: 0,
          token: JSON.stringify([updatedAt, title, cwd, forkedFromId]),
        });
      }
      if (page.nextCursor == null) break;
      if (
        typeof page.nextCursor !== 'string' ||
        !page.nextCursor ||
        cursors.has(page.nextCursor) ||
        cursors.size >= 1000
      )
        throw new AgentProtocolError('Incomplete Codex scan');
      cursor = page.nextCursor;
      cursors.add(cursor);
    } while (cursor);
    return [...results.values()];
  }
  async list() {
    return (await this.scan()).map((row) => ({
      ...row,
      id: row.sessionId,
      title: row.title || 'Untitled session',
      parentId: row.parentSessionId,
    }));
  }
  async remove(threadId: string) {
    await this.rpc.call('thread/delete', { threadId });
  }
}
