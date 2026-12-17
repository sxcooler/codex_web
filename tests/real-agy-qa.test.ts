import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {lstat,mkdir,rm,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {pathToFileURL} from 'node:url';
import {inspectAgyQaCli,prepareAgyQaCleanup} from './fixtures/real-agy-qa.ts';
import {withRealCliQa} from './fixtures/real-cli-qa.ts';

test('the installed agy QA preflight accepts console help on stderr',async()=>{
  const calls:string[][]=[];
  const version=await inspectAgyQaCli(async args=>{
    calls.push(args);
    return args.includes('--help')?{stdout:'',stderr:'Usage: agy conversations clean\n  --dry-run\n  --yes\n'}:{stdout:'1.5.28\n',stderr:''};
  });
  assert.deepEqual(calls,[['conversations','clean','--help'],['--version']]);
  assert.equal(version,'1.5.28');
});

for(const variant of ['owned','preexisting','moved','mixed','active','writer-open','unregistered','unowned-child','unverified-delete','delete-response-lost','stop-failed'] as const){
  test(`real agy QA cleans only verified native history (${variant})`,async t=>{
    const id=randomUUID(),external=randomUUID(),foreign=randomUUID();
    const calls:string[][]=[];
    let root='',stopped=false;
    const run=()=>withRealCliQa({openNative:async()=>undefined},async qa=>{
      root=qa.root;
      t.after(()=>rm(root,{recursive:true,force:true}));
      const cwd=join(qa.workRoot,'qa'),store=join(root,'synthetic-agy'),brain=join(store,'brain'),conversations=join(store,'conversations');
      await Promise.all([mkdir(cwd),mkdir(brain,{recursive:true}),mkdir(conversations,{recursive:true})]);
      const summaries=join(store,'conversation_summaries.db');
      const update=(fn:(db:DatabaseSync)=>void)=>{
        const db=new DatabaseSync(summaries);try{fn(db);}finally{db.close();}
      };
      update(db=>db.exec(`CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, workspace_uris TEXT, status TEXT,
        not_fully_idle INTEGER, parent_conversation_id TEXT, winning_conversation_id TEXT, group_id TEXT);
        CREATE TABLE conversation_parents (conversation_id TEXT, parent_id TEXT);`));
      const add=async(nativeId:string,dirs:string[],active=false)=>{
        update(db=>db.prepare('INSERT INTO conversation_summaries VALUES (?,?,?,?,NULL,NULL,NULL)').run(nativeId,
          JSON.stringify(dirs.map(dir=>pathToFileURL(dir).href)),active?'CASCADE_RUN_STATUS_RUNNING':'CASCADE_RUN_STATUS_IDLE',Number(active)));
        await mkdir(join(brain,nativeId));
        await writeFile(join(brain,nativeId,'artifact.md'),'owned only by '+nativeId);
        await writeFile(join(conversations,nativeId+'.db'),'synthetic conversation');
      };
      await add(foreign,[process.cwd()]);
      if(variant==='preexisting')await add(id,[cwd]);
      const cleanup=await prepareAgyQaCleanup({workRoot:qa.workRoot,cwd,store,dataDir:qa.dataDir,run:async args=>{
        assert.ok(stopped,'Web must be stopped before invoking native cleanup');
        calls.push(args);
        const [command,action,flag,...ids]=args;
        assert.equal(command,'conversations');assert.equal(action,'clean');
        assert.ok(ids.every(id=>id!==foreign));
        if(flag==='--dry-run'){
          const lines=ids.map(id=>`${id}  8.0 KB  2026-12-10 23:12  main  test`);
          if(variant==='unowned-child')lines.push(`└─ ${foreign}  4.0 KB  2026-12-10 23:12  subagent  protected`);
          const count=variant==='unowned-child'?`${ids.length} main conversation(s) and 1 subagent(s)`:`${ids.length} conversation(s)`;
          return [`Matched ${count} to delete (8.0 KB on disk):`,'  ID  SIZE  MODIFIED  ROLE  TITLE',...lines,'','Dry run only; no changes made.'].join('\n');
        }
        assert.equal(flag,'--yes');
        if(variant!=='unverified-delete')for(const id of ids){
          update(db=>db.prepare('DELETE FROM conversation_summaries WHERE conversation_id=?').run(id));
          await rm(join(conversations,id+'.db'));
        }
        if(variant==='delete-response-lost')throw Error('The CLI deleted its native data before losing the response');
        return `Deleted ${ids.length} conversation(s).`;
      }});
      qa.registerNativeCleanup(async()=>{
        await cleanup.remove();
        await lstat(join(brain,foreign,'artifact.md'));
        for(const nativeId of [id,external])await assert.rejects(lstat(join(brain,nativeId)),{code:'ENOENT'});
      });
      const launch=()=>qa.startWeb(async()=>{stopped=false;},async()=>{if(variant==='stop-failed')throw Error('QA Web stop failed');stopped=true;});
      await launch();
      if(variant==='owned'){
        await qa.stopWeb();
        assert.deepEqual(calls,[],'An intermediate Web stop keeps native conversations intact');
        await launch();
      }
      if(variant!=='preexisting')await add(id,variant==='moved'?[process.cwd()]:variant==='mixed'?[cwd,process.cwd()]:[cwd],variant==='active');
      await add(external,[cwd]);
      cleanup.recordExternal(external);
      const web=new DatabaseSync(join(qa.dataDir,'agent-conversations.sqlite'));
      try{
        web.exec('CREATE TABLE chats (agentId TEXT, cwd TEXT, nativeId TEXT, writerOpen INTEGER)');
        if(variant!=='unregistered')web.prepare('INSERT INTO chats VALUES (?,?,?,?)').run('antigravity',cwd,id,Number(variant==='writer-open'));
      }finally{web.close();}
    });
    if(variant==='owned'||variant==='delete-response-lost'){
      await run();
      assert.deepEqual(calls.map(args=>args[2]),['--dry-run','--yes']);
      await assert.rejects(lstat(root),{code:'ENOENT'});
    }else{
      await assert.rejects(run(),/QA cleanup could not be verified, retained/);
      assert.equal(calls.some(args=>args[2]==='--yes'),variant==='unverified-delete');
      await lstat(join(root,'synthetic-agy','brain',external,'artifact.md'));
    }
  });
}
