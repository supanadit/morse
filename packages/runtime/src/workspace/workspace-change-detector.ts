import type {
  WorkspaceChangeScope,
  WorkspaceChangedEvent,
} from '@morse/protocol';
import { canonicalCwdKey } from '../sessions/session-formatting.js';
import type { ToolTraceEvent } from '../sessions/session-stream-handler.js';
import { classifyToolWorkspaceMutation } from './workspace-tool-classifier.js';

export interface WorkspaceChangeDetectorOptions {
  /** Trailing-edge coalesce window in ms (default: 300). */
  debounceMs?: number;
  /** Maximum delay before flushing under continuous edits in ms (default: 1500). */
  maxWaitMs?: number;
  /** Emitted once per coalesced workspace mutation batch. */
  onChange: (event: WorkspaceChangedEvent) => void;
}

interface PendingBatch {
  cwd: string;
  sessionId?: string;
  scopes: Set<WorkspaceChangeScope>;
  dirs: Set<string>;
  paths: Set<string>;
  broad: boolean;
  firstAt: number;
  timer: ReturnType<typeof setTimeout>;
}

const DEFAULT_DEBOUNCE_MS = 300;
const DEFAULT_MAX_WAIT_MS = 1_500;
const MAX_BATCH_PATHS = 64;

/**
 * Coalesces live agent tool-trace mutations per canonical workspace `cwd` into
 * compact `WorkspaceChangedEvent` notifications with bounded payload size.
 */
export class WorkspaceChangeDetector {
  private readonly debounceMs: number;
  private readonly maxWaitMs: number;
  private readonly onChange: (event: WorkspaceChangedEvent) => void;
  private readonly pending = new Map<string, PendingBatch>();

  constructor(options: WorkspaceChangeDetectorOptions) {
    this.debounceMs = options.debounceMs ?? DEFAULT_DEBOUNCE_MS;
    this.maxWaitMs = options.maxWaitMs ?? DEFAULT_MAX_WAIT_MS;
    this.onChange = options.onChange;
  }

  observe(event: ToolTraceEvent): void {
    const cwd = event.session.record.cwd;
    if (!cwd) {
      return;
    }
    const mutation = classifyToolWorkspaceMutation(event, cwd);
    if (!mutation) {
      return;
    }

    const key = canonicalCwdKey(cwd);
    const now = Date.now();
    let batch = this.pending.get(key);

    if (!batch) {
      batch = {
        cwd,
        sessionId: event.session.record.id,
        scopes: new Set(),
        dirs: new Set(),
        paths: new Set(),
        broad: false,
        firstAt: now,
        timer: setTimeout(() => this.flush(key), this.debounceMs),
      };
      batch.timer.unref?.();
      this.pending.set(key, batch);
    } else {
      batch.sessionId = event.session.record.id;
      const elapsed = now - batch.firstAt;
      const remaining = Math.max(0, this.maxWaitMs - elapsed);
      const nextDelay = Math.min(this.debounceMs, remaining);
      clearTimeout(batch.timer);
      batch.timer = setTimeout(() => this.flush(key), nextDelay);
      batch.timer.unref?.();
    }

    for (const scope of mutation.scopes) {
      batch.scopes.add(scope);
    }

    if (mutation.paths.length === 0 && mutation.dirs.length === 0) {
      batch.broad = true;
      batch.dirs.clear();
      batch.paths.clear();
      return;
    }

    if (batch.broad) {
      return;
    }

    for (const dir of mutation.dirs) {
      batch.dirs.add(dir);
    }
    for (const filePath of mutation.paths) {
      batch.paths.add(filePath);
    }
    if (batch.paths.size > MAX_BATCH_PATHS || batch.dirs.size > MAX_BATCH_PATHS) {
      batch.broad = true;
      batch.dirs.clear();
      batch.paths.clear();
    }
  }

  flush(key: string): void {
    const batch = this.pending.get(key);
    if (!batch) {
      return;
    }
    clearTimeout(batch.timer);
    this.pending.delete(key);

    const payload: WorkspaceChangedEvent = {
      cwd: batch.cwd,
      scopes: [...batch.scopes],
      ...(!batch.broad && batch.dirs.size > 0 ? { dirs: [...batch.dirs] } : {}),
      ...(!batch.broad && batch.paths.size > 0
        ? { paths: [...batch.paths] }
        : {}),
      ...(batch.sessionId ? { sessionId: batch.sessionId } : {}),
    };
    this.onChange(payload);
  }

  dispose(): void {
    for (const batch of this.pending.values()) {
      clearTimeout(batch.timer);
    }
    this.pending.clear();
  }
}
