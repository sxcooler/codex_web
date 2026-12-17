import assert from 'node:assert/strict';
import {mkdir,mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {Runtime} from '../src/codex/runtime.ts';
import {Projects} from '../src/projects.ts';
import {buildServer} from '../src/server/app.ts';
import {initializeAuth} from '../src/server/auth.ts';
import type {EditorAgent} from '../src/shared/agents.ts';

test('Antigravity reads only acknowledged local quota receipts and leaves an unrecognized model unmapped',async()=>{
  const {parseAntigravityUsage,supportsUsageSubcommand}=await import('../src/adapters/antigravity/usage.ts');
  assert.equal(supportsUsageSubcommand('1.5.20'),false);
  assert.equal(supportsUsageSubcommand('1.5.23\r\n'),true);
  assert.equal(supportsUsageSubcommand('1.5.23-pre.1'),false);
  assert.equal(supportsUsageSubcommand('2.0.0'),true);
  const readAt=1_800_000_000_000;
  const local={status:'SUCCESS',conversation_id:'',num_turns:0,usage:{total_tokens:0},command:{name:'usage',data:{groups:[
    {name:'Gemini Models',buckets:[
      {id:'gemini-weekly',window:'weekly',remaining_fraction:0,reset_time:'2027-01-16T12:00:00.000Z'},
      {id:'gemini-5h',window:'5h',remaining_fraction:.82},
    ]},
    {name:'Claude and GPT models',buckets:[
      {id:'3p-weekly',window:'weekly',remaining_fraction:.62},
      {id:'3p-5h',window:'5h',remaining_fraction:null},
    ]},
  ]}}};
  const parse=(model:string,receipt=local)=>parseAntigravityUsage(JSON.stringify(receipt),model,readAt);
  const {groups,...selected}=parse('gemini-4-neon');
  assert.deepEqual(selected,{status:'ready',scope:'view',source:'antigravity-cli',readAt,
    group:{id:'gemini',label:'Gemini Models',shortLabel:'Gemini',expectedWindows:2,windows:[
      {durationMinutes:10080,remainingPercent:0,resetsAt:1_800_100_800},
      {durationMinutes:300,remainingPercent:82},
    ]},
  });
  assert.deepEqual(groups?.map(group=>group.id),['gemini','3p']);
  assert.equal(groups?.[0],selected.group);
  assert.equal(parse('claude-sonnet-4-6').group?.windows[1].remainingPercent,undefined);
  assert.equal(parse('claude-sonnet-4-6-thinking').group?.id,'3p');
  assert.equal(parse('team-custom').reason,'no-matching-group');
  assert.equal(parse('team-custom').groups?.length,2);
  assert.equal(parse('team-custom').group,undefined);
  assert.equal(parse('gemini-4-neon',{...local,num_turns:1}).reason,'unrecognized-output');
  assert.equal(parse('gemini-4-neon',{...local,command:{...local.command,name:'prompt'}}).status,'unavailable');
  assert.equal(parse('gemini-4-neon',{...local,status:'ERROR',error:'authentication required'}).reason,'not-logged-in');
});

test('authenticated agent usage resolves the requested model without exposing one-time reads on passive requests',async t=>{
  const root=await mkdtemp(join(tmpdir(),'conversation-usage-'));
  const work=join(root,'work'),dataDir=join(root,'web'),origin='http://localhost:3000',password='isolated-usage-password';
  await mkdir(work);
  await initializeAuth(dataDir,password);
  const readAt=Date.now(),calls:[string|undefined,boolean][]=[];
  const contexts:{authorizedContext:string;freshAfter?:number}[]=[];
  const agent:EditorAgent={id:'fixture',label:'Fixture',view:'standard',available:async()=>true,models:async()=>({models:[]}),
    async usage(model,{passive,authorizedContext,freshAfter}){
      calls.push([model,passive]);
      contexts.push({authorizedContext,freshAfter});
      if(model==='missing')throw Error('private CLI output');
      return {status:'ready',source:'adapter-native',scope:'read',readAt,
        group:{id:'quota',label:'Fixture quota',windows:[{remainingPercent:0},{remainingPercent:82}]}};
    },
  };
  const runtime=new Runtime({cwd:work,executable:process.execPath});
  const app=await buildServer({origin,projects:new Projects(work),runtime,dataDir,editorAgents:[agent]});
  t.after(async()=>{await app.close();await runtime.close();await rm(root,{recursive:true,force:true});});
  const host={host:'localhost:3000'},base='/api/agents/fixture/usage';
  assert.equal((await app.inject({url:base,headers:host})).statusCode,401);
  assert.deepEqual(calls,[]);
  const token=await app.inject({url:'/api/auth/session',headers:host});
  const headers={...host,origin,'x-csrf-token':token.json().csrfToken,cookie:token.cookies.map(cookie=>`${cookie.name}=${cookie.value}`).join('; ')};
  const login=await app.inject({method:'POST',url:'/api/auth/login',headers,payload:{password}});
  assert.equal(login.statusCode,200,login.body);
  headers.cookie+='; '+login.cookies.map(cookie=>`${cookie.name}=${cookie.value}`).join('; ');
  const url=base+'?model=native%2Fmodel';
  const passive=await app.inject({url,headers:{...headers,'x-codex-read-mode':'passive'}});
  assert.equal(passive.statusCode,200,passive.body);
  assert.deepEqual(passive.json(),{agentId:'fixture',model:'native/model',status:'unavailable',source:'adapter-native',reason:'requires-detail'});
  const fresh=await app.inject({url,headers});
  assert.equal(fresh.statusCode,200,fresh.body);
  assert.equal(fresh.headers['cache-control'],'no-store');
  assert.equal(fresh.json().group.windows[0].remainingPercent,0);
  assert.deepEqual(calls,[['native/model',true],['native/model',false]]);
  assert.match(contexts[0].authorizedContext,/^[a-f0-9]{64}$/);
  assert.deepEqual(contexts[1],contexts[0]);
  const resumed=await app.inject({url:url+'&fresh=true',headers:{...headers,'x-codex-read-mode':'passive'}});
  assert.equal(resumed.statusCode,200,resumed.body);
  assert.ok(Number.isFinite(contexts[2].freshAfter));
  assert.equal(contexts[2].authorizedContext,contexts[0].authorizedContext);
  assert.equal((await app.inject({url:base+'?model=a&model=b',headers})).statusCode,400);
  const failed=await app.inject({url:base+'?model=missing',headers});
  assert.equal(failed.json().reason,'read-failed');
  assert.doesNotMatch(failed.body,/private CLI output/);
});
