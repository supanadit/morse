import { Interactions } from './interactions.js';
import type { AgentInteractionResponse } from '@morse/agent';
import type { CodexModel } from './engine.js';
import type { ModelRef, ThinkingLevel } from '@morse/agent';
import { decodeTurns } from './history.js';
import { AgentProtocolError } from '@morse/system';
import type {
  AgentGateway,
  AgentSessionState,
  AgentEventListener,
  AgentEvent,
  PromptMode,
  PromptImage,
  ChatPin,
  PromptDisposition,
} from '@morse/agent';
import { AgentUnavailableError, UnsupportedByHostError, appendPinMentions } from '@morse/system';
import { CodexRpc, object, type Handler } from './rpc.js';

const lostDraft = 'Codex disconnected before the first prompt. Start a new session.';

export class CodexAgent implements AgentGateway {
  readonly kind = 'codex';
  private listeners = new Set<AgentEventListener>();
  private readonly interactions = new Interactions();
  private turn?: string;
  private generation = 0;
  private branching = false;
  private disconnected = false;
  private restoring?: Promise<void>;
  private pendingAbort = false;
  private queued: Array<() => Promise<PromptDisposition>> = [];
  private disposed = false;
  private interrupt?: Promise<void>;
  private text = '';
  private thinking = '';
  constructor(
    private rpc: CodexRpc,
    private current: Omit<AgentSessionState, 'availableModels'> & { availableModels: CodexModel[] },
    private fresh: boolean,
  ) {
    const id = current.sessionId;
    if (id) {
      if (rpc.listeners.has(id)) throw new AgentUnavailableError('Codex thread already open');
      rpc.listeners.set(id, this.receive);
    }
  }
  subscribe(listener: AgentEventListener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  async state() {
    return { ...this.current };
  }
  private emit(event: AgentEvent) {
    for (const listener of this.listeners) listener(event);
  }
  private flushMessage() {
    if (this.text || this.thinking)
      this.emit({
        type: 'agent/message',
        text: this.text,
        thinking: this.thinking,
        at: Date.now(),
      });
    this.text = '';
    this.thinking = '';
  }
  private finish(reason: 'settled' | 'aborted' | 'error') {
    if (!this.current.streaming) return;
    this.interactions.cancel();
    this.current.streaming = false;
    this.turn = undefined;
    this.pendingAbort = false;
    this.interrupt = undefined;
    this.flushMessage();
    this.emit({ type: 'agent/state', state: { ...this.current }, at: Date.now() });
    this.emit({
      type: 'agent/run-end',
      reason,
      at: Date.now(),
      error: reason === 'error' ? 'Codex turn failed' : undefined,
    });
    if (reason !== 'settled' || this.disposed) this.queued = [];
    else
      void this.queued
        .shift()?.()
        .catch(() =>
          this.emit({
            type: 'agent/notice',
            level: 'error',
            text: 'Codex follow-up failed',
            at: Date.now(),
          }),
        );
  }
  private async restore(threadId: string) {
    const result = await this.rpc.call('thread/resume', {
      threadId,
      cwd: this.current.workspace.cwd,
    });
    if (this.disposed || object(result.thread).id !== threadId || this.rpc.listeners.has(threadId))
      throw new AgentUnavailableError('Cannot restore Codex thread');
    this.rpc.listeners.set(threadId, this.receive);
    this.disconnected = false;
    this.current = {
      ...this.current,
      branchSupport: { beforeEntry: this.rpc.supportsFork, atTip: this.rpc.supportsFork },
    };
  }
  private receive: Handler = (method, p, reply) => {
    const at = Date.now();
    if (reply) {
      if (!this.current.streaming || (p.turnId && this.turn && p.turnId !== this.turn)) {
        reply({ decision: 'decline' });
        return;
      }
      const request = this.interactions.open(method, p, reply);
      if (request) this.emit({ type: 'agent/interaction', request, at });
      return;
    }
    if (method === 'disconnected') {
      this.finish('error');
      this.disconnected = true;
      this.current = { ...this.current, branchSupport: { beforeEntry: false, atTip: false } };
      this.publish();
      this.emit({
        type: 'agent/notice',
        level: 'error',
        text: this.fresh ? lostDraft : 'Codex disconnected. Send a new prompt to resume.',
        at,
      });
      return;
    }
    if (!this.current.streaming) return;
    if (method === 'turn/started') {
      this.acceptTurn(object(p.turn));
      return;
    }
    if (p.turnId && this.turn && p.turnId !== this.turn) return;
    if (method === 'turn/completed') {
      const turn = object(p.turn);
      if (this.turn && turn.id !== this.turn) return;
      if (turn.status === 'completed') this.finish('settled');
      else if (turn.status === 'interrupted') this.finish('aborted');
      else this.finish('error');
      return;
    }
    if (
      method === 'item/agentMessage/delta' ||
      method === 'item/reasoning/summaryTextDelta' ||
      method === 'item/reasoning/textDelta'
    ) {
      const delta = String(p.delta ?? '');
      const channel = method === 'item/agentMessage/delta' ? 'text' : 'thinking';
      this[channel] += delta;
      this.emit({ type: 'agent/delta', channel, delta, at });
    }
    if (method === 'item/started' || method === 'item/completed') {
      const item = object(p.item);
      const name = String(item.type);
      if (method === 'item/completed' && name === 'agentMessage') {
        if (typeof item.text === 'string') this.text = item.text;
        this.flushMessage();
        return;
      }
      if (name === 'contextCompaction' && method === 'item/completed') {
        this.emit({ type: 'agent/compaction', summary: 'Context compacted', at });
        return;
      }
      if (!['commandExecution', 'fileChange', 'mcpToolCall', 'webSearch'].includes(name)) return;
      const toolCallId = String(item.id);
      if (method === 'item/started')
        this.emit({
          type: 'agent/tool-start',
          toolCallId,
          name,
          title: String(item.command ?? item.tool ?? name),
          at,
        });
      else
        this.emit({
          type: 'agent/tool-end',
          toolCallId,
          status: ['failed', 'declined'].includes(String(item.status)) ? 'error' : 'ok',
          output: String(item.aggregatedOutput ?? ''),
          at,
        });
    }
  };
  async prompt(
    text: string,
    mode: PromptMode,
    images?: PromptImage[],
    pins?: ChatPin[],
  ): Promise<PromptDisposition> {
    const threadId = this.current.sessionId;
    if (this.disposed || this.branching || !threadId)
      throw new AgentUnavailableError('No active Codex thread');
    if (this.disconnected && this.fresh) throw new AgentUnavailableError(lostDraft);
    if (this.disconnected)
      await (this.restoring ??= this.restore(threadId).finally(() => {
        this.restoring = undefined;
      }));
    const input = [
      { type: 'text', text: appendPinMentions(text, pins) },
      ...(images ?? []).map((image) => ({
        type: 'image',
        url: 'data:' + image.mimeType + ';base64,' + image.data,
      })),
    ];
    if (this.current.streaming) {
      if (mode === 'followUp') {
        this.queued.push(() => this.prompt(text, 'new', images, pins));
        return 'queued';
      }
      if (mode !== 'steer' || !this.turn) throw new UnsupportedByHostError('Codex is busy');
      this.flushMessage();
      await this.rpc.call('turn/steer', { threadId, expectedTurnId: this.turn, input });
      return 'joined';
    }
    this.fresh = false;
    const generation = ++this.generation;
    this.current.streaming = true;
    this.emit({ type: 'agent/state', state: { ...this.current }, at: Date.now() });
    this.emit({ type: 'agent/run-start', at: Date.now() });
    try {
      const result = await this.rpc.call('turn/start', {
        threadId,
        input,
        model: this.current.model?.id,
        effort: this.current.thinkingLevel === 'off' ? undefined : this.current.thinkingLevel,
      });
      if (this.current.streaming && generation === this.generation)
        this.acceptTurn(object(result.turn));
      return 'started';
    } catch (error) {
      if (generation !== this.generation) return 'started';
      this.finish('error');
      throw error;
    }
  }
  // Compaction only announces its ID by notification. Normal prompts can also
  // supply it in the response, in either order.
  private acceptTurn(turn: Record<string, unknown>) {
    if (typeof turn.id !== 'string' || !turn.id || this.turn) return;
    const id = turn.id;
    this.turn = id;
    if (this.pendingAbort)
      void this.abort().catch(() => {
        if (this.turn === id)
          this.emit({
            type: 'agent/notice',
            level: 'error',
            text: 'Could not interrupt Codex.',
            at: Date.now(),
          });
      });
  }
  async abort() {
    if (!this.turn) {
      this.pendingAbort = this.current.streaming;
      return;
    }
    this.pendingAbort = false;
    const turnId = this.turn;
    await (this.interrupt ??= this.rpc
      .call('turn/interrupt', { threadId: this.current.sessionId, turnId })
      .then(() => undefined)
      .catch((error) => {
        if (this.turn === turnId) this.interrupt = undefined;
        throw error;
      }));
  }
  async dispose() {
    if (this.disposed) return;
    this.disposed = true;
    const threadId = this.current.sessionId;
    this.interactions.cancel();
    this.listeners.clear();
    if (threadId && !this.disconnected) {
      this.rpc.listeners.delete(threadId);
      await this.abort().catch(() => undefined);
      await this.rpc.call('thread/unsubscribe', { threadId }).catch(() => undefined);
    }
  }
  private async unsupported(): Promise<never> {
    throw new UnsupportedByHostError('Operation unavailable for this Codex session');
  }
  async history(options: { before?: string; limit?: number } = {}) {
    if (this.fresh) return { entries: [], hasOlder: false };
    const result = await this.rpc.call('thread/turns/list', {
      threadId: this.current.sessionId,
      cursor: options.before,
      sortDirection: 'desc',
      itemsView: 'full',
      limit: Math.max(1, Math.min(100, options.limit ?? 30)),
    });
    if (!Array.isArray(result.data)) throw new AgentProtocolError('Invalid Codex history');
    const before = typeof result.nextCursor === 'string' ? result.nextCursor : undefined;
    if (before && before === options.before)
      throw new AgentProtocolError('Repeated history cursor');
    return { entries: decodeTurns(result.data.reverse()).entries, hasOlder: !!before, before };
  }
  private async readTurns() {
    const result = await this.rpc.call('thread/read', {
      threadId: this.current.sessionId,
      includeTurns: true,
    });
    const turns = object(result.thread).turns;
    if (!Array.isArray(turns)) throw new AgentProtocolError('Missing thread history');
    return turns.map(object);
  }
  async userMessages() {
    return decodeTurns(await this.readTurns()).prompts;
  }
  rewrite(entryId: string) {
    return this.fork(entryId);
  }
  async clone() {
    await this.branch();
    return { cancelled: false };
  }
  async fork(entryId: string) {
    const text = await this.branch(entryId);
    return { text, cancelled: false };
  }
  private async branch(entryId?: string) {
    const threadId = this.current.sessionId;
    if (
      !threadId ||
      this.disposed ||
      this.current.streaming ||
      this.branching ||
      !this.rpc.supportsFork
    )
      return this.unsupported();
    this.branching = true;
    try {
      const turns = await this.readTurns();
      let end = turns.length,
        text = '';
      if (entryId !== undefined) {
        end = turns.findIndex((turn) => decodeTurns([turn]).prompts[0]?.entryId === entryId);
        if (end < 0) return this.unsupported();
        text = decodeTurns([turns[end]]).prompts[0]!.text;
      }
      const cwd = this.current.workspace.cwd;
      const result =
        end === 0
          ? await this.rpc.call('thread/start', { cwd })
          : await this.rpc.call('thread/fork', { threadId, cwd, lastTurnId: turns[end - 1]?.id });
      const next = object(result.thread);
      const target = next.id;
      if (
        this.disposed ||
        typeof target !== 'string' ||
        this.rpc.listeners.has(target) ||
        !Array.isArray(next.turns) ||
        next.turns.length !== end ||
        next.turns.some((t, i) => object(t).id !== turns[i]?.id)
      )
        throw new AgentProtocolError('Codex returned a different history prefix');
      this.rpc.listeners.delete(threadId);
      this.current.sessionId = target;
      this.fresh = end === 0;
      this.rpc.listeners.set(target, this.receive);
      void this.rpc.call('thread/unsubscribe', { threadId }).catch(() => undefined);
      return text;
    } finally {
      this.branching = false;
    }
  }
  async setModel(model: ModelRef) {
    const selected = this.current.availableModels.find(
      (m) => m.id === model.id && m.provider === model.provider,
    );
    if (!selected) throw new UnsupportedByHostError('Unknown Codex model');
    this.current.model = selected;
    this.current.availableThinkingLevels = selected.levels;
    if (!selected.levels.includes(this.current.thinkingLevel))
      this.current.thinkingLevel = selected.defaultLevel;
    this.publish();
  }
  async setThinkingLevel(level: ThinkingLevel) {
    if (!this.current.availableThinkingLevels.includes(level))
      throw new UnsupportedByHostError('Unsupported reasoning effort');
    this.current.thinkingLevel = level;
    this.publish();
  }
  private publish() {
    this.emit({ type: 'agent/state', state: { ...this.current }, at: Date.now() });
  }
  async compact(instructions?: string) {
    if (instructions || this.current.streaming || !this.current.sessionId)
      return this.unsupported();
    const generation = ++this.generation;
    this.current.streaming = true;
    this.publish();
    this.emit({ type: 'agent/run-start', at: Date.now() });
    try {
      await this.rpc.call('thread/compact/start', { threadId: this.current.sessionId });
    } catch (error) {
      if (generation !== this.generation) return;
      this.finish('error');
      throw error;
    }
  }
  async respondToInteraction(response: AgentInteractionResponse) {
    this.interactions.respond(response);
  }
}
