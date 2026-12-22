import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import type { ModelOption, SessionViewState, TranscriptItem } from '@morse/protocol';
import { clockTime } from '@morse/ui-runtime';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MorseService } from '../../host/morse.service';
import { ChatTranscript } from './transcript';

function viewState(streaming = false, models: ModelOption[] = []): SessionViewState {
  return {
    workspace: { cwd: '/work/morse', name: 'morse' },
    thinkingLevel: 'off',
    availableModels: models,
    availableThinkingLevels: [],
    availableCommands: [],
    streaming,
    busy: false,
    agentReady: true,
    agentStarting: false,
  };
}

/**
 * The transcript must never claim "Start of conversation" while older history
 * is still reachable (a 2000-message session opens on its newest page, not on
 * its first message).
 */
describe('ChatTranscript history paging', () => {
  const hasOlder = signal(false);
  const loading = signal(false);
  const items = signal<TranscriptItem[]>([]);

  beforeEach(async () => {
    hasOlder.set(false);
    loading.set(false);
    items.set([
      { kind: 'user', id: 'u1', at: 1, text: 'hello' },
      { kind: 'assistant', id: 'a1', at: 2, text: 'hi', thinking: '', streaming: false },
    ]);
    await TestBed.configureTestingModule({
      imports: [ChatTranscript],
      providers: [
        {
          provide: MorseService,
          useValue: {
            state: signal(viewState()),
            items,
            hasOlderHistory: hasOlder,
            loadingOlderHistory: loading,
            capabilities: signal(null),
            requestHostCommand: () => Promise.resolve(undefined),
            loadOlderHistory: () => undefined,
          },
        },
      ],
    }).compileComponents();
  });

  it('offers older history instead of claiming the start', () => {
    hasOlder.set(true);
    const fixture = TestBed.createComponent(ChatTranscript);
    fixture.detectChanges();
    const host = fixture.nativeElement as HTMLElement;
    expect(host.querySelector('.start')).toBeNull();
    expect(host.querySelector('.older-button')?.textContent).toContain('Load older messages');
  });

  it('shows the start divider only when nothing older remains', () => {
    hasOlder.set(false);
    const fixture = TestBed.createComponent(ChatTranscript);
    fixture.detectChanges();
    expect((fixture.nativeElement as HTMLElement).querySelector('.start')).toBeTruthy();
  });

  it('shows a loading label while the first page is in flight', () => {
    loading.set(true);
    const fixture = TestBed.createComponent(ChatTranscript);
    fixture.detectChanges();
    const label = (fixture.nativeElement as HTMLElement).querySelector('.older-label');
    expect(label?.textContent).toContain('Loading older messages');
  });

  it('re-pins to the bottom when a soft keyboard resizes the viewport', async () => {
    const fixture = TestBed.createComponent(ChatTranscript);
    fixture.detectChanges();
    const component = fixture.componentInstance as unknown as { scrollToBottom: () => void };
    const spy = vi.spyOn(component, 'scrollToBottom');

    window.dispatchEvent(new Event('resize'));
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(spy).toHaveBeenCalled();
  });
});

/**
 * A resumed session opens on its newest history page, so the panel is empty
 * while the host fetches it. The hero must wait for that: it says "type away",
 * and it must not claim the screen over a conversation that is still arriving.
 */
