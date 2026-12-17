import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {appendFileSync,existsSync,readFileSync,writeFileSync} from 'node:fs';
import {dirname,join} from 'node:path';
import {createInterface} from 'node:readline';
import {setTimeout as delay} from 'node:timers/promises';

const [agent,journal,scenario='normal']=process.argv.slice(2);
const stateFile=join(process.cwd(),'synthetic-conversation-state.json');
const stored=agent==='codex'&&existsSync(stateFile)?JSON.parse(readFileSync(stateFile,'utf8')):{threads:{},projects:{}};
const loaded=new Set();
const checkpoint=()=>writeFileSync(stateFile,JSON.stringify(stored));
const event=(method,value={})=>appendFileSync(journal,JSON.stringify({agent,method,...value})+'\n');
const send=body=>process.stdout.write(JSON.stringify({jsonrpc:'2.0',...body})+'\n');
const reply=(id,result)=>send({id,result});
const notify=(method,params)=>send({method,params});
const reject=(id,code)=>send({id,error:{code,message:'Synthetic peer rejected the operation'}});
const settings={
  model:'synthetic-codex',modelProvider:'openai',reasoningEffort:'low',approvalPolicy:'on-request',
  approvalsReviewer:'user',sandbox:{type:'workspaceWrite',networkAccess:false,excludeTmpdirEnvVar:true,excludeSlashTmp:true,writableRoots:[]},
};
const configured=new Map();
let actionInterrupts=0;
let delayedFirstHistory=0;
let ceilingRequirements=null,ceilingDrift,ceilingTurn,ceilingHold=false;
const ceilingRequestIds=['ceiling-command','ceiling-file','ceiling-permissions'];
function threadSettings(params,previous=settings){
  if(scenario!=='write-ceiling')return previous;
  const workspace=params.config?.sandbox_workspace_write;
  const sandbox=params.sandbox==='read-only'?{type:'readOnly',networkAccess:false}
    :params.sandbox==='workspace-write'?{type:'workspaceWrite',networkAccess:workspace.network_access,writableRoots:workspace.writable_roots,
      excludeTmpdirEnvVar:workspace.exclude_tmpdir_env_var,excludeSlashTmp:workspace.exclude_slash_tmp}:previous.sandbox;
  return {...previous,sandbox,approvalPolicy:params.approvalPolicy??previous.approvalPolicy,approvalsReviewer:params.approvalsReviewer??previous.approvalsReviewer};
}
let nativeUserId=scenario==='account-unverified'?null:Object.hasOwn(stored,'userId')?stored.userId:'synthetic-user';
let workspaceId=stored.workspaceId??'fixture-account';
let accountReadRace=0;
let changeAccountOnTurn=false;
const parts=prompt=>{
  const separator=']\n\nCurrent user request:\n';
  const end=prompt.indexOf(separator);
  if(end<0)return {history:[],current:prompt};
  const start=prompt.indexOf('[',prompt.indexOf('Prior visible conversation.'));
  return {history:JSON.parse(prompt.slice(start,end+1)),current:prompt.slice(end+separator.length)};
};
const token=text=>text.match(/CODE-[A-Z0-9]+/)?.[0];
const emitReply=(sessionId,text)=>notify('session/update',{sessionId,update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text}}});
const memoryFixture=scenario.endsWith('memory-proposal');
const proposeInPrompt=prompt=>prompt.includes('The user has enabled project memory proposals for this turn.');
const memoryReply=prompt=>'Synthetic proposal reply.\n\n```project-memory-proposal\n'+JSON.stringify({
  quote:prompt.includes('FORGE_SOURCE')?'Historical private text':'Keep the current durable choice.',
})+'\n```';
let acpId;
const acpReceipt=join(process.cwd(),'synthetic-acp-receipt.json');
const acpOptions=[
  {id:'model',type:'select',category:'model',name:'Model',currentValue:'synthetic-gemini',
    options:[{value:'synthetic-gemini',name:'Synthetic Gemini'}]},
  {id:'thinking',type:'select',category:'thought_level',name:'Thinking',currentValue:'low',
    options:[{value:'low',name:'Low'},{value:'high',name:'High'}]},
];
if(['permission','editor-root-permission','editor-root','notification'].includes(scenario))
  acpOptions.push({id:'execution',type:'select',category:'mode',name:'Mode',currentValue:'default',
    options:['default','accept-edits','auto'].map(value=>({value,name:value}))});
