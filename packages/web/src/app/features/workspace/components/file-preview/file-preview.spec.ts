import {
  Component,
  input,
  output,
} from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DiffViewMode } from '@morse/protocol';
import { CodePinsService } from '@features/workspace/services/code-pins.service';
import {
  STORAGE_WORD_WRAP_KEY,
  WorkspaceTabsService,
} from '@features/workspace/services/workspace-tabs.service';
import type { FileTabState } from '@features/workspace/models/workspace-tab.models';
import type { CodePin, PinRangeRequest } from '@shared/domain/pin';
import { CODE_VIEWER_LOADER } from '@features/workspace/components/code-viewer/code-viewer-loader';
import { FilePreview } from './file-preview';

@Component({
  selector: 'app-fake-code-viewer',
  template:
    '<div class="fake-viewer">{{ path() }}:{{ mode() }}:wrap={{ wrap() }}</div>',
})
class FakeCodeViewer {
  readonly text = input.required<string>();
  readonly path = input.required<string>();
  readonly mode = input<DiffViewMode>('file');
  readonly diff = input<string | undefined>(undefined);
  readonly line = input<number | undefined>(undefined);
  readonly endLine = input<number | undefined>(undefined);
  readonly focusNonce = input<number>(0);
  readonly initialScrollTop = input<number | undefined>(undefined);
  readonly pins = input<readonly CodePin[]>([]);
  readonly wrap = input<boolean>(true);

  readonly pinRequested = output<PinRangeRequest>();
  readonly noteEdited = output<{ id: string; note: string }>();
  readonly unpinned = output<{ id: string }>();
  readonly selectionChanged = output<PinRangeRequest | null>();
  readonly scrollTopChanged = output<number>();
  readonly findOpenChange = output<boolean>();

  cleared = false;
  findOpenCalls = 0;
  findToggleCalls = 0;
  clearSelection(): void {
    this.cleared = true;
  }
  openFind(): void {
    this.findOpenCalls += 1;
    this.findOpenChange.emit(true);
  }
  toggleFind(): void {
    this.findToggleCalls += 1;
    this.findOpenChange.emit(this.findToggleCalls % 2 === 1);
  }
}

function makeTab(overrides: Partial<FileTabState> = {}): FileTabState {
  return {
    id: 'file:/repo::src/index.ts',
    cwd: '/repo',
    path: 'src/index.ts',
    title: 'index.ts',
    language: 'typescript',
    content: 'export const a = 1;\nexport const b = 2;\n',
    size: 40,
    binary: false,
    truncated: false,
    loading: false,
    diffLoading: false,
    mode: 'file',
    focusNonce: 0,
    ...overrides,
  };
}

