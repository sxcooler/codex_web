import assert from 'node:assert/strict';
import {spawn, type ChildProcessWithoutNullStreams} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {EventEmitter} from 'node:events';
import {PassThrough} from 'node:stream';
import {test} from 'node:test';
import {acpPromptSizer,openAntigravityEditor} from '../src/adapters/antigravity/interactive.ts';
import {acpConversationDriver} from '../src/adapters/antigravity/conversation-driver.ts';
import {editorForm} from '../src/shared/elicitation.ts';
import type {EditorPermission} from '../src/shared/agents.ts';
import type {ConversationBinding,TurnUpdate} from '../src/shared/conversation-turn-driver.ts';

const fixture = fileURLToPath(new URL('./fixtures/editor-foreground-acp.mjs', import.meta.url));
const emptyEvents = {text() {}, tool() {}, permission() {}};
test('ACP prompt budget matches the serialized envelope with a second content block',()=>{
  const sessionId='native-🎉"';
  const attachment={type:'image' as const,data:'YQ==',mimeType:'image/png'};
  for(const attachments of [[],[attachment]])for(const text of ['',' ', '中文🎉\\\r\n"']){
    const prompt=[...(text.trim()?[{type:'text',text}]:[]),...attachments];
    const frame=JSON.stringify({jsonrpc:'2.0',id:Number.MAX_SAFE_INTEGER,method:'session/prompt',params:{sessionId,prompt}})+'\n';
    assert.equal(acpPromptSizer(sessionId,attachments)(text),Buffer.byteLength(frame));
  }
});
test('unsupported form constraints cannot be silently dropped',()=>{
  const requestedSchema={type:'object',properties:{choice:{type:'string',enum:['yes','no']}}};
  const input={mode:'form',message:'Confirm',requestedSchema};
  assert.ok(editorForm(input));
  assert.equal(editorForm({...input,requestedSchema:{...requestedSchema,allOf:[]}}),undefined);
  assert.equal(editorForm({...input,requestedSchema:{...requestedSchema,properties:{choice:{type:'string',minLength:2,enum:['x']}}}}),undefined);
});
function harness(mode: string, options:Parameters<typeof openAntigravityEditor>[2]={}) {
  let child: ChildProcessWithoutNullStreams;
  const closed = Promise.withResolvers<number | null>();
  const launch = (cwd: string) => {
    child = spawn(process.execPath, [fixture, mode], {cwd, stdio: 'pipe', detached: process.platform !== 'win32'});
    child.once('close', code => closed.resolve(code));
    return child;
  };
  const openOwned:typeof openAntigravityEditor=(cwd,resume,overrides)=>openAntigravityEditor(cwd,resume,{launch,cancelTimeoutMs:70,...options,...overrides});
  const open=(resume?:string)=>openOwned(process.cwd(),resume);
  return {open,openOwned,closed:closed.promise};
}

test('native choices are acknowledged before prompts and permissions use exact native request and option IDs', async t => {
  const mock = harness('normal');
  const session = await mock.open();
  t.after(() => session.close());
  assert.equal(session.nativeSessionId, 'native-editor-session');
  assert.deepEqual(session.catalog, {
    models: [
      {id: 'gemini-current', label: 'Gemini Current', efforts: ['low', 'max']},
      {id: 'gemini-other', label: 'Gemini Other'},
    ],
    defaultModel: 'gemini-current', defaultEffort: 'low',
  });
  await assert.rejects(session.select('gemini-disabled'), /model/i);
  await assert.rejects(session.select('gemini-stale'), /model/i);
  assert.deepEqual(await session.select('gemini-other', 'max'), {model: 'gemini-other', effort: 'max'});
  const permissions: EditorPermission[] = [];
  const text: string[] = [];
  const tools: string[] = [];
  assert.deepEqual(await session.prompt('human prompt', {
    text: delta => text.push(delta),
    tool: summary => tools.push(summary),
    permission: request => {
      permissions.push(request);
      assert.throws(() => session.answer(request.id, 'unoffered'), /option/i);
      session.answer(request.id, request.title === 'Run check' ? 'once' : 'reject');
      assert.throws(() => session.answer(request.id, 'once'), /permission/i);
    },
  }), {status: 'completed'});
  assert.deepEqual(text, ['first']);
  assert.deepEqual(tools, ['Run check']);
  assert.deepEqual(permissions.map(request => request.title), ['Run check', 'Second check']);
  assert.notEqual(permissions[0].id, permissions[1].id);
  assert.deepEqual(await session.prompt('second prompt', {...emptyEvents, text: delta => text.push(delta)}), {status: 'completed'});
  assert.deepEqual(text, ['first', 'second']);
  await session.close();
  assert.equal(await mock.closed, 0);
});

