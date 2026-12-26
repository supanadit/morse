import { TestBed } from '@angular/core/testing';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { CodePinsService } from '@features/workspace/services/code-pins.service';
import { ComposerStateService } from '@features/composer/services/composer-state.service';
import {
  DRAFT_TAB_PREFIX,
  SessionTabsService,
} from './session-tabs.service';
import { WorkspaceTabsService } from '@features/workspace/services/workspace-tabs.service';

describe('SessionTabsService', () => {
  let workspaceTabsMock: {
    closeTab: ReturnType<typeof vi.fn>;
    closeSessionChips: ReturnType<typeof vi.fn>;
    rekeySession: ReturnType<typeof vi.fn>;
  };
  let codePinsMock: {
    clearSession: ReturnType<typeof vi.fn>;
    rekeySession: ReturnType<typeof vi.fn>;
  };
  let composerStateMock: {
    deleteSession: ReturnType<typeof vi.fn>;
    rekeySession: ReturnType<typeof vi.fn>;
  };

  beforeEach(() => {
    workspaceTabsMock = {
      closeTab: vi.fn(),
      closeSessionChips: vi.fn(),
      rekeySession: vi.fn(),
    };
    codePinsMock = {
      clearSession: vi.fn(),
      rekeySession: vi.fn(),
    };
    composerStateMock = {
      deleteSession: vi.fn(),
      rekeySession: vi.fn(),
    };

    TestBed.configureTestingModule({
      providers: [
        { provide: WorkspaceTabsService, useValue: workspaceTabsMock },
        { provide: CodePinsService, useValue: codePinsMock },
        { provide: ComposerStateService, useValue: composerStateMock },
      ],
    });
  });

  it('promotes a draft tab to a real session id and rekeys dependent stores', () => {
    const tabs = TestBed.inject(SessionTabsService);
    const draftId = `${DRAFT_TAB_PREFIX}1`;
    tabs.setDraftTabs({ [draftId]: { cwd: '/repo', engineId: 'claude' } });
    tabs.setOpenTabIds([draftId, 'sess-2']);

    tabs.promoteDraftTab(draftId, 'sess-1');

    expect(tabs.openTabIds()).toEqual(['sess-1', 'sess-2']);
    expect(tabs.draftTabs()).toEqual({});
    expect(workspaceTabsMock.rekeySession).toHaveBeenCalledWith(draftId, 'sess-1');
    expect(codePinsMock.rekeySession).toHaveBeenCalledWith(draftId, 'sess-1');
    expect(composerStateMock.rekeySession).toHaveBeenCalledWith(draftId, 'sess-1');
  });

  it('closes tabs and returns the adjacent fallback when closing the active tab', () => {
    const tabs = TestBed.inject(SessionTabsService);
    const onCloseSession = vi.fn();
    tabs.setOpenTabIds(['s1', 's2', 's3']);
    tabs.activeTabId.set('s2');

    const result = tabs.closeTab('s2', onCloseSession);

    expect(result).toEqual({ closedActive: true, fallbackId: 's3' });
    expect(tabs.openTabIds()).toEqual(['s1', 's3']);
    expect(onCloseSession).toHaveBeenCalledWith('s2');
    expect(workspaceTabsMock.closeSessionChips).toHaveBeenCalledWith('s2');
    expect(codePinsMock.clearSession).toHaveBeenCalledWith('s2');
  });

  it('supports closeOtherTabs, closeTabsToRight, and reorderTabs', () => {
    const tabs = TestBed.inject(SessionTabsService);
    const draftId = `${DRAFT_TAB_PREFIX}9`;
    tabs.setDraftTabs({ [draftId]: { cwd: '/a' } });
    tabs.setOpenTabIds(['s1', 's2', draftId]);
    tabs.activeTabId.set(draftId);

    tabs.reorderTabs(2, 1);
    expect(tabs.openTabIds()).toEqual(['s1', draftId, 's2']);

    const needReselectRight = tabs.closeTabsToRight('s1');
    expect(needReselectRight).toBe(true);
    expect(tabs.openTabIds()).toEqual(['s1']);
    expect(composerStateMock.deleteSession).toHaveBeenCalledWith(draftId);

    tabs.setOpenTabIds(['s1', 's2']);
    tabs.activeTabId.set('s1');
    expect(tabs.closeOtherTabs('s2')).toBe(true);
    expect(tabs.openTabIds()).toEqual(['s2']);
  });
});
