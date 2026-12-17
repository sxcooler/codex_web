import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { installReviewHook } from '../src/adapters/antigravity/managed.ts';

test('managed review hook allows only the scoped gateway in both native tool formats',async t=>{
  const cwd=await mkdtemp(join(tmpdir(),'harness review '));
  t.after(()=>rm(cwd,{recursive:true,force:true,maxRetries:3}));
  assert.match(await installReviewHook(cwd),/^[0-9a-f]{64}$/);
  const config=JSON.parse(await readFile(join(cwd,'.agents','hooks.json'),'utf8'));
  assert.equal(config.harness_review.PreToolUse[0].matcher,'*');
  const script=join(cwd,'.agents','harness-review.mjs');
  const decision=(message:unknown)=>JSON.parse(execFileSync(process.execPath,[script],{input:JSON.stringify(message),encoding:'utf8',windowsHide:true})).decision;
  assert.equal(decision({toolCall:{name:'mcp_codex_web_harness_source_read'}}),'allow');
  assert.equal(decision({toolCall:{name:'call_mcp_tool',args:{ServerName:'codex_web_harness',ToolName:'artifact_submit'}}}),'allow');
  assert.equal(decision({toolCall:{name:'call_mcp_tool',args:{ServerName:'private',ToolName:'source_read'}}}),'deny');
  assert.equal(decision({toolCall:{name:'run_command',args:{}}}),'deny');
  assert.equal(decision({}),'deny');
});