test('current native selection must match before an explicitly selected turn can start', async t => {
  const mock = harness('unacknowledged');
  const session = await mock.open();
  t.after(() => session.close());
  await assert.rejects(session.select('gemini-other', 'max'), /confirm|acknowledg/i);
  await assert.rejects(session.prompt('human prompt', emptyEvents), /select/i);
  await session.close();
  assert.equal(await mock.closed, 0);
});

test('resume touches only the known native session when negotiated', async t => {
  const mock = harness('resume');
  const session = await mock.open('native-editor-session');
  t.after(() => session.close());
  assert.equal(session.nativeSessionId, 'native-editor-session');
  assert.deepEqual(await session.select(), {model: 'gemini-current', effort: 'low'});
  const output: string[] = [];
  assert.deepEqual(await session.prompt('human prompt', {...emptyEvents, text: delta => output.push(delta)}), {status: 'completed'});
  assert.deepEqual(output, ['resumed']);
  await session.close();
  assert.equal(await mock.closed, 0);
  const unsupported = harness('unsupported-resume');
  await assert.rejects(unsupported.open('native-editor-session'), /resum/i);
  const mismatched = harness('wrong-session');
  await assert.rejects(mismatched.open('native-editor-session'), /session/i);
});

test('cancellation, bounded output and an unconfirmed native outcome stay distinct', async t => {
  for (const [mode, status] of [['cancel', 'cancelled'], ['overflow', 'failed'], ['cancel-timeout', 'unknown'], ['disconnect', 'unknown']] as const) {
    const mock = harness(mode);
    const session = await mock.open();
    t.after(() => session.close());
    await session.select();
    let outputBytes = 0;
    const result = session.prompt('human prompt', {...emptyEvents, text: delta => {outputBytes += Buffer.byteLength(delta);}});
    if (mode.startsWith('cancel')) session.cancel();
    assert.equal((await result).status, status, mode);
    assert.ok(outputBytes <= 1024 * 1024, mode);
    await session.close();
    await mock.closed;
  }
});

test('missing cached native login is actionable and never falls back to another identity', async () => {
  const mock = harness('auth-required');
  await assert.rejects(mock.open(), error => error instanceof Error && /sign in.*agy/i.test(error.message) && !error.message.includes('private login details'));
});

test('built-in Antigravity distinguishes a provider rejection from a reply quoting it', async t => {
  for (const configuredAgent of [undefined, 'Paper Kite']) {
    const session = await harness('location-rejected', {configuredAgent}).open();
    t.after(() => session.close());
    await session.select();
    const chunks: string[] = [];
    const first = await session.prompt('human prompt', {...emptyEvents, text: text => chunks.push(text)});
    assert.equal(first.status, configuredAgent ? 'completed' : 'failed');
    assert.match(chunks.join(''), /User location is not supported for the API use\./);
    assert.equal((await session.prompt('second prompt', emptyEvents)).status, 'completed');
  }
});

test('strict ACP writer handoff requires a native close reply even for the built-in Agent', async () => {
  for(const mode of ['no-close','close-refused','close-invalid']){
    const mock=harness(mode,{strictClose:true});
    const session=await mock.open();
    await assert.rejects(session.close(),/Antigravity did not confirm session close/);
    assert.equal(await mock.closed,0);
    const ordinary=harness(mode);
    await (await ordinary.open()).close();
    assert.equal(await ordinary.closed,0);
  }
  const named=harness('no-close',{configuredAgent:'Paper Kite'});
  await assert.rejects((await named.open()).close(true),/Paper Kite did not confirm session close/);
});

test('strict close can be verified later when the same acknowledged ACP child exits',async t=>{
  const child=Object.assign(new EventEmitter(),{stdin:new PassThrough(),stdout:new PassThrough(),stderr:new PassThrough()});
  const keepAlive=setInterval(()=>{},1000);
  t.after(()=>clearInterval(keepAlive));
  const requests:string[]=[];
  child.stdin.on('data',bytes=>{
    const {id,method}=JSON.parse(String(bytes));
    requests.push(method);
    const result=method==='initialize'?{protocolVersion:1,agentCapabilities:{sessionCapabilities:{close:{}}}}:
      method==='session/new'?{sessionId:'same-child'}:{};
    child.stdout.write(JSON.stringify({jsonrpc:'2.0',id,result})+'\n');
  });
  const session=await openAntigravityEditor(process.cwd(),undefined,{strictClose:true,
    launch:()=>child as unknown as ChildProcessWithoutNullStreams});
  await assert.rejects(session.close(true),/process cleanup could not be confirmed/);
  assert.equal(await session.closeForRecovery?.(),false);
  child.emit('close',0,null);
  assert.equal(await session.closeForRecovery?.(),true);
  await session.close(true);
  assert.deepEqual(requests,['initialize','session/new','session/close']);
});

