import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {createInterface} from 'node:readline';

const [mode] = process.argv.slice(2);
let sessionId = 'native-editor-session';
const send = body => process.stdout.write(JSON.stringify({jsonrpc: '2.0', ...body}) + '\n');
const reply = (id, result) => send({id, result});
const update = (update, id = sessionId) => send({method: 'session/update', params: {sessionId: id, update}});
const chunk = (text, id) => update({sessionUpdate: 'agent_message_chunk', content: {type: 'text', text}}, id);
const options = [
  {id: 'native-model-choice', type: 'select', category: 'model', name: 'Model', currentValue: 'gemini-current',
    options: [{group: 'gemini', name: 'Gemini', options: [
      {value: 'gemini-current', name: 'Gemini Current'}, {value: 'gemini-other', name: 'Gemini Other'},
      {value: 'gemini-disabled', name: 'Gemini Disabled', disabled: true},
    ]}]},
  {id: 'native-reasoning-choice', type: 'select', category: 'thought_level', name: 'Thinking level', currentValue: 'low',
    options: [{value: 'low', name: 'Low'}, {value: 'max', name: 'Max'}]},
];
if(mode==='web-modes')options.push({id:'execution',type:'select',category:'mode',currentValue:'default',
  options:['default','auto','accept-edits'].map(value=>({value,name:value}))});
let promptId;
let completed = 0;
let foreignCancelled = false;
let fsRejected = false;
let secondPermissionAnswered = false;
let legacyModel='gemini-current';
const legacy=mode.startsWith('legacy-model');
const permissionAnswerIds=new Set();
const permission=(index)=>({
  id:'permission-'+index,method:'session/request_permission',params:{sessionId,
    toolCall:{toolCallId:'tool-'+index,title:'Same tool name',kind:'execute'},
    options:[{optionId:'once',name:'Allow once',kind:'allow_once'},
      {optionId:'reject',name:'Reject',kind:'reject_once'},
      {optionId:'always',name:'Always allow',kind:'allow_always'}]},
});

