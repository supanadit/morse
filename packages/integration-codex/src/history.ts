import type { AgentHistoryEntry, AgentUserMessage } from '@morse/agent';
import { AgentProtocolError } from '@morse/system';
import { object } from './rpc.js';

export function decodeTurns(turns: unknown[]) {
  const entries: AgentHistoryEntry[] = [];
  const prompts: AgentUserMessage[] = [];
  for (const raw of turns) {
    const turn = object(raw);
    if (turn.status === 'inProgress') continue;
    if (!Array.isArray(turn.items)) throw new AgentProtocolError('Missing Codex turn items');
    const at = typeof turn.startedAt === 'number' ? turn.startedAt * 1000 : undefined;
    let thinking = '';
    let firstPrompt = true;
    for (const value of turn.items) {
      const item = object(value);
      if (item.type === 'userMessage' && Array.isArray(item.content)) {
        const text = item.content
          .map(object)
          .filter((c) => c.type === 'text')
          .map((c) => c.text)
          .join('\n');
        entries.push({ role: 'user', text, at, ...(!firstPrompt && { canBranchBefore: false }) });
        firstPrompt = false;
        prompts.push({ entryId: String(item.id), text });
      } else if (item.type === 'reasoning' && Array.isArray(item.summary)) {
        thinking += item.summary.join('\n');
      } else if (item.type === 'agentMessage') {
        entries.push({ role: 'assistant', text: String(item.text ?? ''), thinking, at });
        thinking = '';
      } else if (
        ['commandExecution', 'fileChange', 'mcpToolCall', 'webSearch'].includes(String(item.type))
      ) {
        entries.push({
          role: 'tool',
          toolCallId: String(item.id),
          name: String(item.type),
          title: String(item.command ?? item.tool ?? item.type),
          status: item.status === 'completed' ? 'ok' : 'error',
          output: String(item.aggregatedOutput ?? ''),
          at,
        });
      }
    }
  }
  return { entries, prompts };
}