test('legacy advertised model IDs select through session/set_model and still require a completed prompt', async t=>{
  const mock=harness('legacy-models',{configuredAgent:'Paper Kite'});
  const session=await mock.open();
  t.after(()=>session.close());
  assert.deepEqual(session.catalog.models,[{id:'gemini-current',label:'Gemini Current'},{id:'gemini-other',label:'Gemini Other'}]);
  await assert.rejects(session.select('unlisted'),/Paper Kite.*model/);
  assert.deepEqual(await session.select('gemini-other'),{model:'gemini-other',effort:undefined});
  const output:string[]=[];
  assert.deepEqual(await session.prompt('human prompt',{...emptyEvents,text:text=>output.push(text)}),{status:'completed'});
  assert.deepEqual(output,['Model used by fixture: gemini-other']);
  await assert.rejects(session.select('gemini-other','max'),/Paper Kite.*thinking level/);
});

test('an ACP peer rejecting its legacy model method leaves prompt dispatch blocked', async t=>{
  for(const mode of ['legacy-model-unsupported','legacy-model-invalid','legacy-model-unlisted']){
    const mock=harness(mode,{configuredAgent:'Paper Kite'});
    const session=await mock.open();
    t.after(()=>session.close());
    await assert.rejects(session.select('gemini-other'),/Paper Kite.*model/);
    await assert.rejects(session.prompt('human prompt',emptyEvents),/select/i);
    assert.deepEqual(await session.select(),{model:mode==='legacy-model-invalid'?undefined:'gemini-current',effort:undefined});
  }
});

test('foreground limits use the configured Agent name', async t=>{
  const mock=harness('overflow',{configuredAgent:'Paper Kite'});
  const session=await mock.open();
  t.after(()=>session.close());
  await session.select();
  assert.deepEqual(await session.prompt('human prompt',emptyEvents),
    {status:'failed',error:'Paper Kite exceeded the editor output limit.'});
});

test('a refused handoff keeps the built-in ACP writer usable and prevents reuse after a binding change',async t=>{
  const mock=harness('legacy-models-no-close');
  let scope='verified-command';
  const driver=acpConversationDriver({agentId:'antigravity',scope:()=>scope,open:mock.openOwned});
  t.after(()=>driver.close?.());
  const target={cwd:process.cwd(),agentId:'antigravity',scope};
  const binding:ConversationBinding={id:'writer',agentId:'antigravity',scope,delivered:[]};
  const selection={model:'gemini-other',permissionMode:'prompt'};
  const input={binding,target,selection};
  Object.assign(binding,await driver.open(input));
  const configured:TurnUpdate[]=[];
  const events={dispatch(update?:TurnUpdate){if(update)configured.push(update);},receive(){},update(){}};
  const run=()=>driver.run({...input,prompt:'human prompt',clientRequestId:'fixture-send',events});
  assert.deepEqual(await run(),{status:'completed',reply:'Model used by fixture: gemini-other',received:true});
  assert.equal(await driver.release(input),false);
  scope='new-command';
  await assert.rejects(run(),{code:'CONVERSATION_BINDING_CHANGED'});
  await assert.rejects(driver.release(input),{code:'CONVERSATION_BINDING_CHANGED'});
  assert.equal(configured.length,1);
  scope=target.scope;
  assert.deepEqual(await run(),{status:'completed',reply:'Model used by fixture: gemini-other',received:true});
  assert.equal(configured.length,2);
  assert.ok(configured.every(update=>update.configured?.model==='gemini-other'&&update.actual===undefined));
  assert.equal((await driver.close?.())?.size,0);
  assert.equal(await mock.closed,0);
});

test('two native tools retain ordered results and the active form accepts a validated answer once',async t=>{
  const session=await harness('forms-and-steps').open();
  t.after(()=>session.close());
  await session.select();
  t.mock.timers.enable({apis:['setTimeout']});
  const late=Promise.withResolvers<string>();
  session.onSessionEvent=event=>late.resolve(event.text);
  let answered=0;
  let steps:import('../src/shared/agents.ts').EditorToolStep[]=[];
  const result=await session.prompt('human prompt',{...emptyEvents,tool:(_,update)=>{if(update)steps=update;},pending:forms=>{
    if(!forms.length)return;
    assert.equal(forms.length,1);
    t.mock.timers.tick(16*60_000);
    const id=forms[0].id;
    assert.throws(()=>session.respond!(id,{action:'accept',content:{style:'invalid'}}));
    session.respond!(id,{action:'accept',content:{style:'brief'}});
    answered++;
    assert.throws(()=>session.respond!(id,{action:'decline'}));
  }}).finally(()=>t.mock.timers.reset());
  assert.equal(result.status,'completed');assert.equal(answered,1);
  assert.equal(await late.promise,'Background check finished');
  assert.deepEqual(steps.map(s=>[s.title,s.status]),[['Edit readme','completed'],['Run checks','failed']]);
  assert.match(steps[0].detail??'',/README.md[\s\S]*one[\s\S]*two/);
});

