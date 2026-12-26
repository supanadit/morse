interface PendingEntry<T> {
  resolve: (value: T) => void;
  reject: (reason: Error) => void;
  timer?: ReturnType<typeof setTimeout>;
}

/**
 * Tracks in-flight request/response promises with optional per-request timeout
 * and unified bulk rejection on disconnect or dispose.
 */
export class PendingRequestMap<K, T = unknown> {
  private readonly entries = new Map<K, PendingEntry<T>>();

  get size(): number {
    return this.entries.size;
  }

  track(
    id: K,
    label: string,
    timeoutMs?: number,
  ): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const entry: PendingEntry<T> = { resolve, reject };
      if (timeoutMs !== undefined && timeoutMs > 0) {
        entry.timer = setTimeout(() => {
          this.entries.delete(id);
          reject(new Error(`${label} timed out after ${timeoutMs}ms.`));
        }, timeoutMs);
        // Never keep the Node event loop alive solely for an RPC timeout.
        entry.timer.unref?.();
      }
      this.entries.set(id, entry);
    });
  }

  resolve(id: K, value: T): boolean {
    const entry = this.entries.get(id);
    if (!entry) return false;
    this.entries.delete(id);
    if (entry.timer) clearTimeout(entry.timer);
    entry.resolve(value);
    return true;
  }

  reject(id: K, reason: Error): boolean {
    const entry = this.entries.get(id);
    if (!entry) return false;
    this.entries.delete(id);
    if (entry.timer) clearTimeout(entry.timer);
    entry.reject(reason);
    return true;
  }

  rejectAll(reason: Error): void {
    for (const entry of this.entries.values()) {
      if (entry.timer) clearTimeout(entry.timer);
      entry.reject(reason);
    }
    this.entries.clear();
  }
}
