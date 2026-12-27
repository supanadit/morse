import { Injectable } from '@angular/core';

export interface SessionScrollSnapshot {
  scrollTop: number;
  atBottom: boolean;
  activeTurnId: string | null;
  firstMessageIndex: number;
}

export interface TranscriptScrollContext {
  sessionId: string | undefined;
  firstMessageIndex: number;
  hasMoreMessages: boolean;
  loadingOlder: boolean;
  activeTurnId: string | null;
  onActiveTurnChange: (id: string | null) => void;
  onLoadOlder: () => void;
}

/**
 * Manages transcript scroll snapshots, sticky auto-scroll state,
 * scroll-anchor preservation during history prepend, and turn navigation.
 */
@Injectable({ providedIn: 'root' })
export class TranscriptScrollService {
  private readonly positions = new Map<string, SessionScrollSnapshot>();
  private scrollRafId: number | null = null;
  private scrollToBottomRafId: number | null = null;
  private scrollToBottomInnerRafId: number | null = null;
  private scrollToBottomForce = false;
  private scrollToBottomTask: {
    getContainer: () => HTMLElement | undefined;
    getLastTurnId: () => string | undefined;
    onActiveTurnChange: (id: string) => void;
  } | null = null;
  private scrolledAway = false;

  get isUserScrolledAway(): boolean {
    return this.scrolledAway;
  }

  deletePosition(sessionId: string): void {
    this.positions.delete(sessionId);
  }

  cancelPendingFrame(): void {
    if (this.scrollRafId !== null) {
      cancelAnimationFrame(this.scrollRafId);
      this.scrollRafId = null;
    }
    if (this.scrollToBottomRafId !== null) {
      cancelAnimationFrame(this.scrollToBottomRafId);
      this.scrollToBottomRafId = null;
    }
    if (this.scrollToBottomInnerRafId !== null) {
      cancelAnimationFrame(this.scrollToBottomInnerRafId);
      this.scrollToBottomInnerRafId = null;
    }
    this.scrollToBottomForce = false;
    this.scrollToBottomTask = null;
  }

  handleScroll(
    getContainer: () => HTMLElement | undefined,
    getContext: () => TranscriptScrollContext,
  ): void {
    if (this.scrollRafId !== null) {
      return;
    }
    this.scrollRafId = requestAnimationFrame(() => {
      this.scrollRafId = null;
      const container = getContainer();
      if (!container) return;

      const ctx = getContext();
      if (
        container.scrollTop <= 120 &&
        ctx.hasMoreMessages &&
        !ctx.loadingOlder
      ) {
        ctx.onLoadOlder();
      }

      const distanceFromBottom =
        container.scrollHeight - container.scrollTop - container.clientHeight;
      this.scrolledAway = distanceFromBottom > 80;

      const turnEls = container.querySelectorAll<HTMLElement>(
        '[data-user-turn-id]',
      );
      if (turnEls.length === 0) return;

      const atBottom = distanceFromBottom <= 24;
      let currentId: string | null;
      if (atBottom) {
        currentId =
          turnEls[turnEls.length - 1]?.getAttribute('data-user-turn-id') ??
          null;
      } else {
        const topEdge = container.getBoundingClientRect().top + 80;
        currentId = turnEls[0]?.getAttribute('data-user-turn-id') ?? null;
        for (const el of turnEls) {
          if (el.getBoundingClientRect().top <= topEdge) {
            currentId = el.getAttribute('data-user-turn-id');
          } else {
            break;
          }
        }
      }
      if (ctx.activeTurnId !== currentId) {
        ctx.onActiveTurnChange(currentId);
      }
      this.save(ctx.sessionId, container, currentId, ctx.firstMessageIndex);
    });
  }

  save(
    sessionId: string | undefined,
    el: HTMLElement | undefined,
    activeTurnId: string | null,
    firstMessageIndex: number,
  ): void {
    if (!sessionId || !el) return;
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    this.positions.set(sessionId, {
      scrollTop: el.scrollTop,
      atBottom: distanceFromBottom <= 80,
      activeTurnId,
      firstMessageIndex,
    });
  }