describe('FilePreview', () => {
  const storage = new Map<string, string>();
  const originalLocalStorage = globalThis.localStorage;
  const originalMatchMedia = window.matchMedia;

  function stubMatchMedia(isCompact: boolean): void {
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      writable: true,
      value: vi.fn().mockImplementation((query: string) => ({
        matches: isCompact && query.includes('max-width'),
        media: query,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        addListener: vi.fn(),
        removeListener: vi.fn(),
        onchange: null,
        dispatchEvent: vi.fn(),
      })),
    });
  }

  beforeEach(() => {
    storage.clear();
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: {
        getItem: (key: string) => storage.get(key) ?? null,
        setItem: (key: string, value: string) => {
          storage.set(key, value);
        },
        removeItem: (key: string) => {
          storage.delete(key);
        },
        clear: () => storage.clear(),
      },
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    TestBed.resetTestingModule();
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: originalLocalStorage,
    });
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      writable: true,
      value: originalMatchMedia,
    });
  });

  it('mounts the lazy viewer, wires pins/notes/unpin, and shows binary fallback', async () => {
    await TestBed.configureTestingModule({
      imports: [FilePreview],
      providers: [
        provideHttpClient(),
        provideHttpClientTesting(),
        {
          provide: CODE_VIEWER_LOADER,
          useValue: () => Promise.resolve(FakeCodeViewer),
        },
      ],
    }).compileComponents();

    const pinsService = TestBed.inject(CodePinsService);
    const tabsService = TestBed.inject(WorkspaceTabsService);
    const fixture = TestBed.createComponent(FilePreview);
    fixture.componentRef.setInput('tab', makeTab());
    await fixture.whenStable();
    fixture.detectChanges();

    const hostText = fixture.nativeElement.textContent as string;
    expect(hostText).toContain('src/index.ts');
    expect(hostText).toContain('typescript');
    expect(hostText).toContain('src/index.ts:file');

    // Pin selection via header button flow
    const comp = fixture.componentInstance as unknown as {
      pendingPin: { set(v: PinRangeRequest | null): void };
      pinPending(): void;
    };
    comp.pendingPin.set({ startLine: 1, endLine: 2, text: 'const a = 1;' });
    fixture.detectChanges();
    expect(fixture.nativeElement.textContent).toContain('Pin L1-2');
    comp.pinPending();
    expect(pinsService.pins()).toHaveLength(1);
    expect(pinsService.pins()[0]?.path).toBe('src/index.ts');

    // Update note, open pins popover, and remove from popover
    const pinId = pinsService.pins()[0]!.id;
    pinsService.updateNote(pinId, 'Check this');
    expect(pinsService.pins()[0]?.note).toBe('Check this');
    fixture.detectChanges();

    const rangeBtn = fixture.nativeElement.querySelector(
      '.fp-range-btn',
    ) as HTMLButtonElement;
    expect(rangeBtn.textContent?.trim()).toBe('1 pin');
    rangeBtn.click();
    fixture.detectChanges();

    const popover = fixture.nativeElement.querySelector(
      '.fp-pins-popover',
    ) as HTMLElement;
    expect(popover).not.toBeNull();
    expect(popover.textContent).toContain('L1-2');
    expect(popover.textContent).toContain('Check this');

    const delBtn = popover.querySelector('.fp-pin-del') as HTMLButtonElement;
    delBtn.click();
    fixture.detectChanges();
    expect(pinsService.pins()).toHaveLength(0);
    expect(fixture.nativeElement.querySelector('.fp-pins-popover')).toBeNull();

    // Binary file state hides viewer and shows hint
    fixture.componentRef.setInput('tab', makeTab({ binary: true, content: '' }));
    fixture.detectChanges();
    expect(fixture.nativeElement.textContent).toContain('Binary file');
    expect(tabsService).toBeDefined();
  });

  it('telegraphs merge and already-pinned states on the header pin button', async () => {
    await TestBed.configureTestingModule({
      imports: [FilePreview],
      providers: [
        provideHttpClient(),
        provideHttpClientTesting(),
        {
          provide: CODE_VIEWER_LOADER,
          useValue: () => Promise.resolve(FakeCodeViewer),
        },
      ],
    }).compileComponents();

    const pinsService = TestBed.inject(CodePinsService);
    const fixture = TestBed.createComponent(FilePreview);
    const content = 'line one\nline two\nline three\nline four\n';
    fixture.componentRef.setInput('tab', makeTab({ content }));
    await fixture.whenStable();
    fixture.detectChanges();

    const existing = pinsService.addPin(undefined, '/repo', 'src/index.ts', {
      startLine: 1,
      endLine: 2,
      startColumn: 1,
      endColumn: 8,
      text: 'line one\nline two',
    });
    pinsService.updateNote(existing.id, 'Keep this');

    const comp = fixture.componentInstance as unknown as {
      pendingPin: { set(v: PinRangeRequest | null): void };
      pinPending(): void;
    };

    // Subset selection shows disabled "Already pinned"
    comp.pendingPin.set({
      startLine: 1,
      startColumn: 2,
      endColumn: 5,
      text: 'ine',
    });
    fixture.detectChanges();
    let pinBtn = fixture.nativeElement.querySelector(
      '.fp-pin-btn',
    ) as HTMLButtonElement;
    expect(pinBtn.textContent).toContain('Already pinned');
    expect(pinBtn.disabled).toBe(true);
    expect(pinBtn.classList.contains('covered')).toBe(true);
    comp.pinPending();
    expect(pinsService.pins()).toHaveLength(1);

    // Overlapping selection telegraphs Merge -> L1:1-L3:10
    comp.pendingPin.set({
      startLine: 2,
      endLine: 3,
      startColumn: 1,
      endColumn: 10,
      text: 'line two\nline three',
    });
    fixture.detectChanges();
    pinBtn = fixture.nativeElement.querySelector(
      '.fp-pin-btn',
    ) as HTMLButtonElement;
    expect(pinBtn.textContent).toContain('Merge → L1:1-L3:10');
    expect(pinBtn.disabled).toBe(false);
    expect(pinBtn.classList.contains('merge')).toBe(true);

    pinBtn.click();
    fixture.detectChanges();
    expect(pinsService.pins()).toHaveLength(1);
    const merged = pinsService.pins()[0]!;
    expect(merged.startLine).toBe(1);
    expect(merged.endLine).toBe(3);
    expect(merged.note).toBe('Keep this');
    expect(merged.text).toBe('line one\nline two\nline three');
  });

  it('defaults word wrap off on mobile and persists toggle', async () => {
    stubMatchMedia(true);

    await TestBed.configureTestingModule({
      imports: [FilePreview],
      providers: [
        provideHttpClient(),
        provideHttpClientTesting(),
        {
          provide: CODE_VIEWER_LOADER,
          useValue: () => Promise.resolve(FakeCodeViewer),
        },
      ],
    }).compileComponents();

    const fixture = TestBed.createComponent(FilePreview);
    fixture.componentRef.setInput('tab', makeTab());
    await fixture.whenStable();
    fixture.detectChanges();

    const wrapBtn = fixture.nativeElement.querySelector(
      '.fp-wrap-btn',
    ) as HTMLButtonElement;
    expect(wrapBtn).not.toBeNull();
    expect(wrapBtn.getAttribute('aria-pressed')).toBe('false');
    expect(wrapBtn.classList.contains('on')).toBe(false);
    expect(fixture.nativeElement.textContent).toContain(
      'src/index.ts:file:wrap=false',
    );

    wrapBtn.click();
    fixture.detectChanges();
    expect(wrapBtn.getAttribute('aria-pressed')).toBe('true');
    expect(wrapBtn.classList.contains('on')).toBe(true);
    expect(fixture.nativeElement.textContent).toContain(
      'src/index.ts:file:wrap=true',
    );
    expect(storage.get(STORAGE_WORD_WRAP_KEY)).toBe('1');
  });

  it('defaults word wrap on on desktop', async () => {
    stubMatchMedia(false);

    await TestBed.configureTestingModule({
      imports: [FilePreview],
      providers: [
        provideHttpClient(),
        provideHttpClientTesting(),
        {
          provide: CODE_VIEWER_LOADER,
          useValue: () => Promise.resolve(FakeCodeViewer),
        },
      ],
    }).compileComponents();

    const fixture = TestBed.createComponent(FilePreview);
    fixture.componentRef.setInput('tab', makeTab());
    await fixture.whenStable();
    fixture.detectChanges();

    const wrapBtn = fixture.nativeElement.querySelector(
      '.fp-wrap-btn',
    ) as HTMLButtonElement;
    expect(wrapBtn.getAttribute('aria-pressed')).toBe('true');
    expect(fixture.nativeElement.textContent).toContain(
      'src/index.ts:file:wrap=true',
    );
  });

  it('respects stored word wrap preference over mobile default', async () => {
    storage.set(STORAGE_WORD_WRAP_KEY, '1');
    stubMatchMedia(true);

    await TestBed.configureTestingModule({
      imports: [FilePreview],
      providers: [
        provideHttpClient(),
        provideHttpClientTesting(),
        {
          provide: CODE_VIEWER_LOADER,
          useValue: () => Promise.resolve(FakeCodeViewer),
        },
      ],
    }).compileComponents();

    const fixture = TestBed.createComponent(FilePreview);
    fixture.componentRef.setInput('tab', makeTab());
    await fixture.whenStable();
    fixture.detectChanges();

    const wrapBtn = fixture.nativeElement.querySelector(
      '.fp-wrap-btn',
    ) as HTMLButtonElement;
    expect(wrapBtn.getAttribute('aria-pressed')).toBe('true');
    expect(fixture.nativeElement.textContent).toContain(
      'src/index.ts:file:wrap=true',
    );
  });

  it('adds has-controls on the header only when diff or pin controls are present', async () => {
    await TestBed.configureTestingModule({
      imports: [FilePreview],
      providers: [
        provideHttpClient(),
        provideHttpClientTesting(),
        {
          provide: CODE_VIEWER_LOADER,
          useValue: () => Promise.resolve(FakeCodeViewer),
        },
      ],
    }).compileComponents();

    const fixture = TestBed.createComponent(FilePreview);
    fixture.componentRef.setInput('tab', makeTab());
    await fixture.whenStable();
    fixture.detectChanges();

    const head = fixture.nativeElement.querySelector('.fp-head') as HTMLElement;
    expect(head.classList.contains('has-controls')).toBe(false);

    fixture.componentRef.setInput('tab', makeTab({ commitHash: 'abc1234' }));
    fixture.detectChanges();
    expect(head.classList.contains('has-controls')).toBe(true);
  });

  it('lazily loads diff in file mode for git-modified files so gutter markers can render', async () => {
    await TestBed.configureTestingModule({
      imports: [FilePreview],
      providers: [
        provideHttpClient(),
        provideHttpClientTesting(),
        {
          provide: CODE_VIEWER_LOADER,
          useValue: () => Promise.resolve(FakeCodeViewer),
        },
      ],
    }).compileComponents();

    const tabsService = TestBed.inject(WorkspaceTabsService);
    const ensureSpy = vi.spyOn(tabsService, 'ensureDiff').mockImplementation(() => {});
    tabsService.setGitStatus('/repo', {
      isRepo: true,
      branch: 'main',
      files: [{ path: 'src/index.ts', status: ' M' }],
    });

    const fixture = TestBed.createComponent(FilePreview);
    fixture.componentRef.setInput('tab', makeTab());
    await fixture.whenStable();
    fixture.detectChanges();

    expect(ensureSpy).toHaveBeenCalledWith('file:/repo::src/index.ts');
  });

  it('opens in-file search from header button and Ctrl+F without intercepting Ctrl+Shift+F', async () => {
    await TestBed.configureTestingModule({
      imports: [FilePreview],
      providers: [
        provideHttpClient(),
        provideHttpClientTesting(),
        {
          provide: CODE_VIEWER_LOADER,
          useValue: () => Promise.resolve(FakeCodeViewer),
        },
      ],
    }).compileComponents();

    const fixture = TestBed.createComponent(FilePreview);
    fixture.componentRef.setInput('tab', makeTab());
    await fixture.whenStable();
    fixture.detectChanges();

    const findBtn = fixture.nativeElement.querySelector(
      '.fp-find-btn',
    ) as HTMLButtonElement;
    expect(findBtn).not.toBeNull();
    expect(findBtn.disabled).toBe(false);
    expect(findBtn.getAttribute('aria-pressed')).toBe('false');

    // Ctrl+Shift+F must NOT trigger in-file Find
    const globalFindEvt = new KeyboardEvent('keydown', {
      key: 'f',
      ctrlKey: true,
      shiftKey: true,
      cancelable: true,
    });
    window.dispatchEvent(globalFindEvt);
    fixture.detectChanges();
    expect(globalFindEvt.defaultPrevented).toBe(false);
    expect(findBtn.getAttribute('aria-pressed')).toBe('false');

    // Ctrl+F opens in-file Find and prevents default browser Find
    const inFileEvt = new KeyboardEvent('keydown', {
      key: 'f',
      ctrlKey: true,
      cancelable: true,
    });
    window.dispatchEvent(inFileEvt);
    fixture.detectChanges();
    expect(inFileEvt.defaultPrevented).toBe(true);
    expect(findBtn.getAttribute('aria-pressed')).toBe('true');

    // Clicking the header Find button toggles Find
    findBtn.click();
    fixture.detectChanges();
    expect(findBtn.getAttribute('aria-pressed')).toBe('true');
    findBtn.click();
    fixture.detectChanges();
    expect(findBtn.getAttribute('aria-pressed')).toBe('false');
  });

  it('renders ImagePreview for raster image files and keeps binary fallback for non-images', async () => {
    await TestBed.configureTestingModule({
      imports: [FilePreview],
      providers: [
        provideHttpClient(),
        provideHttpClientTesting(),
        {
          provide: CODE_VIEWER_LOADER,
          useValue: () => Promise.resolve(FakeCodeViewer),
        },
      ],
    }).compileComponents();

    const fixture = TestBed.createComponent(FilePreview);
    fixture.componentRef.setInput(
      'tab',
      makeTab({
        id: 'file:/repo::packages/web/public/favicon.ico',
        path: 'packages/web/public/favicon.ico',
        title: 'favicon.ico',
        language: 'ico',
        content: '',
        size: 15052,
        binary: true,
        mimeType: 'image/x-icon',
        reloadNonce: 2,
      }),
    );
    await fixture.whenStable();
    fixture.detectChanges();

    const img = fixture.nativeElement.querySelector(
      'app-image-preview img.ip-img',
    ) as HTMLImageElement;
    expect(img).not.toBeNull();
    expect(img.getAttribute('src')).toBe(
      '/api/workspace/file-raw?cwd=%2Frepo&path=packages%2Fweb%2Fpublic%2Ffavicon.ico&v=2',
    );
    expect(fixture.nativeElement.textContent).not.toContain('no text preview');
    expect(fixture.nativeElement.querySelector('.fp-find-btn')).toBeNull();
    expect(fixture.nativeElement.querySelector('.fp-wrap-btn')).toBeNull();

    // Non-image binary file still shows binary fallback
    fixture.componentRef.setInput(
      'tab',
      makeTab({
        id: 'file:/repo::bin.dat',
        path: 'bin.dat',
        title: 'bin.dat',
        language: 'text',
        content: '',
        size: 1024,
        binary: true,
      }),
    );
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('app-image-preview')).toBeNull();
    expect(fixture.nativeElement.textContent).toContain(
      'Binary file · 1 KB · no text preview.',
    );
  });

  it('defaults SVG files to visual preview, toggles to Code, and switches to Code on line jump', async () => {
    await TestBed.configureTestingModule({
      imports: [FilePreview],
      providers: [
        provideHttpClient(),
        provideHttpClientTesting(),
        {
          provide: CODE_VIEWER_LOADER,
          useValue: () => Promise.resolve(FakeCodeViewer),
        },
      ],
    }).compileComponents();

    const fixture = TestBed.createComponent(FilePreview);
    fixture.componentRef.setInput(
      'tab',
      makeTab({
        id: 'file:/repo::public/favicon.svg',
        path: 'public/favicon.svg',
        title: 'favicon.svg',
        language: 'xml',
        content: '<svg viewBox="0 0 16 16"></svg>',
        size: 31,
        binary: false,
        mimeType: 'image/svg+xml',
      }),
    );
    await fixture.whenStable();
    fixture.detectChanges();

    expect(fixture.nativeElement.querySelector('app-image-preview')).not.toBeNull();
    expect(fixture.nativeElement.querySelector('.fp-badge')?.textContent?.trim()).toBe(
      'svg',
    );

    const codeBtn = [
      ...fixture.nativeElement.querySelectorAll('.fp-modes button'),
    ].find((btn: Element) => btn.textContent?.trim() === 'Code') as HTMLButtonElement;
    expect(codeBtn).toBeDefined();
    codeBtn.click();
    fixture.detectChanges();

    expect(fixture.nativeElement.querySelector('app-image-preview')).toBeNull();
    expect(fixture.nativeElement.textContent).toContain('public/favicon.svg:file');
    expect(fixture.nativeElement.querySelector('.fp-badge')?.textContent?.trim()).toBe(
      'xml',
    );

    // Switch back to Preview, then trigger a line jump which should switch back to Code
    const previewBtn = [
      ...fixture.nativeElement.querySelectorAll('.fp-modes button'),
    ].find((btn: Element) => btn.textContent?.trim() === 'Preview') as HTMLButtonElement;
    previewBtn.click();
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('app-image-preview')).not.toBeNull();

    fixture.componentRef.setInput(
      'tab',
      makeTab({
        id: 'file:/repo::public/favicon.svg',
        path: 'public/favicon.svg',
        title: 'favicon.svg',
        language: 'xml',
        content: '<svg viewBox="0 0 16 16"></svg>',
        size: 31,
        binary: false,
        mimeType: 'image/svg+xml',
        focusLine: 1,
        focusNonce: 1,
      }),
    );
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('app-image-preview')).toBeNull();
    expect(fixture.nativeElement.textContent).toContain('public/favicon.svg:file');
  });
});