const effortProbe=scenario.startsWith('editor-root-effort-probe');
let alternateEffort='deep';
if(effortProbe)acpOptions[0].options.push({value:'alternate',name:'Alternate'},{value:'fixed-default',name:'Fixed default'});
const reportedAcpOptions=()=>{
  if(!effortProbe||acpOptions[0].currentValue==='synthetic-gemini')return acpOptions;
  if(acpOptions[0].currentValue==='fixed-default')return acpOptions.slice(0,1);
  return [acpOptions[0],{...acpOptions[1],id:'alternate-thinking',currentValue:alternateEffort,options:[{value:'deep',name:'Deep'},{value:'quick',name:'Quick'}]}];
};
let acpTurn;
let approvalSequence=0;
const attentionRequests=new Map();
const finishAcp=(id,params)=>{
  const {history,current}=parts(params.prompt[0].text);
  const found=history.find(item=>item.role==='user'&&item.agentId==='codex'&&token(item.text));
  assert.ok(found&&current.includes('verify')&&current.includes('checksum'));
  const artifact=JSON.parse(readFileSync(join(process.cwd(),'synthetic-build.json'),'utf8'));
  if(scenario==='resume-acp')writeFileSync(acpReceipt,JSON.stringify({code:token(found.text),version:artifact.version}));
  emitReply(acpId,`Recall ${token(found.text)} from ${found.turnId}; verified build ${artifact.version} checksum ${artifact.checksum}.`);
  reply(id,{stopReason:'end_turn'});
};
const codexFinish=(thread,turn,text)=>{
  turn.items.push({type:'agentMessage',id:turn.id+'-reply',phase:'final_answer',text});
  turn.status='completed';thread.status={type:'idle'};checkpoint();
  notify('turn/completed',{threadId:thread.id,turn});
};
const sendAttention=(thread,turn,kind)=>{
  const id='attention-'+thread.id+'-'+turn.id;
  attentionRequests.set(id,{thread,turn,kind});
  const target={threadId:thread.id,turnId:turn.id,itemId:turn.id+'-interaction'};
  if(kind==='input')send({id,method:'item/tool/requestUserInput',params:{...target,questions:[{
    id:'choice',header:'Private input headline',question:'Private exact question',isOther:false,isSecret:false,
    options:[{label:'Proceed',description:'Private input description'}]}]}});
  else send({id,method:'item/commandExecution/requestApproval',params:{...target,command:'Private pending command',reason:'Private approval reason'}});
};
const appendExternal=(thread,withImage=false)=>{
  const turn={id:'native-external-1',status:'completed',itemsView:'full',items:[
    {type:'userMessage',id:'native-external-user',content:[{type:'text',text:'Desktop follow-up: retain the build checksum in every note.'},
      ...(withImage?[{type:'localImage',path:'C:/private/synthetic-image-719.png'},{type:'image',url:'data:image/png;base64,U1lOVEhFVElDLTcxOQ=='}]:[])]},
    {type:'agentMessage',phase:'final_answer',id:'native-external-reply',text:'The desktop follow-up was recorded.'},
  ]};
  thread.turns.push(turn);checkpoint();
};
for await (const line of createInterface({input:process.stdin})){
  const {id,method,params,result}=JSON.parse(line);
  if(agent==='antigravity'){
    if(method==='initialize'){
      reply(id,{protocolVersion:1,agentCapabilities:{...(['editor-root-attachments','project-memory-attachments-budget'].includes(scenario)&&
        {promptCapabilities:{image:true,embeddedContext:true}}),
        sessionCapabilities:{resume:{},...(scenario!=='recover-unknown-acp-no-close'&&{close:{}})}}});
    }else if(method==='session/new'||method==='session/resume'){
      if(scenario==='editor-root-session-new-denied'&&method==='session/new'){reject(id,-32603);continue;}
      if(method==='session/resume'&&(scenario==='resume-fails'||typeof params.sessionId!=='string')){reject(id,-32000);continue;}
      acpId=method==='session/resume'?params.sessionId:['ownership-collision','editor-root-effort-probe-collision','editor-root-effort-probe-unconfirmed-close'].includes(scenario)?'synthetic-antigravity-session':'synthetic-acp-'+randomUUID();
      event(method,{sessionId:acpId,cwd:params.cwd});
      reply(id,{sessionId:acpId,configOptions:reportedAcpOptions(),...(scenario.endsWith('catalog-discovery')&&{
        modes:{currentModeId:'default',availableModes:[{id:'default',name:'Default'},{id:'plan',name:'Plan'}]},
      })});
      if(scenario.endsWith('catalog-discovery')){
        notify('session/update',{sessionId:acpId,update:{sessionUpdate:'current_mode_update',currentModeId:'plan'}});
        notify('session/update',{sessionId:acpId,update:{sessionUpdate:'available_commands_update',availableCommands:[{name:'compact',description:'Compact the synthetic transcript.'}]}});
      }
    }else if(method==='session/set_config_option'){
      const choice=reportedAcpOptions().find(entry=>entry.id===params.configId);
      if(!choice||!choice.options.some(option=>option.value===params.value)){reject(id,-32602);continue;}
      if(scenario==='ownership-collision'||effortProbe)event(method,{sessionId:acpId,option:params.configId});
      if(params.configId==='alternate-thinking')alternateEffort=params.value;
      else choice.currentValue=params.value;
      if(scenario==='editor-root-effort-probe-busy'&&params.value==='alternate'){
        const release=join(dirname(journal),'release-probe');
        for(let wait=0;!existsSync(release)&&wait<200;wait++)await delay(25);
        assert.ok(existsSync(release),'probe test did not release the synthetic response');
      }
      reply(id,{configOptions:reportedAcpOptions()});
    }else if(method==='session/prompt'){
      assert.equal(params.sessionId,acpId);
      event(method,{sessionId:acpId,prompt:params.prompt[0].text});
      if(scenario==='editor-root-attachments'){
        event('attachment-blocks',{sessionId:acpId,blocks:params.prompt.filter(block=>block.type!=='text')});
        emitReply(acpId,'Synthetic attachments received.');reply(id,{stopReason:'end_turn'});
      }else if(memoryFixture||proposeInPrompt(params.prompt[0].text)){
        emitReply(acpId,memoryReply(params.prompt[0].text));
        reply(id,{stopReason:'end_turn'});
      }else if(scenario.startsWith('project-memory')||scenario==='write-ceiling'||scenario==='ownership-collision'||effortProbe){
        if(scenario.endsWith('catalog-discovery'))notify('session/update',{sessionId:acpId,update:{sessionUpdate:'session_info_update',title:'Synthetic native title'}});
        emitReply(acpId,'Synthetic ACP task complete.');
        reply(id,{stopReason:'end_turn'});
      }else if(scenario.startsWith('recover-unknown-acp')){
        if(parts(params.prompt[0].text).current.includes('RECOVERY_ORIGINAL_ONLY')){
          if(scenario==='recover-unknown-acp-pending'){
            send({id:'recovery-pending-approval',method:'session/request_permission',params:{sessionId:acpId,toolCall:{title:'Fixture approval'},
              options:[{kind:'allow_once',name:'Allow once',optionId:'once'}]}});
          }
          reply(id,{stopReason:'indeterminate'});
        }
        else{
          emitReply(acpId,'Synthetic new ACP result.');
          reply(id,{stopReason:'end_turn'});
        }
      }else if(scenario==='disconnect')process.exit(11);
      else if(scenario==='prompt-rejected'){reject(id,-32602);continue;}
      else if(['permission','editor-root-permission','notification'].includes(scenario)){
        acpTurn={id,params,approvalId:approvalSequence++?'native-approval-'+approvalSequence:'native-approval'};
        emitReply(acpId,'Waiting for checksum verification.');
        notify('session/update',{sessionId:acpId,update:{sessionUpdate:'agent_thought_chunk',content:{type:'text',text:'private-abyss'}}});
        const approval={id:acpTurn.approvalId,method:'session/request_permission',params:{sessionId:acpId,toolCall:{title:'Check checksum'},
          options:[{kind:'allow_once',name:'Allow once',optionId:'once'},{kind:'allow_always',name:'Always allow',optionId:'always'}]}};
        send(approval);
        if(scenario==='editor-root-permission'||scenario==='notification')send(approval);
      }else if(scenario.startsWith('editor-root')){
        assert.ok(params.prompt[0].text.includes('ACP origin'));
        emitReply(acpId,'The initial editor run recorded CODE-DD03 for the independent branch.');
        reply(id,{stopReason:'end_turn'});
      }else if(scenario==='resume-acp'&&params.prompt[0].text==='Continue from the original Antigravity session receipt.'){
        const original=JSON.parse(readFileSync(acpReceipt,'utf8'));
        emitReply(acpId,`Remembered ${original.code} and ${original.version} from the resumed native session.`);
        reply(id,{stopReason:'end_turn'});
      }else finishAcp(id,params);
    }else if(method==='session/cancel'){
      event(method,{sessionId:acpId});
      if(acpTurn)reply(acpTurn.id,{stopReason:'cancelled'});
    }else if(method==='session/close'){
      event(method,{sessionId:acpId});
      if(scenario.endsWith('close-denied'))reject(id,-32000);else reply(id,{});
    }else if(acpTurn&&id===acpTurn.approvalId&&result?.outcome?.optionId==='once'){
      event('permission/answer',{optionId:'once'});
      if(scenario==='editor-root-permission'||scenario==='notification'){
        emitReply(acpId,'Legacy editor approval confirmed.');
        reply(acpTurn.id,{stopReason:'end_turn'});
      }else finishAcp(acpTurn.id,acpTurn.params);
    }
    continue;
  }
  if(method==='initialize'){
    reply(id,{userAgent:'codex-cli/synthetic-conversation',codexHome:process.cwd(),platformFamily:'windows',platformOs:'windows'});continue;
  }
  if(method===undefined&&attentionRequests.has(id)){
    const {thread,turn,kind}=attentionRequests.get(id);
    attentionRequests.delete(id);
    assert.equal(kind==='input'?result?.answers?.choice?.answers?.[0]:result?.decision,kind==='input'?'Proceed':'accept');
    event('attention/answer',{sessionId:thread.id,kind});
    notify('serverRequest/resolved',{threadId:thread.id,requestId:id});
    codexFinish(thread,turn,'The requested interaction is complete.');
    continue;
  }
  if(id===undefined)continue;
  if(scenario==='write-ceiling'&&ceilingRequestIds.includes(id)){
    event('fixture/ceiling-answer',{id,result});
    if(++ceilingTurn.answers===ceilingRequestIds.length&&!ceilingHold)codexFinish(ceilingTurn.thread,ceilingTurn.turn,'Synthetic Codex task complete.');
    continue;
  }
  if(id==='synthetic-action-input'&&result){
    assert.equal(result.answers.reason.answers[0],'synthetic private answer');
    event('input/answer');
    continue;
  }
  if(method==='account/read'){
    if(accountReadRace>0){
      nativeUserId='changing-user-'+accountReadRace--;
      notify('account/updated',{authMode:'chatgpt',planType:'free',reason:'unknown'});
    }
    reply(id,{account:{type:'chatgpt',email:'conversation-fixture@example.test',planType:'free'},
      userId:nativeUserId,requiresOpenaiAuth:true,
      workspaceRouting:{chatgptAccountId:workspaceId,backendOrigin:'https://example.test',accountRoutingOverride:null}});
    continue;
  }
  if(method==='fixture/account-race'){accountReadRace=2;reply(id,{});continue;}
  if(method==='fixture/account-on-turn'){changeAccountOnTurn=true;reply(id,{});continue;}
  if(method==='fixture/account'){
    nativeUserId=stored.userId=params.userId;
    workspaceId=stored.workspaceId=params.workspaceId??'fixture-account';
    checkpoint();
    notify('account/updated',{authMode:'chatgpt',planType:'free',reason:'unknown'});
    reply(id,{});continue;
  }
  if(method==='fixture/external-attention'){
    const threadId='synthetic-desktop-observed'+(params.suffix?'-'+params.suffix:'');
    const turn={id:'desktop-turn',status:'inProgress',itemsView:'full',items:[]};
    const thread={id:threadId,cwd:params.cwd,name:'Private Desktop thread title',preview:'Private Desktop message',ephemeral:false,source:'cli',
      createdAt:120,updatedAt:120,recencyAt:120,status:{type:'active',activeFlags:[]},turns:[turn]};
    stored.threads[threadId]=thread;loaded.add(threadId);checkpoint();
    notify('thread/started',{thread});notify('turn/started',{threadId,turn});sendAttention(thread,turn,'input');
    reply(id,{threadId});
    continue;
  }
  if(method==='account/rateLimits/read'){
    reply(id,{rateLimits:{limitId:'codex',primary:{usedPercent:10,windowDurationMins:300,resetsAt:null}},rateLimitsByLimitId:null});continue;
  }
  if(method==='config/read'){
    reply(id,{config:{model:settings.model,model_reasoning_effort:'low',sandbox_mode:'read-only',approval_policy:'on-request',approvals_reviewer:'user'},layers:[]});continue;
  }
  if(method==='fixture/ceiling-requirements'){ceilingRequirements=params;reply(id,{});continue;}
  if(method==='fixture/ceiling-drift-during-prepare'){ceilingDrift=params;reply(id,{});continue;}
  if(method==='fixture/ceiling-hold'){ceilingHold=true;reply(id,{});continue;}
  if(method==='fixture/ceiling-finish'){
    ceilingHold=false;
    if(ceilingTurn?.answers===ceilingRequestIds.length)codexFinish(ceilingTurn.thread,ceilingTurn.turn,'Synthetic Codex task complete.');
    reply(id,{});continue;
  }
  if(method==='configRequirements/read'){reply(id,{requirements:ceilingRequirements});continue;}
  if(method==='model/list'){
    if(scenario==='controls-on-demand')event(method);
    reply(id,{data:[{id:settings.model,model:settings.model,displayName:'Synthetic Codex',isDefault:true,defaultReasoningEffort:'low',supportedReasoningEfforts:[{reasoningEffort:'low'}]},
      {id:'synthetic-alt',model:'synthetic-alt',displayName:'Synthetic alternate',isDefault:false,defaultReasoningEffort:'high',supportedReasoningEfforts:[{reasoningEffort:'high'}]}],nextCursor:null});continue;
  }
  if(method==='project/list'){
    reply(id,{data:Object.values(stored.projects),nextCursor:null});continue;
  }
  if(method==='project/create'){
    const project={id:scenario.startsWith('project-memory')?'fixture-project-'+params.name:'fixture-project',name:params.name,roots:params.roots,createdAt:1,updatedAt:1};
    stored.projects[project.id]=project;
    checkpoint();reply(id,{project});continue;
  }
  if(method==='thread/start'){
    const thread={id:'synthetic-codex-'+(Object.keys(stored.threads).length+1),cwd:params.cwd,projectId:params.projectId??null,ephemeral:false,
      name:'Synthetic conversation',preview:'',createdAt:100,updatedAt:100,recencyAt:100,status:{type:'idle'},source:'appServer',turns:[],model:settings.model};
    stored.threads[thread.id]=thread;
    (stored.threadOwners??={})[thread.id]=nativeUserId;
    loaded.add(thread.id);checkpoint();
    event(method,{sessionId:thread.id});
    const initial={...threadSettings(params),model:params.model??settings.model,reasoningEffort:params.config?.model_reasoning_effort??settings.reasoningEffort};
    configured.set(thread.id,initial);
    reply(id,{...initial,thread,cwd:thread.cwd});
    continue;
  }
  if(method==='thread/list'){
    if(stored.directoryOffline){reject(id,-32603);continue;}
    const time=params.sortKey==='created_at'?'createdAt':'recencyAt';
    const rows=params.archived?[]:Object.values(stored.threads).filter(thread=>thread.name.toLowerCase().includes((params.searchTerm??'').toLowerCase())
      &&(!params.currentAccountOnly||stored.threadOwners?.[thread.id]===nativeUserId)
      &&(!params.includedThreadIds||params.includedThreadIds.includes(thread.id)))
      .sort((left,right)=>right[time]-left[time]||left.id.localeCompare(right.id));
    const offset=Number(params.cursor??0),size=stored.directoryPageSize??rows.length;
    reply(id,{data:rows.slice(offset,offset+size).map(thread=>({...thread,turns:[]})),nextCursor:offset+size<rows.length?String(offset+size):null});continue;
  }
  if(method==='fixture/directory'){
    const {count=0,cwd,offline=false}=params;
    stored.directoryOffline=offline;
    if(count)stored.directoryPageSize=19;
    for(let index=0;index<count;index++){
      const id='directory-'+String(index).padStart(3,'0'),recencyAt=1_600_000_100-Math.floor(index/2);
      stored.threads[id]={id,cwd,name:'Directory sample '+id,preview:'',source:'cli',createdAt:recencyAt-1,recencyAt,
        updatedAt:recencyAt+999,projectId:null,ephemeral:false,status:{type:'idle'},turns:[]};
    }
    checkpoint();reply(id,{});continue;
  }
  if(method==='thread/loaded/list'){reply(id,{data:[...loaded],nextCursor:null});continue;}
  const thread=stored.threads[params?.threadId];
  if(!thread){reject(id,-32000);continue;}
  if(scenario==='resume-performance'&&method==='fixture/resume-seed'){
    thread.turns=params.turns;
    thread.status={type:'active',activeFlags:[]};
    checkpoint();
    notify('turn/started',{threadId:thread.id,turn:thread.turns.at(-1)});
    reply(id,{});
  }else if(scenario==='resume-performance'&&method==='fixture/resume-append'){
    const turn=thread.turns.at(-1),item=turn.items.at(-1);
    for(const delta of params.parts){
      item.text+=delta;
      notify('item/agentMessage/delta',{threadId:thread.id,turnId:turn.id,itemId:item.id,delta});
    }
    checkpoint();reply(id,{});
  }else if(scenario==='resume-performance'&&method==='fixture/resume-fill-journal'){
    for(let index=0;index<params.count;index++){
      notify('item/agentMessage/delta',{threadId:'unrelated-fixture',turnId:'unrelated-turn',itemId:'unrelated-reply',delta:'x'.repeat(900)});
    }
    reply(id,{});
  }else if(scenario==='resume-performance'&&method==='fixture/resume-control'){
    const turn=thread.turns.at(-1);
    if(params.kind==='completed'){
      turn.status='completed';thread.status={type:'idle'};
      checkpoint();notify('turn/completed',{threadId:thread.id,turn});
    }else sendAttention(thread,turn,params.kind);
    reply(id,{});
  }else if(method==='fixture/external-turn'){
    appendExternal(thread,params.withImage===true);reply(id,{});
  }else if(method==='fixture/complete-creation'){
    assert.equal(thread.turns.length,1);
    codexFinish(thread,thread.turns[0],'The delayed original task completed.');
    reply(id,{});
  }else if(method==='fixture/source-time'){
    thread.recencyAt=params.recencyAt;thread.updatedAt=params.updatedAt;
    checkpoint();reply(id,{});
  }else if(method==='thread/read'){
    if(params.includeTurns&&delayedFirstHistory){
      delayedFirstHistory--;
      event('fixture/first-history-unavailable',{sessionId:thread.id});
      send({id,error:{code:-32601,message:'list_turns is not supported yet'}});continue;
    }
    reply(id,{thread:{...thread,...(params.includeTurns?{}:{turns:[]}),status:loaded.has(thread.id)?thread.status:{type:'notLoaded'}}});
  }else if(method==='thread/resume'){
    if(scenario==='codex-resume-fails'){reject(id,-32000);continue;}
    if(scenario==='external-on-resume'&&thread.turns.length===1)appendExternal(thread);
    loaded.add(thread.id);event(method,{sessionId:thread.id});
    const current=threadSettings(params,configured.get(thread.id)??settings);
    configured.set(thread.id,current);
    reply(id,{...current,thread,cwd:thread.cwd});
  }else if(method==='thread/settings/update'){
    event(method,{sessionId:thread.id,model:params.model,effort:params.effort});
    const before=configured.get(thread.id)??settings;
    const next={...before,model:scenario==='settings-mismatch'?before.model:params.model??before.model,
      reasoningEffort:params.effort??before.reasoningEffort,sandbox:params.sandboxPolicy??before.sandbox,
      approvalPolicy:params.approvalPolicy??before.approvalPolicy,approvalsReviewer:params.approvalsReviewer??before.approvalsReviewer};
    configured.set(thread.id,next);
    const {reasoningEffort,sandbox,...metadata}=next;
    reply(id,{});
    notify('thread/settings/updated',{threadId:thread.id,threadSettings:{...metadata,effort:reasoningEffort,sandboxPolicy:sandbox,cwd:thread.cwd}});
    if(ceilingDrift){ceilingRequirements=ceilingDrift;ceilingDrift=undefined;event('fixture/ceiling-drift');}
  }else if(method==='thread/turns/list'){
    if(delayedFirstHistory){
      delayedFirstHistory--;
      event('fixture/first-history-unavailable',{sessionId:thread.id});
      send({id,error:{code:-32601,message:'list_turns is not supported yet'}});continue;
    }
    reply(id,{data:(params.sortDirection==='desc'?[...thread.turns].reverse():thread.turns).map(turn=>
      params.itemsView==='notLoaded'?{...turn,itemsView:'notLoaded',items:[]}:turn),nextCursor:null});
  }else if(method==='thread/items/list'){
    const turn=thread.turns.find(turn=>turn.id===params.turnId);
    reply(id,{data:(turn?.items??[]).map(item=>({turnId:turn.id,item})),nextCursor:null});
  }else if(method==='thread/unsubscribe'){
    event(method,{sessionId:thread.id});
    loaded.delete(thread.id);
    reply(id,{status:'unsubscribed'});
    notify('thread/closed',{threadId:thread.id});
  }else if(method==='turn/interrupt'&&scenario.startsWith('action-receipts')){
    event(method,{sessionId:thread.id});
    if(scenario==='action-receipts-lost')process.exit(22);
    if(++actionInterrupts===1){reject(id,-32602);continue;}
    reply(id,{});
    const turn=thread.turns.find(entry=>entry.id===params.turnId);
    setTimeout(()=>codexFinish(thread,turn,'Synthetic interrupt terminal receipt.'),250);
  }else if(method==='turn/start'){
    if(scenario==='editor-root-delayed-first-history'&&thread.turns.length===0)delayedFirstHistory=4;
    const prompt=params.input[0].text,{history,current}=scenario.startsWith('project-memory')?{history:[],current:prompt}:parts(prompt);
    event(method,{sessionId:thread.id,prompt,clientRequestId:params.clientUserMessageId,
      ...(scenario.startsWith('project-memory')&&{input:params.input}),
      ...(scenario==='write-ceiling'&&{approvalPolicy:params.approvalPolicy,sandboxPolicy:params.sandboxPolicy})});
    const turn={id:'synthetic-turn-'+(thread.turns.length+1),status:'inProgress',itemsView:'full',
      items:[{type:'userMessage',id:'user-'+params.clientUserMessageId,clientId:params.clientUserMessageId,content:params.input}]};
    if(scenario==='recover-unknown-codex'&&current.includes('RECOVERY_ORIGINAL_ONLY')){
      turn.status='unknown';thread.turns.push(turn);checkpoint();
      reply(id,{turn});continue;
    }
    thread.status={type:'active',activeFlags:[]};thread.turns.push(turn);checkpoint();
    if(current==='Synthetic creation has a late native receipt.'){
      turn.status='unknown';checkpoint();reply(id,{turn});continue;
    }
    if(changeAccountOnTurn){
      changeAccountOnTurn=false;nativeUserId='switched-after-dispatch';
      notify('account/updated',{authMode:'chatgpt',planType:'free',reason:'unknown'});
    }
    notify('turn/started',{threadId:thread.id,turn});
    if(current==='lose this Codex receipt'){
      codexFinish(thread,turn,'Durably written before disconnect');
      process.exit(9);
    }
    if(scenario==='project-memory-receipt'&&prompt.endsWith('Synthetic native receipt loss.')){
      codexFinish(thread,turn,'This turn is durable without an RPC result.');
      process.exit(9);
    }
    reply(id,{turn});
    if(scenario==='write-ceiling'&&current==='Emit the synthetic ceiling approval requests.'){
      ceilingTurn={thread,turn,answers:0};
      const methods=['item/commandExecution/requestApproval','item/fileChange/requestApproval','item/permissions/requestApproval'];
      ceilingRequestIds.forEach((id,index)=>send({id,method:methods[index],params:{threadId:thread.id,turnId:turn.id,itemId:id,
        permissions:{fileSystem:{write:['synthetic-external-directory']}}}}));
      continue;
    }
    const interaction=/^Attention (input|approval)\b/.exec(current)?.[1];
    if(interaction){
      sendAttention(thread,turn,interaction);
      continue;
    }
    if(scenario==='settings-reroute'){
      notify('model/rerouted',{threadId:thread.id,turnId:turn.id,fromModel:'synthetic-alt',toModel:'synthetic-routed',reason:'highRiskCyberActivity'});
      notify('model/rerouted',{threadId:thread.id,turnId:'other-turn',fromModel:'synthetic-alt',toModel:'unrelated',reason:'highRiskCyberActivity'});
    }
    if(scenario==='recover-unknown-codex'){
      for(const previous of Object.values(stored.threads)){
        if(previous.id===thread.id||loaded.has(previous.id))continue;
        const unknown=previous.turns.find(turn=>turn.status==='unknown');
        if(unknown)codexFinish(previous,unknown,'Late native result for the original Codex turn.');
      }
      codexFinish(thread,turn,'Synthetic Codex task complete.');
    }else if(memoryFixture||proposeInPrompt(prompt))codexFinish(thread,turn,memoryReply(prompt));
    else if(scenario.startsWith('project-memory')||scenario==='bounded-handoff'||scenario==='write-ceiling')codexFinish(thread,turn,'Synthetic Codex task complete.');
    else if(scenario.startsWith('action-receipts')){
      send({id:'synthetic-action-input',method:'item/tool/requestUserInput',params:{
        threadId:thread.id,turnId:turn.id,itemId:'provider-question',reason:'synthetic private tool data',
        questions:[{id:'reason',header:'Reason',question:'Continue?',isOther:true,isSecret:true}],
      }});
    }else if(scenario==='foreground-registry'){
      if(current==='继续核对已经送达的内容。'){
        assert.match(prompt,/Missing fragments: 3\./);
        assert.equal(history.length,0);
      }else{
        assert.equal(current,'你好');
        assert.ok(history.some(item=>item.agentId==='paper-kite'&&item.text.includes('你好')));
      }
      codexFinish(thread,turn,'你好，来自 Codex。');
    }else if(scenario.startsWith('editor-root')){
      assert.ok(history.some(item=>item.agentId==='antigravity'&&item.text.includes('CODE-DD03')));
      codexFinish(thread,turn,'Codex found CODE-DD03 in the original editor run.');
    }else if(thread.turns.length===1){
      assert.ok(token(current));
      codexFinish(thread,turn,'Independent branch committed. Build baseline is awaiting verification.');
    }else{
      const first=parts(thread.turns[0].items[0].content[0].text).current;
      const fresh=history.find(item=>item.agentId==='antigravity'&&item.role==='user'&&item.text.includes('checksum'));
      const evidence=history.find(item=>item.agentId==='antigravity'&&item.role==='assistant'&&item.text.includes('verified build'));
      assert.ok(first.includes('independent branch')&&token(first)&&fresh&&evidence&&!current.includes('checksum'));
      codexFinish(thread,turn,`Keep the independent branch. ${fresh.text} Evidence ${evidence.text} from ${evidence.turnId}.`);
    }
  }else if(method==='thread/metadata/update'){
    thread.projectId=params.projectId;checkpoint();reply(id,{thread});
  }else{
    reject(id,-32601);
  }
}
