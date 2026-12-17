import assert from 'node:assert/strict';
import test from 'node:test';
import type {Draft} from '../src/web/drafts.ts';

const account='a'.repeat(64),replacement='b'.repeat(64);
const requestId='request-original',attachmentId='4fafb2a3-4488-4f10-8867-27ccf48002ed';
const key='new:';
let load=0;
const fresh=async()=>{
  const url=new URL('../src/web/drafts.ts',import.meta.url);
  url.searchParams.set('reload',String(++load));
  const {drafts}=await import(url.href) as typeof import('../src/web/drafts.ts');
  drafts.setRoundScope(account);
  return drafts;
};
const pending=(path='/sessions',body:Record<string,unknown>={prompt:'原始正文',agentId:'codex'}):Draft=>({
  text:'原始正文',settings:{},attachments:[],intent:{signature:'must-not-persist',id:requestId,
    nativeCreation:{path,body:{clientRequestId:requestId,...body}}},
});

test('only frozen native starts survive a reload in the original authenticated tab',async t=>{
  const values=new Map<string,string>();
  let tab:Record<string,unknown>|null=null,full=false;
  const storage={get length(){return values.size;},key:(i:number)=>[...values.keys()][i],
    getItem:(key:string)=>values.get(key)??null,removeItem:(key:string)=>values.delete(key),
    setItem:(key:string,value:string)=>{if(full)throw Error('QuotaExceededError');values.set(key,value);}};
  const restoreGlobal=(name:string,value:unknown)=>{
    const original=Object.getOwnPropertyDescriptor(globalThis,name);
    Object.defineProperty(globalThis,name,{configurable:true,value});
    t.after(()=>{if(original)Object.defineProperty(globalThis,name,original);else Reflect.deleteProperty(globalThis,name);});
  };
  restoreGlobal('sessionStorage',storage);
  restoreGlobal('history',{get state(){return tab;},replaceState(state:Record<string,unknown>){tab=state;}});

  await t.test('ordinary drafts stay in memory and frozen originals keep distinct visible edits',async()=>{
    const drafts=await fresh();
    const frozen=pending('/sessions',{prompt:'原始正文',agentId:'codex',nativeProjectId:null,attachmentIds:[attachmentId],otp:'secret-otp',uploadToken:'secret-token'});
    frozen.attachments=[{key:'bad-key',uploadId:attachmentId,name:'C:\\private\\sent.png',size:27,kind:'image',status:'ready',
      file:new File(['secret-bytes'],'sent.png')},
    {key:'not-sent',name:'never-sent.txt',size:50,status:'ready'}];
    drafts.set(key,frozen);
    assert.equal(values.size,0);
    assert.equal(drafts.freezeNativeCreation(key,frozen),true);
    drafts.set(key,{...frozen,text:'后来编辑'});
    const raw=[...values.values()][0];
    assert.doesNotMatch(raw,/must-not-persist|secret-|bad-key|private|never-sent|kind|file/);
    const restored=await fresh(),record=restored.get(key);
    assert.equal(record?.text,'后来编辑');
    assert.equal(record?.uncertain,true);
    assert.deepEqual(record?.settings,{});
    assert.deepEqual(record?.intent?.nativeCreation?.body,{clientRequestId:requestId,agentId:'codex',nativeProjectId:null,prompt:'原始正文',attachmentIds:[attachmentId]});
    assert.deepEqual(record?.attachments,[{key:attachmentId,uploadId:attachmentId,name:'sent.png',size:27,status:'unconfirmed'}]);
    restored.set(key,{...record!,intent:null,uncertain:false});
    assert.equal(values.size,0);
    assert.equal((await fresh()).has(key),false);
  });

  await t.test('endpoint, key, actor and repository data are constrained',async()=>{
    const drafts=await fresh();
    for(const path of ['https://foreign.example/sessions','//foreign.example/sessions','/sessions?otp=secret','/sessions/id/messages']){
      assert.equal(drafts.freezeNativeCreation(key,pending(path)),false);
    }
    assert.equal(drafts.freezeNativeCreation('new:?otp=123456',pending()),false);
    assert.equal(drafts.freezeNativeCreation(key,pending('/sessions',{agentId:'antigravity'})),false);
    const project={name:'Demo',folderName:'demo',initialPrompt:'原始正文'};
    assert.equal(drafts.freezeNativeCreation(key,pending('/projects',project)),true);
    assert.equal((await fresh()).get(key)?.creation?.mode,'new');
    assert.equal(drafts.freezeNativeCreation(key,pending('/projects/clone',{...project,repoUrl:'https://private:password@example.org/a'})),false);
    assert.equal(drafts.freezeNativeCreation(key,pending('/projects/clone',{...project,repoUrl:'git@example.org:owner/repo.git'})),true);
    assert.equal((await fresh()).get(key)?.creation?.mode,'clone');
    drafts.delete(key);
    assert.equal(values.size,0);
  });

  await t.test('a new tab with copied storage or a different login cannot restore the request',async()=>{
    const drafts=await fresh();
    assert.equal(drafts.freezeNativeCreation(key,pending()),true);
    const copied=[...values.entries()];
    const originalTab=tab;
    tab=null;
    assert.equal((await fresh()).has(key),false);
    assert.equal(values.size,0);
    tab=originalTab;
    for(const entry of copied)values.set(...entry);
    drafts.setRoundScope(replacement);
    assert.equal(drafts.has(key),false);
    assert.equal(values.size,0);
  });

  await t.test('a corrupt record is discarded and quota failure leaves a live in-memory intent',async()=>{
    values.set('codex-web:native-creation:v1:'+key,'{corrupt');
    const drafts=await fresh();
    assert.equal(drafts.has(key),false);
    assert.equal(values.size,0);
    full=true;
    assert.equal(drafts.freezeNativeCreation(key,pending()),false);
    assert.equal(drafts.get(key)?.intent?.id,requestId);
    assert.equal(values.size,0);
    full=false;
    assert.equal(drafts.freezeNativeCreation(key,pending()),true);
    drafts.clear();
    assert.equal(drafts.size,0);
    assert.equal(values.size,0);
  });
});
