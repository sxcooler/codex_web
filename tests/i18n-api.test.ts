import test from 'node:test';
import assert from 'node:assert/strict';
import {api} from '../src/web/api.ts';
import {formatDisplayError} from '../src/web/i18n/errors.ts';

test('runtime exit, cleanup and maintenance have distinct localized reasons with intact diagnostics',()=>{
 const reasons=[
  ['RUNTIME_EXIT_UNCONFIRMED',/进程退出/,/process to exit/i],
  ['RUNTIME_CLEANUP_PENDING',/清理/,/cleanup/i],
  ['RUNTIME_UPDATING',/维护/,/maintenance/i],
  ['RUNTIME_TURN_REJECTED',/发送请求/,/send request/i],
 ] as const;
 for(const [code,zh,en] of reasons){
  const error={message:'native detail',data:{code,detail:'native diagnostic'}};
  assert.match(formatDisplayError(error,'zh-CN'),zh);
  assert.match(formatDisplayError(error,'en'),en);
  assert.equal(error.data.detail,'native diagnostic');
 }
});

test('transport errors change display language without changing uncertainty, raw diagnostics or retry count',async t=>{
 let calls=0;
 t.mock.method(globalThis,'fetch',async()=>{calls++;throw new TypeError('Failed to fetch');});
 await assert.rejects(api('/sessions/thread/messages',{}),(error:any)=>{
  assert.match(error.message,/提交结果待核实/);assert.equal(error.status,undefined);
  assert.match(formatDisplayError(error,'en'),/submission result is unconfirmed/);return true;
 });assert.equal(calls,1);
 t.mock.method(globalThis,'fetch',async()=>new Response('{broken',{status:502}));
 await assert.rejects(api('/sessions/thread/messages',{}),(error:any)=>{
  assert.equal(error.status,502);assert.match(formatDisplayError(error,'en'),/JSON \(502\).*unconfirmed/);return true;
 });
});

test('a confirmed native input limit is translated without trusting unrecognized rejection details',()=>{
 const rejected={code:'RUNTIME_TURN_REJECTED',nativeReason:'inputTooLarge'};
 assert.match(formatDisplayError({data:rejected},'zh-CN'),/输入过长/);
 assert.match(formatDisplayError({data:rejected},'en'),/input.*too long/i);
 const generic=formatDisplayError({data:{code:rejected.code}},'en');
 assert.equal(formatDisplayError({data:{...rejected,nativeReason:'raw private text'}},'en'),generic);
 assert.equal(formatDisplayError({data:{...rejected,code:'RUNTIME_RESULT_UNKNOWN'},message:'Still unconfirmed'},'en'),'Still unconfirmed');
});

test('narrow coded errors translate while native payload and partial result remain exact',async t=>{
 const payload={error:'native diagnostic 原文',code:'RUNTIME_RESULT_UNKNOWN',partial:{threadId:'known-thread'}};
 t.mock.method(globalThis,'fetch',async()=>new Response(JSON.stringify(payload),{status:504}));
 await assert.rejects(api('/sessions/thread'),(error:any)=>{
  assert.equal(formatDisplayError(error,'en'),payload.error);assert.deepEqual(error.data,payload);assert.equal(error.status,504);return true;
 });
 t.mock.method(globalThis,'fetch',async()=>new Response(JSON.stringify({error:'Invalid credentials',code:'AUTH_INVALID_CREDENTIALS'}),{status:401}));
 await assert.rejects(api('/auth/login',{}),(error:any)=>{assert.equal(error.message,'Invalid credentials');assert.equal(formatDisplayError(error,'en'),'Incorrect password. Please retry.');return true;});
});

test('a previous login’s late 401 cannot invalidate the current login',async t=>{
 const browser=new EventTarget();let lost=0;
 browser.addEventListener('auth-lost',()=>lost++);
 const previousWindow=Object.getOwnPropertyDescriptor(globalThis,'window');
 Object.defineProperty(globalThis,'window',{value:browser,configurable:true});
 t.after(()=>{if(previousWindow)Object.defineProperty(globalThis,'window',previousWindow);else Reflect.deleteProperty(globalThis,'window');});
 let finishOld!:(response:Response)=>void;
 const denied=()=>Response.json({error:'Authentication required'},{status:401});
 t.mock.method(globalThis,'fetch',async (path:string)=>{
  if(path==='/api/project-catalog/old/retry')return new Promise<Response>(resolve=>{finishOld=resolve;});
  if(path==='/api/auth/login')return Response.json({authenticated:true});
  return denied();
 });
 const oldRetry=api('/project-catalog/old/retry',{});
 await api('/auth/login',{password:'test-password'});
 finishOld(denied());
 await assert.rejects(oldRetry,{status:401});
 assert.equal(lost,0);
 await assert.rejects(api('/project-catalog'),{status:401});
 assert.equal(lost,1);
});
