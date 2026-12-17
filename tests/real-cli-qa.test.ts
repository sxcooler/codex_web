import assert from 'node:assert/strict';
import {createHash,randomUUID} from 'node:crypto';
import {lstat,mkdir,rm,writeFile} from 'node:fs/promises';
import {join,toNamespacedPath} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {Projects} from '../src/projects.ts';
import {rootKey} from '../src/server/project-catalog.ts';
import {withRealCliQa} from './fixtures/real-cli-qa.ts';

const missing=(path:string)=>assert.rejects(lstat(path),{code:'ENOENT'});

for(const failure of [undefined,'setup','run'] as const){
  test(`real CLI QA clears its private data after ${failure??'success'}`,async()=>{
    const markers:string[]=[];
    let root='';
    const run=()=>withRealCliQa({openNative:async()=>undefined},async qa=>{
      root=qa.root;
      const start=async()=>{await writeFile(join(root,'started'),'fixture');if(failure==='setup')throw Error('setup failed');};
      const stop=async()=>{await lstat(join(root,'started'));markers.push('stopped');};
      await qa.startWeb(start,stop);
      if(failure==='run')throw Error('run failed');
    });
    if(failure)await assert.rejects(run(),new RegExp(failure+' failed'));
    else await run();
    assert.deepEqual(markers,['stopped']);
    await missing(root);
  });
}

test('portable QA uses a disposable copy and preserves the extracted package on setup failure',async()=>{
  await withRealCliQa({openNative:async()=>undefined},async outer=>{
    const source=join(outer.root,'extracted');
    await mkdir(source);
    await writeFile(join(source,'manifest.json'),'{}');
    let copy='';
    await assert.rejects(withRealCliQa({portableDir:source,openNative:async()=>undefined},async qa=>{
      copy=qa.portable!;
      assert.notEqual(copy,source);
      await lstat(join(copy,'manifest.json'));
      await lstat(qa.dataDir);
      await qa.startWeb(async()=>{throw Error('portable startup failed');},async()=>{});
    }),/portable startup failed/);
    await missing(copy);
    await lstat(join(source,'manifest.json'));
    await missing(join(source,'.local'));
  });
});

test('real CLI QA retries only a managed stop waiting on its native process exit',async t=>{
  let root='',attempts=0;
  await withRealCliQa({openNative:async()=>undefined},async qa=>{
    root=qa.root;
    t.after(()=>rm(root,{recursive:true,force:true}));
    await qa.startWeb(async()=>{},async()=>{
      if(++attempts===1)throw Error('Waiting for the owned native Codex process to confirm exit. Retry after it exits.');
    });
  });
  assert.equal(attempts,2);
  await missing(root);
});

