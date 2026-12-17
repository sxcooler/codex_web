import assert from 'node:assert/strict';
import {createServer} from 'node:net';
import {mkdir,mkdtemp,readFile,rm,writeFile,chmod} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {setTimeout as delay} from 'node:timers/promises';
import {delimiter,dirname,join} from 'node:path';
import {fileURLToPath} from 'node:url';
import childProcess from 'node:child_process';
import test from 'node:test';
import {startServer} from '../src/server/main.ts';
import {initializeAuth} from '../src/server/auth.ts';

for(const installation of ['zero','antigravity','custom','codex'] as const){
  test('production startup with '+installation+' installed',async t=>{
    const root=await mkdtemp(join(tmpdir(),'provider-start-'));
    const data=join(root,'web'),work=join(root,'work'),bin=join(root,'bin'),home=join(root,'home');
    await Promise.all([data,work,bin,home].map(path=>mkdir(path)));
    const socket=createServer();
    await new Promise<void>(resolve=>socket.listen(0,'127.0.0.1',resolve));
    const address=socket.address(); assert.ok(address&&typeof address!=='string');
    const port=address.port,host='localhost:'+port,origin='http://'+host;
    await new Promise<void>(resolve=>socket.close(()=>resolve()));
    const native=join(bin,process.platform==='win32'?'codex.exe':'codex');
    const gitPath=childProcess.execFileSync(process.platform==='win32'?'where.exe':'which',['git'],{encoding:'utf8'}).trim().split(/\r?\n/)[0];
    const env={WEB_DATA_DIR:data,WORK_ROOT:work,WEB_ORIGIN:origin,PORT:String(port),PATH:[bin,dirname(gitPath)].join(delimiter),CODEX_BIN:native,CODEX_HOME:join(home,'codex'),CODEX_SQLITE_HOME:join(home,'sqlite'),USERPROFILE:home,HOME:home,LOCALAPPDATA:home};
    const saved=Object.fromEntries(Object.keys(env).map(key=>[key,process.env[key]]));
    Object.assign(process.env,env);
    let app:Awaited<ReturnType<typeof startServer>>|undefined;
    t.after(async()=>{try{await app?.close();}finally{
      for(const [key,value] of Object.entries(saved))if(value===undefined)delete process.env[key];else process.env[key]=value;
      await rm(root,{force:true,recursive:true});
    }});
    const probes:string[][]=[];
    const spawnSync=childProcess.spawnSync;
    t.mock.method(childProcess,'spawnSync',function(file:string,args:string[],options:any){
      if(file===native){
        probes.push(args);
        if(installation==='codex')return {status:0,stdout:'codex-cli 0.160.12',stderr:''};
      }
      return spawnSync(file,args,options);
    });
    if(installation==='antigravity'||installation==='codex'){
      const file=installation==='codex'?native:join(bin,process.platform==='win32'?'agy.exe':'agy');
      await writeFile(file,'synthetic availability fixture');await chmod(file,0o700);
    }
    if(installation==='custom'){
      const file=fileURLToPath(new URL('./fixtures/foreground-acp-peer.mjs',import.meta.url));
      await writeFile(join(data,'foreground-agents.json'),JSON.stringify({agents:[{id:'paper-kite',label:'Paper Kite',command:process.execPath,args:[file,join(root,'wire.log')]}]}));
    }
    const password='independent-start-fixture-password';
    await initializeAuth(data,password);
    app=await startServer(false,false);
    const session=await app.inject({url:'/api/auth/session',headers:{host}});
    const headers={host,origin,'x-csrf-token':session.json().csrfToken,cookie:session.cookies.map(c=>c.name+'='+c.value).join('; ')};
    const login=await app.inject({method:'POST',url:'/api/auth/login',headers,payload:{password}});
    assert.equal(login.statusCode,200,login.body);
    headers.cookie+='; '+login.cookies.map(c=>c.name+'='+c.value).join('; ');
    const get=(url:string)=>app!.inject({url,headers});
    const post=(url:string,payload:object)=>app!.inject({method:'POST',url,headers,payload});
    const agents=(await get('/api/agents')).json().agents;
    assert.deepEqual(agents.filter((a:any)=>a.available).map((a:any)=>a.id),installation==='zero'?[]:[installation==='custom'?'paper-kite':installation]);
    if(installation==='codex')assert.equal((await get('/api/settings')).json().nativeAvailable,true);
    if(installation!=='codex'){
      assert.equal((await get('/api/models')).statusCode,503);
      assert.deepEqual(agents.find((a:any)=>a.id==='codex').operations.usage,{state:'unavailable',reason:'agent-unavailable'});
      assert.equal((await get('/api/account/usage')).statusCode,503);
      const created=await post('/api/projects',{name:'Local',folderName:'local'});assert.equal(created.statusCode,200,created.body);
      const catalog=(await get('/api/project-catalog')).json();
      assert.deepEqual(catalog.localProjects.map((p:any)=>p.id),[created.json().project.id]);
      assert.equal((await get('/api/sessions?directory=true')).json().sources.native,'unavailable');
      assert.equal((await get('/api/conversation-attention')).json().coverage.native,'unavailable');
      assert.equal((await get('/api/settings')).json().nativeAvailable,false);
      if(installation==='zero'){
        const local={name:'Workspace',folderName:'workspace',projectOnly:true,clientRequestId:'workspace-only-123'};
        const first=await post('/api/projects',local);
        assert.equal(first.statusCode,200,first.body);
        assert.equal(first.json().session,undefined);
        const replay=await post('/api/projects',local);
        assert.equal(replay.statusCode,200,replay.body);
        assert.equal(replay.json().project.id,first.json().project.id);
        assert.equal((await post('/api/projects',{...local,folderName:'different'})).statusCode,409);
        assert.equal((await post('/api/projects',{...local,initialPrompt:'unexpected'})).statusCode,400);
      }
      if(installation==='custom'){
        const turn={agentId:'paper-kite',name:'Second',folderName:'second',initialPrompt:'Hello',clientRequestId:'first-message-123'};
        const first=await post('/api/projects',turn);assert.equal(first.statusCode,200,first.body);
        const replay=await post('/api/projects',turn);assert.equal(replay.statusCode,200,replay.body);
        assert.equal(replay.json().project.id,first.json().project.id);
        assert.equal(replay.json().session.conversationId,first.json().session.conversationId);
        assert.equal((await post('/api/projects',{...turn,initialPrompt:'Changed'})).statusCode,409);
        let lastTurn;
        for(let attempt=0;attempt<100;attempt++){
          const timeline=await get('/api/conversations/'+first.json().session.conversationId+'/timeline');
          assert.equal(timeline.statusCode,200,timeline.body);
          lastTurn=timeline.json().turns.at(-1);
          if(lastTurn&&['completed','failed','cancelled','unknown'].includes(lastTurn.status))break;
          await delay(50);
        }
        assert.equal(lastTurn?.status,'completed',JSON.stringify(lastTurn));
        const wire=(await readFile(join(root,'wire.log'),'utf8')).trim().split('\n').map(line=>JSON.parse(line));
        assert.equal(wire.filter(event=>event.method==='session/prompt').length,1);
      }
    }
    assert.deepEqual(probes,installation==='codex'?[['--version']]:[]);
  });
}
