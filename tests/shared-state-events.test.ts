import assert from 'node:assert/strict';
import test from 'node:test';
import {forwardSharedState,sharedStateEvent,type SharedStateChange} from '../src/web/sharedState.ts';
import {api,invalidateAuthentication} from '../src/web/api.ts';

for(const order of ['http-first','ready-first'] as const)test(`versioned initial reads reconcile nonzero ready once, ${order}`,async t=>{
  const target=new EventTarget(),source=new EventTarget(),changes:SharedStateChange[]=[];
  const windowDescriptor=Object.getOwnPropertyDescriptor(globalThis,'window');
  Object.defineProperty(globalThis,'window',{configurable:true,value:target});
  t.after(()=>{if(windowDescriptor)Object.defineProperty(globalThis,'window',windowDescriptor);else Reflect.deleteProperty(globalThis,'window');});
  const pending=Promise.withResolvers<void>();
  t.mock.method(globalThis,'fetch',async(input:string)=>{
    await pending.promise;
    const version=input.includes('/sessions')?5:7;
    return Response.json({data:[]},{headers:{'x-codex-state-instance':'current','x-codex-state-version':String(version)}});
  });
  target.addEventListener(sharedStateEvent,event=>changes.push((event as CustomEvent<SharedStateChange>).detail));
  const detach=forwardSharedState(source as EventSource);t.after(detach);
  const read=Promise.all(['/projects','/project-catalog','/sessions?sortKey=updated_at','/account/usage'].map(path=>api(path)));
  const ready={instance:'current',projectCatalog:7,sessions:6,usage:7};
  if(order==='http-first'){pending.resolve();await read;}
  source.dispatchEvent(new MessageEvent('ready',{data:JSON.stringify(ready)}));
  pending.resolve();await read;
  assert.deepEqual(changes.map(change=>change.kind),['sessions'],'Only the list read before its change requires a second read');
  source.dispatchEvent(new MessageEvent('ready',{data:JSON.stringify(ready)}));
  source.dispatchEvent(new MessageEvent('usage-invalidated',{data:'{"generation":8}'}));
  assert.deepEqual(changes.map(change=>change.kind),['sessions','usage-invalidated']);
});

test('shared events ignore transport-only ready frames and malformed payloads, and stop forwarding after detach',t=>{
  const previous=Object.getOwnPropertyDescriptor(globalThis,'window'),target=new EventTarget(),source=new EventTarget(),changes:SharedStateChange[]=[];
  Object.defineProperty(globalThis,'window',{configurable:true,value:target});
  t.after(()=>{if(previous)Object.defineProperty(globalThis,'window',previous);else Reflect.deleteProperty(globalThis,'window');});
  target.addEventListener(sharedStateEvent,event=>changes.push((event as CustomEvent<SharedStateChange>).detail));
  const detach=forwardSharedState(source as EventSource);
  source.dispatchEvent(new Event('ready'));
  source.dispatchEvent(new MessageEvent('usage',{data:'{"accountId":"account-a","updatedAt":123}'}));
  source.dispatchEvent(new MessageEvent('sessions',{data:'invalid'}));
  source.dispatchEvent(new MessageEvent('sessions',{data:'{"revision":2}'}));
  source.dispatchEvent(new MessageEvent('usage-invalidated',{data:'{}'}));
  source.dispatchEvent(new MessageEvent('models',{data:'{"revision":3,"data":[{"model":"new-model"}]}'}));
  source.dispatchEvent(new MessageEvent('last-task-settings',{data:'{"revision":1,"lastUsed":{"model":"new-model","effort":"high"}}'}));
  source.dispatchEvent(new Event('error'));source.dispatchEvent(new Event('ready'));
  const failedSource=new EventTarget(),detachFailed=forwardSharedState(failedSource as EventSource);
  failedSource.dispatchEvent(new Event('error'));failedSource.dispatchEvent(new Event('ready'));
  assert.deepEqual(changes,[
    {kind:'usage',value:{accountId:'account-a',updatedAt:123}},
    {kind:'sessions',value:{revision:2}},
    {kind:'usage-invalidated',value:{}},
    {kind:'models',value:{revision:3,data:[{model:'new-model'}]}},
    {kind:'last-task-settings',value:{revision:1,lastUsed:{model:'new-model',effort:'high'}}},
  ]);
  detach();source.dispatchEvent(new Event('ready'));source.dispatchEvent(new MessageEvent('usage-error',{data:'{"message":"late"}'}));
  detachFailed();failedSource.dispatchEvent(new Event('ready'));
  assert.equal(changes.length,5);
});

