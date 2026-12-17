import { createInterface } from 'node:readline';
import {appendFileSync,existsSync,readFileSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';

const threads = new Map();
const projects = new Map(),projectKeys=new Map();let projectCreates=0,projectLists=0,lastMetadata,lastSettings,initializeParams;
const archivedThreads = new Set();
const approvals = new Map();
const recovery = process.argv[2] === 'recovery-browser';
const mode = recovery ? 'steering' : process.argv[2] ?? 'normal';
const projectRestartFixture=mode==='project-restart';
const projectFile=join(process.cwd(),'project-restart-fixture.json');
if(projectRestartFixture&&existsSync(projectFile)){
  for(const [key,project] of JSON.parse(readFileSync(projectFile,'utf8'))){
    projectKeys.set(key,project);projects.set(project.id,project);
  }
}
let initialized = false;
let nextThread = 1;
let nextTurn = 1;
let turnStarts = 0;
let interrupts = 0;
let resumes = 0;
let lastTurn;
let lastThread, lastResume;
let modelLists = 0;
let itemLists = 0;
let threadReads = 0;
let turnLists = 0;
let fullTurnLists = 0;
let headerTurnLists = 0;
let unsubscribes = 0;
let forks = 0, lastFork;
const workspaceFixture=mode.startsWith('workspace-move');
const workspaceFile=join(process.cwd(),'workspace-move-fixture.json');
let workspaceMoves=0,workspaceMoveMode,heldWorkspaceMove,workspaceAccount='workspace-fixture-user';
if(workspaceFixture&&existsSync(workspaceFile)){
  const saved=JSON.parse(readFileSync(workspaceFile,'utf8'));
  for(const value of saved.threads)threads.set(value.id,value);
  for(const value of saved.projects)projects.set(value.id,value);
  ({workspaceMoves,nextThread,nextTurn,lastSettings}=saved);
}

const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
const emptyRolloutError = 'failed to read thread: thread-store internal error: failed to read session metadata /private/rollout.jsonl: rollout at /private/rollout.jsonl is empty';
const thread = (id, cwd = process.cwd(), turns = []) => ({
  id, sessionId: id, forkedFromId: null, parentThreadId: null, preview: '', ephemeral: false,
  section: null, sectionEnteredAt: null, projectId: null, historyMode: 'unlimited', modelProvider: 'openai',
  model: 'fixture', reasoningEffort: null, createdAt: 1, updatedAt: 1, recencyAt: 1,
  status: { type: 'idle' }, path: null, cwd, cliVersion: 'fixture', source: 'appServer',
  threadSource: null, agentNickname: null, agentRole: null, gitInfo: null, name: null, turns,
});
const turn = (id, status = 'inProgress', items = []) => ({
  id, items, itemsView: 'full', status, error: null, startedAt: 1,
  completedAt: status === 'inProgress' ? null : 2, durationMs: status === 'inProgress' ? null : 1,
});
const settings = (value, params = {}) => ({ thread: value, model: mode === 'resume-text-model' ? 'actual-text' : 'fixture', modelProvider: 'openai', serviceTier: null,
  cwd: value.cwd, instructionSources: [], disabledPluginIds: [], approvalPolicy: params.approvalPolicy ?? 'on-request', approvalsReviewer: params.approvalsReviewer ?? 'user',
  sandbox: mode === 'tightened-resume' && params.threadId && !params.sandbox ? {type:'readOnly',networkAccess:false} : mode === 'permission-mismatch' ? { type: 'dangerFullAccess' } : params.sandbox === 'workspace-write' ? { type: 'workspaceWrite', writableRoots: mode === 'implicit-cwd' ? params.config.sandbox_workspace_write.writable_roots.filter(root => root !== value.cwd) : params.config.sandbox_workspace_write.writable_roots, networkAccess: params.config.sandbox_workspace_write.network_access, excludeTmpdirEnvVar: params.config.sandbox_workspace_write.exclude_tmpdir_env_var, excludeSlashTmp: params.config.sandbox_workspace_write.exclude_slash_tmp } : params.sandbox === 'read-only' ? { type: 'readOnly', networkAccess: false } : { type: 'dangerFullAccess' }, reasoningEffort: null });

function finish(threadId, activeTurn, status = 'completed') {
  const complete = turn(activeTurn.id, status, activeTurn.items);
  complete.error = activeTurn.error;
  const value = threads.get(threadId);
  value.turns = [...value.turns.filter(({ id }) => id !== complete.id), complete];
  value.status = { type: 'idle' };
  send({ method: 'turn/completed', params: { threadId, turn: complete } });
}

function startTurn(id, params) {
  turnStarts++;
  lastTurn = params;
  const text = params.input?.[0]?.text ?? '';
  const turnId = `turn-${nextTurn++}`;
  const activeTurn = turn(turnId);
  const value = threads.get(params.threadId);
  value.status = { type: 'active', activeFlags: [] };
  value.turns.push(activeTurn);
  if (mode === 'steering' || mode === 'unsupported-empty'||workspaceFixture) activeTurn.items.push({ type: 'userMessage', id: `user-${turnId}`, clientId: params.clientUserMessageId ?? null, content: params.input });

  if (text === 'exit-unknown') return process.exit(9);
  send({ method: 'turn/started', params: { threadId: params.threadId, turn: activeTurn } });
  if(text==='quota-error'){
    send({ id, result: { turn: activeTurn } });
    activeTurn.error={message:'Usage limit exceeded',codexErrorInfo:'usageLimitExceeded'};
    finish(params.threadId,activeTurn,'failed');
    value.status={type:'systemError'};
    send({method:'thread/status/changed',params:{threadId:params.threadId,status:value.status}});
    return;
  }
  if (text === 'stale-crash') {
    const item = { type: 'agentMessage', id: `item-${turnId}`, text: '', phase: null, memoryCitation: null, delivery: null, questions: null };
    send({ method: 'item/started', params: { threadId: params.threadId, turnId, item, startedAtMs: Date.now() } });
    send({ method: 'item/agentMessage/delta', params: { threadId: params.threadId, turnId, itemId: item.id, delta: 'partial' } });
    return setImmediate(() => process.exit(9));
  }
  const immediate=text==='early-complete'||workspaceFixture&&text.endsWith('early-complete');
  if (immediate) finish(params.threadId, activeTurn);
  send({ id, result: { turn: activeTurn } });
  if (mode === 'greeting' && text === '你好') {
    value.preview=text;
    const item = {type:'agentMessage',id:`reply-${turnId}`,text:'你好，来自 Codex。',phase:null,memoryCitation:null,delivery:null,questions:null};
    activeTurn.items = [{type:'userMessage',id:`user-${turnId}`,clientId:params.clientUserMessageId??null,content:params.input},item];
    send({method:'item/completed',params:{threadId:params.threadId,turnId,item,completedAtMs:Date.now()}});
    finish(params.threadId,activeTurn);
    return;
  }
  if (text === 'hold' || immediate) return;

  if (text === 'retry-error') {
    send({ method: 'error', params: { threadId: params.threadId, turnId, willRetry: true,
      error: { message: 'temporary fixture failure', codexErrorInfo: null, additionalDetails: null } } });
    return;
  }

  if (text === 'approval') {
    const requestId = `approval-${turnId}`;
    approvals.set(requestId, { threadId: params.threadId, activeTurn });
    send({ id: requestId, method: 'item/commandExecution/requestApproval', params: {
      kind: 'command', threadId: params.threadId, turnId, itemId: `item-${turnId}`,
      startedAtMs: Date.now(), approvalId: null, environmentId: null, command: 'echo fixture', cwd: value.cwd,
    } });
    return;
  }
  if (text === 'workspace-approval') {
    const requestId = `workspace-approval-${turnId}`;
    approvals.set(requestId, { threadId: params.threadId, activeTurn });
    send({ id: requestId, method: 'item/fileChange/requestApproval', params: {
      threadId: params.threadId, turnId, itemId: `item-${turnId}`, grantRoot: value.cwd,
    } });
    return;
  }
  if (text === 'permissions') {
    const requestId = `permissions-${turnId}`;
    approvals.set(requestId, { threadId: params.threadId, activeTurn });
    send({ id: requestId, method: 'item/permissions/requestApproval', params: {
      threadId: params.threadId, turnId, itemId: `item-${turnId}`, environmentId: null,
      startedAtMs: Date.now(), cwd: value.cwd, reason: 'network',
      permissions: { network: { enabled: true }, fileSystem: null },
    } });
    return;
  }
  if (text === 'input') {
    const requestId = `input-${turnId}`;
    approvals.set(requestId, { threadId: params.threadId, activeTurn });
    send({ id: requestId, method: 'item/tool/requestUserInput', params: {
      threadId: params.threadId, turnId, itemId: `item-${turnId}`, isBlocking: true, autoResolutionMs: null,
      questions: [{ id: 'choice', header: 'Choice', question: 'Pick one', isOther: false, isSecret: false,
        options: [{ label: 'A', description: 'first' }, { label: 'B', description: 'second' }] }],
    } });
    return;
  }
  if (text === 'mcp') {
    const requestId = `mcp-${turnId}`;
    approvals.set(requestId, { threadId: params.threadId, activeTurn });
    send({ id: requestId, method: 'mcpServer/elicitation/request', params: {
      threadId: params.threadId, turnId: null, serverName: 'fixture', mode: 'form', _meta: null,
      message: 'Name', requestedSchema: { type: 'object', properties: { name: { type: 'string', minLength: 1 } }, required: ['name'] },
    } });
    return;
  }
  if (text === 'unsupported') {
    const requestId = `unsupported-${turnId}`;
    approvals.set(requestId, { threadId: params.threadId, activeTurn });
    send({ id: requestId, method: 'item/tool/call', params: { threadId: params.threadId, turnId, itemId: `item-${turnId}` } });
    return;
  }
  if (text === 'stream') {
    const oldTurn = turn('past', 'completed', [{ type: 'agentMessage', id: 'past-item', text: 'persisted', phase: null, memoryCitation: null, delivery: null, questions: null }]);
    value.turns.unshift(oldTurn);
    const item = { type: 'agentMessage', id: `item-${turnId}`, text: '', phase: null, memoryCitation: null, delivery: null, questions: null };
    send({ method: 'item/started', params: { threadId: params.threadId, turnId, item, startedAtMs: Date.now() } });
    send({ method: 'item/agentMessage/delta', params: { threadId: params.threadId, turnId, itemId: item.id, delta: 'hello' } });
    return;
  }
  if (text === 'command-stream') {
    const item = { type: 'commandExecution', id: `item-${turnId}`, pluginId: null, scriptPath: null,
      command: 'echo fixture', cwd: value.cwd, processId: null, source: 'agent', status: 'inProgress',
      commandActions: [], aggregatedOutput: null, exitCode: null, durationMs: null };
    send({ method: 'item/started', params: { threadId: params.threadId, turnId, item, startedAtMs: Date.now() } });
    send({ method: 'item/commandExecution/outputDelta', params: { threadId: params.threadId, turnId, itemId: item.id, delta: 'one' } });
    send({ method: 'item/commandExecution/outputDelta', params: { threadId: params.threadId, turnId, itemId: item.id, delta: ' two' } });
    return;
  }
  if (text === 'stream-complete') {
    const item = { type: 'agentMessage', id: `item-${turnId}`, text: '', phase: null, memoryCitation: null, delivery: null, questions: null };
    send({ method: 'item/started', params: { threadId: params.threadId, turnId, item, startedAtMs: Date.now() } });
    send({ method: 'item/agentMessage/delta', params: { threadId: params.threadId, turnId, itemId: item.id, delta: 'partial' } });
    const complete = { ...item, text: 'final' };
    activeTurn.items = [complete];
    send({ method: 'item/completed', params: { threadId: params.threadId, turnId, item: complete, completedAtMs: Date.now() } });
    send({ method: 'item/agentMessage/delta', params: { threadId: params.threadId, turnId, itemId: item.id, delta: '-late' } });
    finish(params.threadId, activeTurn);
    return;
  }
  if (text === 'flood') {
    const item = { type: 'agentMessage', id: `item-${turnId}`, text: '', phase: null, memoryCitation: null, delivery: null, questions: null };
    send({ method: 'item/started', params: { threadId: params.threadId, turnId, item, startedAtMs: Date.now() } });
    for (let index = 0; index < 2500; index++) send({ method: 'item/agentMessage/delta', params: { threadId: params.threadId, turnId, itemId: item.id, delta: 'x' } });
    finish(params.threadId, activeTurn);
    return;
  }
  finish(params.threadId, activeTurn);
}

const input = createInterface({ input: process.stdin });
if (recovery) {
  const store = join(process.cwd(), 'fixture-threads.json');
  if (existsSync(store)) {
    const previous = JSON.parse(readFileSync(store, 'utf8'));
    for (const [id, value] of previous.threads) threads.set(id, value);
    nextThread = previous.nextThread;
    nextTurn = previous.nextTurn;
  }
  input.on('close', () => writeFileSync(store, JSON.stringify({threads:[...threads],nextThread,nextTurn})));
}
input.on('line', (line) => {
  const message = JSON.parse(line);
  if (recovery) {
    const {method,params} = message;
    appendFileSync(join(process.cwd(),'rpc.jsonl'), JSON.stringify({method:method??'approval-response',pid:process.pid,threadId:params?.threadId,clientId:params?.clientUserMessageId})+'\n');
    if (method==='turn/start' && params.input?.[0]?.text==='fixture:reject-first') return send({id:message.id,error:{code:-32602,message:'Fixture rejected the first turn'}});
    if (method==='fixture/complete') {
      const active=threads.get(params.threadId).turns.find(turn=>turn.status==='inProgress');
      if(params.answer){
        const item={id:'answer-'+active.id,type:'agentMessage',phase:'final_answer',text:''};
        const target={threadId:params.threadId,turnId:active.id};
        send({method:'item/started',params:{...target,item,startedAtMs:Date.now()}});
        for(const delta of params.answer)send({method:'item/agentMessage/delta',params:{...target,itemId:item.id,delta}});
        const completed={...item,text:params.answer};
        active.items.push(completed);
        send({method:'item/completed',params:{...target,item:completed,completedAtMs:Date.now()}});
      }
      finish(params.threadId,active);return send({id:message.id,result:{}});
    }
    if (method==='fixture/agent-delta') {
      const {threadId,turnId,itemId,delta}=params;
      const turn=threads.get(threadId).turns.find(entry=>entry.id===turnId);
      const item={id:itemId,type:'agentMessage',phase:'final_answer',text:''};
      turn.items.push(item);
      send({method:'item/started',params:{threadId,turnId,item,startedAtMs:Date.now()}});
      item.text+=delta;
      send({method:'item/agentMessage/delta',params});
      return send({id:message.id,result:{}});
    }
    if (method==='account/rateLimits/read') return send({id:message.id,result:{rateLimits:{limitId:'codex',primary:{usedPercent:10,windowDurationMins:300,resetsAt:null}},rateLimitsByLimitId:null}});
  }
  if (!('method' in message)) {
    const pending = approvals.get(message.id);
    if (pending) {
      approvals.delete(message.id);
      send({ method: 'serverRequest/resolved', params: { threadId: pending.threadId, requestId: message.id } });
      finish(pending.threadId, pending.activeTurn, message.result?.decision === 'cancel' ? 'interrupted' : 'completed');
    }
    return;
  }
  const { id, method, params } = message;
  if (id === undefined) {
    if (method === 'initialized') initialized = true;
    return;
  }
  if (method === 'initialize') {
    initializeParams=params;
    const response = () => send({ id, result: { userAgent: 'codex-cli/fixture', codexHome: process.cwd(), platformFamily: 'windows', platformOs: 'windows' } });
    if (mode === 'delayed-init') return setTimeout(response, 60);
    return response();
  }
  if (!initialized) return send({ id, error: { code: -32000, message: 'request arrived before initialized' } });
  if(method==='project/list'){
    projectLists++;
    if(mode==='projects-unavailable'||(mode==='projects-partial'&&params.cursor))return send({id,error:{code:-32601,message:'project list unavailable'}});
    const data=[...projects.values()];
    return send({id,result:{data:mode==='projects-partial'?[]:data,nextCursor:['projects-loop','projects-partial'].includes(mode)?'same':null}});
  }
  if(method==='project/create'){
    projectCreates++;
    if(mode==='projects-create-fail')return send({id,error:{code:-32600,message:'project create failed'}});
    let project=projectKeys.get(params.idempotencyKey);
    if(!project){project={id:'project-'+(projects.size+1),name:params.name,roots:params.roots,metadata:{},createdAt:1,updatedAt:1,position:projects.size};projects.set(project.id,project);projectKeys.set(params.idempotencyKey,project);
      if(projectRestartFixture)writeFileSync(projectFile,JSON.stringify([...projectKeys]));
    }
    return send({id,result:{project}});
  }
  if(method==='fixture/projects'){projects.clear();for(const project of params.data)projects.set(project.id,project);return send({id,result:{}});}
  if(method==='thread/metadata/update'){lastMetadata=params;const value=threads.get(params.threadId);value.projectId=params.projectId||null;return send({id,result:{thread:value}});}
  if(workspaceFixture&&method==='fixture/workspace-move'){
    workspaceMoveMode=params.mode;return send({id,result:{}});
  }
  if(workspaceFixture&&method==='fixture/workspace-move-finish'){
    if(!heldWorkspaceMove)throw Error('No waiting workspace move');
    const held=heldWorkspaceMove;heldWorkspaceMove=undefined;
    held.value.cwd=held.cwd;send({id:held.id,result:settings(held.value)});
    return send({id,result:{}});
  }
  if(workspaceFixture&&method==='fixture/workspace-account'){
    workspaceAccount=params.userId;
    send({method:'account/updated',params:{authMode:'chatgpt'}});
    return send({id,result:{}});
  }
  if(workspaceFixture&&method==='thread/settings/update'){
    const value=threads.get(params.threadId);
    if(params.cwd){
      lastSettings=params;workspaceMoves++;
      const behavior=workspaceMoveMode;workspaceMoveMode=undefined;
      if(behavior==='hold'){heldWorkspaceMove={id,value,cwd:params.cwd};return;}
      if(behavior==='reject')return send({id,error:{code:-32602,message:'Fixture settings rejected'}});
      if(behavior==='unknown-old')return send({id,error:{code:-32000,message:'Fixture working directory change outcome uncertain'}});
      value.cwd=params.cwd;
      if(behavior==='lose-receipt'){
        writeFileSync(workspaceFile,JSON.stringify({workspaceMoves,nextThread,nextTurn,lastSettings,threads:[...threads.values()],projects:[...projects.values()]}));
        return process.exit(17);
      }
      return send({id,result:settings(value)});
    }
    send({id,result:{}});
    return send({method:'thread/settings/updated',params:{threadId:value.id,threadSettings:{cwd:value.cwd,model:params.model??'fixture',
      effort:params.effort??null,approvalPolicy:params.approvalPolicy,approvalsReviewer:params.approvalsReviewer,sandboxPolicy:params.sandboxPolicy}}});
  }
  if(method==='thread/settings/update'){lastSettings=params;const value=threads.get(params.threadId);if(mode!=='cwd-mismatch')value.cwd=params.cwd;return send({id,result:settings(value)});}
  if (mode.startsWith('harness-model-') && method==='experimentalFeature/list') {
    const data=Object.entries(lastThread.config.features).map(([name,enabled])=>({name,enabled}));
    return send({id,result:{data,nextCursor:null}});
  }
  if (mode.startsWith('harness-model-') && method==='mcpServerStatus/list') {
    const data=Object.entries(lastThread.config.mcp_servers).map(([name,server])=>({
      name,runtimeStatus:server.enabled===false?'disabled':'connected',tools:server.enabled===false?{}:{artifact_read:{}},
    }));
    return send({id,result:{data,nextCursor:null}});
  }
  if (method === 'model/list') { modelLists++; return send({ id, result: { data: [{ id: 'fixture', model: 'fixture', displayName: 'Fixture', description: '', hidden: false, supportedReasoningEfforts: [{reasoningEffort:'low',description:''},{reasoningEffort:'high',description:''}], defaultReasoningEffort: 'low', inputModalities: ['text','image'], isDefault: true }, { id:'actual-text',model:'actual-text',displayName:'Text only',hidden:false,supportedReasoningEfforts:[{reasoningEffort:'low'}],defaultReasoningEffort:'low',inputModalities:['text'],isDefault:false }], nextCursor: null } }); }
  if (mode === 'settings-conflict' && method === 'config/read') return send({id,result:{config:{web_search:'cached'},origins:{},layers:[{name:{type:'user',file:process.cwd()+'/fixture-config.toml',profile:null},version:'user-v1',config:{web_search:'cached'}}]}});
  if (mode === 'settings-conflict' && method === 'config/batchWrite') return send({id,error:{code:-32600,message:'FAKE_SECRET_MUST_NOT_LEAK',data:{config_write_error_code:'configVersionConflict'}}});
  if (method === 'config/read') return send({ id, result: { config: { model: mode === 'config-text-model' ? 'actual-text' : 'fixture', approval_policy: mode === 'null-config' ? null : 'on-request', approvals_reviewer: mode === 'null-config' ? null : 'user', sandbox_mode: ['custom-workspace', 'incomplete-workspace'].includes(mode) ? 'workspace-write' : 'read-only', ...(mode === 'incomplete-workspace' ? { sandbox_workspace_write: {} } : {}), ...(mode === 'custom-workspace' ? { sandbox_workspace_write: { writable_roots: [params.cwd + '/extra'], network_access: true, exclude_tmpdir_env_var: false, exclude_slash_tmp: true } } : {}) }, layers: [] } });
  if (method === 'configRequirements/read') return send({ id, result: { requirements: mode === 'managed' ? { allowedSandboxModes: ['read-only'], allowedApprovalPolicies: ['on-request'] } : null } });
  if (method === 'thread/name/set') { if(mode==='fork-name-fail')return send({id,error:{code:-32600,message:'name write failed'}});threads.get(params.threadId).name = params.name; return send({id,result:{}}); }
  if (method === 'account/read') return send({ id, result: { account: { type: 'chatgpt', email: 'fixture@example.test', planType: 'plus' }, requiresOpenaiAuth: true,
    ...((workspaceFixture||process.argv[3]==='verified-account')&&{userId:workspaceAccount,workspaceRouting:{chatgptAccountId:'workspace-fixture-account',backendOrigin:'https://example.test',accountRoutingOverride:null}}) } });
  if (method === 'thread/list') return send({ id, result: { data: [...threads.values()].filter(value=>archivedThreads.has(value.id)===!!params.archived&&(!recovery||value.id!=='known-fork')&&(params.projectId!==null||value.projectId===null)).map((value) => ({ ...value, turns: [] })), nextCursor: null, backwardsCursor: null } });
  if (method === 'fixture/native-thread') { const value={...thread(params.threadId),...params.thread};for(const key of params.omit??[])delete value[key];value.status=params.status;threads.set(value.id,value);return send({id,result:{}}); }
  if (method === 'thread/loaded/list') {
    if(mode==='loaded-error')return send({id,error:{code:-32601,message:'unsupported'}});
    const ids=[...threads.keys()],offset=Number(params.cursor??0),next=offset+1;
    return send({id,result:{data:ids.slice(offset,next),nextCursor:mode==='loaded-bad-cursor'?'0':next<ids.length?String(next):null}});
  }
  if (method === 'thread/archive' || method === 'thread/unarchive') {
    if(method==='thread/archive')archivedThreads.add(params.threadId);else archivedThreads.delete(params.threadId);
    return send({id,result:method==='thread/archive'?{}:{thread:threads.get(params.threadId)}});
  }
  if (method === 'thread/start') {
    if(params.ephemeral)return send({id,error:{code:-32600,message:'ephemeral generation is unsupported in this legacy fixture'}});
    lastThread = params;
    const value = thread(mode === 'unmaterialized-current' ? '00000000-0000-4000-8000-000000000010' : `thread-${nextThread++}`, params.cwd);
    value.projectId=mode==='projects-ignore-identity'?null:params.projectId??null;
    threads.set(value.id, value);
    const result = settings(value, params);
    if (mode.startsWith('harness-model-')) {
      if (mode==='harness-model-confirm') result.model=value.model=params.model??result.model;
      result.reasoningEffort=value.reasoningEffort=params.config?.model_reasoning_effort??result.reasoningEffort;
    }
    return send({ id, result });
  }
  if (method === 'thread/fork') {
    forks++; lastFork = params;
    if (mode === 'fork-unsupported') return send({id,error:{code:-32601,message:'unknown thread/fork'}});
    if (mode === 'fork-timeout') return;
    if (mode === 'fork-disconnect') return process.exit(9);
    const source = threads.get(params.threadId);
    const end = source.turns.findIndex(turn => turn.id === params.lastTurnId) + 1;
    const value = {...thread(`fork-${forks}`, source.cwd, structuredClone(source.turns.slice(0, mode === 'fork-future' ? undefined : end))), forkedFromId:source.id,projectId:source.projectId};
    threads.set(value.id,value);
    const result = settings(value);
    if (mode !== 'fork-model-mismatch') result.model = value.model = params.model ?? result.model;
    if (mode !== 'fork-effort-mismatch') result.reasoningEffort = value.reasoningEffort = params.config?.model_reasoning_effort ?? result.reasoningEffort;
    if (mode === 'fork-source-id') result.thread = source;
    if (mode.startsWith('fork-missing-')) delete result[mode.slice('fork-missing-'.length)];
    if (mode === 'fork-permission') result.sandbox = {type:'unsupported'};
    if (mode === 'fork-active') value.status = {type:'active',activeFlags:[]};
    if (mode === 'fork-wrong-cwd') result.cwd = process.cwd() + '/wrong';
    return send({id,result});
  }
  if (method === 'thread/resume') {
    lastResume = params;
    resumes++;
    if (mode === 'resume-conflict' && resumes === 1) return send({ id, error: { code: -32000, message: 'thread already has an active writer' } });
    if (mode === 'paginated-resume' && params.excludeTurns !== true) return send({ id, error: { code: -32600, message: 'paginated threads require excludeTurns' } });
    if (mode === 'active-resume') {
      const value = thread(params.threadId);
      value.status = { type: 'active', activeFlags: [] };
      return send({ id, result: { ...settings(value, params), turnsBackwardsCursor: null, itemsBackwardsCursor: null } });
    }
    const value = threads.get(params.threadId) ?? thread(params.threadId);
    threads.set(value.id, value);
    return send({ id, result: { ...settings(value, params), turnsBackwardsCursor: null, itemsBackwardsCursor: null } });
  }
  if (method === 'fixture/external-change') { const value=threads.get(params.threadId); value.name='External name'; value.updatedAt++; return send({id,result:{}}); }
  if (method === 'thread/read') {
    threadReads++;
    if (mode === 'fork-readback-disconnect' && params.threadId.startsWith('fork-')) return process.exit(9);
    if (mode === 'fork-readback-malformed' && params.threadId.startsWith('fork-')) return send({id,result:{thread:null}});
    if (mode === 'metadata-empty' || (mode === 'metadata-delayed' && threadReads <= 2)) return send({ id, error: { code: -32603, message: emptyRolloutError } });
    if (mode === 'metadata-denied') return send({ id, error: { code: -32603, message: emptyRolloutError.replace('is empty', 'access denied') } });
    if (mode === 'notfound') return send({ id, error: { code: -32000, message: 'record not found' } });
    if (mode === 'unsupported-empty' && !threads.has(params.threadId)) return send({ id, error: { code: -32000, message: `thread not loaded: ${params.threadId}` } });
    if (mode === 'recovery') {
      const finalItem = { type: 'agentMessage', id: 'item-turn-1', text: 'final', phase: null, memoryCitation: null, delivery: null, questions: null };
      const value = thread(params.threadId, process.cwd(), [turn('turn-1', 'completed', [finalItem])]);
      if (params.threadId === 'thread-1' && threads.size === 0) return send({ id, result: { thread: value } });
    }
    const value = threads.get(params.threadId) ?? thread(params.threadId);
    if (mode === 'missed-completion' && value.turns.length) {
      value.turns = value.turns.map(t => turn(t.id, 'completed', [{ type: 'agentMessage', id: `item-${t.id}`, text: 'persisted final' }]));
      value.status = { type: 'idle' };
    }
    if (mode === 'resume-conflict' && !threads.has(params.threadId)) value.status = { type: 'notLoaded' };
    if (mode === 'external-active') value.status = { type: 'active', activeFlags: [] };
    if (mode === 'system-error') value.status = { type: 'systemError' };
    const response = { id, result: { thread: structuredClone(mode === 'sync-history' ? {...value, turns: []} : value) } };
    if (mode === 'release-race') return setTimeout(() => send(response), 60);
    return send(response);
  }
  if (method === 'thread/turns/list') {
    turnLists++;
    if (mode.startsWith('legacy-items')) {
      const values = Array.from({length:25},(_,i)=>turn(`legacy-${i}`,'completed',[{id:`command-${i}`,type:'commandExecution',status:'completed',aggregatedOutput:'x'.repeat(9000)}]));
      if (params.sortDirection === 'desc') values.reverse();
      const offset=Number(params.cursor??0);
      const limit=params.limit??20,page=values.slice(offset,offset+limit),nextCursor=offset+page.length<values.length?String(offset+page.length):null;
      if (params.itemsView === 'notLoaded') {headerTurnLists++;return send({id,result:{data:page.map(t=>({...t,items:[],itemsView:'notLoaded'})),nextCursor:mode==='legacy-items-repeat'?'0':nextCursor}});}
      fullTurnLists++;
      if (params.limit !== 1) return send({id,error:{code:-32600,message:'full turns must use bounded pages'}});
      if (mode === 'legacy-items-mismatch' && page.length) page[0]={...page[0],id:'wrong-turn'};
      return send({id,result:{data:page,nextCursor}});
    }
    if (mode === 'sync-history') return send({id,result:{data:threads.get(params.threadId).turns.map(value=>({...value,items:[],itemsView:'notLoaded'})),nextCursor:null}});
    if (mode === 'large-history') {
      const value = turn('large', 'completed', params.itemsView === 'notLoaded' ? [] : [{ id: 'oversize', text: 'x'.repeat(17 * 1024 * 1024) }]);
      value.itemsView = params.itemsView === 'notLoaded' ? 'notLoaded' : 'full';
      return send({ id, result: { data: [value], nextCursor: null } });
    }
    if (mode === 'completion-during-read') {
      const value = threads.get(params.threadId);
      value.turns = value.turns.map(t => turn(t.id, 'completed', t.items));
      value.status = { type: 'idle' };
    }
    if (mode === 'unsupported-empty') return send({ id, error: { code: -32000, message: 'list_turns is not supported yet' } });
    if (mode === 'unmaterialized-current' && !threads.get(params.threadId)?.turns.length) return send({ id, error: { code: -32600, message: `thread ${params.threadId} is not materialized yet; thread/turns/list is unavailable before first user message` } });
    if (mode === 'pagination') {
      const old = turn('old', 'completed', [{ type: 'agentMessage', id: 'summary', text: 'summary', phase: null, memoryCitation: null, delivery: null, questions: null }]);
      old.itemsView = 'summary';
      const recent = turn('recent', 'completed', [{ type: 'agentMessage', id: 'recent-item', text: 'recent', phase: null, memoryCitation: null, delivery: null, questions: null }]);
      return params.cursor === 'turn-page-2'
        ? send({ id, result: { data: [recent], nextCursor: null, backwardsCursor: null } })
        : send({ id, result: { data: [old], nextCursor: 'turn-page-2', backwardsCursor: null } });
    }
    const value = threads.get(params.threadId) ?? thread(params.threadId);
    return send({ id, result: { data: structuredClone(value.turns), nextCursor: null, backwardsCursor: null } });
  }
  if (method === 'thread/items/list') {
    itemLists++;
    if(mode==='workspace-move-images'||mode==='workspace-move-attachment-recovery'){
      const items=threads.get(params.threadId)?.turns.find(turn=>turn.id===params.turnId)?.items??[];
      return send({id,result:{data:items.map(item=>({turnId:params.turnId,item})),nextCursor:null}});
    }
    if (mode.startsWith('legacy-items')) return send({id,error:{code:-32601,message:'thread/items/list is not supported yet'}});
    if (mode === 'steering') return send({id,result:{data:threads.get(params.threadId).turns.find(turn=>turn.id===params.turnId).items.map(item=>({turnId:params.turnId,item})),nextCursor:null}});
    if (mode === 'large-history' && (!params.limit || params.limit > 10)) return send({ id, result: { data: [{ turnId: params.turnId, item: { id: 'oversize', text: 'x'.repeat(17 * 1024 * 1024) } }], nextCursor: null } });
    const first = { turnId: params.turnId, item: { type: 'agentMessage', id: 'old-item-1', text: 'old one', phase: null, memoryCitation: null, delivery: null, questions: null } };
    const second = { turnId: params.turnId, item: { type: 'agentMessage', id: 'old-item-2', text: 'old two', phase: null, memoryCitation: null, delivery: null, questions: null } };
    return params.cursor === 'item-page-2'
      ? send({ id, result: { data: [second], nextCursor: null, backwardsCursor: null } })
      : send({ id, result: { data: [first], nextCursor: 'item-page-2', backwardsCursor: null } });
  }
  if (method === 'turn/start') {
    if (params.input?.[0]?.text==='fixture:reject-input') {
      turnStarts++;
      lastTurn=params;
      return send({id,error:{code:-32602,message:'Input exceeds the maximum length.',data:{input_error_code:'input_too_large'}}});
    }
    if (mode === 'metadata-write-error') { turnStarts++; return send({ id, error: { code: -32603, message: emptyRolloutError } }); }
    if (mode === 'active-resume') return send({ id, error: { code: -32000, message: 'turn/start must not follow active resume' } });
    return startTurn(id, params);
  }
  if (method === 'turn/steer') {
    const active = threads.get(params.threadId)?.turns.find(t => t.status === 'inProgress');
    if (!active || active.id !== params.expectedTurnId || params.input[0]?.text === 'race-completed') return send({ id, error: { code: -32600, message: 'no active turn to steer' } });
    active.items.push({ type: 'userMessage', id: `steer-${active.items.length}`, clientId: params.clientUserMessageId, content: params.input });
    return send({ id, result: { turnId: active.id } });
  }
  if (method === 'turn/interrupt') {
    if(mode==='ignore-restart-interrupt')return;
    interrupts++;
    const value = threads.get(params.threadId);
    const activeTurn = value?.turns.find(({ id: turnId }) => turnId === params.turnId);
    if (!activeTurn || activeTurn.status !== 'inProgress') return send({ id, error: { code: -32000, message: 'no active turn' } });
    send({ id, result: {} });
    return finish(params.threadId, activeTurn, 'interrupted');
  }
  if (method === 'thread/unsubscribe') {unsubscribes++;return send({ id, result: { status: mode === 'not-subscribed' ? 'notSubscribed' : 'unsubscribed' } });}
  if (method === 'fixture/stats') return send({ id, result: { initializeParams,projectCreates,projectLists,lastMetadata,lastSettings,forks, lastFork, turnStarts, interrupts, lastTurn, modelLists, lastThread, lastResume, itemLists, threadReads, turnLists, fullTurnLists, headerTurnLists, resumes, unsubscribes,...(workspaceFixture&&{workspaceMoves}) } });
  send({ id, error: { code: -32601, message: `unknown ${method}` } });
});
