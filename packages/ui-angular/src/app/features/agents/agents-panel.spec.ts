import { TestBed, type ComponentFixture } from '@angular/core/testing';
import { MemoryHostTransport } from '@morse/ui-runtime';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AgentConfigStatus } from '@morse/protocol';
import { MORSE_TRANSPORT } from '../../host/transport.token';
import { MorseService } from '../../host/morse.service';
import { AgentsPanel } from './agents-panel';

const status: AgentConfigStatus = {
  engine: 'opencode',
  agents: [
    { id: 'build', name: 'Build', mode: 'primary', overriddenIn: 'global', model: { provider: 'deepseek', id: 'v4' } },
    { id: 'plan', name: 'Plan', mode: 'primary', overriddenIn: 'project' },
    { id: 'explore', name: 'Explore', mode: 'subagent' },
  ],
  defaultAgent: 'build',
  defaultIn: 'global',
  issues: [],
};

async function render(): Promise<{ fixture: ComponentFixture<AgentsPanel>; host: HTMLElement; morse: MorseService }> {
  TestBed.resetTestingModule();
  await TestBed.configureTestingModule({
    imports: [AgentsPanel],
    providers: [{ provide: MORSE_TRANSPORT, useFactory: () => new MemoryHostTransport() }],
  }).compileComponents();
  const morse = TestBed.inject(MorseService);
  vi.spyOn(morse, 'requestHostCommand').mockImplementation(async (name) =>
    name === 'agentStatus' ? status : { ok: true, message: 'Saved.' },
  );
  const fixture = TestBed.createComponent(AgentsPanel);
  fixture.detectChanges();
  await fixture.whenStable();
  fixture.detectChanges();
  return { fixture, host: fixture.nativeElement as HTMLElement, morse };
}

function rowOf(host: HTMLElement, id: string): HTMLElement {
  const row = [...host.querySelectorAll<HTMLElement>('.row')].find((one) =>
    one.querySelector('.meta')?.textContent?.includes(id),
  );
  if (row === undefined) {
    throw new Error(`no row for ${id}`);
  }
  return row;
}

describe('AgentsPanel', () => {
  afterEach(() => vi.restoreAllMocks());

  it('names the default agent and groups primary agents before subagents', async () => {
    const { host } = await render();
    expect(host.querySelector('.default-body')?.textContent).toContain('build');
    expect(host.querySelector('.default-note')?.textContent).toContain('global');
    expect([...host.querySelectorAll('.group h3')].map((one) => one.textContent?.trim())).toEqual([
      'Primary agents 2',
      'Subagents 1',
    ]);
  });

  it('only offers Reset where the override lives in the selected scope', async () => {
    const { host } = await render();
    expect(rowOf(host, 'build').textContent).toContain('global override');
    expect(rowOf(host, 'build').querySelector('.reset')).not.toBeNull();
    expect(rowOf(host, 'plan').textContent).toContain('project override');
    expect(rowOf(host, 'plan').querySelector('.reset')).toBeNull();
    expect(rowOf(host, 'explore').querySelector('.badge')).toBeNull();
  });

  it('filters rows and calls out an empty search', async () => {
    const { fixture, host } = await render();
    const search = host.querySelector<HTMLInputElement>('.search');
    search!.value = 'zzz';
    search!.dispatchEvent(new Event('input'));
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
    expect(host.querySelectorAll('.row')).toHaveLength(0);
    expect(host.textContent).toContain('No agent matches “zzz”.');
  });

  it('writes the picked mode for that agent', async () => {
    const { fixture, host, morse } = await render();
    const select = rowOf(host, 'build').querySelector('select');
    select!.value = 'subagent';
    select!.dispatchEvent(new Event('change'));
    fixture.detectChanges();
    await fixture.whenStable();
    expect(morse.requestHostCommand).toHaveBeenCalledWith('agentSave', {
      engine: 'opencode',
      scope: 'global',
      cwd: '/mock/workspace',
      agentId: 'build',
      mode: 'subagent',
    });
  });
});
