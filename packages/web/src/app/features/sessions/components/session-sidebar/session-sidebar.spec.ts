import { provideHttpClient } from '@angular/common/http';
import { TestBed } from '@angular/core/testing';
import type { SessionSummary } from '@morse/protocol';
import { HostDialogService } from '@core/host/host-dialog.service';
import { SessionSidebar } from './session-sidebar';

describe('SessionSidebar', () => {
  const storage = new Map<string, string>();
  const originalLocalStorage = globalThis.localStorage;

  beforeEach(async () => {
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
    await TestBed.configureTestingModule({
      imports: [SessionSidebar],
      providers: [provideHttpClient()],
    }).compileComponents();
  });

  afterEach(() => {
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: originalLocalStorage,
    });
  });

  const makeSession = (
    overrides: Partial<SessionSummary> & { id: string },
  ): SessionSummary => ({
    engineId: 'opencode',
    cwd: '/tmp/project',
    title: overrides.id,
    createdAt: '2026-12-10T00:00:00.000Z',
    updatedAt: '2026-12-10T00:00:00.000Z',
    ...overrides,
  });

  it('renders multi-level nested tree with distinct icons for root, fork, edit, and subagent', () => {
    const sessions: SessionSummary[] = [
      makeSession({ id: 'root', title: 'Root chat' }),
      makeSession({
        id: 'fork-1',
        title: 'Fork 1',
        parentId: 'root',
        origin: 'fork',
      }),
      makeSession({
        id: 'edit-2',
        title: 'Edit 2',
        parentId: 'fork-1',
        origin: 'edit',
      }),
      makeSession({
        id: 'sub-3',
        title: 'Subagent 3',
        parentId: 'edit-2',
        subagent: true,
      }),
      makeSession({
        id: 'fork-4',
        title: 'Fork of Subagent 4',
        parentId: 'sub-3',
        origin: 'fork',
      }),
    ];

    const fixture = TestBed.createComponent(SessionSidebar);
    fixture.componentRef.setInput('sessions', sessions);
    fixture.componentRef.setInput('activeSessionId', 'fork-4');
    fixture.detectChanges();

    const el = fixture.nativeElement as HTMLElement;
    const rows = Array.from(
      el.querySelectorAll('.project-sessions .session-item'),
    ) as HTMLElement[];

    // All 5 levels auto-expand because the deepest leaf ('fork-4') is active.
    expect(rows).toHaveLength(5);
    expect(rows[0]!.querySelector('.session-icon:not(.fork-icon):not(.edit-icon):not(.subagent-icon)')).not.toBeNull();
    expect(rows[1]!.querySelector('.fork-icon')).not.toBeNull();
    expect(rows[2]!.querySelector('.edit-icon')).not.toBeNull();
    expect(rows[3]!.querySelector('.subagent-icon')).not.toBeNull();
    expect(rows[4]!.querySelector('.fork-icon')).not.toBeNull();

    // Increasing indentation per nesting depth
    const indents = rows.map((r) => parseInt(r.style.paddingLeft || '0', 10));
    expect(indents).toEqual([6, 20, 34, 48, 62]);
  });

  it('toggles nested branch expansion via tree chevron', () => {
    const sessions: SessionSummary[] = [
      makeSession({ id: 'root', title: 'Root chat' }),
      makeSession({
        id: 'fork-1',
        title: 'Fork 1',
        parentId: 'root',
        origin: 'fork',
      }),
    ];

    const fixture = TestBed.createComponent(SessionSidebar);
    fixture.componentRef.setInput('sessions', sessions);
    fixture.detectChanges();

    const el = fixture.nativeElement as HTMLElement;
    expect(el.querySelectorAll('.project-sessions .session-item').length).toBe(1);

    const toggle = el.querySelector('.tree-toggle') as HTMLButtonElement;
    expect(toggle).not.toBeNull();
    toggle.click();
    fixture.detectChanges();

    expect(el.querySelectorAll('.project-sessions .session-item').length).toBe(2);
  });

  const openSessionDeleteMenu = async (
    fixture: ReturnType<typeof TestBed.createComponent<SessionSidebar>>,
  ): Promise<void> => {
    const el = fixture.nativeElement as HTMLElement;
    const row = el.querySelector('.project-sessions .session-item') as HTMLElement;
    row.dispatchEvent(
      new MouseEvent('contextmenu', {
        bubbles: true,
        cancelable: true,
        clientX: 10,
        clientY: 10,
      }),
    );
    fixture.detectChanges();
  };

  const clickDeleteMenuItem = (
    fixture: ReturnType<typeof TestBed.createComponent<SessionSidebar>>,
  ): void => {
    const el = fixture.nativeElement as HTMLElement;
    const item = Array.from(el.querySelectorAll('.ctx-item')).find((button) =>
      button.textContent?.includes('Delete session'),
    ) as HTMLButtonElement | undefined;
    expect(item).toBeDefined();
    item!.click();
  };

  it('does not emit delete when the host confirmation is declined', async () => {
    const dialog = TestBed.inject(HostDialogService);
    let confirmed = false;
    dialog.confirmAction = () => {
      confirmed = true;
      return Promise.resolve(false);
    };

    const fixture = TestBed.createComponent(SessionSidebar);
    fixture.componentRef.setInput('sessions', [
      makeSession({ id: 'parent', title: 'Parent chat' }),
    ]);
    fixture.detectChanges();

    const emitted: string[] = [];
    fixture.componentInstance.deleteSession.subscribe((id) => emitted.push(id));

    await openSessionDeleteMenu(fixture);
    clickDeleteMenuItem(fixture);
    await fixture.whenStable();

    expect(confirmed).toBe(true);
    expect(emitted).toEqual([]);
  });

  it('emits delete after the host confirmation is accepted', async () => {
    const dialog = TestBed.inject(HostDialogService);
    let message = '';
    dialog.confirmAction = (request) => {
      message = request.message;
      return Promise.resolve(true);
    };

    const fixture = TestBed.createComponent(SessionSidebar);
    fixture.componentRef.setInput('sessions', [
      makeSession({ id: 'parent', title: 'Parent chat' }),
    ]);
    fixture.detectChanges();

    const emitted: string[] = [];
    fixture.componentInstance.deleteSession.subscribe((id) => emitted.push(id));

    await openSessionDeleteMenu(fixture);
    clickDeleteMenuItem(fixture);
    await fixture.whenStable();

    expect(message).toContain('Parent chat');
    expect(emitted).toEqual(['parent']);
  });

  it('filters project groups, running sessions, and counts when a project is selected', () => {
    const sessions: SessionSummary[] = [
      makeSession({
        id: 'm1',
        cwd: '/home/dev/morse',
        title: 'Morse session',
        streaming: true,
        updatedAt: '2026-12-10T03:00:00.000Z',
      }),
      makeSession({
        id: 'm1-sub',
        cwd: '/other/subagent-cwd',
        parentId: 'm1',
        subagent: true,
        streaming: true,
        title: 'Morse subagent',
        updatedAt: '2026-12-10T03:01:00.000Z',
      }),
      makeSession({
        id: 'p1',
        cwd: '/home/dev/phpv',
        title: 'PHPV session',
        streaming: true,
        updatedAt: '2026-12-10T02:00:00.000Z',
      }),
    ];

    const fixture = TestBed.createComponent(SessionSidebar);
    fixture.componentRef.setInput('sessions', sessions);
    fixture.detectChanges();

    const el = fixture.nativeElement as HTMLElement;
    expect(el.querySelectorAll('.project-group')).toHaveLength(2);
    expect(el.querySelector('.count-pill')?.textContent?.trim()).toBe('2');
    expect(el.querySelectorAll('.running-section .session-item')).toHaveLength(3);

    const trigger = el.querySelector('.project-filter-trigger') as HTMLButtonElement;
    expect(trigger.textContent).toContain('All projects');
    trigger.click();
    fixture.detectChanges();

    const items = Array.from(
      el.querySelectorAll('.project-filter-item'),
    ) as HTMLButtonElement[];
    const morseOption = items.find((item) => item.textContent?.includes('morse'));
    expect(morseOption).toBeDefined();
    morseOption!.click();
    fixture.detectChanges();

    expect(el.querySelectorAll('.project-group')).toHaveLength(1);
    expect(el.querySelector('.project-name')?.textContent?.trim()).toBe('morse');
    expect(el.querySelector('.count-pill')?.textContent?.trim()).toBe('1');
    // Both morse root and its subagent remain in Active; phpv session is filtered out.
    expect(el.querySelectorAll('.running-section .session-item')).toHaveLength(2);
    expect(
      el.querySelector('.project-filter-trigger .project-filter-label')?.textContent?.trim(),
    ).toBe('morse');
    expect(
      globalThis.localStorage?.getItem('morse.v2.sidebarProjectFilter'),
    ).toBe('/home/dev/morse');

    // Clear filter using the inline × button
    const clearBtn = el.querySelector('.project-filter-clear') as HTMLButtonElement;
    expect(clearBtn).not.toBeNull();
    clearBtn.click();
    fixture.detectChanges();

    expect(el.querySelectorAll('.project-group')).toHaveLength(2);
    expect(el.querySelector('.count-pill')?.textContent?.trim()).toBe('2');
    expect(
      globalThis.localStorage?.getItem('morse.v2.sidebarProjectFilter'),
    ).toBeNull();
  });

  it('searches projects and disambiguates duplicate folder names in the filter popover', () => {
    const sessions: SessionSummary[] = [
      makeSession({
        id: 'a1',
        cwd: '/home/dev/work/app',
        updatedAt: '2026-12-10T03:00:00.000Z',
      }),
      makeSession({
        id: 'a2',
        cwd: '/home/dev/personal/app',
        updatedAt: '2026-12-10T02:00:00.000Z',
      }),
      makeSession({
        id: 'm1',
        cwd: '/home/dev/morse',
        updatedAt: '2026-12-10T01:00:00.000Z',
      }),
    ];

    const fixture = TestBed.createComponent(SessionSidebar);
    fixture.componentRef.setInput('sessions', sessions);
    fixture.detectChanges();

    const el = fixture.nativeElement as HTMLElement;
    (el.querySelector('.project-filter-trigger') as HTMLButtonElement).click();
    fixture.detectChanges();

    const paths = Array.from(
      el.querySelectorAll('.project-filter-item-path'),
    ).map((n) => n.textContent?.trim());
    expect(paths).toEqual(['/home/dev/work/app', '/home/dev/personal/app']);

    const search = el.querySelector('.project-filter-search') as HTMLInputElement;
    search.value = 'personal';
    search.dispatchEvent(new Event('input'));
    fixture.detectChanges();

    const options = Array.from(
      el.querySelectorAll('.project-filter-item'),
    ) as HTMLButtonElement[];
    expect(options).toHaveLength(1);
    expect(options[0]!.textContent).toContain('/home/dev/personal/app');

    // Escape closes the popover
    search.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    fixture.detectChanges();
    expect(el.querySelector('.project-filter-popover')).toBeNull();
  });

  it('closes the project filter popover when clicking outside', () => {
    const fixture = TestBed.createComponent(SessionSidebar);
    fixture.componentRef.setInput('sessions', [
      makeSession({ id: 'm1', cwd: '/home/dev/morse' }),
    ]);
    fixture.detectChanges();

    const el = fixture.nativeElement as HTMLElement;
    (el.querySelector('.project-filter-trigger') as HTMLButtonElement).click();
    fixture.detectChanges();
    expect(el.querySelector('.project-filter-popover')).not.toBeNull();

    document.body.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    fixture.detectChanges();
    expect(el.querySelector('.project-filter-popover')).toBeNull();
  });

  it('restores a persisted filter and allows resetting when the project has no sessions', () => {
    globalThis.localStorage?.setItem(
      'morse.v2.sidebarProjectFilter',
      '/home/dev/missing',
    );

    const fixture = TestBed.createComponent(SessionSidebar);
    fixture.componentRef.setInput('sessions', [
      makeSession({ id: 'm1', cwd: '/home/dev/morse' }),
    ]);
    fixture.detectChanges();

    const el = fixture.nativeElement as HTMLElement;
    expect(el.querySelectorAll('.project-group')).toHaveLength(0);
    expect(el.querySelector('.empty-sessions')?.textContent).toContain(
      'No sessions in missing',
    );

    (el.querySelector('.empty-reset-btn') as HTMLButtonElement).click();
    fixture.detectChanges();
    expect(el.querySelectorAll('.project-group')).toHaveLength(1);
  });

  it('hides project filter controls and ignores stored filter when allowProjectFilter is false', () => {
    globalThis.localStorage?.setItem(
      'morse.v2.sidebarProjectFilter',
      '/home/dev/morse',
    );

    const fixture = TestBed.createComponent(SessionSidebar);
    fixture.componentRef.setInput('allowProjectFilter', false);
    fixture.componentRef.setInput('sessions', [
      makeSession({ id: 'm1', cwd: '/home/dev/morse' }),
      makeSession({ id: 'p1', cwd: '/home/dev/phpv' }),
    ]);
    fixture.detectChanges();

    const el = fixture.nativeElement as HTMLElement;
    expect(el.querySelector('.project-filter-trigger')).toBeNull();
    expect(el.querySelector('.scope-label')?.textContent?.trim()).toBe('All projects');
    expect(el.querySelectorAll('.project-group')).toHaveLength(2);
    expect(el.querySelector('.count-pill')?.textContent?.trim()).toBe('2');
  });

  it('combines project filter with session search query', () => {
    const sessions: SessionSummary[] = [
      makeSession({
        id: 'm1',
        cwd: '/home/dev/morse',
        title: 'Fix sidebar filter',
      }),
      makeSession({
        id: 'p1',
        cwd: '/home/dev/phpv',
        title: 'Fix sidebar filter',
      }),
    ];

    const fixture = TestBed.createComponent(SessionSidebar);
    fixture.componentRef.setInput('sessions', sessions);
    fixture.detectChanges();

    const el = fixture.nativeElement as HTMLElement;
    (el.querySelector('.project-filter-trigger') as HTMLButtonElement).click();
    fixture.detectChanges();
    const morseOption = Array.from(
      el.querySelectorAll('.project-filter-item'),
    ).find((n) => n.textContent?.includes('morse')) as HTMLButtonElement;
    morseOption.click();
    fixture.detectChanges();

    const search = el.querySelector('.search-input') as HTMLInputElement;
    search.value = 'unrelated';
    search.dispatchEvent(new Event('input'));
    fixture.detectChanges();

    expect(el.querySelectorAll('.project-group')).toHaveLength(0);
    expect(el.querySelector('.empty-sessions')?.textContent).toContain(
      'No matching sessions in morse',
    );
    expect(el.querySelector('.empty-reset-btn')).not.toBeNull();
  });
});