test('a late ready frame from the previous server cannot restore that stream after restart',t=>{
  const original=Object.getOwnPropertyDescriptor(globalThis,'window'),target=new EventTarget();
  Object.defineProperty(globalThis,'window',{configurable:true,value:target});
  t.after(()=>{if(original)Object.defineProperty(globalThis,'window',original);else Reflect.deleteProperty(globalThis,'window');});
  const old=new EventTarget(),fresh=new EventTarget(),events:string[]=[];
  target.addEventListener(sharedStateEvent,event=>events.push((event as CustomEvent<SharedStateChange>).detail.kind));
  t.after(forwardSharedState(old as EventSource));t.after(forwardSharedState(fresh as EventSource));
  const ready=(source:EventTarget,instance:string)=>source.dispatchEvent(new MessageEvent('ready',{data:JSON.stringify({instance,projectCatalog:0,sessions:0,usage:0})}));
  ready(old,'before');ready(fresh,'after');events.length=0;
  ready(old,'before');
  old.dispatchEvent(new MessageEvent('usage',{data:'{"accountId":"previous"}'}));
  assert.deepEqual(events,[]);
});

test('an older stream cannot install its first ready after a newer stream',t=>{
  const original=Object.getOwnPropertyDescriptor(globalThis,'window'),target=new EventTarget();
  Object.defineProperty(globalThis,'window',{configurable:true,value:target});
  t.after(()=>{if(original)Object.defineProperty(globalThis,'window',original);else Reflect.deleteProperty(globalThis,'window');});
  const old=new EventTarget(),fresh=new EventTarget(),events:SharedStateChange[]=[];
  target.addEventListener(sharedStateEvent,event=>events.push((event as CustomEvent<SharedStateChange>).detail));
  t.after(forwardSharedState(old as EventSource));t.after(forwardSharedState(fresh as EventSource));
  const ready=(source:EventTarget,instance:string)=>source.dispatchEvent(new MessageEvent('ready',{data:JSON.stringify({instance,projectCatalog:0,sessions:0,usage:0})}));
  const usage=(source:EventTarget,accountId:string)=>source.dispatchEvent(new MessageEvent('usage',{data:JSON.stringify({accountId})}));
  ready(fresh,'current');usage(old,'old-without-ready');ready(old,'previous');usage(old,'old-account');usage(fresh,'current-account');
  assert.deepEqual(events,[{kind:'usage',value:{accountId:'current-account'}}]);
  ready(fresh,'next');usage(fresh,'next-account');
  assert.deepEqual(events.slice(1).map(event=>event.kind),['shared-state-reset','project-catalog-invalidated','sessions','usage-invalidated','usage']);
  assert.equal(events.at(-1)?.value.accountId,'next-account');
});

for(const result of ['failed','deferred','legacy'] as const)test(`first ready reconciles earlier usage after a ${result} read`,async t=>{
  const original=Object.getOwnPropertyDescriptor(globalThis,'window'),target=new EventTarget(),source=new EventTarget();
  Object.defineProperty(globalThis,'window',{configurable:true,value:target});
  t.after(()=>{if(original)Object.defineProperty(globalThis,'window',original);else Reflect.deleteProperty(globalThis,'window');});
  const events:string[]=[];let reads=0;
  t.mock.method(globalThis,'fetch',async()=>{
    if(++reads===1)return Response.json({accountId:'old'},{headers:{'x-codex-state-instance':'old','x-codex-state-version':'8'}});
    if(result==='failed')throw new Error('socket closed');
    return Response.json(result==='deferred'?{deferred:true}:{accountId:'legacy'});
  });
  target.addEventListener(sharedStateEvent,event=>events.push((event as CustomEvent<SharedStateChange>).detail.kind));
  t.after(forwardSharedState(source as EventSource));
  await api('/account/usage');
  if(result==='failed')await assert.rejects(api('/account/usage'));
  else await api('/account/usage');
  const ready=()=>source.dispatchEvent(new MessageEvent('ready',{data:JSON.stringify({instance:result==='legacy'?'old':'new',projectCatalog:0,sessions:0,usage:result==='legacy'?8:0})}));
  ready();ready();
  assert.deepEqual(events,['usage-invalidated']);
});