for(const variant of ['owned-with-thread','unmapped-thread','archived-thread','lost-create-response','moved','moved-thread','moved-unmapped-thread',
  'shared','existing','existing-thread','wrong-originator','wrong-account','receipt-owner','missing-owner','wrong-key','stop-failed',
  'delete-unsupported','delete-response-lost','win-extended-cwd','empty-native-thread'] as const){
  test(`real CLI QA verifies project ownership before cleanup (${variant})`,async t=>{
    let root='',home='',ownedPath='',key='',stopped=false;
    const deleted:string[]=[];
    const noMapping=['unmapped-thread','moved-unmapped-thread','archived-thread','receipt-owner','missing-owner','delete-unsupported','delete-response-lost','win-extended-cwd','empty-native-thread'].includes(variant);
    const createsThread=!['lost-create-response','existing','stop-failed'].includes(variant);
    const threadId=randomUUID(),unmappedId=randomUUID(),dailyId=randomUUID();
    type Thread={id:string;cwd:string;path:string;projectId:string|null;createdAt:number;ephemeral:boolean;status:{type:string};archived:boolean};
    let threads:Thread[]=[{id:dailyId,cwd:process.cwd(),path:join(process.cwd(),'outside.jsonl'),projectId:'daily',createdAt:0,ephemeral:false,status:{type:'notLoaded'},archived:false}];
    let projects:Array<{id:string;roots:Array<{path:string}>;recencyAt?:number|null}>=[{id:'daily',roots:[{path:process.cwd()}]}];
    const run=()=>withRealCliQa({openNative:async cwd=>{
      home=join(cwd,'..','native');
      await mkdir(home,{recursive:true});
      return {initialize:async()=>({codexHome:home}),close:async()=>{},request:async(method:string,input:unknown,timeoutMs?:number)=>{
        if(method!=='thread/delete')assert.equal(timeoutMs,undefined,'read and project requests use their normal timeout');
        if(method==='account/read')return {account:{type:'chatgpt'},userId:variant==='wrong-account'&&stopped?'another-user':'qa-user',
          workspaceRouting:{chatgptAccountId:'qa-account',backendOrigin:'https://example.test'}};
        if(method==='thread/list'){
          const {cwd,projectId,includedThreadIds,archived,cursor}=input as {cwd?:string|string[];projectId?:string;
            includedThreadIds?:string[];archived?:boolean;cursor?:string};
          assert.ok(cwd||projectId||includedThreadIds,'cleanup must keep listings scoped to the QA run');
          const dirs=typeof cwd==='string'?[cwd]:cwd;
          const matching=threads.filter(row=>!(variant==='empty-native-thread'&&row.id===threadId)&&row.archived===!!archived&&(!dirs||dirs.includes(row.cwd))&&
            (!projectId||row.projectId===projectId)&&(!includedThreadIds||includedThreadIds.includes(row.id)));
          const offset=cursor?Number(cursor):0;
          return {data:matching.slice(offset,offset+1),nextCursor:matching.length>offset+1?String(offset+1):null};
        }
        if(method==='thread/read')return {thread:threads.find(row=>row.id===(input as {threadId:string}).threadId)};
        if(method==='thread/delete'){
          assert.ok(stopped,'Web must stop before deleting a native thread');
          assert.equal(timeoutMs,240_000,'native thread deletion has time to update a populated state database');
          const id=(input as {threadId:string}).threadId;
          assert.notEqual(id,dailyId);
          if(variant==='delete-unsupported')throw Object.assign(Error('Method not found'),{code:-32601});
          const thread=threads.find(row=>row.id===id)!;
          await rm(thread.path);deleted.push(id);threads=threads.filter(row=>row.id!==id);
          if(variant==='empty-native-thread'){
            const db=new DatabaseSync(join(home,'custom-sqlite','state_5.sqlite'));
            try{db.prepare('DELETE FROM threads WHERE id=?').run(id);}finally{db.close();}
          }
          if(variant==='delete-response-lost')throw Error('Response lost after deletion');
          return {};
        }
        if(method==='project/list'){
          if(variant==='existing'&&!ownedPath)return {data:[{id:'owned',roots:[{path:join(cwd,'qa')}]}],nextCursor:null};
          return {data:projects,nextCursor:null};
        }
        if(method==='config/read')return {config:{sqlite_home:join(home,'custom-sqlite')}};
        if(method==='project/delete'){
          assert.ok(stopped,'Web must stop before removing a native project');
          const id=(input as {projectId:string}).projectId;
          deleted.push(id);projects=projects.filter(row=>row.id!==id);return {};
        }
        throw Error('Unexpected RPC '+method);
      }};
    }},async qa=>{
      root=qa.root;
      t.after(()=>rm(root,{recursive:true,force:true}));
      await mkdir(join(qa.workRoot,'qa'));
      const [workspace]=await new Projects(qa.workRoot).list();
      const addThread=async(id:string,projectId:string|null)=>{
        const archived=variant==='archived-thread';
        const dir=join(home,archived?'archived_sessions':'sessions');
        await mkdir(dir,{recursive:true});
        const path=join(dir,'rollout-'+id+'.jsonl');
        await writeFile(path,JSON.stringify({type:'session_meta',payload:{id,cwd:workspace.path,timestamp:new Date().toISOString(),
          originator:variant==='wrong-originator'?'other_client':'codex_remote_web',
          ...(!['receipt-owner','missing-owner'].includes(variant)&&{creator_user_id:'qa-user',creator_account_id:'qa-account'})}})+'\n');
        const moved=variant==='moved-thread'||variant==='moved-unmapped-thread';
        const cwd=moved?process.cwd():variant==='win-extended-cwd'?toNamespacedPath(workspace.path):workspace.path;
        threads.push({id,cwd,path,projectId,archived,
          createdAt:Math.floor(Date.now()/1000),ephemeral:false,status:{type:'notLoaded'}});
      };
      if(variant==='existing-thread'){
        home=join(qa.root,'native');
        await addThread(threadId,null);
      }
      await qa.startWeb(async()=>{},async()=>{if(variant==='stop-failed')throw Error('Web stop failed');stopped=true;});
      if(createsThread&&variant!=='existing-thread')await addThread(threadId,noMapping||variant==='moved-unmapped-thread'?null:'owned');
      if(variant==='owned-with-thread')await addThread(unmappedId,null);
      if(variant==='existing-thread')return;
      if(variant==='empty-native-thread'){
        const dir=join(home,'custom-sqlite');
        await mkdir(dir);
        const db=new DatabaseSync(join(dir,'state_5.sqlite'));
        try{
          const thread=threads.find(row=>row.id===threadId)!;
          db.exec('CREATE TABLE threads (id TEXT, cwd TEXT, rollout_path TEXT, project_id TEXT, created_at INTEGER, archived INTEGER, has_user_event INTEGER)');
          db.prepare('INSERT INTO threads VALUES (?,?,?,NULL,?,0,0)').run(thread.id,thread.cwd,thread.path,thread.createdAt);
        }finally{db.close();}
      }
      ownedPath=workspace.path;
      key=randomUUID();
      const mapping=new DatabaseSync(join(qa.dataDir,'metadata.sqlite'));
      try{
        mapping.exec('CREATE TABLE project_sync (native_home TEXT, workspace_id TEXT, native_project_id TEXT, idempotency_key TEXT, suppressed INTEGER)');
        if(!noMapping)mapping.prepare('INSERT INTO project_sync VALUES (?,?,?,?,0)').run(rootKey(home),workspace.id,variant==='lost-create-response'?null:'owned',key);
        if(variant==='moved-unmapped-thread'||variant==='receipt-owner'){
          const account='account-v2:'+createHash('sha256').update(JSON.stringify(['qa-user','qa-account','https://example.test'])).digest('hex');
          mapping.exec('CREATE TABLE native_creation_receipts (threadId TEXT, scope TEXT, account TEXT)');
          mapping.prepare('INSERT INTO native_creation_receipts VALUES (?,?,?)').run(threadId,home,account);
        }
      }finally{mapping.close();}
      if(noMapping)return;
      const sqlite=join(home,'custom-sqlite');
      await mkdir(sqlite);
      const native=new DatabaseSync(join(sqlite,'state_5.sqlite'));
      try{
        native.exec('CREATE TABLE project_idempotency_keys (key TEXT, project_id TEXT)');
        native.prepare('INSERT INTO project_idempotency_keys VALUES (?,?)').run(variant==='wrong-key'?randomUUID():key,'owned');
      }finally{native.close();}
      projects.push({id:'owned',roots:variant==='shared'?[{path:ownedPath},{path:process.cwd()}]:[{path:variant==='moved'?process.cwd():ownedPath}],recencyAt:1234});
    });
    if(['owned-with-thread','lost-create-response','unmapped-thread','archived-thread','receipt-owner','delete-response-lost','win-extended-cwd','empty-native-thread'].includes(variant)){
      await run();
      const expected=variant==='owned-with-thread'?[threadId,unmappedId,'owned']:noMapping?[threadId]:['owned'];
      assert.deepEqual(deleted,expected);
      assert.deepEqual(projects.map(row=>row.id),['daily']);
      assert.deepEqual(threads.map(row=>row.id),[dailyId]);
      await missing(root);
    }else{
      await assert.rejects(run(),variant==='stop-failed'?/Web stop failed/:/QA project|QA workspace|QA native|QA thread/);
      assert.deepEqual(deleted,[]);
      await lstat(root);
    }
  });
}
