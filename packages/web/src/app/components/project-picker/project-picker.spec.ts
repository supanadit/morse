import { TestBed } from '@angular/core/testing';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { EngineApiService } from '../../services/engine-api.service';
import { ProjectPicker } from './project-picker';

describe('ProjectPicker', () => {
  const browseDirectoriesMock = vi.fn();

  beforeEach(async () => {
    browseDirectoriesMock.mockReset();
    browseDirectoriesMock.mockResolvedValue({
      path: 'F:\\Personal\\NodeJS\\morse',
      parent: 'F:\\Personal\\NodeJS',
      directories: [{ name: 'packages', path: 'F:\\Personal\\NodeJS\\morse\\packages' }],
      isGitRepo: true,
      roots: [{ name: 'morse', path: 'F:\\Personal\\NodeJS\\morse' }],
    });

    await TestBed.configureTestingModule({
      imports: [ProjectPicker],
      providers: [
        {
          provide: EngineApiService,
          useValue: { browseDirectories: browseDirectoriesMock },
        },
      ],
    }).compileComponents();
  });

  it('starts in browse mode when no projects exist and confirms selected folder', async () => {
    const fixture = TestBed.createComponent(ProjectPicker);
    const chosen: string[] = [];
    fixture.componentInstance.chooseDirectory.subscribe((p) => chosen.push(p));

    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();

    expect(browseDirectoriesMock).toHaveBeenCalledTimes(1);
    const rows = fixture.nativeElement.querySelectorAll('.row');
    expect(rows.length).toBe(2); // '..' and 'packages'

    const confirmBtn = fixture.nativeElement.querySelector(
      '.modal-foot .btn.primary',
    ) as HTMLButtonElement;
    expect(confirmBtn.disabled).toBe(false);
    confirmBtn.click();

    expect(chosen).toEqual(['F:\\Personal\\NodeJS\\morse']);
  });

  it('starts in projects mode when known projects exist and can switch to folder browser', async () => {
    const fixture = TestBed.createComponent(ProjectPicker);
    fixture.componentRef.setInput('projects', [
      { name: 'morse', path: 'F:\\Personal\\NodeJS\\morse', sessionCount: 3 },
    ]);
    const chosen: string[] = [];
    fixture.componentInstance.chooseDirectory.subscribe((p) => chosen.push(p));

    fixture.detectChanges();
    const projectRows = fixture.nativeElement.querySelectorAll('.project-row');
    expect(projectRows.length).toBe(1);
    expect(browseDirectoriesMock).not.toHaveBeenCalled();

    const browseBtn = fixture.nativeElement.querySelector(
      '.modal-foot .btn.primary',
    ) as HTMLButtonElement;
    browseBtn.click();
    await fixture.whenStable();
    fixture.detectChanges();

    expect(browseDirectoriesMock).toHaveBeenCalledTimes(1);
    expect(fixture.nativeElement.querySelector('.back')).not.toBeNull();
  });
});
