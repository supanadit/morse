import { spawn } from 'node:child_process';
import { expect, it, vi } from 'vitest';
import { CodexEngine } from './engine.js';
import type { AgentEvent } from '@morse/agent';

const workspace = { cwd: process.cwd(), name: 'test' };
const fixture = `
const send=x=>console.log(JSON.stringify(x));
let threads=0,turns=0;
require('readline').createInterface({input:process.stdin}).on('line',line=>{
const {id,method,params:p}=JSON.parse(line);
const ok=result=>send({id,result});
const event=(method,params)=>send({method,params:{threadId:p.threadId,...params}});
if(id==='approval'&&!method){
 if(JSON.parse(line).result.decision==='accept')send({method:'turn/completed',params:{threadId:'1',turn:{id:'1',status:'completed'}}});
 return;
}
switch(method){
case 'thread/read':ok({thread:{turns:[1,2,3].map(n=>({id:'t'+n,items:[{type:'userMessage',id:'p'+n,content:[{type:'text',text:'P'+n}]}]}))}});break;
case 'thread/fork':ok({thread:{id:'fork',turns:(p.lastTurnId==='t1'?[1]:[1,2,3]).map(n=>({id:'t'+n}))}});break;
case 'initialize':ok({userAgent:'morse/0.178.0 (test)'});break;
case 'initialized':break;
case 'model/list':ok({data:[{model:'test',displayName:'Test',isDefault:true,supportedReasoningEfforts:[{reasoningEffort:'low'}]}]});break;
case 'thread/list':ok({data:threads===-1?[]:[{id:'abc',cwd:'/tmp',updatedAt:5,preview:'a'}],nextCursor:null});break;
case 'thread/delete':if(p.threadId==='abc')threads=-1;ok({});break;
case 'thread/resume':ok({thread:{id:p.threadId}});break;
case 'thread/compact/start':ok({});break;
case 'thread/turns/list':ok({data:[{items:[{type:'agentMessage',text:'b'}]},{items:[{type:'userMessage',id:'1',content:[{type:'text',text:'a'}]}]}]});break;
case 'thread/start':ok({thread:{id:String(++threads),turns:[]},model:'test'});break;
case 'turn/start':{
 const turn={id:String(++turns)};
 ok({turn});event('turn/started',{turn});event('item/agentMessage/delta',{turnId:turn.id,delta:'hi'});
 if(p.input[0].text==='approval')send({id:'approval',method:'item/commandExecution/requestApproval',params:{command:'pwd',threadId:p.threadId,turnId:turn.id}});
 if(p.input[0].text==='crash')setTimeout(()=>process.exit(1),10);
 if(p.input[0].text==='finish')event('turn/completed',{turn:{...turn,status:'completed'}});
 break;
}
case 'turn/interrupt':ok({});event('turn/completed',{turn:{id:p.turnId,status:'interrupted'}});break;
case 'thread/unsubscribe':ok({});break;
default:process.exit(1);
}
});`;
it('probes without creating threads, streams and interrupts independently', async () => {
  const engine = new CodexEngine({ launch: () => spawn(process.execPath, ['-e', fixture]) });
  const events: AgentEvent[] = [];
  try {
    const draft = await engine.factory.probeDefaults({ workspace });
    expect((await draft.state()).availableModels[0]?.id).toBe('test');
    await draft.dispose();
    const a = await engine.factory.create({ workspace });
    const b = await engine.factory.create({ workspace });
    expect((await a.state()).sessionId).toBe('1');
    expect(await a.history()).toEqual({ entries: [], hasOlder: false });
    a.subscribe((event) => events.push(event));
    await a.prompt('wait', 'new');
    await b.prompt('wait', 'new');
    await Promise.all([a.abort(), a.abort()]);
    await expect
      .poll(() => events.filter((e) => e.type === 'agent/run-end'))
      .toMatchObject([{ reason: 'aborted' }]);
    expect(events.filter((e) => e.type === 'agent/delta')).toHaveLength(1);
    await a.prompt('finish', 'new');
    await expect.poll(async () => (await a.state()).streaming).toBe(false);
    await a.dispose();
    expect((await b.state()).streaming).toBe(true);
    await b.dispose();
  } finally {
    await engine.dispose();
  }
});

it('scans and removes by native id and restores history in chronological order', async () => {
  const engine = new CodexEngine({ launch: () => spawn(process.execPath, ['-e', fixture]) });
  try {
    expect(await engine.scan()).toMatchObject([{ sessionId: 'abc', updatedAt: 5000 }]);
    const a = await engine.factory.create({ workspace, sessionId: 'abc' });
    expect((await a.history()).entries.map((e) => e.role)).toEqual(['user', 'assistant']);
    await engine.catalog.remove('abc');
    expect(await engine.scan()).toEqual([]);
  } finally {
    await engine.dispose();
  }
});

