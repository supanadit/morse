import { Injectable, inject, signal } from '@angular/core';
import {
  buildMentionEntries,
  type MentionEntry,
} from '@features/composer/utils/mention-picker';
import { WorkspaceApiService } from '@core/api/workspace-api.service';

/**
 * Loads and caches `@mention` file entries for the active workspace directory
 * with sequence guarding so stale responses never overwrite newer ones.
 */
@Injectable({ providedIn: 'root' })
export class MentionIndexService {
  private readonly workspaceApi = inject(WorkspaceApiService);

  readonly entries = signal<MentionEntry[]>([]);
  readonly loading = signal(false);
  readonly truncated = signal(false);
  private loadedCwd: string | null = null;
  private requestSeq = 0;

  isLoadedFor(cwd: string): boolean {
    return this.loadedCwd === cwd;
  }

  clear(resetCwd = false): void {
    if (resetCwd) {
      this.loadedCwd = null;
    }
    this.entries.set([]);
    this.truncated.set(false);
  }

  async load(cwd: string, fresh: boolean, isStillActive: () => boolean): Promise<void> {
    const seq = ++this.requestSeq;
    this.loading.set(true);
    try {
      const listing = await this.workspaceApi.listFiles(cwd, fresh);
      if (seq !== this.requestSeq || !isStillActive()) {
        return;
      }
      this.loadedCwd = cwd;
      this.entries.set(buildMentionEntries(listing));
      this.truncated.set(Boolean(listing.truncated));
    } catch {
      if (seq !== this.requestSeq) return;
      this.entries.set([]);
      this.truncated.set(false);
    } finally {
      if (seq === this.requestSeq) {
        this.loading.set(false);
      }
    }
  }
}