test('Web grants apply to one prompt and preserve unknown decisions across mode changes',async t=>{
  const session=await harness('web-modes').open();
  t.after(()=>session.close());
  for(const [index,mode] of ['full-access','full-access','ask','auto','accept-edits'].entries()){
    await session.select(undefined,undefined,mode);
    assert.equal(session.catalog.sessionDetails?.mode?.selected,['default','default','default','auto','accept-edits'][index]);
    let asked=0;
    let history:import('../src/shared/agents.ts').EditorPermissionActivity[]=[];
    const result=await session.prompt(index?'second prompt':'human prompt',{...emptyEvents,
      permission:request=>{asked++;session.answer(request.id,'reject');},
      permissionHistory:items=>{history=items;}});
    assert.equal(result.status,'completed');
    assert.equal(asked,index?1:0);
    assert.equal(history[0].automatic,index?undefined:true);
    assert.equal(history[0].decision,index?'reject_once':'allow_once');
  }
});

test('ACP awaits all nine approvals across the execution idle budget and deduplicates native replays',async t=>{
  const mock=harness('many-permissions');
  const session=await mock.open();
  t.after(()=>session.close());
  await session.select();
  t.mock.timers.enable({apis:['setTimeout']});
  const requests:EditorPermission[]=[];
  const histories:import('../src/shared/agents.ts').EditorPermissionActivity[][]=[];
  let next=Promise.withResolvers<void>();
  const prompt=session.prompt('human prompt',{...emptyEvents,permission:request=>{
    requests.push(request);
    next.resolve();
  },permissionHistory:history=>histories.push(history)});
  try{
    for(let index=0;index<9;index++){
      await next.promise;
      next=Promise.withResolvers();
      t.mock.timers.tick(16*60_000);
      const request=requests[index];
      assert.equal(request.native?.rpcId,'permission-'+index);
      assert.equal(request.native?.sessionId,session.nativeSessionId);
      assert.equal(request.native?.toolCallId,'tool-'+index);
      session.answer(request.id,index===7?'reject':'once');
      assert.throws(()=>session.answer(request.id,'once'),/pending/i);
    }
    assert.equal((await prompt).status,'completed');
    assert.equal(requests.length,9);
    assert.equal(new Set(requests.map(request=>request.id)).size,9);
    const history=histories.at(-1)!;
    assert.equal(history.length,9);
    assert.equal(history[0].response,'written');
    assert.equal(history[0].toolState,'completed');
    assert.equal(history[6].toolState,undefined);
    assert.equal(history[7].decision,'reject_once');
    assert.equal(history[7].toolState,undefined);
  }finally{t.mock.timers.reset();}
});

test('ACP refreshes execution idle on new tool activity and retains the original prompt outcome after idle cancellation',async t=>{
  const mock=harness('idle-late-completion');
  const session=await mock.open();
  t.after(()=>session.close());
  await session.select();
  t.mock.timers.enable({apis:['setTimeout']});
  const first=Promise.withResolvers<void>();
  const tool=Promise.withResolvers<void>();
  const text:string[]=[];
  const prompt=session.prompt('human prompt',{...emptyEvents,text:delta=>{text.push(delta);if(delta==='starting')first.resolve();},tool:()=>tool.resolve()});
  try{
    await first.promise;
    t.mock.timers.tick(14*60_000);
    await tool.promise;
    t.mock.timers.tick(14*60_000);
    assert.deepEqual(text,['starting']);
    t.mock.timers.tick(61_000);
    assert.equal((await prompt).status,'completed');
    assert.deepEqual(text,['starting','after cancel']);
  }finally{t.mock.timers.reset();}
});

test('ACP heartbeats do not reset idle and cancellation without the prompt result stays unknown',async t=>{
  const mock=harness('idle-cancel-unconfirmed');
  const session=await mock.open();
  t.after(()=>session.close());
  await session.select();
  t.mock.timers.enable({apis:['setTimeout']});
  const started=Promise.withResolvers<void>();
  const heartbeat=Promise.withResolvers<void>();
  session.onSessionEvent=event=>{if(event.kind==='context')heartbeat.resolve();};
  const prompt=session.prompt('human prompt',{...emptyEvents,text:()=>started.resolve()});
  try{
    await started.promise;
    t.mock.timers.tick(14*60_000);
    await heartbeat.promise;
    t.mock.timers.tick(60_000);
    t.mock.timers.tick(100);
    assert.deepEqual(await prompt,{status:'unknown',error:'Antigravity did not confirm cancellation.'});
  }finally{t.mock.timers.reset();}
});
