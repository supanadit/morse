import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { PromptAttachment, SessionMessage } from '@morse/protocol';

export interface SavedUserAttachmentEntry {
  userIndex: number;
  text: string;
  attachments: PromptAttachment[];
}

/**
 * Persists user-submitted image attachments per session (on disk when
 * `attachmentsDir` is configured, or in-memory for tests/ephemeral stores).
 */
interface CachedAttachmentFile {
  mtimeMs: number;
  size: number;
  entries: SavedUserAttachmentEntry[];
}

export class SessionAttachmentStore {
  private readonly memory = new Map<string, SavedUserAttachmentEntry[]>();
  private readonly files = new Map<string, CachedAttachmentFile>();

  constructor(private readonly attachmentsDir?: string) {}

  async load(sessionId: string): Promise<SavedUserAttachmentEntry[]> {
    if (!this.attachmentsDir) {
      return this.memory.get(sessionId) ?? [];
    }
    const path = join(this.attachmentsDir, `${sessionId}.json`);
    let identity: { mtimeMs: number; size: number };
    try {
      const info = await stat(path);
      identity = { mtimeMs: info.mtimeMs, size: info.size };
    } catch {
      this.files.delete(sessionId);
      return [];
    }

    const cached = this.files.get(sessionId);
    if (
      cached &&
      cached.mtimeMs === identity.mtimeMs &&
      cached.size === identity.size
    ) {
      return cached.entries;
    }

    try {
      const parsed: unknown = JSON.parse(await readFile(path, 'utf8'));
      const entries = Array.isArray(parsed)
        ? (parsed as SavedUserAttachmentEntry[])
        : [];
      this.files.set(sessionId, { ...identity, entries });
      return entries;
    } catch {
      this.files.delete(sessionId);
      return [];
    }
  }

  async append(
    sessionId: string,
    entry: SavedUserAttachmentEntry,
  ): Promise<void> {
    const existing = await this.load(sessionId);
    const next = [
      ...existing.filter((item) => item.userIndex !== entry.userIndex),
      entry,
    ];
    if (!this.attachmentsDir) {
      this.memory.set(sessionId, next);
      return;
    }
    try {
      await mkdir(this.attachmentsDir, { recursive: true });
      await writeFile(
        join(this.attachmentsDir, `${sessionId}.json`),
        JSON.stringify(next),
        'utf8',
      );
      this.files.delete(sessionId);
    } catch {
      // Best-effort local attachment persistence
    }
  }

  async remove(sessionId: string): Promise<void> {
    if (!this.attachmentsDir) {
      this.memory.delete(sessionId);
      return;
    }
    this.files.delete(sessionId);
    try {
      await rm(join(this.attachmentsDir, `${sessionId}.json`), { force: true });
    } catch {
      // Ignore cleanup errors
    }
  }

  async hydrate(
    sessionId: string,
    messages: readonly SessionMessage[],
  ): Promise<void> {
    const saved = await this.load(sessionId);
    if (saved.length === 0) return;
    const byIndex = new Map<number, SavedUserAttachmentEntry>();
    for (const item of saved) {
      byIndex.set(item.userIndex, item);
    }
    let userIdx = 0;
    for (const msg of messages) {
      if (msg.role !== 'user') continue;
      const entry = byIndex.get(userIdx);
      if (entry && (!msg.attachments || msg.attachments.length === 0)) {
        msg.attachments = entry.attachments;
      }
      userIdx += 1;
    }
  }
}
