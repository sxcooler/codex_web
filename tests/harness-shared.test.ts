import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, rm, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { HarnessKnowledge, projectProjection } from '../src/shared/knowledge.ts';
import { HarnessGateway } from '../src/shared/gateway.ts';

test('a reopened knowledge database returns the matching Chinese passage with its original source',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'harness-memory-passage-'));
  const initial=new HarnessKnowledge(dir);
  const body='早先的检查已经完成。'.repeat(80)+'最后要求保留独立分支，再更新 dist 和 GitHub分支。';
  const task={id:'old',projectId:'p',title:'Change',version:3,updatedAt:'2026-12-01T00:00:00Z',runs:[]};
  try {
    initial.indexDecisions('p',[{commandId:'older',type:'approve',reason:'dist dist 独立分支',task},
      {commandId:'decision',type:'approve',reason:body,task},
      ...Array.from({length:15},(_,n)=>({commandId:'tie-'+n,type:'approve',reason:'equal ranking',task}))] as any);
  }
  finally {initial.close();}
  const reopened=new HarnessKnowledge(dir);
  t.after(async()=>{reopened.close();await rm(dir,{recursive:true,force:true});});
  const [hit]=reopened.search('p','独立分支');
  assert.equal(hit?.id,'decision');
  assert.equal(hit?.source?.taskId,task.id);
  assert.ok(hit.text.includes('最后要求保留独立分支'));
  assert.ok([...hit.text].length<=512);
  assert.ok(reopened.memory('p',hit.id)?.includes(body));
  assert.equal(reopened.search('p','github分支')[0]?.id,'decision');
  assert.deepEqual(reopened.search('p','dist 分支').map(row=>row.id),['decision','older']);
  const oldRanking=reopened.db.prepare(`SELECT decisions.id FROM decision_fts JOIN decisions
    ON decisions.project=decision_fts.project AND decisions.id=decision_fts.id
    WHERE decisions.project=? AND decisions.rowid<=? AND decision_fts MATCH ? ORDER BY rank LIMIT 10`)
    .all('p',Number.MAX_SAFE_INTEGER,'"equal"').map(row=>row.id);
  assert.deepEqual(reopened.search('p','equal').map(row=>row.id),oldRanking);
});

test('a run reads its frozen artifacts and accepted project memory over authenticated MCP', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'harness-mcp-'));
  const knowledge = new HarnessKnowledge(dir);
  const gateway = new HarnessGateway(knowledge);
  t.after(async () => { await gateway.close(); knowledge.close(); await rm(dir, {recursive:true,force:true}); });
  const text = 'review evidence';
  const digest = createHash('sha256').update(text).digest('hex');
  await knowledge.archive(digest, text);
  const date = new Date().toISOString();
  const task = { id:'task-a', projectId:'project-a', title:'Search indexing', runs:[], version:4, updatedAt:date };
  knowledge.indexDecisions('project-a', [{commandId:'approved',type:'approve',reason:'Use stable indexing',task}] as any);
  knowledge.indexDecisions('project-a', [{commandId:'approved',type:'approve',reason:'Use stable indexing',task}] as any);
  assert.equal(knowledge.search('project-a', 'indexing').length, 1);
  assert.deepEqual(knowledge.search('project-b', 'indexing'), []);
  knowledge.indexDecisions('project-a',[{commandId:'rejected',type:'revise',reason:'Reject ambient credentials',task}] as any);
  assert.match(knowledge.memory('project-a','rejected')!,/Reject ambient credentials/);
  const grant = await gateway.issue({ projectId:'project-a', runId:'r1', step:'review', brief:'Use stable indexing', artifacts:{spec:digest} });
  const post = (name:string, args:unknown, token=grant.token) => fetch(grant.url, {
    method:'POST', headers:{'content-type':'application/json',authorization:'Bearer '+token,accept:'application/json, text/event-stream'},
    body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:args}}),
  });
  assert.equal((await post('project_brief', {}, 'invalid')).status, 401);
  assert.equal((await (await post('artifact_read', {id:'spec'})).json()).result.content[0].text, text);
  assert.equal((await (await post('artifact_read', {id:'../other'})).json()).result.isError, true);
  assert.equal((await (await post('memory_get', {id:'approved'})).json()).result.content[0].text.includes('stable indexing'), true);
  assert.equal((await (await post('artifact_submit', {text:'{"findings":[]}'})).json()).result.isError, undefined);
  assert.equal(gateway.submitted('r1'), '{"findings":[]}');
  assert.equal((await (await post('artifact_submit', {text:'replacement'})).json()).result.isError, true);
  const other = await gateway.issue({projectId:'project-b',runId:'r2',step:'spec',brief:'B',artifacts:{}});
  assert.equal((await (await post('memory_get', {id:'approved'}, other.token)).json()).result.isError, true);
  gateway.revoke('r1');
  assert.equal((await post('project_brief', {})).status, 401);
  assert.equal((await readFile(join(dir,'artifacts',digest),'utf8')),text);
});
test('project projection freezes root rules and compatible skills without silent truncation', async t => {
  const dir = await mkdtemp(join(tmpdir(),'harness-rules-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  await writeFile(join(dir,'AGENTS.md'),'Project rules');
  await mkdir(join(dir,'.agents','skills','reader'),{recursive:true});
  await writeFile(join(dir,'.agents','skills','reader','SKILL.md'),'---\nname: reader\ndescription: Read\n---\nRead the evidence.');
  const projection = await projectProjection(dir,'antigravity');
  assert.equal(projection.rules,'Project rules');
  assert.deepEqual(projection.skills.map(x=>x.name),['reader']);
  await writeFile(join(dir,'AGENTS.md'),'a'.repeat(24*1024+1));
  await assert.rejects(projectProjection(dir,'antigravity'),/24 KiB/);
});
