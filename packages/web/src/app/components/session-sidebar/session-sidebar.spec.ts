import { provideHttpClient } from '@angular/common/http';
import { TestBed } from '@angular/core/testing';
import type { SessionSummary } from '@morse/protocol';
import { HostDialogService } from '../../services/host-dialog.service';
import { SessionSidebar } from './session-sidebar';

describe('SessionSidebar', () => {
  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [SessionSidebar],
      providers: [provideHttpClient()],
    }).compileComponents();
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
});