describe('ChatTranscript empty state while history is loading', () => {
  const loading = signal(false);
  const items = signal<TranscriptItem[]>([]);

  beforeEach(async () => {
    loading.set(false);
    items.set([]);
    await TestBed.configureTestingModule({
      imports: [ChatTranscript],
      providers: [
        {
          provide: MorseService,
          useValue: {
            state: signal(viewState()),
            items,
            hasOlderHistory: signal(false),
            loadingOlderHistory: loading,
            capabilities: signal(null),
            requestHostCommand: () => Promise.resolve(undefined),
            loadOlderHistory: () => undefined,
          },
        },
      ],
    }).compileComponents();
  });

  it('shows the wait instead of the hero while the conversation is still loading', () => {
    loading.set(true);
    const fixture = TestBed.createComponent(ChatTranscript);
    fixture.detectChanges();
    const host = fixture.nativeElement as HTMLElement;

    expect(host.querySelector('.seeding')?.textContent).toContain('Loading the conversation');
    // The hero would sit on top of it and claim the agent is ready.
    expect(host.querySelector('.hero')).toBeNull();
  });

  it('brings the hero back once the conversation has arrived', () => {
    const fixture = TestBed.createComponent(ChatTranscript);
    fixture.detectChanges();
    const host = fixture.nativeElement as HTMLElement;

    expect(host.querySelector('.hero')).toBeTruthy();
    expect(host.querySelector('.seeding')).toBeNull();
  });
});

/**
 * Editing a past prompt is a host capability: the button must only appear when
 * the host can fork, and sending must carry the transcript item id.
 */
describe('ChatTranscript message editing', () => {
  const editMessage = vi.fn();
  const forkMessage = vi.fn();
  const items = signal<TranscriptItem[]>([
    { kind: 'user', id: 'u1', at: 1, text: 'original prompt' },
    { kind: 'assistant', id: 'a1', at: 2, text: 'an answer', thinking: '', streaming: false },
  ]);

  beforeEach(async () => {
    editMessage.mockClear();
    forkMessage.mockClear();
    items.set([
      { kind: 'user', id: 'u1', at: 1, text: 'original prompt' },
      { kind: 'assistant', id: 'a1', at: 2, text: 'an answer', thinking: '', streaming: false },
    ]);
    await TestBed.configureTestingModule({
      imports: [ChatTranscript],
      providers: [
        {
          provide: MorseService,
          useValue: {
            state: signal(viewState()),
            items,
            hasOlderHistory: signal(false),
            loadingOlderHistory: signal(false),
            capabilities: signal({
              hostKind: 'server',
              scope: 'global',
              editMessage: true,
              forkMessage: true,
            }),
            editMessage,
            forkMessage,
            requestHostCommand: () => Promise.resolve(undefined),
            loadOlderHistory: () => undefined,
          },
        },
      ],
    }).compileComponents();
  });

  it('opens an inline editor and sends the edited text', () => {
    const fixture = TestBed.createComponent(ChatTranscript);
    fixture.detectChanges();
    const host = fixture.nativeElement as HTMLElement;

    const editButton = host.querySelector<HTMLButtonElement>('.copy-msg[title="Edit message"]');
    expect(editButton).toBeTruthy();
    editButton?.click();
    fixture.detectChanges();

    const input = host.querySelector<HTMLTextAreaElement>('.edit-input');
    expect(input).toBeTruthy();
    expect(input?.value).toBe('original prompt');

    if (input) {
      input.value = 'corrected prompt';
      input.dispatchEvent(new Event('input'));
      fixture.detectChanges();
    }
    host.querySelector<HTMLButtonElement>('.edit-send')?.click();

    expect(editMessage).toHaveBeenCalledWith('u1', 'corrected prompt');
    fixture.detectChanges();
    expect(host.querySelector('.edit-input')).toBeNull();
  });

  it('branches from a message and hands the prompt back to the host', () => {
    const fixture = TestBed.createComponent(ChatTranscript);
    fixture.detectChanges();
    const host = fixture.nativeElement as HTMLElement;

    const forkButton = host.querySelector<HTMLButtonElement>('.copy-msg[title="Fork from here"]');
    expect(forkButton).toBeTruthy();
    forkButton?.click();

    expect(forkMessage).toHaveBeenCalledWith('u1');
    // Forking never opens the inline editor; the composer takes the prompt back.
    expect(host.querySelector('.edit-input')).toBeNull();
  });
});

/**
 * Branching keeps a finished answer and starts a new session behind it. Only the
 * answer that closes a turn is a branch point — a mid-turn note or tool call
 * continues the same turn — and a running turn must not be branched.
 */