it('validates model and reasoning choices, rejects stale interactions', async () => {
  const engine = new CodexEngine({ launch: () => spawn(process.execPath, ['-e', fixture]) });
  try {
    const a = await engine.factory.create({ workspace });
    await a.setModel({ provider: 'codex', id: 'test', name: 'Test' });
    await a.setThinkingLevel('low');
    await expect(a.setThinkingLevel('max')).rejects.toThrow();
    await expect(a.respondToInteraction({ requestId: 'stale', confirmed: true })).rejects.toThrow();
    await a.compact();
  } finally {
    await engine.dispose();
  }
});

it('resolves an approval once in its own thread and branches at an exact entry', async () => {
  const engine = new CodexEngine({ launch: () => spawn(process.execPath, ['-e', fixture]) });
  try {
    const a = await engine.factory.create({ workspace });
    const b = await engine.factory.create({ workspace });
    let requestId = '';
    a.subscribe((e) => {
      if (e.type === 'agent/interaction') requestId = e.request.requestId;
    });
    await a.prompt('approval', 'new');
    await expect.poll(() => requestId, { timeout: 500 }).not.toBe('');
    const response = { requestId, confirmed: true };
    await expect(b.respondToInteraction(response)).rejects.toThrow();
    await a.respondToInteraction(response);
    await expect(a.respondToInteraction(response)).rejects.toThrow();
    await expect.poll(async () => (await a.state()).streaming).toBe(false);
    await expect(a.fork('bad')).rejects.toThrow();
    expect(await a.rewrite('p2')).toEqual({ text: 'P2', cancelled: false });
    expect((await a.state()).sessionId).toBe('fork');
  } finally {
    await engine.dispose();
  }
});

it('does not replay a crashed turn and resumes on explicit retry', async () => {
  let launches = 0;
  const engine = new CodexEngine({
    launch: () => {
      launches++;
      return spawn(process.execPath, ['-e', fixture]);
    },
  });
  try {
    const a = await engine.factory.create({ workspace });
    const events: AgentEvent[] = [];
    a.subscribe((event) => events.push(event));
    await a.prompt('crash', 'new');
    await expect
      .poll(() => events.filter((e) => e.type === 'agent/run-end'), { timeout: 1000 })
      .toHaveLength(1);
    expect(launches).toBe(1);
    await a.prompt('finish', 'new');
    await expect.poll(() => events.filter((e) => e.type === 'agent/run-end')).toHaveLength(2);
    expect(launches).toBe(2);
  } finally {
    await engine.dispose();
  }
});

it('records lifecycle metrics without prompt content', async () => {
  const records: unknown[] = [];
  const log = (message: string, detail?: unknown) => records.push({ message, detail });
  const engine = new CodexEngine({
    launch: () => spawn(process.execPath, ['-e', fixture]),
    logger: { debug: log, info: log, warn: log, error: log },
  });
  try {
    const agent = await engine.factory.create({ workspace });
    await agent.prompt('private-content', 'new');
    await agent.abort();
    await agent.dispose();
  } finally {
    await engine.dispose();
  }
  expect(records).toContainEqual(
    expect.objectContaining({
      message: 'thread/start',
      detail: expect.objectContaining({ engine: 'codex', sessionId: '1' }),
    }),
  );
  expect(JSON.stringify(records)).not.toContain('private-content');
});

it('invalidates a lost unsent draft without resuming a nonexistent thread', async () => {
  let launches = 0;
  const child = spawn(process.execPath, ['-e', fixture]);
  const engine = new CodexEngine({
    launch: () => (++launches === 1 ? child : spawn(process.execPath, ['-e', fixture])),
  });
  try {
    const a = await engine.factory.create({ workspace });
    const events: AgentEvent[] = [];
    a.subscribe((e) => events.push(e));
    child.kill();
    await expect.poll(() => events.some((e) => e.type === 'agent/notice')).toBe(true);
    await expect(a.prompt('finish', 'new')).rejects.toThrow(/new session/i);
    expect(launches).toBe(1);
    expect(events.some((e) => e.type === 'agent/run-start')).toBe(false);
  } finally {
    await engine.dispose();
  }
});

