import { createInterface } from 'node:readline';

const [mode] = process.argv.slice(2);
const stdout = message => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
const reply = (id, result) => stdout({ id, result });
const sessionId = 'review-session';
let promptId;
let model='native-default',effort='low';
const configOptions=()=>[
  {id:'engine',category:'model',type:'select',currentValue:model,options:[{value:'native-default',name:'Default'},{value:'chosen-native',name:'Chosen'}]},
  {id:'thinking',category:'thought_level',type:'select',currentValue:effort,options:[{value:'low',name:'Low'},...(model==='chosen-native'?[{value:'high',name:'High'}]:[])]},
];

for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params, result } = JSON.parse(line);
  if (method === 'initialize') {
    reply(id, { protocolVersion: 1, agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {} }, mcpCapabilities: { http: true } }, authMethods: [{ id: 'oauth-business' }, { id: 'oauth-personal' }] });
  } else if (method === 'session/new') {
    if (['load', 'personal'].includes(mode)) process.exit(4);
    if (mode === 'auth-required') stdout({ id, error: { code: -32000, message: 'Authentication required' } });
    else if (params.mcpServers[0]?.headers[0].value === 'Bearer synthetic-gateway-token') reply(id, { sessionId,
      ...(mode.startsWith('config-')?{configOptions:configOptions()}:{}),
    });
    else process.exit(5);
  } else if (method==='session/set_config_option') {
    if (!mode.startsWith('config-') || params.sessionId!==sessionId) process.exit(10);
    if (params.configId==='engine'&&params.value==='chosen-native'&&mode!=='config-mismatch') model=params.value;
    if (params.configId==='thinking'&&params.value==='high'&&model==='chosen-native') effort=params.value;
    reply(id,{configOptions:configOptions()});
  } else if (method === 'session/prompt') {
    if (params.sessionId !== sessionId || !params.prompt[0].text.includes('independent review handoff')) process.exit(6);
    promptId = id;
    const update = { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'review' } };
    stdout({ method: 'session/update', params: { sessionId: 'other-session', update: { ...update, content: { type: 'text', text: 'foreign' } } } });
    stdout({ method: 'session/update', params: { sessionId, update } });
    if (mode === 'disconnect') process.exit(9);
    if (mode==='config-ack'&&(model!=='chosen-native'||effort!=='high')) process.exit(11);
    if (mode.startsWith('config-')) reply(id,{stopReason:'end_turn'});
    else if (mode === 'complete') stdout({ id: 99, method: 'session/request_permission', params: { sessionId, options: [{ optionId: 'allow', kind: 'allow_once' }, { optionId: 'deny', kind: 'reject_once' }] } });
  } else if (id === 99) {
    if (result?.outcome?.optionId !== 'deny') process.exit(7);
    reply(promptId, { stopReason: 'end_turn' });
  } else if (method === 'session/cancel' && params.sessionId === sessionId) {
    reply(promptId, { stopReason: 'cancelled' });
  } else {
    process.exit(8);
  }
}