  restore(
    sessionId: string,
    getState: () => {
      activeTabId: string | null;
      container: HTMLElement | undefined;
      firstMessageIndex: number;
      lastTurnId: string | undefined;
    },
    onActiveTurnChange: (id: string) => void,
  ): void {
    const saved = this.positions.get(sessionId);
    if (!saved || saved.atBottom) {
      this.scrollToBottom(
        () => getState().container,
        () => getState().lastTurnId,
        onActiveTurnChange,
        true,
      );
      return;
    }
    this.scrolledAway = true;
    if (saved.activeTurnId) {
      onActiveTurnChange(saved.activeTurnId);
    }
    const apply = () => {
      const state = getState();
      if (state.activeTabId !== sessionId) return;
      const el = state.container;
      if (!el) return;
      if (state.firstMessageIndex === saved.firstMessageIndex) {
        const maxTop = Math.max(0, el.scrollHeight - el.clientHeight);
        el.scrollTop = Math.min(saved.scrollTop, maxTop);
      } else if (saved.activeTurnId) {
        const target = el.querySelector<HTMLElement>(
          `[data-user-turn-id="${saved.activeTurnId}"]`,
        );
        if (target) {
          target.scrollIntoView({ behavior: 'auto', block: 'start' });
        } else {
          const maxTop = Math.max(0, el.scrollHeight - el.clientHeight);
          el.scrollTop = Math.min(saved.scrollTop, maxTop);
        }
      }
      if (saved.activeTurnId) {
        onActiveTurnChange(saved.activeTurnId);
      }
    };
    requestAnimationFrame(() => {
      apply();
      requestAnimationFrame(apply);
    });
  }

  scrollToBottom(
    getContainer: () => HTMLElement | undefined,
    getLastTurnId: () => string | undefined,
    onActiveTurnChange: (id: string) => void,
    force = false,
  ): void {
    if (force) {
      this.scrolledAway = false;
      this.scrollToBottomForce = true;
    }
    this.scrollToBottomTask = {
      getContainer,
      getLastTurnId,
      onActiveTurnChange,
    };
    if (this.scrollToBottomRafId !== null) {
      return;
    }
    const snap = () => {
      const task = this.scrollToBottomTask;
      if (!task) return;
      if (!this.scrollToBottomForce && this.scrolledAway) return;
      const el = task.getContainer();
      if (el) {
        el.scrollTop = el.scrollHeight;
      }
      const lastTurnId = task.getLastTurnId();
      if (lastTurnId) {
        task.onActiveTurnChange(lastTurnId);
      }
    };
    this.scrollToBottomRafId = requestAnimationFrame(() => {
      this.scrollToBottomRafId = null;
      snap();
      if (this.scrollToBottomForce) {
        this.scrollToBottomInnerRafId = requestAnimationFrame(() => {
          this.scrollToBottomInnerRafId = null;
          snap();
          this.scrollToBottomForce = false;
          this.scrollToBottomTask = null;
        });
      } else {
        this.scrollToBottomTask = null;
      }
    });
  }

  preserveScrollAfterPrepend(
    getContainer: () => HTMLElement | undefined,
    prevScrollHeight: number,
    prevScrollTop: number,
  ): void {
    requestAnimationFrame(() => {
      const el = getContainer();
      if (el) {
        el.scrollTop = prevScrollTop + (el.scrollHeight - prevScrollHeight);
      }
    });
  }

  async scrollToTurn(
    id: string,
    getContainer: () => HTMLElement | undefined,
    loadMissingTurn: () => Promise<boolean>,
    onActiveTurnChange: (id: string) => void,
  ): Promise<void> {
    const container = getContainer();
    if (!container) return;

    let target = container.querySelector<HTMLElement>(
      `[data-user-turn-id="${id}"]`,
    );
    if (!target) {
      const loaded = await loadMissingTurn();
      if (loaded) {
        await new Promise<void>((resolve) =>
          requestAnimationFrame(() => resolve()),
        );
        target =
          getContainer()?.querySelector<HTMLElement>(
            `[data-user-turn-id="${id}"]`,
          ) ?? null;
      }
    }
    if (target) {
      onActiveTurnChange(id);
      target.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
  }

  jumpToLatest(
    container: HTMLElement | undefined,
    lastTurnId: string | undefined,
    onActiveTurnChange: (id: string) => void,
  ): void {
    if (container) {
      container.scrollTo({ top: container.scrollHeight, behavior: 'smooth' });
    }
    if (lastTurnId) {
      onActiveTurnChange(lastTurnId);
    }
  }
}