test('first ready reconciles a stale first session page even when a concurrent cursor page is current',async t=>{
  const original=Object.getOwnPropertyDescriptor(globalThis,'window'),target=new EventTarget(),source=new EventTarget();
  Object.defineProperty(globalThis,'window',{configurable:true,value:target});
  t.after(()=>{if(original)Object.defineProperty(globalThis,'window',original);else Reflect.deleteProperty(globalThis,'window');});
  const events:SharedStateChange[]=[],first=Promise.withResolvers<void>();
  t.mock.method(globalThis,'fetch',async(input:string)=>{
    const cursor=new URL(input,'http://localhost').searchParams.get('cursor');
    if(!cursor)await first.promise;
    return Response.json({data:[]},{headers:{'x-codex-state-instance':'live','x-codex-state-version':cursor?'7':'6'}});
  });
  target.addEventListener(sharedStateEvent,event=>events.push((event as CustomEvent<SharedStateChange>).detail));
  t.after(forwardSharedState(source as EventSource));
  const page=api('/sessions?sortKey=updated_at&recovery=foreground');
  const next=await api('/sessions?recovery=shared-update&cursor=more&sortKey=updated_at');
  assert.deepEqual(next.data,[]);
  const ready=()=>source.dispatchEvent(new MessageEvent('ready',{data:'{"instance":"live","projectCatalog":0,"sessions":7,"usage":0}'}));
  ready();assert.deepEqual(events,[]);
  first.resolve();await page;ready();
  assert.deepEqual(events,[{kind:'sessions',value:{generation:7,revision:7}}]);
});

test('a stale page from the previous session filter cannot invalidate the current list',async t=>{
  const original=Object.getOwnPropertyDescriptor(globalThis,'window'),target=new EventTarget(),source=new EventTarget();
  Object.defineProperty(globalThis,'window',{configurable:true,value:target});
  t.after(()=>{if(original)Object.defineProperty(globalThis,'window',original);else Reflect.deleteProperty(globalThis,'window');});
  const events:SharedStateChange[]=[],old=Promise.withResolvers<void>();
  t.mock.method(globalThis,'fetch',async(input:string)=>{
    const archived=input.includes('archived=true');
    if(!archived)await old.promise;
    return Response.json({data:[]},{headers:{'x-codex-state-instance':'live','x-codex-state-version':archived?'7':'6'}});
  });
  target.addEventListener(sharedStateEvent,event=>events.push((event as CustomEvent<SharedStateChange>).detail));
  t.after(forwardSharedState(source as EventSource));
  const previous=api('/sessions?cursor=old');
  await api('/sessions?archived=true');
  source.dispatchEvent(new MessageEvent('ready',{data:'{"instance":"live","projectCatalog":0,"sessions":7,"usage":0}'}));
  old.resolve();await previous;
  assert.deepEqual(events,[]);
});

test('first-ready page tracking stays bounded while preserving old authentication rejection',async t=>{
  const original=Object.getOwnPropertyDescriptor(globalThis,'window'),target=new EventTarget(),source=new EventTarget();
  Object.defineProperty(globalThis,'window',{configurable:true,value:target});
  t.after(()=>{if(original)Object.defineProperty(globalThis,'window',original);else Reflect.deleteProperty(globalThis,'window');});
  const events:SharedStateChange[]=[],late=Promise.withResolvers<void>();
  t.mock.method(globalThis,'fetch',async(input:string)=>{
    if(input.includes('cursor=overflow'))await late.promise;
    return Response.json({data:[]},{headers:{'x-codex-state-instance':'live','x-codex-state-version':'7'}});
  });
  target.addEventListener(sharedStateEvent,event=>events.push((event as CustomEvent<SharedStateChange>).detail));
  t.after(forwardSharedState(source as EventSource));
  await api('/sessions');
  await Promise.all(Array.from({length:70},(_,page)=>api('/sessions?cursor='+page)));
  const last=api('/sessions?cursor=overflow');
  const ready=()=>source.dispatchEvent(new MessageEvent('ready',{data:'{"instance":"live","projectCatalog":0,"sessions":7,"usage":0}'}));
  ready();ready();
  invalidateAuthentication();late.resolve();
  await assert.rejects(last,{name:'AbortError'});
  assert.deepEqual(events,[{kind:'sessions',value:{generation:7,revision:7}}]);
});