describe('ChatTranscript branching', () => {
  const branchMessage = vi.fn();
  const items = signal<TranscriptItem[]>([]);
  const state = signal(viewState());

  const twoTurns: TranscriptItem[] = [
    { kind: 'user', id: 'u1', at: 1, text: 'first' },
    { kind: 'assistant', id: 'a1', at: 2, text: 'first answer', thinking: '', streaming: false },
    { kind: 'user', id: 'u2', at: 3, text: 'second' },
    { kind: 'assistant', id: 'a2', at: 4, text: 'second answer', thinking: '', streaming: false },
  ];

  beforeEach(async () => {
    branchMessage.mockClear();
    state.set(viewState());
    items.set(twoTurns);
    await TestBed.configureTestingModule({
      imports: [ChatTranscript],
      providers: [
        {
          provide: MorseService,
          useValue: {
            state,
            items,
            hasOlderHistory: signal(false),
            loadingOlderHistory: signal(false),
            capabilities: signal({
              hostKind: 'server',
              scope: 'global',
              editMessage: true,
              forkMessage: true,
            }),
            editMessage: vi.fn(),
            forkMessage: vi.fn(),
            branchMessage,
            requestHostCommand: () => Promise.resolve(undefined),
            loadOlderHistory: () => undefined,
          },
        },
      ],
    }).compileComponents();
  });

  /** Whether each assistant row, in order, offers the branch action. */
  function branchable(host: HTMLElement): boolean[] {
    return [...host.querySelectorAll('.assistant')].map(
      (row) => row.querySelector('[title="Branch from here"]') !== null,
    );
  }

  it('keeps the first prompt and tip actionable when a later prompt joined the same turn', () => {
    items.set(twoTurns.map(item => item.kind === 'user' && item.id === 'u2'
      ? { ...item, canBranchBefore: false } : item));
    const fixture = TestBed.createComponent(ChatTranscript);
    fixture.detectChanges();
    const host = fixture.nativeElement as HTMLElement;
    expect(branchable(host)).toEqual([false, true]);
    expect(host.querySelectorAll('[title="Edit message"]')).toHaveLength(1);
    expect(host.querySelectorAll('[title="Fork from here"]')).toHaveLength(1);
  });

  it("restricts branching to the tip and restores defaults on switch", () => {
    state.set({ ...viewState(), branchSupport: { beforeEntry: false, atTip: true } });
    const fixture = TestBed.createComponent(ChatTranscript);
    fixture.detectChanges();
    expect(branchable(fixture.nativeElement as HTMLElement)).toEqual([false, true]);
    state.set(viewState());
    fixture.detectChanges();
    expect(branchable(fixture.nativeElement as HTMLElement)).toEqual([true, true]);
  });

  it("offers branching on each turn's answer", () => {
    const fixture = TestBed.createComponent(ChatTranscript);
    fixture.detectChanges();

    expect(branchable(fixture.nativeElement as HTMLElement)).toEqual([true, true]);
  });

  it('does not offer it on a mid-turn assistant row', () => {
    items.set([
      { kind: 'user', id: 'u1', at: 1, text: 'first' },
      { kind: 'assistant', id: 'a1', at: 2, text: 'first answer', thinking: '', streaming: false },
      { kind: 'tool', id: 't1', at: 3, name: 'read', title: 'a.ts', status: 'ok' },
      { kind: 'assistant', id: 'a2', at: 4, text: 'second answer', thinking: '', streaming: false },
    ]);
    const fixture = TestBed.createComponent(ChatTranscript);
    fixture.detectChanges();

    // The tool call continues the turn, so a1 is not the answer that ends it.
    expect(branchable(fixture.nativeElement as HTMLElement)).toEqual([false, true]);
  });

  it("sends the branch with the answer's item id", () => {
    const fixture = TestBed.createComponent(ChatTranscript);
    fixture.detectChanges();
    const host = fixture.nativeElement as HTMLElement;

    const answers = [...host.querySelectorAll('.assistant')];
    answers.at(-1)?.querySelector<HTMLButtonElement>('[title="Branch from here"]')?.click();

    expect(branchMessage).toHaveBeenCalledWith('a2');
    expect(branchMessage).toHaveBeenCalledTimes(1);
  });

  it('hides the action while streaming', () => {
    state.set(viewState(true));
    const fixture = TestBed.createComponent(ChatTranscript);
    fixture.detectChanges();

    expect(branchable(fixture.nativeElement as HTMLElement)).toEqual([false, false]);
  });
});