it('delivers one pending Stop when compaction receives its turn id', async () => {
  const engine = new CodexEngine({ launch: () => spawn(process.execPath, ['-e', fixture]) });
  try {
    const a = await engine.factory.create({ workspace });
    const events: AgentEvent[] = [];
    a.subscribe((e) => events.push(e));
    await a.compact();
    await Promise.all([a.abort(), a.abort()]);
    const calls = vi.spyOn(engine.rpc, 'call');
    const receive = engine.rpc.listeners.get('1')!;
    receive('turn/started', { turn: { id: 'compact' } });
    await expect
      .poll(() => events.filter((e) => e.type === 'agent/run-end'), { timeout: 500 })
      .toHaveLength(1);
    expect(calls.mock.calls.filter(([method]) => method === 'turn/interrupt')).toEqual([
      ['turn/interrupt', { threadId: '1', turnId: 'compact' }],
    ]);
    receive('turn/completed', { turn: { id: 'compact', status: 'interrupted' } });
    expect(events.filter((e) => e.type === 'agent/run-end')).toHaveLength(1);
    expect((await a.state()).streaming).toBe(false);
  } finally {
    await engine.dispose();
  }
});

function deferredStart() {
  let resolve!: (value: Record<string, unknown>) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<Record<string, unknown>>((ok, fail) => {
    resolve = ok;
    reject = fail;
  });
  return { promise, resolve, reject };
}

it.each(['resolve', 'reject'])(
  'ignores late start %s after a follow-up begins',
  async (outcome) => {
    const engine = new CodexEngine({ launch: () => spawn(process.execPath, ['-e', fixture]) });
    try {
      const a = await engine.factory.create({ workspace });
      const events: AgentEvent[] = [];
      a.subscribe((e) => events.push(e));
      const first = deferredStart();
      const second = deferredStart();
      const call = vi
        .spyOn(engine.rpc, 'call')
        .mockReturnValueOnce(first.promise)
        .mockReturnValueOnce(second.promise)
        .mockResolvedValue({});
      const receive = engine.rpc.listeners.get('1')!;
      const event = (type: string, id: string, status = 'completed') =>
        receive('turn/' + type, { turn: { id, status } });
      const pending = a.prompt('A', 'new');
      event('started', 'A');
      expect(await a.prompt('B', 'followUp')).toBe('queued');
      event('completed', 'A');
      if (outcome === 'resolve') first.resolve({ turn: { id: 'A' } });
      else first.reject(new Error('late'));
      await expect(pending).resolves.toBe('started');
      event('started', 'B');
      second.resolve({ turn: { id: 'B' } });
      await a.abort();
      expect(call).toHaveBeenCalledWith('turn/interrupt', { threadId: '1', turnId: 'B' });
      event('completed', 'B', 'interrupted');
      expect(events.filter((e) => e.type === 'agent/run-end').map((e) => e.reason)).toEqual([
        'settled',
        'aborted',
      ]);
      expect((await a.state()).streaming).toBe(false);
    } finally {
      await engine.dispose();
    }
  },
);

it('keeps steering entries in order but only branches before the first user of a turn', async () => {
  const engine = new CodexEngine({ launch: () => spawn(process.execPath, ['-e', fixture]) });
  try {
    const a = await engine.factory.create({ workspace });
    await a.prompt('wait', 'new');
    const turn = {
      id: 't1',
      items: ['one', 'two'].map((text) => ({
        id: text,
        type: 'userMessage',
        content: [{ type: 'text', text }],
      })),
    };
    const call = vi.spyOn(engine.rpc, 'call').mockImplementation(async (method) => {
      if (method === 'thread/read') return { thread: { turns: [turn] } };
      if (method === 'thread/turns/list') return { data: [turn] };
      if (method === 'thread/start') return { thread: { id: 'empty', turns: [] } };
      return {};
    });
    expect(await a.prompt('two', 'steer')).toBe('joined');
    engine.rpc.listeners.get('1')!('turn/completed', { turn: { id: '1', status: 'completed' } });
    expect((await a.userMessages()).map((m) => m.entryId)).toEqual(['one', 'two']);
    expect((await a.history()).entries).toMatchObject([
      { text: 'one' },
      { text: 'two', canBranchBefore: false },
    ]);
    await expect(a.fork('two')).rejects.toThrow();
    await expect(a.rewrite('two')).rejects.toThrow();
    expect(
      call.mock.calls.every(([method]) => !['thread/start', 'thread/fork'].includes(method)),
    ).toBe(true);
    expect(await a.fork('one')).toMatchObject({ text: 'one', cancelled: false });
  } finally {
    await engine.dispose();
  }
});