test('a cold ready revokes old directory access while a replacement read is still pending',async t=>{
  const original=Object.getOwnPropertyDescriptor(globalThis,'window'),target=new EventTarget(),source=new EventTarget();
  Object.defineProperty(globalThis,'window',{configurable:true,value:target});
  t.after(()=>{if(original)Object.defineProperty(globalThis,'window',original);else Reflect.deleteProperty(globalThis,'window');});
  const events:string[]=[],pending=Promise.withResolvers<void>();let version=1;
  t.mock.method(globalThis,'fetch',async()=>{
    if(version===2)await pending.promise;
    return Response.json({projects:[]},{headers:{'x-codex-state-instance':'live','x-codex-state-version':String(version)}});
  });
  target.addEventListener(sharedStateEvent,event=>events.push((event as CustomEvent<SharedStateChange>).detail.kind));
  t.after(forwardSharedState(source as EventSource));
  await Promise.all([api('/projects'),api('/project-catalog')]);version=2;
  const reads=Promise.all([api('/projects'),api('/project-catalog')]);
  source.dispatchEvent(new MessageEvent('ready',{data:JSON.stringify({instance:'live',projectCatalog:2,sessions:0,usage:0})}));
  try{assert.deepEqual(events,['project-catalog-invalidated']);}
  finally{pending.resolve();await reads;}
});

test('a replacement stream delivers only missed changes and resets generations after a server restart',t=>{
  const previous=Object.getOwnPropertyDescriptor(globalThis,'window'),target=new EventTarget(),changes:SharedStateChange[]=[];
  Object.defineProperty(globalThis,'window',{configurable:true,value:target});
  t.after(()=>{if(previous)Object.defineProperty(globalThis,'window',previous);else Reflect.deleteProperty(globalThis,'window');});
  target.addEventListener(sharedStateEvent,event=>changes.push((event as CustomEvent<SharedStateChange>).detail));
  const send=(source:EventTarget,kind:string,value:unknown)=>source.dispatchEvent(new MessageEvent(kind,{data:JSON.stringify(value)}));
  const baseline={instance:'server-a',projectCatalog:1,sessions:0,usage:0};
  const first=new EventTarget(),detachFirst=forwardSharedState(first as EventSource);
  send(first,'ready',baseline);
  assert.deepEqual(changes.splice(0),[{kind:'project-catalog-invalidated',value:{generation:1}}],'A cold client reconciles changes that may have raced its first reads');
  send(first,'sessions',{revision:7,generation:2});
  send(first,'usage-invalidated',{generation:3});
  assert.deepEqual(changes.splice(0).map(event=>event.kind),['sessions','usage-invalidated']);
  detachFirst();

  const next=new EventTarget(),detachNext=forwardSharedState(next as EventSource);
  t.after(detachNext);
  const observed={...baseline,sessions:2,usage:3};
  send(next,'ready',observed);
  assert.deepEqual(changes.splice(0),[],'Live events advance the cursor across transport replacements');
  next.dispatchEvent(new Event('error'));
  send(next,'ready',{...observed,sessions:4});
  send(next,'ready',{...observed,sessions:4});
  assert.deepEqual(changes.splice(0),[{kind:'sessions',value:{generation:4,revision:4}}],'An automatic reconnect reconciles the gap only once');

  send(next,'ready',{instance:'server-b',projectCatalog:0,sessions:0,usage:0});
  assert.deepEqual(changes,[{kind:'shared-state-reset'},{kind:'project-catalog-invalidated',value:{generation:0}},{kind:'sessions',value:{generation:0,revision:0}},{kind:'usage-invalidated',value:{generation:0}}],'Old web-server generations cannot be used after a restart');
});
