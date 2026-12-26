import { TestBed } from '@angular/core/testing';
import { WorkspaceApiService } from '@core/api/workspace-api.service';
import { vi } from 'vitest';
import { GitPanelService } from './git-panel.service';

describe('GitPanelService', () => {
  let api: {
    gitStatus: ReturnType<typeof vi.fn>;
    gitSync: ReturnType<typeof vi.fn>;
    gitBranches: ReturnType<typeof vi.fn>;
    gitStage: ReturnType<typeof vi.fn>;
    gitUnstage: ReturnType<typeof vi.fn>;
  };
  let service: GitPanelService;

  beforeEach(() => {
    api = {
      gitStatus: vi.fn().mockResolvedValue({
        isRepo: true,
        branch: 'main',
        files: [
          { path: 'a.ts', status: 'M ' },
          { path: 'b.ts', status: '??' },
        ],
      }),
      gitSync: vi.fn().mockResolvedValue({ isRepo: true, branch: 'main', ahead: 1, behind: 0 }),
      gitBranches: vi.fn().mockResolvedValue({
        isRepo: true,
        current: 'main',
        local: ['main'],
        remote: [],
        tags: [],
      }),
      gitStage: vi.fn().mockResolvedValue({
        isRepo: true,
        branch: 'main',
        files: [
          { path: 'a.ts', status: 'M ' },
          { path: 'b.ts', status: 'A ' },
        ],
      }),
      gitUnstage: vi.fn(),
    };

    TestBed.configureTestingModule({
      providers: [
        GitPanelService,
        { provide: WorkspaceApiService, useValue: api },
      ],
    });
    service = TestBed.inject(GitPanelService);
  });

  it('loads status/sync/branches and computes staged/unstaged counts', async () => {
    await service.load('/repo');
    expect(service.isRepo()).toBe(true);
    expect(service.currentBranch()).toBe('main');
    expect(service.stagedCount()).toBe(1);
    expect(service.unstagedCount()).toBe(1);
    expect(service.canCommit()).toBe(false);

    service.setCommitMessage('feat: update');
    expect(service.canCommit()).toBe(true);
  });

  it('stages files and resets cleanly when cwd becomes undefined', async () => {
    await service.load('/repo');
    await service.stage(['b.ts']);
    expect(api.gitStage).toHaveBeenCalledWith('/repo', ['b.ts']);
    expect(service.stagedCount()).toBe(2);
    expect(service.unstagedCount()).toBe(0);

    await service.load(undefined);
    expect(service.isRepo()).toBe(false);
    expect(service.loaded()).toBe(false);
    expect(service.totalChangeCount()).toBe(0);
  });
});