/**
 * A thinking note that is still streaming is the live indicator: it opens
 * itself, and folds back the moment the message produces prose. The transcript
 * must not add an empty assistant placeholder (a stray caret under the note).
 */
describe('ChatTranscript live thinking', () => {
  const items = signal<TranscriptItem[]>([]);

  beforeEach(async () => {
    items.set([]);
    await TestBed.configureTestingModule({
      imports: [ChatTranscript],
      providers: [
        {
          provide: MorseService,
          useValue: {
            state: signal(viewState(true)),
            items,
            hasOlderHistory: signal(false),
            loadingOlderHistory: signal(false),
            capabilities: signal(null),
            requestHostCommand: () => Promise.resolve(undefined),
            loadOlderHistory: () => undefined,
          },
        },
      ],
    }).compileComponents();
  });

  function setThinkingOnly(): void {
    items.set([
      { kind: 'user', id: 'u1', at: 1, text: 'hello' },
      {
        kind: 'assistant',
        id: 'a1',
        at: 2,
        text: '',
        thinking: 'considering the question',
        streaming: true,
      },
    ]);
  }

  it('expands the streaming note instead of showing a stray caret', () => {
    setThinkingOnly();
    const fixture = TestBed.createComponent(ChatTranscript);
    fixture.detectChanges();
    const host = fixture.nativeElement as HTMLElement;

    expect(host.querySelector('.assistant .cursor')).toBeNull();
    const body = host.querySelector('morse-tool-group .body pre');
    expect(body?.textContent).toContain('considering the question');
    // The purple star breathes while the note is live.
    expect(host.querySelector('morse-tool-group .glyph.thinking.live')).toBeTruthy();
  });

  it('folds the note back once the message has prose', () => {
    setThinkingOnly();
    const fixture = TestBed.createComponent(ChatTranscript);
    fixture.detectChanges();
    expect(
      (fixture.nativeElement as HTMLElement).querySelector('morse-tool-group .body pre'),
    ).toBeTruthy();

    items.set([
      { kind: 'user', id: 'u1', at: 1, text: 'hello' },
      {
        kind: 'assistant',
        id: 'a1',
        at: 2,
        text: 'the answer',
        thinking: 'considering the question',
        streaming: true,
      },
    ]);
    fixture.detectChanges();
    expect(
      (fixture.nativeElement as HTMLElement).querySelector('morse-tool-group .body pre'),
    ).toBeNull();
    expect(
      (fixture.nativeElement as HTMLElement).querySelector('morse-tool-group .glyph.thinking.live'),
    ).toBeNull();
  });
});

/**
 * A stored prompt's chips must name the exact range the reader pinned, whether
 * that range is a column span, whole lines, or the whole file.
 */
