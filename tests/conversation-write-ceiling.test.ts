import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {mkdir,mkdtemp,readFile,realpath,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import test from 'node:test';
import {fixedConversationPolicy,writeCeilingDenial} from '../src/adapters/codex/conversation-write-ceiling.ts';
import {openAntigravityEditor} from '../src/adapters/antigravity/interactive.ts';
import {acpConversationDriver} from '../src/adapters/antigravity/conversation-driver.ts';
import {Runtime} from '../src/codex/runtime.ts';
import {Projects} from '../src/projects.ts';
import {buildServer} from '../src/server/app.ts';
import {initializeAuth} from '../src/server/auth.ts';

test('the fixed profiles control local writes, network and sandbox escalation',()=>{
  const cwd=resolve('project'),outside=resolve('other-project');
  const config={approval_policy:'on-request',approvals_reviewer:'auto_review',sandbox_mode:'danger-full-access',
    sandbox_workspace_write:{network_access:true,writable_roots:[outside]}};
  assert.deepEqual(fixedConversationPolicy(cwd,'read-only',config,null),{
    approvalPolicy:'never',approvalsReviewer:'user',sandbox:{type:'readOnly',networkAccess:false},
  });
  assert.deepEqual(fixedConversationPolicy(cwd,'workspace',config,null),{
    approvalPolicy:'never',approvalsReviewer:'user',sandbox:{type:'workspaceWrite',writableRoots:[cwd],
      networkAccess:false,excludeTmpdirEnvVar:true,excludeSlashTmp:true},
  });
  assert.equal(fixedConversationPolicy('relative','workspace',config,null),undefined);
});

test('the host must permit the exact fixed policy',()=>{
  for(const ceiling of ['read-only','workspace'] as const){
    for(const requirements of [{allowedSandboxModes:['danger-full-access']},{allowedApprovalPolicies:['on-request']},
      {allowedApprovalsReviewers:['auto_review']},{allowedPermissionProfiles:['managed']},{defaultPermissions:'managed'}]){
      assert.equal(fixedConversationPolicy(resolve('project'),ceiling,{},requirements),undefined);
    }
    assert.equal(fixedConversationPolicy(resolve('project'),ceiling,{},'unknown',undefined),undefined);
    assert.equal(fixedConversationPolicy(resolve('project'),ceiling,{windows:{sandbox:'disabled'}},null,'windows'),undefined);
  }
});

test('fixed policy denies local escalation while ordinary inputs and MCP elicitation stay available',()=>{
  assert.deepEqual(writeCeilingDenial('item/commandExecution/requestApproval'),{decision:'decline'});
  assert.deepEqual(writeCeilingDenial('item/fileChange/requestApproval'),{decision:'decline'});
  assert.deepEqual(writeCeilingDenial('item/permissions/requestApproval'),{permissions:{},scope:'turn'});
  assert.equal(writeCeilingDenial('item/tool/requestUserInput'),undefined);
  assert.equal(writeCeilingDenial('mcpServer/elicitation/request'),undefined);
});

test('official routes persist and enforce the fixed ceiling, including drift and the old native alias',async t=>{
  const dir=await realpath(await mkdtemp(join(tmpdir(),'conversation-ceiling-')));
  const home=join(dir,'native'),work=join(dir,'work'),dataDir=join(dir,'web'),journal=join(dir,'wire.jsonl');
  await Promise.all([mkdir(home),mkdir(work),writeFile(journal,'')]);
  const projects=new Projects(work),project=await projects.create({name:'Fixture',folderName:'project'});
  const origin='http://localhost:3000',host={host:'localhost:3000'},password='isolated-ceiling-password';
  const peer=fileURLToPath(new URL('./fixtures/conversation-turn-peer.mjs',import.meta.url));
  await initializeAuth(dataDir,password);
  let app:Awaited<ReturnType<typeof buildServer>>,runtime:Runtime,headers:Record<string,string>;
  const wire=async()=>String(await readFile(journal)).trim().split('\n').filter(Boolean).map(row=>JSON.parse(row));
  const open:typeof openAntigravityEditor=(cwd,native,options)=>openAntigravityEditor(cwd,native,{
    ...options,launch:()=>spawn(process.execPath,[peer,'antigravity',journal,'write-ceiling'],{cwd,stdio:'pipe',windowsHide:true,detached:process.platform!=='win32'}),
  });
  async function startWeb(){
    runtime=new Runtime({executable:process.execPath,args:[peer,'codex',journal,'write-ceiling'],cwd:home,idleMs:60_000,
      writerLease:async(_home,threadId)=>({
        released:async()=> (await wire()).some(e=>e.agent==='codex'&&e.method==='thread/unsubscribe'&&e.sessionId===threadId),
        close:async()=>{},
      }),
    });
    app=await buildServer({runtime,projects,dataDir,origin,editorAgents:[
      {id:'codex',label:'Codex',view:'native',available:async()=>true,models:async()=>({models:[]})},
      {id:'antigravity',label:'Antigravity',view:'standard',
        openOwned:(cwd,id,beforeBind)=>open(cwd,id,{beforeBind}),
        conversation:legacy=>acpConversationDriver({agentId:'antigravity',...legacy,open}),available:async()=>true,models:async()=>({models:[]}),open},
    ]});
    runtime.setViewerCount(1);
    const authentication=await app.inject({url:'/api/auth/session',headers:host});
    headers={...host,origin,'x-csrf-token':authentication.json().csrfToken,cookie:authentication.cookies.map(c=>c.name+'='+c.value).join('; ')};
    const login=await app.inject({url:'/api/auth/login',method:'POST',headers,payload:{password}});
    assert.equal(login.statusCode,200,login.body);
    headers.cookie+='; '+login.cookies.map(c=>c.name+'='+c.value).join('; ');
  }
  t.after(async()=>{
    try{await app?.close();}finally{try{await runtime?.close();}finally{await rm(dir,{recursive:true,force:true});}}
  });
  await startWeb();
  const restart=async()=>{await app.close();await runtime.close();await startWeb();};
  const request=(url:string,payload?:object)=>app.inject({url,method:payload?'POST':'GET',payload,headers});
  const call=async(url:string,payload?:object,status=200)=>{
    const response=await request(url,payload);
    assert.equal(response.statusCode,status,response.body);
    return response.json();
  };
  assert.equal((await call('/api/project-catalog')).state,'ready');
  const created=await call('/api/sessions',{projectId:project.id,clientRequestId:randomUUID(),permissionMode:'ask'});
  const canonical='/api/conversations/'+created.conversationId,legacy='/api/sessions/'+created.threadId;
  const timeline=()=>call(canonical+'/timeline');
  const send=(expectedVersion:number,text:string,agentId='codex')=>({text,clientRequestId:randomUUID(),agentId,expectedVersion,
    ...(agentId==='antigravity'?{permissionMode:'prompt'}:{})});
  const wait=async(count:number,status='completed',read=timeline)=>{
    for(let attempt=0;attempt<150;attempt++){
      const current=await read();
      if(current.turns.length===count&&current.turns.at(-1)?.status===status)return current;
      if(current.turns.length===count&&current.turns.at(-1)?.status==='failed')assert.fail(JSON.stringify(current.turns.at(-1)));
      await delay(20);
    }
    assert.fail('Native fixture did not complete the round');
  };
  const nativeCalls=async()=> (await wire()).filter(event=>['turn/start','session/prompt'].includes(event.method));
  const fixture=async(method:string,params:object={})=> (await (runtime as any).getServer()).request('fixture/'+method,params);
  const initial=await timeline();
  assert.equal(initial.writeCeiling,'inherit');
  assert.deepEqual((await call(canonical+'/capabilities?agentId=codex')).writeCeilings,['read-only','workspace']);
  const fixed={mode:'read-only',expectedVersion:initial.version,clientRequestId:randomUUID()};
  const established=await call(canonical+'/write-ceiling',fixed);
  assert.equal(established.writeCeiling,'read-only');
  assert.equal(established.actions,undefined);
  assert.equal((await call(canonical+'/actions/'+fixed.clientRequestId,undefined,404)).code,'CONVERSATION_ACTION_NOT_FOUND');
  assert.equal((await call(canonical+'/write-ceiling',fixed)).version,established.version);
  assert.equal((await call(canonical+'/write-ceiling',{...fixed,mode:'workspace'},409)).code,'CONVERSATION_REQUEST_CONFLICT');
  const concurrent=await call(canonical+'/write-ceiling',{...fixed,mode:'workspace',clientRequestId:randomUUID()},409);
  assert.equal(concurrent.code,'CONVERSATION_VERSION_CONFLICT');
  await restart();
  assert.equal((await timeline()).writeCeiling,'read-only');
  assert.equal((await call(legacy)).thread.id,created.threadId);
  const bypass=await call(legacy+'/messages',{text:'Attempt through the old writer',clientRequestId:randomUUID(),permissionMode:'full-access'},409);
  assert.equal(bypass.code,'CONVERSATION_USE_CANONICAL_WRITER');
  assert.ok(!(await call(canonical+'/capabilities?agentId=antigravity')).writeCeilings?.length);
  const acpDraft=send(established.version,'Leave the ACP draft available','antigravity');
  const {clientRequestId:_acpKey,...acpPreview}=acpDraft;
  const unsupported=await call(canonical+'/messages',acpDraft,409);
  assert.equal(unsupported.code,'CONVERSATION_WRITE_CEILING_UNSUPPORTED');
  assert.equal((await call(canonical+'/handoff/preview',acpPreview,409)).code,'CONVERSATION_WRITE_CEILING_UNSUPPORTED');
  assert.equal((await nativeCalls()).length,0);

  await fixture('ceiling-hold');
  await fixture('ceiling-requirements',{allowedSandboxModes:['read-only'],allowedApprovalPolicies:['never']});
  const enforced=(await call(canonical+'/capabilities?agentId=codex'));
  assert.deepEqual(enforced.writeCeilings,['read-only']);
  assert.equal(enforced.permissions.find((mode:any)=>mode.id==='ask').available,false);
  await call(canonical+'/messages',{...send(established.version,'Emit the synthetic ceiling approval requests.'),permissionMode:'ask'});
  const running=await wait(1,'running');
  // The three automatic permission denials can advance the timeline after it first reports running.
  const blockedDuringTurn=async(path:string,command:object)=>{
    for(let attempt=0;attempt<12;attempt++){
      const current=await timeline();
      assert.equal(current.turns[0].status,'running');
      const result=await call(canonical+path,{...command,expectedVersion:current.version,clientRequestId:randomUUID()},409);
      if(result.code!=='CONVERSATION_VERSION_CONFLICT')return result;
      await delay(20);
    }
    assert.fail('The active turn did not settle after its automatic permission denials');
  };
  const cannotLift=await blockedDuringTurn('/write-ceiling',{mode:'inherit'});
  assert.equal(cannotLift.code,'CONVERSATION_TURN_BLOCKED');
  const rejectedApproval=await blockedDuringTurn('/permissions',{
    requestId:'ceiling-permissions',answer:{permissions:{fileSystem:{write:['synthetic-external-directory']}},scope:'session'},
    turnId:running.turns[0].id,
  });
  assert.equal(rejectedApproval.code,'CONVERSATION_TURN_BLOCKED');
  assert.ok(!running.turns[0].pending?.length);
  await fixture('ceiling-finish');
  const readonly=await wait(1);
  assert.equal(readonly.turns[0].writeCeiling,'read-only');
  assert.equal(readonly.turns[0].configured.writeScope,'read-only');
  assert.equal(readonly.turns[0].configured.approval,'none');
  const [first]=await nativeCalls();
  assert.equal(first.approvalPolicy,'never');
  assert.deepEqual(first.sandboxPolicy,{type:'readOnly',networkAccess:false});
  const permissionResponses=(await wire()).filter(event=>event.method==='fixture/ceiling-answer');
  assert.deepEqual(permissionResponses.map(event=>event.result),[
    {decision:'decline'},{decision:'decline'},{permissions:{},scope:'turn'},
  ]);

  await restart();
  const reopened=await timeline();
  assert.equal(reopened.writeCeiling,'read-only');
  await fixture('account',{userId:'different-synthetic-user'});
  assert.equal((await call(canonical+'/write-ceiling',{mode:'inherit',expectedVersion:reopened.version,clientRequestId:randomUUID()},409)).code,'CONVERSATION_BINDING_CHANGED');
  await fixture('account',{userId:'synthetic-user'});
  const workspace=await call(canonical+'/write-ceiling',{mode:'workspace',expectedVersion:reopened.version,clientRequestId:randomUUID()});
  const requestUnderCap={...send(workspace.version,'Continue under the workspace-only ceiling.'),model:'synthetic-alt',effort:'high'};
  const {clientRequestId,...preview}=requestUnderCap;
  assert.equal(await call(canonical+'/handoff/preview',preview),null);
  await fixture('ceiling-requirements',{allowedSandboxModes:['read-only']});
  const drift=await call(canonical+'/messages',requestUnderCap,409);
  assert.equal(drift.code,'CONVERSATION_WRITE_CEILING_UNSUPPORTED');
  assert.equal((await nativeCalls()).length,1);
  await fixture('ceiling-requirements',{allowedSandboxModes:['read-only','workspace-write']});
  await fixture('ceiling-drift-during-prepare',{allowedSandboxModes:['read-only']});
  await call(canonical+'/messages',requestUnderCap);
  const failed=await wait(2,'failed');
  assert.equal(failed.turns[1].deliveryState,'not-sent');
  assert.equal(failed.turns[1].errorCode,'CONVERSATION_WRITE_CEILING_UNSUPPORTED');
  assert.equal(failed.turns[1].configured,undefined);
  assert.equal((await wire()).filter(event=>event.method==='fixture/ceiling-drift').length,1);
  assert.equal((await nativeCalls()).length,1);
  await fixture('ceiling-requirements',{allowedSandboxModes:['read-only','workspace-write']});
  await call(canonical+'/messages',requestUnderCap);
  assert.equal((await nativeCalls()).length,1);
  await call(canonical+'/messages',{...requestUnderCap,expectedVersion:failed.version,clientRequestId:randomUUID()});
  const workspaceDone=await wait(3);
  assert.equal(workspaceDone.turns[2].writeCeiling,'workspace');
  assert.equal(workspaceDone.turns[2].configured.model,'synthetic-alt');
  const second=(await nativeCalls())[1];
  assert.equal(second.approvalPolicy,'never');
  assert.deepEqual(second.sandboxPolicy,{type:'workspaceWrite',networkAccess:false,writableRoots:[project.path],
    excludeTmpdirEnvVar:true,excludeSlashTmp:true});
  const lifted=await call(canonical+'/write-ceiling',{mode:'inherit',expectedVersion:workspaceDone.version,clientRequestId:randomUUID()});
  assert.equal(lifted.writeCeiling,'inherit');
  await call(canonical+'/messages',{...send(lifted.version,'Use the ordinary selected mode after explicit removal.'),permissionMode:'ask'});
  const ordinary=await wait(4);
  assert.equal((await nativeCalls())[2].approvalPolicy,'on-request');
  assert.equal(ordinary.turns[3].writeCeiling,undefined);
  await call(canonical+'/messages',{...acpDraft,expectedVersion:ordinary.version});
  const switched=await wait(5);
  assert.equal(switched.turns[4].agentId,'antigravity');
  assert.equal((await nativeCalls()).filter(e=>e.method==='session/prompt').length,1);

  const editor=await call('/api/sessions',{agentId:'antigravity',projectId:project.id,clientRequestId:randomUUID()});
  const editorCanonical='/api/conversations/'+editor.conversationId;
  const editorLegacy='/api/agent-conversations/'+editor.threadId;
  const editorTimeline=()=>call(editorCanonical+'/timeline');
  const startEditor=await editorTimeline();
  const editorCap=await call(editorCanonical+'/write-ceiling',{mode:'workspace',expectedVersion:startEditor.version,clientRequestId:randomUUID()});
  assert.equal(editorCap.activeAgentId,'antigravity');
  assert.equal((await call(editorLegacy)).turns.length,0);
  const editorBypass=await call(editorLegacy+'/messages',{text:'Do not start the old editor writer.',clientRequestId:randomUUID()},409);
  assert.equal(editorBypass.code,'CONVERSATION_USE_CANONICAL_WRITER');
  await call(editorCanonical+'/messages',send(editorCap.version,'Start the linked Codex binding with the existing cap.'));
  const linked=await wait(1,'completed',editorTimeline);
  assert.equal(linked.activeAgentId,'codex');
  assert.equal(linked.turns[0].configured.writeScope,'workspace');
  assert.equal(linked.turns[0].configured.approval,'none');
  assert.equal(linked.turns[0].writeCeiling,'workspace');
  const linkedWire=(await nativeCalls()).at(-1);
  assert.notEqual(linkedWire.sessionId,created.threadId);
  assert.equal(linkedWire.approvalPolicy,'never');
  assert.deepEqual(linkedWire.sandboxPolicy,second.sandboxPolicy);
  const management=(await call(editorCanonical+'/management')).management;
  assert.equal((await call(editorCanonical+'/management',{field:'archived',value:true,expectedVersion:management.version,clientRequestId:randomUUID()})).status,'applied');
  const archived=await editorTimeline();
  assert.equal(archived.canSend,false);
  assert.equal((await call(editorCanonical+'/write-ceiling',{mode:'inherit',expectedVersion:archived.version,clientRequestId:randomUUID()},409)).code,'CONVERSATION_ARCHIVED');
});
