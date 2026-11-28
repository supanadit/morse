import { ChangeDetectionStrategy, Component, computed, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import {
  asAgentConfigStatus,
  asProviderMutation,
  type AgentConfigInfo,
  type AgentConfigStatus,
} from '@morse/protocol';
import { MorseService } from '../../host/morse.service';

/**
 * OpenCode agent overrides in Settings. The engine owns the agent list; this
 * page writes `agent.<id>` blocks (`mode`, `model: "provider/id"`) and
 * `default_agent` into the global or project `opencode.json`, so new sessions
 * start in the default agent running its configured model.
 */
@Component({
  selector: 'morse-agents-panel',
  imports: [FormsModule],
  templateUrl: './agents-panel.html',
  styleUrl: './agents-panel.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class AgentsPanel {
  private readonly morse = inject(MorseService);

  /** This page manages OpenCode's own config; no engine picker needed. */
  private readonly engine = 'opencode';
  protected readonly scope = signal<'global' | 'project'>('global');
  protected readonly status = signal<AgentConfigStatus | undefined>(undefined);
  protected readonly loading = signal(false);
  protected readonly busy = signal<string | null>(null);
  protected readonly error = signal<string | null>(null);
  protected readonly notice = signal<string | null>(null);
  protected readonly query = signal('');

  protected readonly models = this.morse.availableModels;
  protected readonly cwd = computed(() => this.morse.state().workspace?.cwd ?? '');

  private readonly matches = computed(() => {
    const text = this.query().trim().toLowerCase();
    const all = this.status()?.agents ?? [];
    return text.length === 0
      ? all
      : all.filter((one) =>
          [one.name, one.id, one.description ?? ''].some((value) =>
            value.toLowerCase().includes(text),
          ),
        );
  });
  protected readonly rows = computed(() =>
    [...this.matches()].sort((a, b) => a.id.localeCompare(b.id)),
  );
  /** Primary agents first, empty groups left out. */
  protected readonly groups = computed(() => {
    const rows = this.rows();
    const primary = rows.filter((one) => one.mode === 'primary');
    const subagents = rows.filter((one) => one.mode === 'subagent');
    return [
      ...(primary.length === 0 ? [] : [{ mode: 'primary', label: 'Primary agents', agents: primary }]),
      ...(subagents.length === 0 ? [] : [{ mode: 'subagent', label: 'Subagents', agents: subagents }]),
    ];
  });

  constructor() {
    void this.refresh();
    this.morse.onProvidersChanged((event) => {
      // An agent save reuses the providers broadcast (same catalogs re-read),
      // so a change from another window lands here too.
      if (event.engine.length === 0 || event.engine === this.engine) {
        void this.refresh();
      }
      this.morse.refreshModels();
    });
  }

  protected async refresh(): Promise<void> {
    this.loading.set(true);
    this.error.set(null);
    try {
      const answer = await this.morse.requestHostCommand('agentStatus', {
        engine: this.engine,
        cwd: this.cwd(),
      });
      const status = asAgentConfigStatus(answer);
      if (status === undefined) {
        this.error.set('This engine has no agent management.');
        return;
      }
      this.status.set(status);
    } catch (error: unknown) {
      this.error.set(error instanceof Error ? error.message : 'Could not load the agents.');
    } finally {
      this.loading.set(false);
    }
  }

  protected modelOptions(agent: AgentConfigInfo): { provider: string; id: string; label: string }[] {
    const seen = new Set<string>();
    const options: { provider: string; id: string; label: string }[] = [];
    const push = (provider: string, id: string): void => {
      const key = `${provider}/${id}`;
      if (seen.has(key)) {
        return;
      }
      seen.add(key);
      const known = (this.models() ?? []).find((one) => one.provider === provider && one.id === id);
      options.push({ provider, id, label: known?.name ?? key });
    };
    if (agent.model !== undefined) {
      push(agent.model.provider, agent.model.id);
    }
    for (const model of this.models()) {
      push(model.provider, model.id);
    }
    return options;
  }

  protected modelKey(agent: AgentConfigInfo): string {
    return agent.model === undefined ? '' : `${agent.model.provider}/${agent.model.id}`;
  }

  /** A control changed: write the override, then re-read so badges follow the file. */
  protected async save(agentId: string, patch: { mode?: 'primary' | 'subagent'; model?: string; makeDefault?: boolean; reset?: boolean }): Promise<void> {
    if (patch.reset === true) {
      return this.saveReset(agentId);
    }
    this.busy.set(agentId);
    this.error.set(null);
    this.notice.set(null);
    try {
      // Empty means Inherit: clear just the model key so the agent runs
      // whatever the server resolves, without dropping the mode override.
      const inherit = patch.model !== undefined && patch.model === '';
      const model = inherit || patch.model === undefined || patch.model === '' ? undefined : patch.model;
      const answer = await this.morse.requestHostCommand('agentSave', {
        engine: this.engine,
        scope: this.scope(),
        cwd: this.cwd(),
        agentId,
        ...(patch.mode === undefined ? {} : { mode: patch.mode }),
        ...(model === undefined
          ? {}
          : (() => {
              const slash = model.indexOf('/');
              return slash <= 0
                ? {}
                : { model: { provider: model.slice(0, slash), id: model.slice(slash + 1) } };
            })()),
        ...(inherit ? { clearModel: true } : {}),
        ...(patch.makeDefault === true ? { makeDefault: true } : {}),
      });
      const result = asProviderMutation(answer);
      if (!result.ok) {
        this.error.set(result.message ?? 'Could not save this agent.');
        return;
      }
      this.notice.set(result.message ?? `Saved ${agentId}.`);
      await this.refresh();
      this.morse.refreshModels();
    } catch (error: unknown) {
      this.error.set(error instanceof Error ? error.message : 'Could not save this agent.');
    } finally {
      this.busy.set(null);
    }
  }

  /** Drop the override: the agent falls back to the server's own record. */
  private async saveReset(agentId: string): Promise<void> {
    this.busy.set(agentId);
    this.error.set(null);
    this.notice.set(null);
    try {
      const answer = await this.morse.requestHostCommand('agentSave', {
        engine: this.engine,
        scope: this.scope(),
        cwd: this.cwd(),
        agentId,
      });
      const result = asProviderMutation(answer);
      if (!result.ok) {
        this.error.set(result.message ?? 'Could not reset this agent.');
        return;
      }
      this.notice.set(result.message ?? `Reset ${agentId}.`);
      await this.refresh();
      this.morse.refreshModels();
    } catch (error: unknown) {
      this.error.set(error instanceof Error ? error.message : 'Could not reset this agent.');
    } finally {
      this.busy.set(null);
    }
  }
}