describe('ChatTranscript attachment chips', () => {
  const items = signal<TranscriptItem[]>([]);

  beforeEach(async () => {
    items.set([
      {
        kind: 'user',
        id: 'u1',
        at: 1,
        text: 'look at this',
        pins: [
          {
            path: 'src/app.ts',
            startLine: 18,
            startColumn: 45,
            endLine: 18,
            endColumn: 79,
            characters: 35,
            text: 'the highlighted words of one line',
          },
          { path: 'src/lines.ts', startLine: 18, endLine: 20 },
          { path: 'src/whole.ts' },
        ],
      },
    ]);
    await TestBed.configureTestingModule({
      imports: [ChatTranscript],
      providers: [
        {
          provide: MorseService,
          useValue: {
            state: signal(viewState()),
            items,
            hasOlderHistory: signal(false),
            loadingOlderHistory: signal(false),
            capabilities: signal(null),
            requestHostCommand: () => Promise.resolve(undefined),
            loadOlderHistory: () => undefined,
          },
        },
      ],
    }).compileComponents();
  });

  it('labels a column pin with its exact columns', () => {
    const fixture = TestBed.createComponent(ChatTranscript);
    fixture.detectChanges();
    const host = fixture.nativeElement as HTMLElement;
    const lines = [...host.querySelectorAll('.mention-pin .lines')].map(
      (node) => node.textContent?.trim() ?? '',
    );
    expect(lines).toEqual(['L18:45-79', 'L18-20']);
    const title = host.querySelector('.mention-pin')?.getAttribute('title') ?? '';
    expect(title).toContain('src/app.ts');
    expect(title).toContain('line 18, columns 45-79');
    expect(title).toContain('35 selected');
    expect(title).toContain('the highlighted words of one line');
  });

  it('shows no range for a whole-file pin', () => {
    const fixture = TestBed.createComponent(ChatTranscript);
    fixture.detectChanges();
    const chips = [...(fixture.nativeElement as HTMLElement).querySelectorAll('.mention-pin')];
    expect(chips).toHaveLength(3);
    expect(chips[2]?.querySelector('.lines')).toBeNull();
    expect(chips[2]?.querySelector('.name')?.textContent).toBe('whole.ts');
  });
});

/**
 * A tool row that spawned a session (a subagent run) offers the child from the
 * row itself. The link is probed by presence — any engine or extension that
 * spawns a session and points to it lights up without Morse knowing the tool's
 * name — and clicking hands the reference up for the shell to open.
 */
describe('ChatTranscript child session link', () => {
  const items = signal<TranscriptItem[]>([]);

  beforeEach(async () => {
    items.set([
      {
        kind: 'user',
        id: 'u1',
        at: 1,
        text: 'explore the repo',
      },
      {
        kind: 'assistant',
        id: 'a2',
        at: 2,
        text: '',
        thinking: '',
        streaming: false,
      },
      {
        kind: 'tool',
        id: 't1',
        at: 3,
        name: 'task',
        title: 'explore',
        status: 'running',
        child: { sessionId: 'ses_kid', agent: 'explore' },
      },
      {
        kind: 'tool',
        id: 't2',
        at: 4,
        name: 'read',
        title: 'a.ts',
        status: 'ok',
      },
    ]);
    await TestBed.configureTestingModule({
      imports: [ChatTranscript],
      providers: [
        {
          provide: MorseService,
          useValue: {
            state: signal(viewState()),
            items,
            hasOlderHistory: signal(false),
            loadingOlderHistory: signal(false),
            capabilities: signal(null),
            requestHostCommand: () => Promise.resolve(undefined),
            loadOlderHistory: () => undefined,
          },
        },
      ],
    }).compileComponents();
  });

  it('renders a link on the row that carries a child, and only there', () => {
    const fixture = TestBed.createComponent(ChatTranscript);
    fixture.detectChanges();
    const host = fixture.nativeElement as HTMLElement;

    // The compact tree folds to the newest step until the reader opens it.
    host.querySelector<HTMLButtonElement>('morse-tool-group .summary')?.click();
    fixture.detectChanges();

    const links = host.querySelectorAll('.child-link');
    expect(links).toHaveLength(1);
    expect(links[0]?.textContent).toContain('explore');
  });

  it('hands the child reference up when the link is clicked', () => {
    const fixture = TestBed.createComponent(ChatTranscript);
    fixture.detectChanges();
    const host = fixture.nativeElement as HTMLElement;
    // The compact tree folds to the newest step until the reader opens it.
    host.querySelector<HTMLButtonElement>('morse-tool-group .summary')?.click();
    fixture.detectChanges();

    const seen: unknown[] = [];
    fixture.componentInstance.openChild.subscribe((child) => seen.push(child));

    host.querySelector<HTMLButtonElement>('.child-link')?.click();
    expect(seen).toEqual([{ sessionId: 'ses_kid', agent: 'explore' }]);
  });
});

