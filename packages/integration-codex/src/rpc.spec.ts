import { expect, it, vi } from 'vitest';
import { spawn } from 'node:child_process';
import { CodexRpc, Frames } from './rpc.js';

it('frames LF across every UTF-8 boundary and rejects malformed JSON', () => {
  const bytes = Buffer.from(
    '{"text":"🧭\\u2028\\u2029"}\r\n'.replace('\\u2028', '\u2028').replace('\\u2029', '\u2029'),
  );
  const frames = new Frames();
  const result = Array.from(bytes).flatMap((b) => frames.push(Buffer.from([b])));
  expect(result).toEqual([{ text: '🧭\u2028\u2029' }]);
  expect(() => frames.push(Buffer.from('invalid\n'))).toThrow();
});
it('shares initialization and correlates replies in reverse order', async () => {
  let count = 0;
  const rpc = new CodexRpc(() => {
    count++;
    return spawn(process.execPath, [
      '-e',
      `
 const replies=[];
 const send=x=>console.log(JSON.stringify(x));
 require('readline').createInterface({input:process.stdin}).on('line',line=>{
 const {id,method,params}=JSON.parse(line);
 if(method==='initialize')send({id,result:{}});
 else if(method==='model/list'){
 replies.push({id,result:params});
 if(replies.length===2)replies.reverse().forEach(send);
 }else if(method!=='initialized')process.exit(1);
 });`,
    ]);
  });
  try {
    expect(await Promise.all([1, 2].map((page) => rpc.call('model/list', { page })))).toEqual([
      { page: 1 },
      { page: 2 },
    ]);
    expect(count).toBe(1);
  } finally {
    await Promise.all([rpc.dispose(), rpc.dispose()]);
  }
});

it('reaps a peer that ignores EOF after the grace period', async () => {
  const child = spawn(process.execPath, [
    '-e',
    `
 setInterval(()=>{},10000);
 require('readline').createInterface({input:process.stdin}).on('line',line=>{
 const {id}=JSON.parse(line);
 if(id) console.log(JSON.stringify({id,result:{}}));
 });`,
  ]);
  const rpc = new CodexRpc(() => child);
  await rpc.call('model/list');
  await Promise.all([rpc.dispose(), rpc.dispose()]);
  expect(child.signalCode).toBe('SIGKILL');
  await expect(rpc.call('thread/list')).rejects.toThrow();
}, 10000);

it('bounds failed initialization for all callers and permits a clean retry', async () => {
  let launches = 0;
  const stuck = spawn(process.execPath, [
    '-e',
    "require('child_process').spawn(process.execPath,['-e','setTimeout(()=>{},3000)'],{stdio:['ignore','inherit','inherit']});setInterval(()=>{},1000)",
  ]);
  const rpc = new CodexRpc(
    () =>
      ++launches === 1
        ? stuck
        : spawn(process.execPath, [
            '-e',
            `
    require('readline').createInterface({input:process.stdin}).on('line',line=>{
      const {id}=JSON.parse(line);
      if(id)console.log(JSON.stringify({id,result:{}}));
    });`,
          ]),
    500,
    undefined,
    100,
  );
  const kill = vi.spyOn(stuck, 'kill');
  let rescued = false;
  const watchdog = setTimeout(() => {
    rescued = true;
    stuck.kill('SIGKILL');
  }, 2000);
  try {
    const results = await Promise.allSettled([rpc.call('model/list'), rpc.call('thread/list')]);
    expect(results.map((r) => r.status)).toEqual(['rejected', 'rejected']);
    expect(rescued).toBe(false);
    expect(kill).toHaveBeenCalledTimes(1);
    expect(stuck.signalCode).toBe('SIGKILL');
    await expect(rpc.call('model/list')).resolves.toEqual({});
    expect(launches).toBe(2);
  } finally {
    clearTimeout(watchdog);
    await rpc.dispose();
  }
});
