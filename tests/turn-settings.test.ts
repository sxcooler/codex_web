import assert from 'node:assert/strict';
import test from 'node:test';
import {loadLocalTaskPermission,rememberTaskPermission,followsLastTask} from '../src/web/turnSettings.ts';
import {isLastTaskSettings} from '../src/codex/last-task-settings.ts';

test('legacy device choices can restore approvals but never the shared model or effort',t=>{
  let saved:string|null=JSON.stringify({model:'legacy-device',effort:'high',permissionMode:'auto-review'}),writes=0;
  const descriptor=Object.getOwnPropertyDescriptor(globalThis,'localStorage');
  t.after(()=>{if(descriptor)Object.defineProperty(globalThis,'localStorage',descriptor);else delete (globalThis as any).localStorage;});
  Object.defineProperty(globalThis,'localStorage',{configurable:true,value:{getItem:()=>saved,setItem:(_key:string,value:string)=>{saved=value;writes++;}}});
  assert.deepEqual(loadLocalTaskPermission(),{permissionMode:'auto-review'});
  rememberTaskPermission('auto-review');
  assert.deepEqual(JSON.parse(saved!),{permissionMode:'auto-review'});
  rememberTaskPermission('auto-review');
  assert.equal(writes,1);
  rememberTaskPermission('custom');
  assert.deepEqual(loadLocalTaskPermission(),{});
  for(const value of ['null','[]','{broken','{"model":123}','{"effort":"high"}']){saved=value;assert.deepEqual(loadLocalTaskPermission(),{});}
  Object.defineProperty(globalThis,'localStorage',{configurable:true,get(){throw new Error('blocked');}});
  assert.deepEqual(loadLocalTaskPermission(),{});assert.doesNotThrow(()=>rememberTaskPermission('ask'));
});

test('following the server is independent of approval choices and distinct from explicitly inheriting configuration',()=>{
  assert.ok(followsLastTask({permissionMode:'ask'}));
  assert.equal(followsLastTask({model:undefined,effort:undefined}),false);
  assert.equal(followsLastTask({effort:'high'}),false);
});

test('shared task settings validate revision and keep genuinely unknown effort separate from malformed data',()=>{
  assert.ok(isLastTaskSettings({revision:0,lastUsed:null}));
  assert.ok(isLastTaskSettings({revision:2,lastUsed:{model:'a',effort:null}}));
  assert.ok(isLastTaskSettings({revision:3,lastUsed:{model:'b',effort:'high'}}));
  for(const value of [null,{},[],{revision:-1,lastUsed:null},{revision:2,lastUsed:null},{revision:2,lastUsed:{model:'a'}},{revision:2,lastUsed:{model:' ',effort:'high'}},{revision:0,lastUsed:{model:'a',effort:'high'}}])assert.equal(isLastTaskSettings(value),false);
});
