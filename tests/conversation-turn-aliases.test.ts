import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import test from 'node:test';
import {nativeConversationScope} from '../src/codex/runtime.ts';
import type {ConversationDriver} from '../src/orchestration/conversation-turns.ts';
import {openGreetingWeb,greetingPassword} from './fixtures/greeting-web.mjs';

test('the editor root owns its linked Codex alias, directory row and only Web writer',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'conversation-alias-test-')),origin='http://localhost:3000';
  let web:Awaited<ReturnType<typeof openGreetingWeb>>;
  t.after(async()=>{try{await web?.close();}finally{await rm(dir,{recursive:true,force:true});}});
  let linkedId='',earlyId='',starts=0;
  const rootDriver:ConversationDriver={
    inspect:async({binding,target})=>({scope:binding.scope,turns:target.turns??[]}),release:async()=>true,
    open:async()=>{throw Error('unexpected secondary editor');},run:async()=>{throw Error('unexpected editor call');},
  };
  const linkedDriver:ConversationDriver={
    validate:async selection=>{assert.equal(selection.permissionMode,'ask');},
    inspect:async({binding})=>({scope:binding.scope,account:binding.account,turns:[]}),release:async()=>true,
    open:async()=>{
      const created=await web.runtime.create({cwd:web.project.path,clientRequestId:randomUUID()});
      linkedId=created.threadId;
      // A separate client can discover a native thread in the interval before the binding is saved.
      earlyId=(await get('/api/conversation-aliases/native/'+linkedId)).conversationId;
      await get('/api/conversations/'+earlyId+'/timeline');
      const proof=await web.runtime.conversationAccount();
      assert.ok(proof.identity&&proof.current());
      return {scope:nativeConversationScope(created),account:proof.identity,nativeSessionId:linkedId};
    },
    run:async({events})=>{starts++;events.dispatch();events.receive({nativeTurnId:'linked-turn'});return {status:'completed',reply:'linked reply',received:true};},
  };
  web=await openGreetingWeb(dir,origin,undefined,{antigravity:rootDriver,codex:linkedDriver},{verifiedAccount:true});
  web.runtime.setViewerCount(1);
  const host={host:'localhost:3000'},session=await web.app.inject({url:'/api/auth/session',headers:host});
  const headers={...host,origin,'x-csrf-token':session.json().csrfToken,cookie:session.cookies.map(c=>c.name+'='+c.value).join('; ')};
  const post=(url:string,payload:object)=>web.app.inject({url,method:'POST',headers,payload});
  const login=await post('/api/auth/login',{password:greetingPassword});
  headers.cookie+='; '+login.cookies.map(c=>c.name+'='+c.value).join('; ');
  async function get(url:string){const res=await web.app.inject({url,headers});assert.equal(res.statusCode,200,res.body);return res.json();}
  const create=await post('/api/sessions',{agentId:'antigravity',projectId:web.project.id,prompt:'你好',clientRequestId:randomUUID()});
  assert.equal(create.statusCode,200,create.body);
  const root=create.json(),path='/api/conversations/'+root.conversationId;
  for(let n=0;n<100;n++){
    if((await get('/api'+root.conversationUrl)).turns[0]?.status==='completed')break;
    await delay(25);
  }
  const initial=await get(path+'/timeline');
  const sent=await post(path+'/messages',{expectedVersion:initial.version,clientRequestId:randomUUID(),agentId:'codex',text:'continue',permissionMode:'ask'});
  assert.equal(sent.statusCode,200,sent.body);
  let timeline=await get(path+'/timeline');
  for(let n=0;n<100&&timeline.turns.at(-1)?.status!=='completed';n++){await delay(25);timeline=await get(path+'/timeline');}
  assert.equal(timeline.turns.at(-1)?.reply,'linked reply');assert.equal(starts,1);
  assert.equal(timeline.bindings.find(binding=>binding.agentId==='codex')?.identity,'verified');
  assert.equal((await get('/api/conversation-aliases/native/'+linkedId)).conversationId,root.conversationId);
  assert.equal((await get('/api/conversations/'+earlyId)).conversationId,root.conversationId);
  const listing=await get('/api/sessions?directory=true&refresh=true');
  assert.equal(listing.data.length,1);assert.equal(listing.data[0].conversationId,root.conversationId);
  assert.equal(listing.data[0].workspaceId,web.project.id);assert.equal(listing.data[0].agentId,'codex');
  for(const url of ['/api/sessions/'+linkedId+'/messages','/api'+root.conversationUrl+'/messages']){
    const rejected=await post(url,{text:'second writer',clientRequestId:randomUUID()});
    assert.equal(rejected.statusCode,409,rejected.body);assert.equal(rejected.json().code,'CONVERSATION_USE_CANONICAL_WRITER');
  }
  for(const [url,payload] of [
    ['/api/conversations/'+earlyId+'/management',{field:'favorite',value:true,expectedVersion:0,clientRequestId:randomUUID()}],
    ['/api/conversations/'+earlyId+'/messages',{agentId:'codex',text:'stale bookmark',expectedVersion:0,clientRequestId:randomUUID()}],
    ['/api/sessions/'+linkedId+'/archive',{}],
  ] as const){
    const stale=await post(url,payload);
    assert.equal(stale.statusCode,409,stale.body);assert.equal(stale.json().code,'CONVERSATION_ALIAS_MOVED');
    assert.equal(stale.json().canonicalUrl,root.canonicalUrl);
  }
  assert.equal(starts,1);
});
