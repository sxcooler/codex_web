import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import test from 'node:test';
import {Runtime} from '../src/codex/runtime.ts';

test('account RPCs keep credentials private, allow CLI upgrades and recheck identity before consume',async t=>{
  const runtime=new Runtime({executable:process.execPath,cwd:process.cwd()});
  t.after(()=>runtime.close());
  const calls:Array<{method:string;params:any}>=[];
  let accountId='native-account',throwConsume=false,missingMethod=false;
  const exited=Promise.withResolvers<void>();
  const server={whenExited:()=>exited.promise,close:async()=>{exited.resolve();},request:async(method:string,params:any)=>{calls.push({method,params});if(method==='account/read')return {account:{type:'chatgpt',email:'private@example.test',planType:'plus'}};if(method==='account/rateLimits/read')return {accountId};if(method==='account/rateLimitResetCredit/consume'){if(missingMethod)throw Object.assign(Error('Method not found'),{code:-32601});if(throwConsume)throw Error('private native diagnostic');return {outcome:'reset'};}throw Error(method);}};
  (runtime as any).server=server;(runtime as any).initializeInfo={userAgent:'codex_remote_web/0.153.4 (fixture)'};
  t.mock.method(runtime as any,'getServer',async()=>server);
  const identity=await runtime.accountIdentity();assert.equal(identity.resetProtocol,true);assert.match(identity.identity,/^[a-f0-9]{64}$/);assert.ok(!JSON.stringify(identity).includes('private'));
  const expected=createHash('sha256').update(accountId).digest('hex'),input={creditId:'credit',idempotencyKey:'034886c2-4676-454c-bf02-99b705862906'};
  assert.deepEqual(await runtime.consumeAccountReset(input,expected),{outcome:'reset'});
  assert.deepEqual(calls.slice(-2),[{method:'account/rateLimits/read',params:{}},{method:'account/rateLimitResetCredit/consume',params:input}]);
  accountId='other-account';await assert.rejects(runtime.consumeAccountReset(input,expected),{code:'RUNTIME_ACCOUNT_CHANGED'});assert.equal(calls.filter(c=>c.method.endsWith('/consume')).length,1);
  accountId='native-account';
  for(const version of ['codex_remote_web/0.156.1','codex_remote_web/0.153.4-beta','codex_remote_web/0.200.0 (client 0.153.4)']){
    (runtime as any).initializeInfo.userAgent=version;
    assert.equal((await runtime.accountIdentity()).resetProtocol,true);
    assert.deepEqual(await runtime.consumeAccountReset(input,expected),{outcome:'reset'});
    assert.deepEqual(calls.at(-1),{method:'account/rateLimitResetCredit/consume',params:input});
  }
  (runtime as any).initializeInfo.userAgent='codex_remote_web/0.153.4 (fixture)';accountId='native-account';throwConsume=true;
  await assert.rejects(runtime.consumeAccountReset(input,expected),(e:any)=>e.code==='RUNTIME_RESULT_UNKNOWN'&&!e.message.includes('private'));
  missingMethod=true;
  await assert.rejects(runtime.consumeAccountReset(input,expected),{code:'RUNTIME_ACCOUNT_UNSUPPORTED'});
  assert.ok(calls.every(c=>c.method.startsWith('account/')),'usage must never open threads or start model tasks');
});

test('verified workspace and user scope survive native restart and distinguish workspace and principal changes',async t=>{
  const runtime=new Runtime({executable:process.execPath,cwd:process.cwd()});
  const account={type:'chatgpt',email:'private@example.test',planType:'plus'};
  let workspaceRouting:any={chatgptAccountId:'workspace-a',backendOrigin:'https://workspace.example.test'};
  t.mock.method(runtime as any,'call',async()=>({account,workspaceRouting}));
  const initial=await runtime.accountIdentity();
  (runtime as any).epoch='new-native-process';
  assert.deepEqual(await runtime.accountIdentity(),initial);
  assert.equal((initial as any).quotaAccountId,createHash('sha256').update('workspace-a').digest('hex'));
  account.email='another@example.test';assert.notEqual((await runtime.accountIdentity()).identity,initial.identity);
  account.email='private@example.test';workspaceRouting.chatgptAccountId='workspace-b';assert.notEqual((await runtime.accountIdentity()).identity,initial.identity);
  workspaceRouting.chatgptAccountId='workspace-a';workspaceRouting.backendOrigin='https://another.example.test';assert.notEqual((await runtime.accountIdentity()).identity,initial.identity);
  workspaceRouting=null;const legacy=await runtime.accountIdentity();(runtime as any).epoch='next';assert.notEqual((await runtime.accountIdentity()).identity,legacy.identity);
  assert.equal((legacy as any).quotaAccountId,undefined);
  assert.ok(!JSON.stringify(initial).includes('private')&&!JSON.stringify(initial).includes('workspace-a'));
});
