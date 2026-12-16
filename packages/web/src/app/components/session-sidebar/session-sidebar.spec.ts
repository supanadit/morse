import { TestBed } from '@angular/core/testing';
import type { SessionSummary } from '@morse/protocol';
import { SessionSidebar } from './session-sidebar';

describe('SessionSidebar', () => {
  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [SessionSidebar],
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
});