/**
 * The meta under a message is how a reader places it in the day and — after a
 * model switch — knows which model actually answered. It must degrade to the
 * clock alone, to the model alone, and to nothing at all without ever leaving a
 * dangling separator behind.
 */
describe('ChatTranscript message meta', () => {
  const AT = Date.UTC(2026, 10, 15, 7, 42, 4);
  const catalog: ModelOption[] = [
    { provider: 'zai', id: 'glm-5.3-flash', name: 'GLM-5.3-Flash' },
  ];

  async function render(
    items: TranscriptItem[],
    models: ModelOption[] = [],
  ): Promise<HTMLElement> {
    TestBed.resetTestingModule();
    await TestBed.configureTestingModule({
      imports: [ChatTranscript],
      providers: [
        {
          provide: MorseService,
          useValue: {
            state: signal(viewState(false, models)),
            items: signal(items),
            hasOlderHistory: signal(false),
            loadingOlderHistory: signal(false),
            capabilities: signal(null),
            requestHostCommand: () => Promise.resolve(undefined),
            loadOlderHistory: () => undefined,
          },
        },
      ],
    }).compileComponents();
    const fixture = TestBed.createComponent(ChatTranscript);
    fixture.detectChanges();
    return fixture.nativeElement as HTMLElement;
  }

  function assistant(overrides: Record<string, unknown> = {}): TranscriptItem {
    return {
      kind: 'assistant',
      id: 'a1',
      at: AT,
      text: 'an answer',
      thinking: '',
      streaming: false,
      ...overrides,
    } as TranscriptItem;
  }

  it('shows the catalog name and clock under an assistant answer', async () => {
    const host = await render([assistant({ model: 'glm-5.3-flash' })], catalog);

    expect(host.querySelector('.assistant .stamp')?.textContent?.trim()).toBe(
      `GLM-5.3-Flash · ${clockTime(AT)}`,
    );
  });

  it('puts the meta first, at the left of the actions row', async () => {
    const host = await render([assistant({ model: 'glm-5.3-flash' })], catalog);

    const row = host.querySelector('.assistant-actions');
    expect(row?.firstElementChild?.classList.contains('stamp')).toBe(true);
  });

  it('shows an unknown model id raw instead of hiding it', async () => {
    const host = await render([assistant({ model: 'retired-model' })], catalog);

    expect(host.querySelector('.assistant .stamp')?.textContent?.trim()).toBe(
      `retired-model · ${clockTime(AT)}`,
    );
  });

  it('shows only the clock when the engine reported no model', async () => {
    const host = await render([assistant()], catalog);

    expect(host.querySelector('.assistant .stamp')?.textContent?.trim()).toBe(clockTime(AT));
  });

  it('drops a missing timestamp without leaving a dangling separator', async () => {
    const host = await render([assistant({ at: 0, model: 'glm-5.3-flash' })], catalog);
    const stamp = host.querySelector('.assistant .stamp');

    expect(stamp?.textContent?.trim()).toBe('GLM-5.3-Flash');
    expect(stamp?.textContent).not.toContain('·');
  });

  it('stamps notice and compaction rows', async () => {
    const host = await render([
      { kind: 'notice', id: 'n1', at: AT, level: 'info', text: 'noted' },
      { kind: 'compaction', id: 'c1', at: AT, summary: 'folded' },
    ]);

    expect(host.querySelector('.notice .stamp')?.textContent?.trim()).toBe(clockTime(AT));
    expect(host.querySelector('.sep-stamp')?.textContent?.trim()).toBe(clockTime(AT));
  });
});
