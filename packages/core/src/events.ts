/**
 * Ordered listener registry for in-process event fan-out.
 *
 * `emit` runs on per-token hot paths, so it iterates a cached snapshot array
 * instead of copying the set on every event. The snapshot is invalidated by
 * `add`/`delete`/`clear`, which keeps the previous `[...listeners]` semantics:
 * handlers added during an emit do not receive that event, and handlers removed
 * during it still do.
 */
export class ListenerSet<T> {
  private readonly listeners = new Set<(event: T) => void>();
  private snapshot?: readonly ((event: T) => void)[];

  add(listener: (event: T) => void): () => void {
    this.listeners.add(listener);
    this.snapshot = undefined;
    return () => {
      if (this.listeners.delete(listener)) {
        this.snapshot = undefined;
      }
    };
  }

  emit(event: T): void {
    const handlers =
      this.snapshot ?? (this.snapshot = [...this.listeners]);
    for (const handler of handlers) {
      handler(event);
    }
  }

  clear(): void {
    if (this.listeners.size === 0) return;
    this.listeners.clear();
    this.snapshot = undefined;
  }

  get size(): number {
    return this.listeners.size;
  }
}
