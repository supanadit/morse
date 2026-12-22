import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// Embedded so the bundled server and the workspace build launch the same MCP peer.
export const bridge = String.raw`
const {readFileSync}=require('node:fs');
const env=process.env;
const tools=[
 {name:'bot_list',description:'List available Morse teammates',inputSchema:{type:'object',properties:{}}},
 {name:'bot_send',description:'Send a message to one Morse teammate',inputSchema:{type:'object',properties:{
 to:{type:'string'},text:{type:'string'},kind:{type:'string',enum:['message','assign','reply']}
 },required:['to','text'],additionalProperties:false}}
];
const message=(text,isError=false)=>({content:[{type:'text',text}],isError});
async function tool({name,arguments:args={}}){
 if(!tools.some(tool=>tool.name===name))return message('Unknown Morse tool',true);
 const turn=JSON.parse(readFileSync(env.MORSE_BUS_TURN_FILE,'utf8'));
 if(!Number.isFinite(turn.expiresAt)||turn.expiresAt<=Date.now())return message('No active Morse turn',true);
 const token=readFileSync(env.MORSE_BUS_TOKEN_FILE,'utf8').trim();
 if(!token||!/^http:\/\/127\.0\.0\.1:\d+$/.test(env.MORSE_BUS_URL))return message('Bus unavailable',true);
 const send=name==='bot_send';
 const response=await fetch(env.MORSE_BUS_URL+'/internal/bot-bus/'+(send?'send':'list'),{
 method:'POST',redirect:'error',signal:AbortSignal.timeout(10000),
 headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},
 body:JSON.stringify(send?{to:args.to,text:args.text,kind:args.kind}:{})
 });
 if(!response.ok)return message('Morse refused the call ('+response.status+')',true);
 const data=await response.json();
 if(data.error)return message(String(data.error),true);
 return message(JSON.stringify(data));
}
async function handle({id,method,params}){
 if(id===undefined)return;
 const respond=frame=>process.stdout.write(JSON.stringify({jsonrpc:'2.0',id,...frame})+'\n');
 if(method==='initialize')return respond({result:{protocolVersion:params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:'morse_bus',version:'1.0.0'}}});
 if(method==='ping')return respond({result:{}});
 if(method==='tools/list')return respond({result:{tools}});
 if(method==='tools/call')return respond({result:await tool(params).catch(()=>message('Morse bus unavailable',true))});
 respond({error:{code:-32601,message:'Unknown method'}});
}
let tail='';
process.stdin.setEncoding('utf8');
process.stdin.on('data',chunk=>{
 const lines=(tail+chunk).split('\n');
 tail=lines.pop();
 for(const line of lines)if(line.trim())void handle(JSON.parse(line));
});
`;

const start = '# MORSE BUS BEGIN';
const end = '# MORSE BUS END';
export function configureBus(dir: string, address: string) {
  if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(address)) throw new Error('Invalid Morse bus endpoint');
  const path = join(dir, 'config.toml');
  const content = existsSync(path) ? readFileSync(path, 'utf8') : '';
  const block = [
    start,
    '[mcp_servers.morse_bus]',
    'command = ' + JSON.stringify(process.execPath),
    'args = ["-e", ' + JSON.stringify(bridge) + ']',
    '[mcp_servers.morse_bus.env]',
    'MORSE_BUS_URL = ' + JSON.stringify(address),
    'MORSE_BUS_TOKEN_FILE = ' + JSON.stringify(join(dir, '.morse-bus-token')),
    'MORSE_BUS_TURN_FILE = ' + JSON.stringify(join(dir, '.morse-bus-turn.json')),
    end,
  ].join('\n');
  const marker = /^# MORSE BUS BEGIN$[\s\S]*?^# MORSE BUS END$/m;
  if (content.includes(start) && !marker.test(content))
    throw new Error('Incomplete Morse bus configuration');
  const next = marker.test(content)
    ? content.replace(marker, () => block)
    : content + '\n' + block + '\n';
  if (next !== content) writeFileSync(path, next, { mode: 0o600 });
}
