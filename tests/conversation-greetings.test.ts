import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {greetingPassword,openGreetingWeb} from './fixtures/greeting-web.mjs';

test('both agents answer 你好 through the Web API and reopen from the same project directory',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'conversation-greeting-')),origin='http://localhost:3000';
  let web:Awaited<ReturnType<typeof openGreetingWeb>>|undefined;
  t.after(async()=>{try{await web?.close();}finally{await rm(dir,{recursive:true,force:true});}});
  web=await openGreetingWeb(dir,origin);
  web.runtime.setViewerCount(1);
  const host={host:'localhost:3000'};
  const token=await web.app.inject({url:'/api/auth/session',headers:host});
  const headers={...host,origin,'x-csrf-token':token.json().csrfToken,cookie:token.cookies.map(c=>c.name+'='+c.value).join('; ')};
  const login=await web.app.inject({url:'/api/auth/login',method:'POST',headers,payload:{password:greetingPassword}});
  assert.equal(login.statusCode,200,login.body);
  headers.cookie+='; '+login.cookies.map(c=>c.name+'='+c.value).join('; ');
  const read=async(url:string)=>{
    const res=await web.app.inject({url,headers});
    assert.equal(res.statusCode,200,res.body);
    return res.json();
  };
  const creations=new Map<string,{threadId:string;conversationId:string;canonicalUrl:string}>();
  for(const agentId of ['codex','antigravity']){
    const payload={agentId,projectId:web.project.id,prompt:'你好',clientRequestId:randomUUID()};
    const result=await web.app.inject({url:'/api/sessions',method:'POST',headers,payload});
    assert.equal(result.statusCode,200,result.body);
    creations.set(agentId,result.json());
  }
  const directory=await read('/api/sessions?directory=true&refresh=true');
  assert.equal(directory.data.length,2);
  for(const row of directory.data){
    assert.equal(row.workspaceId,web.project.id);
    const created=creations.get(row.agentId);
    assert.equal(row.id,created?.threadId);
    assert.equal(row.name,'你好');
    assert.match(row.canonicalUrl??'',/^\/conversations\/[0-9a-f-]{36}$/i);
    assert.equal(row.canonicalUrl,created?.canonicalUrl);
    assert.equal(row.conversationId,created?.conversationId);
    const binding=await read('/api'+row.canonicalUrl);
    const alias=await read('/api/conversation-aliases/'+row.source+'/'+encodeURIComponent(row.id));
    assert.equal(alias.conversationId,binding.conversationId);
    assert.equal(binding.conversationId,row.conversationId);
    assert.equal(binding.sourceId,row.id);
    assert.equal(binding.legacyUrl,row.conversationUrl);
    const url='/api'+binding.legacyUrl;
    let completed=false;
    for(let attempt=0;attempt<60;attempt++){
      const snap=await read(url);
      const turns=row.source==='native'?snap.thread.turns:snap.turns;
      assert.ok(turns.length<=1,'a single greeting must produce only one turn');
      const turn=turns[0];
      if(turn?.status==='completed'){
        const reply=row.source==='native'?turn.items.find((item:any)=>item.type==='agentMessage')?.text:turn.reply;
        assert.equal(reply,row.source==='native'?'你好，来自 Codex。':'你好，来自 Antigravity。');
        completed=true;
        break;
      }
      assert.notEqual(turn?.status,'failed',JSON.stringify(turn));
      await delay(50);
    }
    assert.ok(completed,'expected terminal reply from '+row.agentId);
  }
  assert.deepEqual(directory.data.map((row:{agentId:string})=>row.agentId).sort(),['antigravity','codex']);
});
