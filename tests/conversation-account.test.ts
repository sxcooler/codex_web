import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import test,{type TestContext} from 'node:test';
import {Runtime} from '../src/adapters/codex/runtime.ts';

type Read={user:string|null;update?:boolean;replaceProcess?:boolean};
function account(t:TestContext,reads:Read[]){
  const runtime=new Runtime({executable:process.execPath,cwd:process.cwd()});
  const native=runtime as any;
  let calls=0;
  const update=()=>native.onNotification({method:'account/updated',params:{authMode:'chatgpt'}});
  t.mock.method(native,'getServer',async()=>({}));
  t.mock.method(native,'call',async(method:string,params:unknown)=>{
    assert.equal(method,'account/read');
    assert.deepEqual(params,{refreshToken:false});
    const change=reads[calls++];
    assert.ok(change,'Unexpected additional native request');
    if(change.replaceProcess)native.epoch=randomUUID();
    if(change.update)update();
    return {userId:change.user,account:{type:'chatgpt',email:'same@example.test'},
      workspaceRouting:{chatgptAccountId:'synthetic-workspace',backendOrigin:'https://example.test'}};
  });
  t.after(()=>runtime.close());
  return {runtime,update,calls:()=>calls};
}

test('a cold account notification permits one read-only recheck when both stable identities match',async t=>{
  const f=account(t,[{user:'a',update:true},{user:'a'}]);
  const result=await f.runtime.conversationAccount();
  assert.match(result.identity!,/^account-v2:[0-9a-f]{64}$/);
  assert.equal(f.calls(),2);
  assert.equal(result.current(),true);
  f.update();assert.equal(result.current(),false);
});

test('changes of account, unreadable identity, native process or revision prevent a stale proof',async t=>{
  for(const [name,reads,count] of [
    ['different users',[{user:'a',update:true},{user:'b'}],2],
    ['indeterminate',[{user:null,update:true}],1],
    ['new process',[{user:'a',replaceProcess:true}],1],
    ['repeated updates',[{user:'a',update:true},{user:'a',update:true}],2],
  ] as const){
    await t.test(name,async child=>{
      const f=account(child,[...reads]);
      await assert.rejects(f.runtime.conversationAccount(),{code:'CONVERSATION_BINDING_CHANGED'});
      assert.equal(f.calls(),count);
    });
  }
});

test('a stable first read retains the single-call path for verified and unknown accounts',async t=>{
  const f=account(t,[{user:'a'},{user:null}]);
  assert.ok((await f.runtime.conversationAccount()).identity);
  assert.equal((await f.runtime.conversationAccount()).identity,undefined);
  assert.equal(f.calls(),2);
});
