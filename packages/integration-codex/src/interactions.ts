import { randomUUID } from 'node:crypto';
import type { AgentInteractionRequest, AgentInteractionResponse } from '@morse/agent';
import { UnsupportedByHostError } from '@morse/system';
import { object, type Payload } from './rpc.js';

export class Interactions {
  private pending = new Map<string, (response: AgentInteractionResponse) => void>();
  respond(response: AgentInteractionResponse) {
    const finish = this.pending.get(response.requestId);
    if (!finish) throw new UnsupportedByHostError('This Codex request is no longer active');
    finish(response);
  }
  cancel() {
    for (const requestId of this.pending.keys()) this.respond({ requestId, cancelled: true });
  }
  open(
    method: string,
    p: Payload,
    reply: (data: Payload) => void,
  ): AgentInteractionRequest | undefined {
    const requestId = randomUUID();
    let request: AgentInteractionRequest;
    let answer: (response: AgentInteractionResponse) => Payload;
    if (method === 'item/tool/requestUserInput' && Array.isArray(p.questions)) {
      const fields = p.questions.map(object).map((q) => ({
        key: String(q.id),
        label: String(q.question),
        required: true,
        type: Array.isArray(q.options) ? ('select' as const) : ('text' as const),
        options: Array.isArray(q.options)
          ? q.options
              .map(object)
              .map((opt) => ({ label: String(opt.label), value: String(opt.label) }))
          : undefined,
      }));
      request = { kind: 'form', requestId, title: 'Codex needs input', fields };
      answer = (response) => ({
        answers: response.cancelled
          ? {}
          : Object.fromEntries(
              fields.map(({ key }) => [key, { answers: [String(response.values?.[key] ?? '')] }]),
            ),
      });
    } else if (
      method === 'item/commandExecution/requestApproval' ||
      method === 'item/fileChange/requestApproval'
    ) {
      const command = method.includes('commandExecution');
      request = {
        kind: 'confirm',
        requestId,
        danger: true,
        title: command ? 'Allow Codex command?' : 'Allow Codex file changes?',
        message:
          [p.command, p.cwd, p.grantRoot, p.reason].filter(Boolean).join('\n') ||
          'Approve this file change?',
      };
      answer = (response) => ({
        decision: response.confirmed === true && !response.cancelled ? 'accept' : 'decline',
      });
    } else {
      reply(
        method === 'item/permissions/requestApproval'
          ? { permissions: {}, scope: 'turn' }
          : { decision: 'decline' },
      );
      return;
    }
    const timer = setTimeout(() => this.respond({ requestId, cancelled: true }), 300000);
    this.pending.set(requestId, (response) => {
      this.pending.delete(requestId);
      clearTimeout(timer);
      reply(answer(response));
    });
    return request;
  }
}
