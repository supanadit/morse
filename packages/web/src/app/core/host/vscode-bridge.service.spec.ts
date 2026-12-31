import { TestBed } from '@angular/core/testing';
import { VsCodeBridgeService } from './vscode-bridge.service';

describe('VsCodeBridgeService', () => {
  afterEach(() => {
    delete window.__MORSE_HOST_CONTEXT__;
    TestBed.resetTestingModule();
  });

  it('defaults to browser host context when acquireVsCodeApi is absent', () => {
    TestBed.configureTestingModule({});
    const bridge = TestBed.inject(VsCodeBridgeService);
    expect(bridge.isVsCode).toBe(false);
    expect(bridge.context).toEqual({ host: 'browser', surface: 'browser' });
  });

  it('uses injected __MORSE_HOST_CONTEXT__ when provided', () => {
    window.__MORSE_HOST_CONTEXT__ = {
      host: 'vscode',
      surface: 'tab',
      workspaceCwd: '/repo',
      sessionId: 's-1',
    };
    TestBed.configureTestingModule({});
    const bridge = TestBed.inject(VsCodeBridgeService);
    expect(bridge.context.surface).toBe('tab');
    expect(bridge.context.workspaceCwd).toBe('/repo');
    expect(bridge.context.sessionId).toBe('s-1');
  });

  it('uses injected promptTab host context when provided', () => {
    window.__MORSE_HOST_CONTEXT__ = {
      host: 'vscode',
      surface: 'promptTab',
      workspaceCwd: '/repo',
      promptTarget: { kind: 'template', templateId: 'global:review' },
    };
    TestBed.configureTestingModule({});
    const bridge = TestBed.inject(VsCodeBridgeService);
    expect(bridge.context.surface).toBe('promptTab');
    expect(bridge.context.promptTarget).toEqual({
      kind: 'template',
      templateId: 'global:review',
    });
  });

  it('registers and disposes event listeners cleanly', () => {
    TestBed.configureTestingModule({});
    const bridge = TestBed.inject(VsCodeBridgeService);
    const offContext = bridge.onContext(() => {});
    const offCommand = bridge.onCommand(() => {});
    const offSelection = bridge.onAttachSelection(() => {});
    const offPreview = bridge.onSelectionPreview(() => {});
    const offNotify = bridge.onNotify(() => {});
    const offDismiss = bridge.onDismissNotification(() => {});
    const offUsePrompt = bridge.onUsePromptTemplate(() => {});
    const offPromptsChanged = bridge.onPromptsChanged(() => {});

    expect(() => {
      bridge.focusView('prompts');
      bridge.openPromptTab({ kind: 'new' });
      bridge.notifyPromptTabStateChanged({ kind: 'new' }, 'New Prompt', false);
      bridge.closeSelf();
      offContext();
      offCommand();
      offSelection();
      offPreview();
      offNotify();
      offDismiss();
      offUsePrompt();
      offPromptsChanged();
    }).not.toThrow();
  });
});
