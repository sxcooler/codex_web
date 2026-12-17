import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {execFile,type ChildProcess} from 'node:child_process';
import {realpath,writeFile} from 'node:fs/promises';
import {promisify} from 'node:util';
import {isAbsolute,join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {initializeAuth} from '../src/server/auth.ts';
import {startServer} from '../src/server/main.ts';
import {antigravityUserHome,resolveAntigravityCli} from '../src/adapters/antigravity/cli.ts';
import {agyQaCommand,inspectAgyQaCli,prepareAgyQaCleanup} from './fixtures/real-agy-qa.ts';
import {withRealCliQa,type RealCliQa} from './fixtures/real-cli-qa.ts';

// Keep the installed CLI and its login. Each run owns its Web data, port and project.
const windows=process.platform==='win32';
const envKeys=['WEB_DATA_DIR','WORK_ROOT','WEB_ORIGIN','PORT'];
const previousEnv=Object.fromEntries(envKeys.map(key=>[key,process.env[key]]));
async function verifyAgy(qa:RealCliQa){
  const {root,portable,dataDir,workRoot,port,origin}=qa;
  Object.assign(process.env,{WEB_DATA_DIR:dataDir,WORK_ROOT:workRoot,WEB_ORIGIN:origin,PORT:String(port)});
  const cli=await resolveAntigravityCli();
  assert.ok(cli,'The installed agy CLI is unavailable');
  const agy=cli.file,home=antigravityUserHome(cli.env);
  assert.ok(home&&isAbsolute(home),'The installed agy CLI user directory is unavailable');
  const runAgy=agyQaCommand(cli,workRoot);
  const version=await inspectAgyQaCli(runAgy);
  const password=randomUUID()+randomUUID();
  await initializeAuth(dataDir,password);
  console.log(JSON.stringify({platform:process.platform,entry:portable?'portable':'source',version,root}));
  if(portable)await writeFile(join(dataDir,'config.json'),JSON.stringify({workRoot,port,origin,background:true}));
  const launch=()=>{
    if(!portable){
      let app:Awaited<ReturnType<typeof startServer>>|undefined;
      return qa.startWeb(async()=>{app=await startServer(false,false);},async()=>{if(app){await app.maintenance.beginMaintenance();await app.close();}});
    }
    const node=join(portable,'runtime',windows?'node.exe':'node');
    const control=(arg:string)=>promisify(execFile)(node,['scripts/portable.ts',arg,'--no-browser'],{cwd:portable,windowsHide:true,timeout:60000});
    return qa.startWeb(async()=>{await control('--background');},async()=>{await control('--stop');});
  };
  await launch();
  let external:Promise<{stdout:string}>&{child:ChildProcess}|undefined;
  let cleanup:Awaited<ReturnType<typeof prepareAgyQaCleanup>>|undefined;
  let settleOwnTurn:(()=>Promise<void>)|undefined;
  let ownConversationId:string|undefined;
  try{
    const auth=await fetch(origin+'/api/auth/session');assert.equal(auth.status,200);
    const cookies=(response:Response)=>response.headers.getSetCookie().map(line=>line.split(';')[0]).join('; ');
    const {csrfToken}=await auth.json() as {csrfToken:string};
    const headers={origin,'content-type':'application/json','x-csrf-token':csrfToken,cookie:cookies(auth)};
    const request=async(url:string,payload?:object)=>{
      const response=await fetch(origin+url,{method:payload?'POST':'GET',body:payload?JSON.stringify(payload):undefined,headers:payload?headers:{cookie:headers.cookie}});
      const body=await response.text(),data=JSON.parse(body);
      if(url==='/api/sessions'&&payload){
        const id=data.conversationId??data.partial?.conversationId;
        if(typeof id==='string'&&/^[a-f0-9-]{36}$/i.test(id))ownConversationId=id;
      }
      assert.equal(response.status,200,url+' '+data.code);
      return {body,json:()=>data,cookies:cookies(response)};
    };
    settleOwnTurn=async()=>{
      if(!ownConversationId)return;
      const path='/api/conversations/'+ownConversationId;
      let cancelled=false;
      for(let count=0;count<160;count++){
        const timeline=(await request(path+'/timeline')).json(),turn=timeline.turns.at(-1);
        if(!turn||['completed','failed','cancelled','unknown'].includes(turn.status))return;
        if(!cancelled&&turn.status==='running'&&turn.deliveryState==='received'){
          await request(path+'/cancel',{turnId:turn.id,clientRequestId:randomUUID(),expectedVersion:timeline.version});
          cancelled=true;
        }
        await delay(250);
      }
      throw Error('Could not settle the QA conversation before cleanup');
    };
    const login=await request('/api/auth/login',{password});
    headers.cookie+='; '+login.cookies;
    const agents=(await request('/api/agents')).json().agents;
    assert.ok(agents.some((a:any)=>a.id==='antigravity'&&a.available),'The installed agy CLI is unavailable');
    assert.deepEqual(agents.find((a:any)=>a.id==='antigravity').permissionModes,['ask','accept-edits','auto','full-access']);
    const {project}= (await request('/api/projects',{name:'QA',folderName:'qa',projectOnly:true,clientRequestId:randomUUID()})).json();
    const projectPath=join(workRoot,'qa');
    assert.equal(await realpath(project.path),projectPath);
    cleanup=await prepareAgyQaCleanup({workRoot,cwd:projectPath,store:join(home,'.gemini','antigravity-cli'),dataDir,
      run:async args=>(await runAgy(args,projectPath)).stdout});
    qa.registerNativeCleanup(cleanup.remove);
    await writeFile(join(projectPath,'verification.txt'),'Synthetic workspace fixture');
    const workspace='/api/projects/'+project.id;
    assert.match((await request(workspace+'/files/content?path=verification.txt')).body,/Synthetic workspace fixture/);
    await request(workspace+'/git/status');
    console.log('login, installed agy, local Git project: passed');
    const models='/api/agents/antigravity/models?mode=discovery&projectId='+project.id;
    const catalog=(await request(models)).json();
    const fresh=(await request(models+'&refresh='+Date.now())).json();
    console.log(JSON.stringify({catalog:catalog.models.length,refreshed:fresh.models.length,failure:fresh.discovery?.failure}));
    assert.ok(fresh.models.length>0,'The installed agy CLI returned no selectable models');
    const selection=fresh.models.find((entry:{id:string})=>entry.id===fresh.defaultModel)??fresh.models[0];
    const model=selection.id,effort=selection.efforts?.includes(fresh.defaultEffort)?fresh.defaultEffort:selection.efforts?.[0];
    await request('/api/sessions',{agentId:'antigravity',projectId:project.id,clientRequestId:randomUUID(),model,effort,permissionMode:'auto',prompt:'Use your terminal tool to run git status --short, then separately run git diff --stat in this directory. Reply with OK.'});
    assert.ok(ownConversationId);
    const path='/api/conversations/'+ownConversationId;
    const terminal=async(n:number)=>{
      for(let count=0;count<120;count++){
        const timeline=(await request(path+'/timeline')).json(),turn=timeline.turns.at(-1);
        if(timeline.turns.length>=n&&turn?.status==='completed')return timeline;
        assert.ok(!['failed','cancelled','unknown'].includes(turn?.status),'Turn '+turn?.status+': '+(turn?.error??'no native error detail'));
        await delay(500);
      }
      throw Error('Timed out waiting for a confirmed native turn');
    };
    const first=(await terminal(1)).turns.at(-1);
    assert.match(first.reply,/OK/i);
    console.log(JSON.stringify({auto:'completed',tools:first.toolSteps?.length,approvals:first.permissionHistory?.length??0}));
    external=promisify(execFile)(agy,['-p','Reply with INDEPENDENT_OK. Do not use tools.','--output-format','json'],
      {cwd:projectPath,windowsHide:true,encoding:'utf8',timeout:120000,maxBuffer:1024*1024});
    external.child.stdin?.end();
    void external.catch(()=>{});
    await delay(100);
    assert.equal(external.child.exitCode,null);
    await qa.stopWeb();
    assert.equal(external.child.exitCode,null,'External CLI remained active after Web shutdown');
    await launch();
    const outside=JSON.parse((await external).stdout);
    cleanup.recordExternal(outside.conversation_id);
    assert.equal(outside.status,'SUCCESS');assert.match(JSON.stringify(outside),/INDEPENDENT_OK/);
    console.log('independent native CLI survived Web shutdown and returned SUCCESS');
    const restored=await terminal(1);
    await request(path+'/messages',{agentId:'antigravity',text:'Reply with OK again.',clientRequestId:randomUUID(),expectedVersion:restored.version,model,effort,permissionMode:'accept-edits'});
    const second=await terminal(2);assert.match(second.turns.at(-1).reply,/OK/i);
    console.log('two confirmed native turns with the same Web ID across an idle Web restart: passed');
    const send=(text:string,expectedVersion:number,permissionMode='ask')=>request(path+'/messages',{agentId:'antigravity',text,clientRequestId:randomUUID(),expectedVersion,model,effort,permissionMode});
    await send('Use your terminal tool once to execute git status --short in this working directory. Then reply DONE.',second.version);
    let approval=false;
    for(let count=0;count<240;count++){
      const timeline=(await request(path+'/timeline')).json(),turn=timeline.turns.at(-1);
      if(turn?.permission&&!approval){
        const option=turn.permission.options.find((o:{id:string;label:string})=>/reject|deny|decline/i.test(o.id+' '+o.label)&&!/always/i.test(o.id+' '+o.label));
        assert.ok(option,'Native peer did not offer a one-time decline');
        const check=(await request('/api/runtime/restart-check')).json();assert.equal(check.canRestart,false);
        await request(path+'/permissions',{turnId:turn.id,requestId:turn.permission.id,optionId:option.id,clientRequestId:randomUUID(),expectedVersion:timeline.version});
        approval=true;
      }
      if(timeline.turns.length===3&&['completed','failed','cancelled'].includes(turn.status))break;
      await delay(250);
    }
    const third=(await request(path+'/timeline')).json();
    console.log(JSON.stringify({observedApproval:approval,third:third.turns.at(-1)?.status}));
    assert.ok(approval,'The native CLI completed without offering an approval');
    assert.equal(third.turns.at(-1)?.status,'completed');
    await send('Use your terminal tool to run git status --short in this project before replying. Then list fifty short original phrases.',third.version);
    let cancelled=false;
    for(let count=0;count<240;count++){
      const timeline=(await request(path+'/timeline')).json(),turn=timeline.turns.at(-1);
      if(timeline.turns.length===4&&turn.status==='running'&&(turn.permission||turn.deliveryState==='received')&&!cancelled){
        await request(path+'/cancel',{turnId:turn.id,clientRequestId:randomUUID(),expectedVersion:timeline.version});
        cancelled=true;
      }
      if(timeline.turns.length===4&&['cancelled','completed','failed'].includes(turn.status)){
        console.log(JSON.stringify({cancelRequested:cancelled,terminal:turn.status}));assert.equal(turn.status,'cancelled');break;
      }
      await delay(250);
    }
    assert.equal((await request(path+'/timeline')).json().turns.at(-1).status,'cancelled');
    assert.ok(cancelled,'No cancel request was acknowledged');
    const afterCancel=(await request(path+'/timeline')).json();
    await send('Use your terminal tool to execute git status --short, then use it separately for git diff --stat. Read verification.txt and use the file editor to append a new line containing QA_DONE to verification.txt. Reply DONE.',afterCancel.version,'full-access');
    const fifth=(await terminal(5)).turns.at(-1);
    assert.equal(fifth.configured.permissionMode,'full-access');
    assert.match((await request(workspace+'/files/content?path=verification.txt')).body,/QA_DONE/);
    const history=fifth.permissionHistory??[];
    assert.ok(history.every((item:any)=>item.automatic&&item.decision==='allow_once'&&item.response==='written'));
    console.log(JSON.stringify({fullAccess:'completed',tools:fifth.toolSteps?.length,automatic:history.length}));
  }catch(error){
    try{await settleOwnTurn?.();}catch(settleError){throw new AggregateError([error,settleError],'Real agy QA failed and its turn could not be settled');}
    throw error;
  }finally{
    if(external){
      if(external.child.exitCode===null&&external.child.signalCode===null)external.child.kill();
      const stdout=await external.then(result=>result.stdout,error=>typeof error?.stdout==='string'?error.stdout:undefined);
      if(stdout)try{cleanup?.recordExternal(JSON.parse(stdout).conversation_id);}
      catch{/* Without a verified native ID, cleanup retains unmatched history. */}
    }
  }
}

try{await withRealCliQa({portableDir:process.env.PROVIDER_QA_PORTABLE_DIR},verifyAgy);}finally{
  for(const key of envKeys){const value=previousEnv[key];if(value===undefined)delete process.env[key];else process.env[key]=value;}
}
