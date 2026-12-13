import { TestBed } from '@angular/core/testing';
import type { EngineInfo, SessionDetail, SessionSummary } from '@morse/protocol';
import { App } from './app';
import { MorseApiService } from './services/morse-api.service';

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
        multiPhase: true,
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
        multiPhase: true,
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

  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [App],
      providers: [
        {
          provide: MorseApiService,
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
            listSessions: async () => mockSessions,
            getSession: async () => mockDetail,
            createSession: async () => mockDetail,
            renameSession: async () => mockSessions[0]!,
            reconcileSessions: async () => ({
              totalSessions: 1,
              engines: [],
              reconciledAt: '2026-12-10T00:00:00.000Z',
            }),
            sendPrompt: async () => mockDetail.messages[0]!,
            setSessionModel: async () => mockDetail,
            setSessionMode: async () => mockDetail,
            setSessionThinking: async () => mockDetail,
            abortSession: async () => {},
            deleteSession: async () => {},
            subscribeSessionEvents: () => () => {},
          },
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
    expect(el.querySelector('app-chat-composer')).not.toBeNull();
    // Engine + Mode + Model + Thinking custom dropdown pills on fresh session
    expect(el.querySelectorAll('app-ui-dropdown').length).toBe(4);

    const sessionItem = el.querySelector('.session-item') as HTMLElement;
    sessionItem.click();
    await fixture.whenStable();
    fixture.detectChanges();

    expect(el.querySelector('.welcome-empty')).toBeNull();
    // Active session hides engine dropdown (locked in meta), keeps Mode + Model + Thinking
    expect(el.querySelectorAll('app-ui-dropdown').length).toBe(3);
    expect(el.querySelector('.transcript strong')?.textContent).toBe('world');
    expect(el.querySelector('.transcript code.md-inline-code')?.textContent).toBe(
      'code',
    );

    const newBtn = el.querySelector('.new-session-btn') as HTMLElement;
    newBtn.click();
    fixture.detectChanges();

    expect(el.querySelector('.welcome-empty')).not.toBeNull();
    expect(el.querySelectorAll('app-ui-dropdown').length).toBe(4);
  });
});