for await (const line of createInterface({input: process.stdin})) {
  const {id, method, params, result, error} = JSON.parse(line);
  if (method === 'initialize') {
    assert.equal(params.clientInfo.name, 'codex-web');
    if(mode==='forms-and-steps'||params.clientCapabilities.elicitation)assert.deepEqual(params.clientCapabilities,{elicitation:{form:{}}});
    else assert.deepEqual(params.clientCapabilities,{});
    const sessionCapabilities = mode === 'unsupported-resume' ? {close: {}} : mode.endsWith('no-close')?{resume:{}}:{resume: {}, close: {}};
    reply(id, {protocolVersion: 1, agentCapabilities: {loadSession: true, sessionCapabilities}});
  } else if (method === 'session/new' || method === 'session/resume') {
    if(mode==='greeting') sessionId=method==='session/new'?randomUUID():params.sessionId;
    else assert.equal(method, ['resume', 'wrong-session'].includes(mode) ? 'session/resume' : 'session/new');
    assert.deepEqual(params.mcpServers, []);
    if (method === 'session/resume') assert.equal(params.sessionId, sessionId);
    if (mode === 'auth-required') {
      send({id, error: {code: -32000, message: 'private login details'}});
      continue;
    }
    if (mode === 'resume') chunk('old history');
    if(legacy)reply(id,{sessionId,models:{currentModelId:legacyModel,availableModels:[
      {modelId:'gemini-current',name:'Gemini Current'},...(mode==='legacy-model-unlisted'?[]:[{modelId:'gemini-other',name:'Gemini Other'}]),
    ]}});
    else reply(id, {configOptions: options, ...(mode === 'resume' ? {} : {sessionId: mode === 'wrong-session' ? 'wrong-session' : sessionId})});
  } else if(method==='session/set_model'){
    assert.ok(legacy&&mode!=='legacy-model-unlisted');
    assert.deepEqual(params,{sessionId,modelId:'gemini-other'});
    if(mode==='legacy-model-unsupported')send({id,error:{code:-32601,message:'Method not found'}});
    else if(mode==='legacy-model-invalid')reply(id,null);
    else{legacyModel=params.modelId;reply(id,{});}
  } else if (method === 'session/set_config_option') {
    assert.equal(params.sessionId, sessionId);
    const setting = options.find(option => option.id === params.configId);
    assert.ok(setting);
    if(setting.category==='mode')assert.ok(setting.options.some(item=>item.value===params.value));
    else if (setting.category === 'model') assert.equal(params.value, 'gemini-other');
    else {
      assert.equal(options[0].currentValue, 'gemini-other');
      assert.equal(params.value, 'max');
    }
    if (mode !== 'unacknowledged') setting.currentValue = params.value;
    reply(id, {configOptions: options});
  } else if (method === 'session/prompt') {
    assert.equal(params.sessionId, sessionId);
    if (mode === 'greeting') {
      assert.deepEqual(params.prompt, [{type:'text',text:'你好'}]);
      chunk('你好，来自 Antigravity。');
      reply(id,{stopReason:'end_turn'});
      continue;
    }
    assert.deepEqual(params.prompt, [{type: 'text', text: completed ? 'second prompt' : 'human prompt'}]);
    promptId = id;
    if(mode==='web-modes'){
      const request=permission(completed);
      if(completed===1)request.params.toolCall.kind='other';
      send(request);
      continue;
    }
    if(mode==='many-permissions'){
      for(let index=0;index<9;index++)send(permission(index));
      send(permission(0));
      continue;
    }
    if(mode.startsWith('idle-')){
      chunk('starting');
      if(mode==='idle-late-completion')setTimeout(()=>{
        update({sessionUpdate:'tool_call',toolCallId:'progress',title:'Progress',status:'in_progress'});
      },200);
      if(mode==='idle-cancel-unconfirmed')setTimeout(()=>{
        update({sessionUpdate:'usage_update',used:1,size:2});
        update({sessionUpdate:'usage_update',used:1,size:2});
      },200);
      continue;
    }
    if(mode==='forms-and-steps'){
      update({sessionUpdate:'tool_call',toolCallId:'first',title:'Edit readme',status:'in_progress'});
      update({sessionUpdate:'tool_call_update',toolCallId:'first',content:[{type:'diff',path:'README.md',oldText:'one',newText:'two'}]});
      update({sessionUpdate:'tool_call_update',toolCallId:'first',status:'completed'});
      update({sessionUpdate:'tool_call',toolCallId:'second',title:'Run checks',status:'failed'});
      const form={mode:'form',message:'Choose a style',requestedSchema:{type:'object',properties:{style:{type:'string',enum:['brief','full']}},required:['style']}};
      send({method:'elicitation/create',id:'wrong-form',params:{...form,sessionId:'foreign'}});
      send({method:'elicitation/create',id:'valid-form',params:{...form,sessionId}});
      continue;
    }
    if (mode === 'disconnect') process.exit(11);
    if (mode === 'location-rejected') {
      if (completed) chunk('The previous error was:\n');
      chunk('\n⚠ FAILED_PRECONDITION (code 400): User location ');
      chunk('is not supported for the API use.\n');
      reply(id, {stopReason: 'end_turn'});
      completed++;
    } else if(legacy){
      chunk('Model used by fixture: '+legacyModel);
      reply(id,{stopReason:'end_turn'});
    }else if (mode === 'overflow') {
      chunk('x'.repeat(650_000));
      chunk('x'.repeat(450_000));
    } else if (mode === 'normal' && !completed) {
      assert.equal(options[0].currentValue, 'gemini-other');
      assert.equal(options[1].currentValue, 'max');
      chunk('foreign', 'foreign-session');
      chunk('first');
      update({sessionUpdate: 'tool_call', toolCallId: 'tool-1', title: 'Run check'});
      send({id: 'foreign', method: 'session/request_permission', params: {sessionId: 'foreign-session', options: []}});
      send({id: 'fs', method: 'fs/read_text_file', params: {sessionId, path: '.env'}});
      const permission = toolCall => ({sessionId, toolCall, options: [{optionId: 'once', name: 'Allow once', kind: 'allow_once'}, {optionId: 'reject', name: 'Reject', kind: 'reject_once'}]});
      send({id: 'one', method: 'session/request_permission', params: permission({title: 'Run check'})});
      send({id: 2, method: 'session/request_permission', params: permission({title: 'Second check'})});
    } else if (!['cancel', 'cancel-timeout'].includes(mode)) {
      chunk(completed ? 'second' : 'resumed');
      reply(id, {stopReason: 'end_turn'});
      completed++;
    }
  } else if(mode==='web-modes'&&id==='permission-'+completed){
    assert.deepEqual(result.outcome,{outcome:'selected',optionId:completed===0?'once':'reject'});
    completed++;
    reply(promptId,{stopReason:'end_turn'});
  } else if(mode==='many-permissions'&&typeof id==='string'&&id.startsWith('permission-')){
    assert.ok(!permissionAnswerIds.has(id),'native request was answered twice');
    permissionAnswerIds.add(id);
    const index=Number(id.slice('permission-'.length));
    assert.deepEqual(result.outcome,{outcome:'selected',optionId:index===7?'reject':'once'});
    if(index===0){
      send(permission(0));
      update({sessionUpdate:'tool_call_update',toolCallId:'tool-0',status:'completed'});
      update({sessionUpdate:'tool_call_update',toolCallId:'unrelated',status:'in_progress'});
    }
    if(index===8)reply(promptId,{stopReason:'end_turn'});
  } else if(id==='wrong-form'){
    assert.deepEqual(result,{action:'cancel'});
  } else if(id==='valid-form'){
    assert.deepEqual(result,{action:'accept',content:{style:'brief'}});
    reply(promptId,{stopReason:'end_turn'});
    chunk('Background check finished');
    chunk('foreign message','foreign-session');
  } else if (id === 'foreign') {
    assert.deepEqual(result.outcome, {outcome: 'cancelled'});
    foreignCancelled = true;
  } else if (id === 'fs') {
    assert.equal(error.code, -32601);
    fsRejected = true;
  } else if (id === 'one') {
    assert.ok(foreignCancelled && fsRejected);
    assert.deepEqual(result.outcome, {outcome: 'selected', optionId: 'once'});
  } else if (id === 2 && !method) {
    assert.deepEqual(result.outcome, {outcome: 'selected', optionId: 'reject'});
    secondPermissionAnswered = true;
    reply(promptId, {stopReason: 'end_turn'});
    completed++;
  } else if (method === 'session/cancel') {
    assert.equal(params.sessionId, sessionId);
    if(mode==='idle-late-completion'){
      chunk('after cancel');
      reply(promptId,{stopReason:'end_turn'});
    }else if(!['cancel-timeout','idle-cancel-unconfirmed'].includes(mode))reply(promptId,{stopReason:'cancelled'});
  } else if (method === 'session/close') {
    assert.equal(params.sessionId, sessionId);
    assert.ok(!mode.endsWith('no-close'));
    if (mode === 'normal') assert.ok(secondPermissionAnswered);
    if(mode==='close-refused')send({id,error:{code:-32601,message:'Method not found'}});
    else reply(id,mode==='close-invalid'?null:{});
  } else {
    assert.fail(`Unexpected ACP message: ${method ?? id}`);
  }
}
