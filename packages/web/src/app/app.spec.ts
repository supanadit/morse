import { TestBed } from '@angular/core/testing';
import type {
  EngineInfo,
  EngineModelsResponse,
  SessionDetail,
  SessionSummary,
} from '@morse/protocol';
import { App } from './app';
import { EngineApiService } from '@core/api/engine-api.service';
import {
  SessionApiService,
  type GlobalSessionEvent,
  type SessionStreamEvent,
} from '@core/api/session-api.service';
import { WorkspaceApiService } from '@core/api/workspace-api.service';
import { InteractionCard } from '@features/transcript/components/interaction-card/interaction-card';
import { TurnMinimap } from '@features/transcript/components/turn-minimap/turn-minimap';
import { CODE_VIEWER_LOADER } from '@features/workspace/components/code-viewer/code-viewer-loader';
import { WORKSPACE_ITEM_MIME } from '@shared/domain/workspace-drag';

describe('App', () => {
  const mockEngines: EngineInfo[] = [
    {
      id: 'opencode',
      name: 'OpenCode',
      transport: 'acp',
      available: true,
      capabilities: {
        streaming: true,
        modes: false,
        models: true,
        resume: true,
        messageEdit: true,
        messageFork: true,
      },
    },
    {
      id: 'agy',
      name: 'Antigravity',
      transport: 'acp',
      available: true,
      capabilities: {
        streaming: true,
        modes: false,
        models: true,
        resume: true,
        messageEdit: false,
        messageFork: true,
      },
    },
  ];

  const mockSessions: SessionSummary[] = [
    {
      id: 'sess-1',
      engineId: 'opencode',
      cwd: '/tmp/morse',
      title: 'Existing session',
      createdAt: '2026-12-10T00:00:00.000Z',
      updatedAt: '2026-12-10T00:00:00.000Z',
    },
  ];

  const mockDetail: SessionDetail = {
    ...mockSessions[0]!,
    models: [
      { id: 'gemini-4-neon', name: 'Gemini 4 Neon' },
      { id: 'claude-opus-5-5', name: 'Claude Opus 5.5' },
    ],
    currentModelId: 'gemini-4-neon',
    modes: [
      {
        id: 'build',
        name: 'Build',
        description: 'The default agent. Executes tools.',
      },
      {
        id: 'plan',
        name: 'Plan',
        description: 'Read-only agent for exploring the codebase.',
      },
    ],
    currentModeId: 'build',
    thinkingLevels: [
      { id: 'low', name: 'Low' },
      { id: 'high', name: 'High' },
    ],
    currentThinkingLevel: 'high',
    messages: [
      {
        id: 'm1',
        role: 'user',
        text: 'Hello **world** with `code`',
        createdAt: '2026-12-10T00:00:00.000Z',
      },
    ],
  };

  let streamListener: ((event: SessionStreamEvent) => void) | undefined;
  let globalListener: ((event: GlobalSessionEvent) => void) | undefined;

  beforeEach(async () => {
    streamListener = undefined;
    globalListener = undefined;
    try {
      globalThis.localStorage?.clear?.();
    } catch {
      // Ignore storage errors in test environments without localStorage
    }
    await TestBed.configureTestingModule({
      imports: [App],
      providers: [
        {
          provide: EngineApiService,
          useValue: {
            listEngines: async () => mockEngines,
            getEngineModels: async () => ({
              models: mockDetail.models ?? [],
              currentModelId: mockDetail.currentModelId,
              modes: mockDetail.modes ?? [],
              currentModeId: mockDetail.currentModeId,
              thinkingLevels: mockDetail.thinkingLevels ?? [],
              currentThinkingLevel: mockDetail.currentThinkingLevel,
            }),
          },
        },
        {
          provide: SessionApiService,
          useValue: {
            listSessions: async () => mockSessions,
            getSession: async (id: string) =>
              id.startsWith('sess-bg-')
                ? { ...mockDetail, id, streaming: true }
                : mockDetail,
            createSession: async () => mockDetail,
            renameSession: async () => mockSessions[0]!,
            reconcileSessions: async () => ({
              totalSessions: 1,
              engines: [],
              reconciledAt: '2026-12-10T00:00:00.000Z',
            }),
            sendPrompt: async () => mockDetail.messages[0]!,
            forkSessionMessage: async () => ({
              session: { ...mockDetail, id: 'sess-forked', messages: [] },
              seedText: 'Hello **world** with `code`',
            }),
            editSessionMessage: async (_id: string, dto: { text: string }) => ({
              session: {
                ...mockDetail,
                id: 'sess-edited',
                messages: [
                  {
                    id: 'm1-edited',
                    role: 'user',
                    text: dto.text,
                    createdAt: '2026-12-10T00:00:01.000Z',
                  },
                ],
              },
            }),
            setSessionModel: async () => mockDetail,
            setSessionMode: async () => mockDetail,
            setSessionThinking: async () => mockDetail,
            prepareSwitchEngine: async () => ({
              fromEngineId: 'opencode',
              toEngineId: 'claude',
              contextMode: 'auto',
              tier: 'handoff-prompt',
              tierLabel: 'Tier 2 · Compacted by current engine',
              summary: '## Goal\nContinue work on Claude',
              estimatedTokens: 12,
              fullTranscriptTokens: 48,
              hasExistingCompaction: false,
            }),
            switchEngine: async () => ({
              session: {
                ...mockDetail,
                engineId: 'claude',
                segmentCount: 2,
                engineIds: ['opencode', 'claude'],
                messages: [
                  ...mockDetail.messages,
                  {
                    id: 'handoff:0:claude-1',
                    role: 'handoff',
                    text: '## Goal\nContinue work on Claude',
                    engineId: 'claude',
                    handoff: {
                      fromEngineId: 'opencode',
                      toEngineId: 'claude',
                      tier: 'handoff-prompt',
                      estimatedTokens: 12,
                    },
                    createdAt: '2026-12-10T00:01:00.000Z',
                  },
                ],
              },
              handoffMessage: {
                id: 'handoff:0:claude-1',
                role: 'handoff',
                text: '## Goal\nContinue work on Claude',
                engineId: 'claude',
                handoff: {
                  fromEngineId: 'opencode',
                  toEngineId: 'claude',
                  tier: 'handoff-prompt',
                  estimatedTokens: 12,
                },
                createdAt: '2026-12-10T00:01:00.000Z',
              },
            }),
            abortSession: async () => ({
              status: 'stopped' as const,
              method: 'protocol' as const,
              guaranteed: true,
              durationMs: 1,
            }),
            deleteSession: async () => {},
            subscribeGlobalSessionEvents: (
              onEvent: (event: GlobalSessionEvent) => void,
            ) => {
              globalListener = onEvent;
              return () => {
                globalListener = undefined;
              };
            },
            subscribeSessionEvents: (
              _id: string,
              onEvent: (event: SessionStreamEvent) => void,
            ) => {
              streamListener = onEvent;
              return () => {
                streamListener = undefined;
              };
            },
          },
        },
        {
          provide: WorkspaceApiService,
          useValue: {
            listDir: async () => ({ path: '', entries: [] }),
            listFiles: async () => ({ cwd: '/tmp/morse', files: [], truncated: false }),
            readFile: async (_cwd: string, path: string) => ({
              path,
              content: 'export const ok = true;\n',
              size: 24,
              truncated: false,
              binary: false,
            }),
            gitStatus: async () => ({ isRepo: true, files: [], branch: 'main' }),
            gitRepos: async (cwd: string) => ({
              isRepo: true,
              repos: [
                {
                  path: '',
                  root: cwd,
                  name: 'morse',
                  current: true,
                  branch: 'main',
                  changedCount: 0,
                },
              ],
            }),
            gitBranches: async () => ({
              isRepo: true,
              current: 'main',
              local: ['main'],
              remote: [],
              tags: [],
            }),
            gitSync: async () => ({
              isRepo: true,
              branch: 'main',
              ahead: 0,
              behind: 0,
            }),
            gitLog: async () => ({
              isRepo: true,
              branch: 'main',
              commits: [],
              hasMore: false,
            }),
            gitCommitFiles: async (_cwd: string, hash: string) => ({
              isRepo: true,
              hash,
              files: [],
            }),
            gitDiff: async (_cwd: string, path: string) => ({ path, diff: '' }),
            gitWorktrees: async (cwd: string) => ({
              isRepo: true,
              worktrees: [
                {
                  path: cwd,
                  name: 'morse',
                  branch: 'main',
                  bare: false,
                  detached: false,
                  locked: false,
                  prunable: false,
                  isMain: true,
                  current: true,
                },
              ],
            }),
          },
        },
        {
          provide: CODE_VIEWER_LOADER,
          useValue: () => Promise.reject(new Error('disabled in app shell spec')),
        },
      ],
    }).compileComponents();
  });

  it('shows engine, model, and thinking dropdowns in composer and renders markdown in transcript', async () => {
    const fixture = TestBed.createComponent(App);
    fixture.detectChanges();
    await fixture.whenStable();
    await Promise.resolve();
    fixture.detectChanges();

    const el = fixture.nativeElement as HTMLElement;
    expect(el.querySelector('.welcome-empty')).not.toBeNull();
    expect(el.querySelector('app-session-sidebar')).not.toBeNull();
    // With 0 open tabs in web mode, tabbar and composer stay hidden.
    expect(el.querySelector('app-session-tabs')).toBeNull();
    expect(el.querySelector('app-chat-composer')).toBeNull();

    const sessionItem = el.querySelector('.session-item') as HTMLElement;
    sessionItem.click();
    await fixture.whenStable();
    fixture.detectChanges();

    expect(el.querySelector('.welcome-empty')).toBeNull();
    expect(el.querySelector('app-session-tabs')).not.toBeNull();
    // Active session keeps Engine (for mid-session switching) + Mode + Model + Thinking
    expect(el.querySelectorAll('app-ui-dropdown').length).toBe(4);
    expect(el.querySelector('.transcript strong')?.textContent).toBe('world');
    expect(el.querySelector('.transcript code.md-inline-code')?.textContent).toBe(
      'code',
    );

    const newBtn = el.querySelector('.new-session-btn') as HTMLElement;
    newBtn.click();
    fixture.detectChanges();

    const pickerProject = el.querySelector(
      'app-project-picker .project-row',
    ) as HTMLElement;
    expect(pickerProject).not.toBeNull();
    pickerProject.click();
    fixture.detectChanges();

    expect(el.querySelector('.welcome-empty')).not.toBeNull();
    expect(el.querySelector('app-session-tabs')).not.toBeNull();
    expect(el.querySelector('app-chat-composer')).not.toBeNull();
    expect(el.querySelectorAll('app-ui-dropdown').length).toBe(4);
  });

  it('preselects a valid default when the engine reports an unknown current model or mode', async () => {
    const api = TestBed.inject(EngineApiService) as unknown as {
      getEngineModels: () => Promise<EngineModelsResponse>;
    };
    api.getEngineModels = async () => ({
      models: [
        { id: 'gemini-4-neon', name: 'Gemini 4 Neon' },
        { id: 'claude-opus-5-5', name: 'Claude Opus 5.5' },
      ],
      currentModelId: 'stale-model',
      modes: [
        { id: 'build', name: 'Build' },
        { id: 'plan', name: 'Plan' },
      ],
      currentModeId: 'stale-mode',
      thinkingLevels: [{ id: 'high', name: 'High' }],
    });

    const fixture = TestBed.createComponent(App);
    fixture.detectChanges();
    await fixture.whenStable();
    await Promise.resolve();
    fixture.detectChanges();

    const component = fixture.componentInstance as unknown as {
      selectedModel: () => string | undefined;
      selectedMode: () => string | undefined;
    };
    expect(component.selectedModel()).toBe('gemini-4-neon');
    expect(component.selectedMode()).toBe('build');
  });

  it('keeps model and mode selected for an existing session without control metadata', async () => {
    const fixture = TestBed.createComponent(App);
    fixture.detectChanges();
    await fixture.whenStable();
    await Promise.resolve();
    fixture.detectChanges();

    const api = TestBed.inject(SessionApiService) as unknown as {
      getSession: (id: string) => Promise<SessionDetail>;
    };
    api.getSession = async (id: string) => ({
      ...mockDetail,
      id,
      models: [],
      modes: [],
      thinkingLevels: [],
      currentModelId: undefined,
      currentModeId: undefined,
      currentThinkingLevel: undefined,
    });

    const el = fixture.nativeElement as HTMLElement;
    (el.querySelector('.session-item') as HTMLElement).click();
    await fixture.whenStable();
    fixture.detectChanges();

    const component = fixture.componentInstance as unknown as {
      selectedModel: () => string | undefined;
      selectedMode: () => string | undefined;
    };
    expect(component.selectedModel()).toBe('gemini-4-neon');
    expect(component.selectedMode()).toBe('build');
  });

  it('shows spinners in tab, active section, and session list while a session is working', async () => {
    const fixture = TestBed.createComponent(App);
    fixture.detectChanges();
    await fixture.whenStable();
    await Promise.resolve();
    fixture.detectChanges();

    const el = fixture.nativeElement as HTMLElement;
    const sessionItem = el.querySelector('.session-item') as HTMLElement;
    sessionItem.click();
    await fixture.whenStable();
    fixture.detectChanges();

    expect(el.querySelector('app-session-tabs .tab-spinner')).toBeNull();
    expect(
      el.querySelector('app-session-sidebar .running-section .session-spinner'),
    ).toBeNull();
    expect(
      el.querySelector('app-session-sidebar .project-sessions .session-spinner'),
    ).toBeNull();

    const textarea = el.querySelector(
      'textarea.prompt-input',
    ) as HTMLTextAreaElement;
    textarea.value = 'Check status';
    textarea.dispatchEvent(new Event('input'));
    fixture.detectChanges();

    const sendBtn = el.querySelector('.send-btn') as HTMLButtonElement;
    sendBtn.click();
    await fixture.whenStable();
    fixture.detectChanges();

    expect(el.querySelector('app-session-tabs .tab-spinner')).not.toBeNull();
    expect(
      el.querySelector('app-session-sidebar .running-section .session-spinner'),
    ).not.toBeNull();
    expect(
      el.querySelector('app-session-sidebar .project-sessions .session-spinner'),
    ).not.toBeNull();
    expect(el.querySelector('.tab-dot, .status-dot, .icon-live-dot')).toBeNull();

    streamListener?.({ type: 'turn/done' });
    await fixture.whenStable();
    fixture.detectChanges();

    expect(el.querySelector('app-session-tabs .tab-spinner')).toBeNull();
    expect(
      el.querySelector('app-session-sidebar .running-section .session-spinner'),
    ).toBeNull();
    expect(
      el.querySelector('app-session-sidebar .project-sessions .session-spinner'),
    ).toBeNull();
  });

  it('renders interleaved trace groups and response blocks in chronological order', async () => {
    const fixture = TestBed.createComponent(App);
    fixture.detectChanges();
    await fixture.whenStable();
    await Promise.resolve();
    fixture.detectChanges();

    const el = fixture.nativeElement as HTMLElement;
    const sessionItem = el.querySelector('.session-item') as HTMLElement;
    sessionItem.click();
    await fixture.whenStable();
    fixture.detectChanges();

    streamListener?.({
      type: 'session/message',
      message: {
        id: 'a-1',
        role: 'assistant',
        text: 'First response.\n\nSecond response.',
        createdAt: '2026-12-13T00:00:00.000Z',
        steps: [
          { id: 't1', kind: 'tool', title: 'Run', status: 'completed' },
          { id: 't2', kind: 'tool', title: 'Read', status: 'completed' },
          { id: 't3', kind: 'tool', title: 'Grep', status: 'running' },
        ],
        segments: [
          {
            kind: 'steps',
            steps: [
              { id: 't1', kind: 'tool', title: 'Run', status: 'completed' },
              { id: 't2', kind: 'tool', title: 'Read', status: 'completed' },
            ],
          },
          { kind: 'text', text: 'First response.' },
          {
            kind: 'steps',
            steps: [{ id: 't3', kind: 'tool', title: 'Grep', status: 'running' }],
          },
          { kind: 'text', text: 'Second response.' },
        ],
      },
    });
    fixture.detectChanges();

    const assistant = el.querySelector('article.message.assistant')!;
    const blocks = Array.from(
      assistant.querySelectorAll(':scope > app-turn-trace, :scope > .message-text'),
    );
    expect(blocks.map((node) => node.tagName.toLowerCase())).toEqual([
      'app-turn-trace',
      'div',
      'app-turn-trace',
      'div',
    ]);
    expect(blocks[1]?.textContent?.trim()).toBe('First response.');
    expect(blocks[3]?.textContent?.trim()).toBe('Second response.');
  });

  it('updates background tab and sidebar spinners in real time via global session events', async () => {
    const fixture = TestBed.createComponent(App);
    fixture.detectChanges();
    await fixture.whenStable();
    await Promise.resolve();
    fixture.detectChanges();

    const el = fixture.nativeElement as HTMLElement;

    // Open two background working sessions and one active idle session via tabs
    globalListener?.({
      type: 'session/upsert',
      session: {
        id: 'sess-bg-1',
        engineId: 'opencode',
        cwd: '/tmp/morse',
        title: 'Background 1',
        streaming: true,
        createdAt: '2026-12-10T00:00:00.000Z',
        updatedAt: '2026-12-10T00:02:00.000Z',
      },
    });
    globalListener?.({
      type: 'session/upsert',
      session: {
        id: 'sess-bg-2',
        engineId: 'opencode',
        cwd: '/tmp/morse',
        title: 'Background 2',
        streaming: true,
        createdAt: '2026-12-10T00:00:00.000Z',
        updatedAt: '2026-12-10T00:01:00.000Z',
      },
    });
    fixture.detectChanges();

    const rows = Array.from(
      el.querySelectorAll('.project-sessions .session-item'),
    ) as HTMLElement[];
    // Open all 3 tabs and leave sess-1 active (idle)
    rows.find((r) => r.textContent?.includes('Background 1'))?.click();
    await fixture.whenStable();
    rows.find((r) => r.textContent?.includes('Background 2'))?.click();
    await fixture.whenStable();
    rows.find((r) => r.textContent?.includes('Existing session'))?.click();
    await fixture.whenStable();
    fixture.detectChanges();

    expect(
      el.querySelectorAll('app-session-tabs .tab-spinner').length,
    ).toBe(2);
    expect(
      el.querySelectorAll('app-session-sidebar .running-section .session-spinner')
        .length,
    ).toBe(2);

    // Background 1 finishes independently while Existing session tab stays open
    globalListener?.({
      type: 'session/upsert',
      session: {
        id: 'sess-bg-1',
        engineId: 'opencode',
        cwd: '/tmp/morse',
        title: 'Background 1',
        streaming: false,
        createdAt: '2026-12-10T00:00:00.000Z',
        updatedAt: '2026-12-10T00:03:00.000Z',
      },
    });
    fixture.detectChanges();

    expect(
      el.querySelectorAll('app-session-tabs .tab-spinner').length,
    ).toBe(1);
    expect(
      el.querySelectorAll('app-session-sidebar .running-section .session-spinner')
        .length,
    ).toBe(1);
    expect(
      el.querySelectorAll('app-session-sidebar .project-sessions .session-spinner')
        .length,
    ).toBe(1);
  });

  it('shows re-authentication error above composer when getEngineModels fails with auth error', async () => {
    const api = TestBed.inject(EngineApiService);
    api.getEngineModels = async () => {
      throw {
        status: 401,
        error: {
          message:
            "Authentication required. Run 'agy acp --login' in a terminal, then retry.",
        },
      };
    };

    const fixture = TestBed.createComponent(App);
    fixture.detectChanges();
    await fixture.whenStable();
    await Promise.resolve();
    fixture.detectChanges();

    const el = fixture.nativeElement as HTMLElement;
    const banner = el.querySelector('.error-banner .error-text');
    expect(banner?.textContent).toContain('Authentication required');
    expect(banner?.textContent).toContain('agy acp --login');
  });

  it('shows whole-screen startup overlay until initial sessions and tabs finish loading', async () => {
    const api = TestBed.inject(SessionApiService);
    let resolveSessions!: (value: SessionSummary[]) => void;
    api.listSessions = () =>
      new Promise<SessionSummary[]>((resolve) => {
        resolveSessions = resolve;
      });

    const fixture = TestBed.createComponent(App);
    fixture.detectChanges();

    const el = fixture.nativeElement as HTMLElement;
    expect(el.querySelector('.startup-overlay')).not.toBeNull();
    expect(el.querySelector('.startup-status')?.textContent).toContain(
      'Loading engines and sessions',
    );

    resolveSessions(mockSessions);
    await new Promise((r) => setTimeout(r, 0));
    await fixture.whenStable();
    fixture.detectChanges();

    expect(el.querySelector('.startup-overlay')).toBeNull();
  });

  it('shows live throughput (t/s) in toolbar and per-session Working timer while streaming', async () => {
    const fixture = TestBed.createComponent(App);
    fixture.detectChanges();
    await new Promise((r) => setTimeout(r, 0));
    await fixture.whenStable();
    fixture.detectChanges();

    const el = fixture.nativeElement as HTMLElement;
    const sessionItem = el.querySelector('.session-item') as HTMLElement;
    sessionItem.click();
    await fixture.whenStable();
    fixture.detectChanges();

    const textarea = el.querySelector(
      'textarea.prompt-input',
    ) as HTMLTextAreaElement;
    textarea.value = 'Run diagnostics';
    textarea.dispatchEvent(new Event('input'));
    fixture.detectChanges();

    (el.querySelector('.send-btn') as HTMLButtonElement).click();
    await fixture.whenStable();
    fixture.detectChanges();

    expect(el.querySelector('.toolbar-throughput')?.textContent).toContain('t/s');
    expect(el.querySelector('.composer-working')?.textContent).toContain(
      'Working',
    );

    streamListener?.({ type: 'turn/done' });
    await fixture.whenStable();
    fixture.detectChanges();

    expect(el.querySelector('.toolbar-throughput')).toBeNull();
    expect(el.querySelector('.composer-working')).toBeNull();
  });

  it('opens and closes image lightbox when clicking a transcript image thumbnail', async () => {
    const api = TestBed.inject(SessionApiService);
    api.getSession = async () => ({
      ...mockDetail,
      messages: [
        {
          id: 'u-img',
          role: 'user',
          text: 'Lihat gambar ini',
          attachments: [
            {
              id: 'img-1',
              name: 'screenshot.png',
              mimeType: 'image/png',
              size: 12,
              dataUrl: 'data:image/png;base64,iVBORw==',
            },
          ],
          createdAt: '2026-12-10T00:00:00.000Z',
        },
      ],
    });

    const fixture = TestBed.createComponent(App);
    fixture.detectChanges();
    await new Promise((r) => setTimeout(r, 0));
    await fixture.whenStable();
    fixture.detectChanges();

    const el = fixture.nativeElement as HTMLElement;
    (el.querySelector('.session-item') as HTMLElement).click();
    await fixture.whenStable();
    fixture.detectChanges();

    const thumbBtn = el.querySelector('.msg-img-btn') as HTMLButtonElement;
    expect(thumbBtn).not.toBeNull();
    thumbBtn.click();
    fixture.detectChanges();

    expect(el.querySelector('.image-lightbox')).not.toBeNull();
    expect(el.querySelector('.lightbox-title')?.textContent).toBe(
      'screenshot.png',
    );

    (el.querySelector('.lightbox-close') as HTMLButtonElement).click();
    fixture.detectChanges();
    expect(el.querySelector('.image-lightbox')).toBeNull();
  });

  it('renders attached_pin blocks as chips with a detail modal and clean user text', async () => {
    const api = TestBed.inject(SessionApiService);
    api.getSession = async () => ({
      id: 'sess-1',
      engineId: 'claude',
      cwd: '/tmp/project',
      title: 'Pin test',
      createdAt: '2026-12-24T00:00:00.000Z',
      updatedAt: '2026-12-24T00:00:00.000Z',
      messageCount: 1,
      streaming: false,
      messages: [
        {
          id: 'u1',
          role: 'user',
          text: [
            '<attached_pin path="README.md" range="L120:1-275">',
            '```md',
            '- **Web workspace** — built with Angular 22',
            '```',
            'Note: Perbaiki bagian **ini**',
            '</attached_pin>',
            '',
            'Perhatikan itu',
          ].join('\n'),
          createdAt: '2026-12-24T00:00:00.000Z',
        },
      ],
    });

    const fixture = TestBed.createComponent(App);
    fixture.detectChanges();
    await new Promise((r) => setTimeout(r, 0));
    await fixture.whenStable();
    fixture.detectChanges();

    const el = fixture.nativeElement as HTMLElement;
    (el.querySelector('.session-item') as HTMLElement).click();
    await fixture.whenStable();
    fixture.detectChanges();

    const pinChip = el.querySelector('.msg-pin-chip') as HTMLButtonElement;
    expect(pinChip).not.toBeNull();
    expect(pinChip.querySelector('.msg-pin-name')?.textContent).toBe('README.md');
    expect(pinChip.querySelector('.msg-pin-span')?.textContent).toBe('L120:1-275');
    expect(el.querySelector('.message.user .message-text')?.textContent?.trim()).toBe(
      'Perhatikan itu',
    );

    pinChip.click();
    fixture.detectChanges();

    const modal = el.querySelector('.pin-detail-modal');
    expect(modal).not.toBeNull();
    expect(modal?.querySelector('.lightbox-title')?.textContent).toBe('README.md');
    expect(modal?.querySelector('.pin-detail-code')?.textContent).toContain(
      'Web workspace',
    );
    expect(modal?.querySelector('.pin-detail-note strong')?.textContent).toBe('ini');

    (modal?.querySelector('.lightbox-close') as HTMLButtonElement).click();
    fixture.detectChanges();
    expect(el.querySelector('.pin-detail-modal')).toBeNull();
  });

  it('shows Deleting... feedback on sidebar session while deleteSession is in flight', async () => {
    const api = TestBed.inject(SessionApiService);
    let resolveDelete!: () => void;
    api.deleteSession = () =>
      new Promise<void>((resolve) => {
        resolveDelete = resolve;
      });

    const fixture = TestBed.createComponent(App);
    fixture.detectChanges();
    await new Promise((r) => setTimeout(r, 0));
    await fixture.whenStable();
    fixture.detectChanges();

    const el = fixture.nativeElement as HTMLElement;
    const deleteBtn = el.querySelector(
      '.project-sessions .delete-btn',
    ) as HTMLButtonElement;
    deleteBtn.click();
    fixture.detectChanges();

    expect(
      el.querySelector('.project-sessions .session-item.deleting'),
    ).not.toBeNull();
    expect(el.querySelector('.project-sessions .time-pill')?.textContent).toBe(
      'Deleting...',
    );

    resolveDelete();
    await new Promise((r) => setTimeout(r, 0));
    await fixture.whenStable();
    fixture.detectChanges();

    expect(el.querySelector('.project-sessions .session-item')).toBeNull();
  });

  it('renders edit, fork, and copy buttons on user messages and supports inline edit and fork', async () => {
    const api = TestBed.inject(SessionApiService);
    const editCalls: Array<{ id: string; messageId: string; text: string }> =
      [];
    const forkCalls: Array<{ id: string; messageId: string }> = [];

    const forkedDetail: SessionDetail = {
      ...mockDetail,
      id: 'sess-forked',
      parentId: mockDetail.id,
      messages: [],
    };
    let sessionStreamHandler: ((event: any) => void) | undefined;
    const origSubscribe = api.subscribeSessionEvents.bind(api);
    api.subscribeSessionEvents = (id, handler) => {
      sessionStreamHandler = handler;
      return origSubscribe(id, handler);
    };

    const editedDetail: SessionDetail = {
      ...mockDetail,
      id: 'sess-1',
      messages: [
        {
          id: 'm1-edited',
          role: 'user',
          text: 'updated prompt',
          createdAt: '2026-12-10T00:00:02.000Z',
        },
      ],
    };

    const origGetSession = api.getSession.bind(api);
    api.getSession = async (id: string) => {
      if (id === 'sess-forked') return forkedDetail;
      return origGetSession(id);
    };
    api.forkSessionMessage = async (id, dto) => {
      forkCalls.push({ id, messageId: dto.messageId });
      return {
        session: forkedDetail,
        seedText: 'Hello **world** with `code`',
      };
    };
    api.editSessionMessage = async (id, dto) => {
      editCalls.push({ id, messageId: dto.messageId, text: dto.text });
      sessionStreamHandler?.({
        type: 'session/message',
        message: editedDetail.messages[0],
      });
      sessionStreamHandler?.({ type: 'turn/done' });
      return { session: editedDetail };
    };

    const fixture = TestBed.createComponent(App);
    fixture.detectChanges();
    await new Promise((r) => setTimeout(r, 0));
    await fixture.whenStable();
    fixture.detectChanges();

    const el = fixture.nativeElement as HTMLElement;
    (el.querySelector('.session-item') as HTMLElement).click();
    await new Promise((r) => setTimeout(r, 0));
    await fixture.whenStable();
    fixture.detectChanges();

    const userHead = el.querySelector('.message.user .user-head') as HTMLElement;
    expect(userHead).not.toBeNull();
    const editBtn = userHead.querySelector(
      'button[title="Edit message"]',
    ) as HTMLButtonElement;
    const forkBtn = userHead.querySelector(
      'button[title="Fork from here"]',
    ) as HTMLButtonElement;
    const copyBtn = userHead.querySelector(
      'button[title="Copy message"]',
    ) as HTMLButtonElement;
    expect(editBtn).not.toBeNull();
    expect(forkBtn).not.toBeNull();
    expect(copyBtn).not.toBeNull();

    // Test inline edit
    editBtn.click();
    fixture.detectChanges();
    const editInput = el.querySelector(
      '.user-edit-input',
    ) as HTMLTextAreaElement;
    expect(editInput).not.toBeNull();
    editInput.value = 'updated prompt';
    editInput.dispatchEvent(new Event('input'));
    fixture.detectChanges();
    (el.querySelector('.user-edit-send') as HTMLButtonElement).click();
    await new Promise((r) => setTimeout(r, 0));
    await fixture.whenStable();
    fixture.detectChanges();

    expect(editCalls).toEqual([
      { id: 'sess-1', messageId: 'm1', text: 'updated prompt' },
    ]);
    expect(el.querySelector('.message.user .message-text')?.textContent).toContain(
      'updated prompt',
    );

    // Test fork from user message seeds composer draft
    (
      el.querySelector(
        '.message.user button[title="Fork from here"]',
      ) as HTMLButtonElement
    ).click();
    await new Promise((r) => setTimeout(r, 0));
    await fixture.whenStable();
    fixture.detectChanges();

    expect(forkCalls).toEqual([{ id: 'sess-1', messageId: 'm1-edited' }]);
    const composerTa = el.querySelector(
      'app-chat-composer textarea',
    ) as HTMLTextAreaElement;
    expect(composerTa.value).toBe('Hello **world** with `code`');
  });

  it('opens the keys dialog with the catalog and Ctrl+Alt+R opens the thinking picker', async () => {
    const fixture = TestBed.createComponent(App);
    fixture.detectChanges();
    await new Promise((r) => setTimeout(r, 0));
    await fixture.whenStable();
    fixture.detectChanges();

    const el = fixture.nativeElement as HTMLElement;
    (el.querySelector('.session-item') as HTMLElement).click();
    await new Promise((r) => setTimeout(r, 0));
    await fixture.whenStable();
    fixture.detectChanges();

    // "?" opens the catalog-driven help
    document.dispatchEvent(
      new KeyboardEvent('keydown', {
        key: '?',
        bubbles: true,
        cancelable: true,
      }),
    );
    fixture.detectChanges();

    expect(el.querySelector('.keys-grid')).not.toBeNull();
    const titles = Array.from(el.querySelectorAll('.keys-group-title')).map(
      (n) => n.textContent,
    );
    expect(titles).toContain('Session');
    expect(titles).toContain('Model');
    const kbds = Array.from(el.querySelectorAll('.keys-grid kbd')).map(
      (n) => n.textContent,
    );
    expect(kbds).toContain('Ctrl+Alt+R');
    expect(kbds).not.toContain('Ctrl+Alt+T');

    // Escape closes it
    document.dispatchEvent(
      new KeyboardEvent('keydown', {
        key: 'Escape',
        bubbles: true,
        cancelable: true,
      }),
    );
    fixture.detectChanges();
    expect(el.querySelector('.keys-grid')).toBeNull();

    // Ctrl+Alt+R opens the thinking picker
    document.dispatchEvent(
      new KeyboardEvent('keydown', {
        key: 'r',
        ctrlKey: true,
        altKey: true,
        bubbles: true,
        cancelable: true,
      }),
    );
    fixture.detectChanges();
    expect(el.querySelectorAll('app-ui-dropdown')!.length).toBe(4);
  });

  it('toggles the command palette with Ctrl+K even while typing and runs selected actions', async () => {
    const fixture = TestBed.createComponent(App);
    fixture.detectChanges();
    await new Promise((r) => setTimeout(r, 0));
    await fixture.whenStable();
    fixture.detectChanges();

    const el = fixture.nativeElement as HTMLElement;
    (el.querySelector('.session-item') as HTMLElement).click();
    await new Promise((r) => setTimeout(r, 0));
    await fixture.whenStable();
    fixture.detectChanges();

    const composerInput = el.querySelector(
      'app-chat-composer textarea',
    ) as HTMLTextAreaElement;

    // Ctrl+K opens from inside the prompt field
    composerInput.dispatchEvent(
      new KeyboardEvent('keydown', {
        key: 'k',
        ctrlKey: true,
        bubbles: true,
        cancelable: true,
      }),
    );
    fixture.detectChanges();
    expect(el.querySelector('app-command-palette')).not.toBeNull();

    // Ctrl+K again toggles it closed
    document.dispatchEvent(
      new KeyboardEvent('keydown', {
        key: 'k',
        ctrlKey: true,
        bubbles: true,
        cancelable: true,
      }),
    );
    fixture.detectChanges();
    expect(el.querySelector('app-command-palette')).toBeNull();

    // Topbar trigger opens palette; selecting a session loads it and closes palette
    (el.querySelector('.command-trigger') as HTMLButtonElement).click();
    fixture.detectChanges();
    expect(el.querySelector('app-command-palette')).not.toBeNull();

    const searchInput = el.querySelector(
      'app-command-palette .palette-input',
    ) as HTMLInputElement;
    searchInput.value = '#Existing';
    searchInput.dispatchEvent(new Event('input'));
    fixture.detectChanges();

    document.dispatchEvent(
      new KeyboardEvent('keydown', {
        key: 'Enter',
        bubbles: true,
        cancelable: true,
      }),
    );
    await new Promise((r) => setTimeout(r, 0));
    await fixture.whenStable();
    fixture.detectChanges();

    expect(el.querySelector('app-command-palette')).toBeNull();
    expect(el.querySelector('.welcome-empty')).toBeNull();
  });

  it('toggles between session transcript and attached file chip, and restores active session tab on close', async () => {
    const fixture = TestBed.createComponent(App);
    fixture.detectChanges();
    await fixture.whenStable();
    await Promise.resolve();
    fixture.detectChanges();

    const el = fixture.nativeElement as HTMLElement;
    (el.querySelector('.session-item') as HTMLElement).click();
    await fixture.whenStable();
    fixture.detectChanges();

    const app = fixture.componentInstance as unknown as {
      openWorkspaceFile(cwd: string, path: string): void;
      activeTabId(): string | null;
    };

    // Open a file chip under the active session
    app.openWorkspaceFile('/tmp/morse', 'src/index.ts');
    await fixture.whenStable();
    fixture.detectChanges();

    expect(el.querySelector('app-file-preview')).not.toBeNull();
    expect(el.querySelector('.file-chip.active')).not.toBeNull();
    expect(el.querySelector('.tab-item.parent')).not.toBeNull();

    // Clicking the active file chip toggles back to the owning session transcript
    (el.querySelector('.file-chip') as HTMLElement).click();
    fixture.detectChanges();
    expect(app.activeTabId()).toBe('sess-1');
    expect(el.querySelector('app-file-preview')).toBeNull();
    expect(el.querySelector('.tab-item.active')).not.toBeNull();
    expect(el.querySelector('.file-chip.active')).toBeNull();

    // Clicking the inactive file chip focuses the file viewer again
    (el.querySelector('.file-chip') as HTMLElement).click();
    fixture.detectChanges();
    expect(el.querySelector('app-file-preview')).not.toBeNull();
    expect(el.querySelector('.file-chip.active')).not.toBeNull();

    // Closing the active chip returns focus and active styling to the session tab
    (el.querySelector('.file-chip-close') as HTMLButtonElement).click();
    fixture.detectChanges();
    expect(app.activeTabId()).toBe('sess-1');
    expect(el.querySelector('app-file-preview')).toBeNull();
    expect(el.querySelector('.tab-item.active')).not.toBeNull();
    expect(el.querySelector('.file-chip')).toBeNull();

    // Clicking a REAL rendered transcript file:// chip (via [innerHTML]) opens
    // the file and highlights its referenced line range.
    streamListener?.({
      type: 'session/message',
      message: {
        id: 'm-chip',
        role: 'assistant',
        text: 'Check [index.ts](file:///tmp/morse/src/index.ts#L10-L25) for details.',
        createdAt: '2026-12-10T00:00:01.000Z',
      },
    });
    fixture.detectChanges();

    const renderedChip = el.querySelector(
      '.transcript .md-file-chip',
    ) as HTMLElement | null;
    expect(renderedChip).not.toBeNull();
    expect(renderedChip?.getAttribute('data-file-path')).toBe(
      '/tmp/morse/src/index.ts',
    );
    expect(renderedChip?.getAttribute('data-file-line')).toBe('10-25');
    renderedChip!.click();
    await fixture.whenStable();
    fixture.detectChanges();

    const activeFileTab = (
      fixture.componentInstance as unknown as {
        activeFileTab(): { path: string; focusLine?: number; focusEndLine?: number } | undefined;
      }
    ).activeFileTab();
    expect(activeFileTab?.path).toBe('src/index.ts');
    expect(activeFileTab?.focusLine).toBe(10);
    expect(activeFileTab?.focusEndLine).toBe(25);
  });

  it('preserves transcript scroll position when toggling or closing a file chip', async () => {
    const fixture = TestBed.createComponent(App);
    fixture.detectChanges();
    await fixture.whenStable();
    await Promise.resolve();
    fixture.detectChanges();

    const el = fixture.nativeElement as HTMLElement;
    (el.querySelector('.session-item') as HTMLElement).click();
    await fixture.whenStable();
    fixture.detectChanges();

    const transcriptBefore = el.querySelector('.transcript') as HTMLElement;
    expect(transcriptBefore).not.toBeNull();
    Object.defineProperty(transcriptBefore, 'scrollHeight', {
      configurable: true,
      value: 2000,
    });
    Object.defineProperty(transcriptBefore, 'clientHeight', {
      configurable: true,
      value: 500,
    });
    transcriptBefore.scrollTop = 420;

    const app = fixture.componentInstance as unknown as {
      openWorkspaceFile(cwd: string, path: string): void;
      onCloseFileChip(id: string): void;
      activeTabId(): string | null;
    };
    app.openWorkspaceFile('/tmp/morse', 'src/index.ts');
    fixture.detectChanges();
    expect(el.querySelector('.transcript')).toBeNull();

    const chipId = app.activeTabId()!;
    app.onCloseFileChip(chipId);
    fixture.detectChanges();

    const transcriptAfter = el.querySelector('.transcript') as HTMLElement;
    expect(transcriptAfter).not.toBeNull();
    Object.defineProperty(transcriptAfter, 'scrollHeight', {
      configurable: true,
      value: 2000,
    });
    Object.defineProperty(transcriptAfter, 'clientHeight', {
      configurable: true,
      value: 500,
    });

    await new Promise((resolve) =>
      requestAnimationFrame(() => requestAnimationFrame(resolve)),
    );
    expect(transcriptAfter.scrollTop).toBe(420);
  });

  it('closes file chips via bulk actions without closing the owning session tab', async () => {
    const fixture = TestBed.createComponent(App);
    fixture.detectChanges();
    await fixture.whenStable();
    await Promise.resolve();
    fixture.detectChanges();

    const el = fixture.nativeElement as HTMLElement;
    (el.querySelector('.session-item') as HTMLElement).click();
    await fixture.whenStable();
    fixture.detectChanges();

    const app = fixture.componentInstance as unknown as {
      openWorkspaceFile(cwd: string, path: string): void;
      onCloseOtherFileChips(id: string): void;
      onCloseFileChipsToRight(id: string): void;
      onCloseAllFileChips(id: string): void;
      activeTabId(): string | null;
      openTabIds(): string[];
    };
    const sessionId = app.activeTabId()!;

    app.openWorkspaceFile('/tmp/morse', 'src/a.ts');
    const chipA = app.activeTabId()!;
    app.openWorkspaceFile('/tmp/morse', 'src/b.ts');
    const chipB = app.activeTabId()!;
    app.openWorkspaceFile('/tmp/morse', 'src/c.ts');
    const chipC = app.activeTabId()!;
    fixture.detectChanges();

    // Close to the right from chipB removes chipC and lands on chipB.
    app.onCloseFileChipsToRight(chipB);
    fixture.detectChanges();
    expect(app.activeTabId()).toBe(chipB);
    expect(el.querySelectorAll('.file-chip')).toHaveLength(2);

    // Close others from chipA leaves only chipA and focuses it.
    app.onCloseOtherFileChips(chipA);
    fixture.detectChanges();
    expect(app.activeTabId()).toBe(chipA);
    expect(el.querySelectorAll('.file-chip')).toHaveLength(1);
    expect(chipC).not.toBe(chipA);

    // Close all returns to the owning session tab without closing it.
    app.onCloseAllFileChips(chipA);
    fixture.detectChanges();
    expect(el.querySelectorAll('.file-chip')).toHaveLength(0);
    expect(app.openTabIds()).toContain(sessionId);
    expect(app.activeTabId()).toBe(sessionId);
    expect(el.querySelector('.transcript')).not.toBeNull();
  });

  it('isolates composer draft and dropdown selections per tab without leaking on switch or close', async () => {
    const fixture = TestBed.createComponent(App);
    fixture.detectChanges();
    await fixture.whenStable();
    await Promise.resolve();
    fixture.detectChanges();

    const el = fixture.nativeElement as HTMLElement;
    (el.querySelector('.session-item') as HTMLElement).click();
    await fixture.whenStable();
    fixture.detectChanges();

    const app = fixture.componentInstance as unknown as {
      onNewSession(cwd?: string): void;
      onCloseTab(id: string): void;
      onSelectSession(id: string): Promise<void>;
      engineController: {
        onModelChange(modelId: string): Promise<void>;
        onModeChange(modeId: string): Promise<void>;
        onThinkingChange(level: string): Promise<void>;
      };
      selectedModel(): string;
      selectedMode(): string | undefined;
      selectedThinking(): string | undefined;
      activeTabId(): string | null;
    };

    // Type a draft and pick non-default model/mode/thinking on sess-1
    // (mock defaults are gemini-4-neon / build / high)
    const textarea = el.querySelector(
      'app-chat-composer textarea',
    ) as HTMLTextAreaElement;
    textarea.value = 'Unsent draft on sess-1';
    textarea.dispatchEvent(new Event('input'));
    await app.engineController.onModelChange('claude-opus-5-5');
    await app.engineController.onModeChange('plan');
    await app.engineController.onThinkingChange('low');
    fixture.detectChanges();

    // Open a brand new draft tab: neither draft text nor model/mode/thinking should leak
    app.onNewSession('/tmp/morse');
    await fixture.whenStable();
    fixture.detectChanges();

    const draftTabId = app.activeTabId()!;
    const draftTextarea = el.querySelector(
      'app-chat-composer textarea',
    ) as HTMLTextAreaElement;
    expect(draftTextarea.value).toBe('');
    expect(app.selectedModel()).toBe('gemini-4-neon');
    expect(app.selectedMode()).toBe('build');
    expect(app.selectedThinking()).toBe('high');

    // Type something different in the draft tab, then switch back to sess-1
    draftTextarea.value = 'Draft in new tab';
    draftTextarea.dispatchEvent(new Event('input'));
    fixture.detectChanges();

    await app.onSelectSession('sess-1');
    await fixture.whenStable();
    fixture.detectChanges();

    const restoredTextarea = el.querySelector(
      'app-chat-composer textarea',
    ) as HTMLTextAreaElement;
    expect(restoredTextarea.value).toBe('Unsent draft on sess-1');
    expect(app.selectedModel()).toBe('claude-opus-5-5');
    expect(app.selectedMode()).toBe('plan');
    expect(app.selectedThinking()).toBe('low');

    // Close sess-1 tab and reopen it from sidebar: draft & dropdowns are still preserved
    app.onCloseTab(draftTabId);
    app.onCloseTab('sess-1');
    fixture.detectChanges();

    await app.onSelectSession('sess-1');
    await fixture.whenStable();
    fixture.detectChanges();

    const reopenedTextarea = el.querySelector(
      'app-chat-composer textarea',
    ) as HTMLTextAreaElement;
    expect(reopenedTextarea.value).toBe('Unsent draft on sess-1');
    expect(app.selectedModel()).toBe('claude-opus-5-5');
    expect(app.selectedMode()).toBe('plan');
    expect(app.selectedThinking()).toBe('low');
  });

  it('toggles Files and Git in the right sidebar instead of a left sidebar tab', async () => {
    const fixture = TestBed.createComponent(App);
    fixture.detectChanges();
    await fixture.whenStable();
    await Promise.resolve();
    fixture.detectChanges();

    const el = fixture.nativeElement as HTMLElement;
    expect(el.querySelector('.sidebar-mode-tabs')).toBeNull();
    expect(el.querySelector('.sidebar-pane app-session-sidebar')).not.toBeNull();
    expect(el.querySelector('.right-sidebar-pane')).toBeNull();

    // Hidden when no tab or session is active.
    expect(
      el.querySelector('button[aria-label="Toggle Files sidebar"]'),
    ).toBeNull();
    expect(
      el.querySelector('button[aria-label="Toggle Git sidebar"]'),
    ).toBeNull();
    expect(el.querySelector('button[title="Toggle Git Log panel"]')).toBeNull();

    // Opening a session reveals the tabbar and Files/Git/Git Log controls.
    (el.querySelector('.session-item') as HTMLElement).click();
    await fixture.whenStable();
    fixture.detectChanges();
    expect(el.querySelector('div.tabbar.morse-header-bar')).not.toBeNull();

    const filesBtn = el.querySelector(
      'button[aria-label="Toggle Files sidebar"]',
    ) as HTMLButtonElement;
    const gitBtn = el.querySelector(
      'button[aria-label="Toggle Git sidebar"]',
    ) as HTMLButtonElement;
    expect(filesBtn).not.toBeNull();
    expect(gitBtn).not.toBeNull();
    expect(
      el.querySelector('button[title="Toggle Git Log panel"]'),
    ).not.toBeNull();

    filesBtn.click();
    await fixture.whenStable();
    fixture.detectChanges();

    expect(filesBtn.classList.contains('active')).toBe(true);
    expect(gitBtn.classList.contains('active')).toBe(false);
    expect(
      el.querySelector('.right-sidebar-pane app-file-explorer'),
    ).not.toBeNull();
    expect(
      el.querySelector('header.fe-header.morse-header-bar'),
    ).not.toBeNull();
    expect(el.querySelector('.right-sidebar-pane app-git-panel')).toBeNull();

    gitBtn.click();
    await fixture.whenStable();
    fixture.detectChanges();

    expect(filesBtn.classList.contains('active')).toBe(false);
    expect(gitBtn.classList.contains('active')).toBe(true);
    expect(el.querySelector('.right-sidebar-pane app-file-explorer')).toBeNull();
    expect(
      el.querySelector('.right-sidebar-pane app-git-panel'),
    ).not.toBeNull();
    expect(
      el.querySelector('header.gp-header.morse-header-bar'),
    ).not.toBeNull();

    filesBtn.click();
    await fixture.whenStable();
    fixture.detectChanges();

    const closeFilesBtn = el.querySelector(
      'app-file-explorer button[aria-label="Close Files sidebar"]',
    ) as HTMLButtonElement;
    expect(closeFilesBtn).not.toBeNull();
    closeFilesBtn.click();
    fixture.detectChanges();

    expect(el.querySelector('.right-sidebar-pane')).toBeNull();
    expect(filesBtn.classList.contains('active')).toBe(false);

    // Re-open Files and close via the same topbar toggle button
    filesBtn.click();
    fixture.detectChanges();
    expect(
      el.querySelector('.right-sidebar-pane app-file-explorer'),
    ).not.toBeNull();
    filesBtn.click();
    fixture.detectChanges();
    expect(el.querySelector('.right-sidebar-pane')).toBeNull();
  });

  it('auto-hides and closes the right panel drawer on mobile workspace drag, but not on desktop', async () => {
    const fixture = TestBed.createComponent(App);
    const comp = fixture.componentInstance as unknown as {
      isCompactViewport: { set(v: boolean): void };
      rightPanel: { set(v: 'files' | 'git' | null): void };
    };
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();

    const el: HTMLElement = fixture.nativeElement;
    (el.querySelector('.session-item') as HTMLElement).click();
    await fixture.whenStable();
    fixture.detectChanges();

    const makeDragEvent = (type: 'dragstart' | 'dragend') => {
      const event = new Event(type, { bubbles: true, cancelable: true }) as DragEvent;
      if (type === 'dragstart') {
        Object.defineProperty(event, 'dataTransfer', {
          value: { types: [WORKSPACE_ITEM_MIME] },
        });
      }
      return event;
    };

    // Desktop: docked sidebar stays open during and after drag
    comp.isCompactViewport.set(false);
    comp.rightPanel.set('files');
    fixture.detectChanges();
    const desktopPane = el.querySelector('.right-sidebar-pane') as HTMLElement;
    expect(desktopPane).not.toBeNull();
    expect(desktopPane.classList.contains('drawer')).toBe(false);

    desktopPane.dispatchEvent(makeDragEvent('dragstart'));
    fixture.detectChanges();
    expect(desktopPane.classList.contains('dragging-out')).toBe(false);

    desktopPane.dispatchEvent(makeDragEvent('dragend'));
    fixture.detectChanges();
    expect(el.querySelector('.right-sidebar-pane')).not.toBeNull();

    // Mobile: drawer hides (remains mounted) on dragstart and closes on dragend
    comp.isCompactViewport.set(true);
    comp.rightPanel.set('files');
    fixture.detectChanges();
    const mobilePane = el.querySelector('.right-sidebar-pane') as HTMLElement;
    const scrims = el.querySelectorAll('.sidebar-scrim');
    const scrim = scrims[scrims.length - 1] as HTMLElement;
    expect(mobilePane.classList.contains('drawer')).toBe(true);

    mobilePane.dispatchEvent(makeDragEvent('dragstart'));
    fixture.detectChanges();
    expect(mobilePane.classList.contains('dragging-out')).toBe(true);
    expect(scrim.classList.contains('dragging-out')).toBe(true);
    expect(el.querySelector('.right-sidebar-pane')).not.toBeNull();

    mobilePane.dispatchEvent(makeDragEvent('dragend'));
    fixture.detectChanges();
    expect(el.querySelector('.right-sidebar-pane')).toBeNull();
  });

  it('shows engine label in assistant response footer and supports switching engine with confirmation modal', async () => {
    const api = TestBed.inject(SessionApiService) as unknown as {
      getSession: (id: string) => Promise<SessionDetail>;
    };
    api.getSession = async () => ({
      ...mockDetail,
      messages: [
        ...mockDetail.messages,
        {
          id: 'm2',
          role: 'assistant',
          text: 'Done from OpenCode.',
          engineId: 'opencode',
          model: 'gemini-4-neon',
          thinkingLevel: 'high',
          createdAt: '2026-12-10T00:00:05.000Z',
        },
      ],
    });

    const fixture = TestBed.createComponent(App);
    fixture.detectChanges();
    await new Promise((r) => setTimeout(r, 0));
    await fixture.whenStable();
    fixture.detectChanges();

    const el = fixture.nativeElement as HTMLElement;
    (el.querySelector('.session-item') as HTMLElement).click();
    await new Promise((r) => setTimeout(r, 0));
    await fixture.whenStable();
    fixture.detectChanges();

    // Assistant footer displays the engine label alongside model/thinking/time
    const footerEngine = el.querySelector('.message-footer .footer-engine');
    expect(footerEngine?.textContent?.trim()).toBe('OpenCode');

    // Selecting a different engine on an active session opens the switch confirmation modal
    const appInstance = fixture.componentInstance as unknown as {
      engineController: {
        onSelectEngine(engineId: string): void;
        confirmSwitchEngine(): Promise<void>;
      };
    };
    appInstance.engineController.onSelectEngine('claude');
    await new Promise((r) => setTimeout(r, 0));
    await fixture.whenStable();
    fixture.detectChanges();

    const switchDialog = el.querySelector('[aria-label="Switch engine"]');
    expect(switchDialog).not.toBeNull();
    expect(switchDialog?.textContent).toContain('Auto · Compact + Fallback');
    expect(switchDialog?.textContent).toContain('Full Transcript');
    expect(
      (el.querySelector('#switch-summary-editor') as HTMLTextAreaElement)
        ?.value,
    ).toContain('Continue work on Claude');

    // Confirming switch updates active engine and renders the handoff divider in transcript
    await appInstance.engineController.confirmSwitchEngine();
    await fixture.whenStable();
    fixture.detectChanges();

    expect(el.querySelector('[aria-label="Switch engine"]')).toBeNull();
    const divider = el.querySelector('.handoff-divider');
    expect(divider).not.toBeNull();
    expect(divider?.textContent).toContain('Switched');
  });

  it('recovers active tab running state from session/activity and sessions/reconciled events', async () => {
    const api = TestBed.inject(SessionApiService) as unknown as {
      getSession: (id: string) => Promise<SessionDetail>;
    };
    let returnStreaming = false;
    api.getSession = async () => ({
      ...mockDetail,
      streaming: returnStreaming,
      ...(returnStreaming
        ? {
            activity: {
              sessionId: mockDetail.id,
              status: 'tool',
              detail: 'Running tests...',
            },
          }
        : {}),
    });

    const fixture = TestBed.createComponent(App);
    fixture.detectChanges();
    await new Promise((r) => setTimeout(r, 0));
    await fixture.whenStable();
    fixture.detectChanges();

    const el = fixture.nativeElement as HTMLElement;
    (el.querySelector('.session-item') as HTMLElement).click();
    await new Promise((r) => setTimeout(r, 0));
    await fixture.whenStable();
    fixture.detectChanges();

    const app = fixture.componentInstance as unknown as {
      streaming: () => boolean;
      openTabs: () => Array<{ id: string; streaming: boolean }>;
      activity: () => { status: string; detail?: string } | null;
    };
    expect(app.streaming()).toBe(false);

    // Non-idle session/activity arriving on the session SSE stream must restore running state
    // even if a prior turn/done or missed global session/upsert left streaming=false.
    streamListener?.({
      type: 'session/activity',
      activity: {
        sessionId: mockDetail.id,
        status: 'thinking',
        detail: 'Thinking...',
      },
    });
    fixture.detectChanges();

    expect(app.streaming()).toBe(true);
    expect(app.openTabs().find((t) => t.id === mockDetail.id)?.streaming).toBe(
      true,
    );
    expect(app.activity()?.detail).toBe('Thinking...');

    // Simulate turn finishing, then sessions/reconciled discovering the session is running again.
    streamListener?.({ type: 'turn/done' });
    fixture.detectChanges();
    expect(app.streaming()).toBe(false);

    returnStreaming = true;
    globalListener?.({ type: 'sessions/reconciled' });
    await new Promise((r) => setTimeout(r, 0));
    await fixture.whenStable();
    fixture.detectChanges();

    expect(app.streaming()).toBe(true);
    expect(app.openTabs().find((t) => t.id === mockDetail.id)?.streaming).toBe(
      true,
    );
    expect(app.activity()?.detail).toBe('Running tests...');
  });

  it('keeps chat-column gutters symmetric and turn minimap behind the floating dock', async () => {
    const fixture = TestBed.createComponent(App);
    fixture.detectChanges();
    await fixture.whenStable();
    await Promise.resolve();
    fixture.detectChanges();

    const el = fixture.nativeElement as HTMLElement;
    (el.querySelector('.session-item') as HTMLElement).click();
    await fixture.whenStable();
    fixture.detectChanges();

    const cardFixture = TestBed.createComponent(InteractionCard);
    cardFixture.componentRef.setInput('interaction', {
      id: 'int-1',
      sessionId: mockDetail.id,
      kind: 'elicitation',
      title: 'Confirm',
      description: '',
      createdAt: '2026-12-10T00:00:00.000Z',
    });
    cardFixture.detectChanges();

    const minimapFixture = TestBed.createComponent(TurnMinimap);
    minimapFixture.componentRef.setInput('turns', [
      { id: 't1', text: 'One' },
      { id: 't2', text: 'Two' },
    ]);
    minimapFixture.detectChanges();

    const styles = Array.from(document.querySelectorAll('style'))
      .map((s) => s.textContent ?? '')
      .join('\n');

    expect(styles).toMatch(/\.stage[^{]*\{[^}]*--chat-gutter:\s*20px/);
    expect(styles).toMatch(
      /\.composer-wrap[^{]*\{[^}]*padding:\s*0\s+var\(--chat-gutter,\s*20px\)\s+12px/,
    );
    expect(styles).toMatch(
      /\.transcript[^{]*\{[^}]*padding:\s*14px\s+var\(--chat-gutter,\s*20px\)\s+216px/,
    );
    expect(styles).toMatch(
      /\.error-banner[^{]*\{[^}]*width:\s*calc\(100%\s*-\s*2\s*\*\s*var\(--chat-gutter\)\)/,
    );
    expect(styles).toMatch(
      /\.subagent-readonly-bar[^{]*\{[^}]*width:\s*calc\(100%\s*-\s*2\s*\*\s*var\(--chat-gutter\)\)/,
    );
    const cardHostAttr = Array.from(
      (cardFixture.nativeElement as HTMLElement).attributes,
    ).find((a) => a.name.startsWith('_nghost-'))?.name;
    expect(cardHostAttr).toBeDefined();
    expect(styles).toMatch(
      new RegExp(
        `\\[${cardHostAttr}\\]\\s*\\{[^}]*padding:\\s*0\\s+var\\(--chat-gutter,\\s*20px\\)`,
      ),
    );
    expect(styles).not.toMatch(/36px\s+[\d.]+\w*\s+20px/);
    expect(styles).not.toContain('translateX(-8px)');
    expect(styles).not.toContain('calc(100% - 56px)');

    const dockZ = Number(
      styles.match(/\.floating-dock[^{]*\{[^}]*z-index:\s*(\d+)/)?.[1],
    );
    const railZ = Number(
      styles.match(/\.rail[^{]*\{[^}]*z-index:\s*(\d+)/)?.[1],
    );
    expect(Number.isFinite(dockZ)).toBe(true);
    expect(Number.isFinite(railZ)).toBe(true);
    expect(dockZ).toBeGreaterThan(railZ);
  });
});
