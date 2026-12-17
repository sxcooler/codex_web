import assert from 'node:assert/strict';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {Worker} from 'node:worker_threads';
import {ConversationIdentities} from '../src/orchestration/conversation-identities.ts';

const native={source:'native',scope:'home-a',sourceId:'same-id',agentId:'codex'} as const;
const editor={source:'editor',scope:'editor-a',sourceId:'same-id',agentId:'antigravity'} as const;

test('conversation IDs survive reopen and repeat imports, and are distinct across source and scope',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'conversation-identities-'));
  let reopenedDb:DatabaseSync|undefined;
  t.after(async()=>{reopenedDb?.close();await rm(dir,{recursive:true,force:true});});
  const path=join(dir,'metadata.sqlite');
  const db=new DatabaseSync(path);
  const store=new ConversationIdentities(db);
  const nativeB={...native,scope:'home-b'};
  const fork={...native,sourceId:'fork-of-same-id'};
  const [first,second,otherHome,newFork,repeat]=store.bindBatch([native,editor,nativeB,fork,native]);
  assert.equal(first.conversationId,repeat.conversationId);
  assert.equal(new Set([first,second,otherHome,newFork].map(row=>row.conversationId)).size,4);
  assert.deepEqual(store.findByAlias('native','wrong-home',native.sourceId),null);
  assert.deepEqual(store.findByAlias('editor','home-a',native.sourceId),null);
  db.close();

  reopenedDb=new DatabaseSync(path);
  const reopened=new ConversationIdentities(reopenedDb);
  assert.deepEqual(reopened.findById(first.conversationId),first);
  assert.deepEqual(reopened.findByAlias('editor','editor-a',editor.sourceId),second);
  assert.deepEqual(reopened.bindBatch([nativeB,editor]),[otherHome,second]);
  assert.equal(reopened.findById(native.sourceId),null);
});

test('a rejected alias leaves the batch uncommitted',()=>{
  const db=new DatabaseSync(':memory:');
  try{
    const store=new ConversationIdentities(db);
    assert.throws(()=>store.bindBatch([native,{...editor,scope:''}]),/Invalid conversation alias/);
    assert.equal(store.findByAlias(native.source,native.scope,native.sourceId),null);
    assert.throws(()=>store.bindBatch([{...editor,sourceId:'../../bad'}]),/Invalid conversation alias/);
    assert.throws(()=>store.bindBatch([{...native,source:'unknown'} as unknown as typeof native]),/Invalid conversation alias/);
  }finally{db.close();}
});

test('independent SQLite writers assigning the same alias get the same platform ID',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'conversation-identities-race-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const path=join(dir,'metadata.sqlite');
  const db=new DatabaseSync(path);
  const store=new ConversationIdentities(db);
  const gate=new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT);
  const moduleUrl=new URL('../src/orchestration/conversation-identities.ts',import.meta.url).href;
  const workerCode=`
    const {parentPort,workerData}=require('node:worker_threads');
    const {DatabaseSync}=require('node:sqlite');
    import(workerData.moduleUrl).then(({ConversationIdentities})=>{
      const db=new DatabaseSync(workerData.path,{timeout:5000});
      try {
        const store=new ConversationIdentities(db);
        const gate=new Int32Array(workerData.gate);
        parentPort.postMessage('ready');
        Atomics.wait(gate,0,0,5000);
        const [row]=store.bindBatch([workerData.native]);
        parentPort.postMessage(row.conversationId);
      }finally{db.close();}
    }).catch(error=>{throw error;});`;
  let ready=0;
  try{
    const result=await Promise.all([1,2].map(()=>new Promise<string>((resolve,reject)=>{
      const worker=new Worker(workerCode,{eval:true,workerData:{path,gate,moduleUrl,native}});
      worker.on('error',reject);
      worker.on('exit',code=>{if(code)reject(new Error(`SQLite writer exited with code ${code}`));});
      worker.on('message',row=>{
        if(row!=='ready'){resolve(row);return;}
        if(++ready===2){
          const signal=new Int32Array(gate);
          Atomics.store(signal,0,1);
          Atomics.notify(signal,0);
        }
      });
    })));
    assert.equal(ready,2);
    assert.deepEqual(result,[result[0],result[0]]);
    assert.equal(store.findByAlias(native.source,native.scope,native.sourceId)?.conversationId,result[0]);
    const readerDb=new DatabaseSync(path);
    const reader=new ConversationIdentities(readerDb);
    db.exec('BEGIN IMMEDIATE');
    try{assert.equal(reader.bindBatch([native])[0].conversationId,result[0],'an existing alias never waits for a writer');}
    finally{db.exec('ROLLBACK');readerDb.close();}
  }finally{db.close();}
});
