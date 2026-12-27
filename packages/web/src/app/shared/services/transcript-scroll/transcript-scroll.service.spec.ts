import { TestBed } from '@angular/core/testing';
import { TranscriptScrollService } from './transcript-scroll.service';

describe('TranscriptScrollService', () => {
  let service: TranscriptScrollService;

  beforeEach(() => {
    TestBed.configureTestingModule({});
    service = TestBed.inject(TranscriptScrollService);
  });

  function makeScrollEl(
    scrollHeight: number,
    clientHeight: number,
    scrollTop: number,
  ): HTMLElement {
    const el = document.createElement('div');
    Object.defineProperty(el, 'scrollHeight', { value: scrollHeight, configurable: true });
    Object.defineProperty(el, 'clientHeight', { value: clientHeight, configurable: true });
    el.scrollTop = scrollTop;
    return el;
  }

  it('saves and restores scrollTop when user was scrolled away', () => {
    const el = makeScrollEl(1000, 300, 200);
    service.save('sess-1', el, 'turn-1', 0);

    const nextEl = makeScrollEl(1000, 300, 0);
    const activeTurns: string[] = [];
    vi.spyOn(globalThis, 'requestAnimationFrame').mockImplementation((cb) => {
      cb(0);
      return 1;
    });

    service.restore(
      'sess-1',
      () => ({
        activeTabId: 'sess-1',
        container: nextEl,
        firstMessageIndex: 0,
        lastTurnId: 'turn-2',
      }),
      (id) => activeTurns.push(id),
    );

    expect(service.isUserScrolledAway).toBe(true);
    expect(nextEl.scrollTop).toBe(200);
    expect(activeTurns).toContain('turn-1');
    vi.restoreAllMocks();
  });

  it('scrolls to bottom when no snapshot exists or after deletePosition', () => {
    const el = makeScrollEl(800, 300, 100);
    service.save('sess-1', el, 'turn-1', 0);
    service.deletePosition('sess-1');

    const activeTurns: string[] = [];
    vi.spyOn(globalThis, 'requestAnimationFrame').mockImplementation((cb) => {
      cb(0);
      return 1;
    });

    service.restore(
      'sess-1',
      () => ({
        activeTabId: 'sess-1',
        container: el,
        firstMessageIndex: 0,
        lastTurnId: 'turn-3',
      }),
      (id) => activeTurns.push(id),
    );

    expect(service.isUserScrolledAway).toBe(false);
    expect(el.scrollTop).toBe(800);
    expect(activeTurns.at(-1)).toBe('turn-3');
    vi.restoreAllMocks();
  });

  it('scrollToTurn loads missing turn and scrolls it into view', async () => {
    const container = makeScrollEl(500, 300, 0);
    const target = document.createElement('div');
    target.setAttribute('data-user-turn-id', 'turn-old');
    const scrollIntoView = vi.fn();
    target.scrollIntoView = scrollIntoView;

    vi.spyOn(globalThis, 'requestAnimationFrame').mockImplementation((cb) => {
      cb(0);
      return 1;
    });

    const loadMissing = vi.fn(async () => {
      container.appendChild(target);
      return true;
    });
    const activeTurns: string[] = [];

    await service.scrollToTurn(
      'turn-old',
      () => container,
      loadMissing,
      (id) => activeTurns.push(id),
    );

    expect(loadMissing).toHaveBeenCalledTimes(1);
    expect(scrollIntoView).toHaveBeenCalledWith({
      behavior: 'smooth',
      block: 'start',
    });
    expect(activeTurns).toEqual(['turn-old']);
    vi.restoreAllMocks();
  });
});
