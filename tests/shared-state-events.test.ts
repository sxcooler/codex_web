import assert from 'node:assert/strict';
import test from 'node:test';
import {forwardSharedState,sharedStateEvent,type SharedStateChange} from '../src/web/sharedState.ts';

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
