import assert from 'node:assert/strict';
import {readFile,readdir} from 'node:fs/promises';
import {join,relative} from 'node:path';
import {fileURLToPath} from 'node:url';
import test from 'node:test';

const root=fileURLToPath(new URL('../',import.meta.url));
// Historical home/CLI details live in adapters. Detect new production dependencies in Web-owned modules.
const forbidden=[
  /(?:from\s*|(?:import|require)\s*\(\s*)['"](?:@openai\/|@google\/(?:genai|generative-ai)|[^'"]*\/codex\/runtime\.ts)/,
  /\bprocess\.env(?:\.(?:CODEX_HOME|CODEX_SQLITE_HOME)|\[['"](?:CODEX_HOME|CODEX_SQLITE_HOME)['"]\])/,
  /(?:\b(?:agentId|adapter)|\.agent(?:\.id)?|agent\.id)\s*(?:===|!==)\s*['"](?:codex|antigravity)['"]/,
  /['"](?:codex|antigravity)['"]\s*(?:===|!==)\s*(?:[\w?.]+\.)?(?:agentId|adapter|agent(?:\.id)?)\b/,
  /\bcase\s+['"](?:codex|antigravity)['"]\s*:/,
];
function violations(source:string){
  return source.split(/\r?\n/).flatMap((line,index)=>{
    if(/^\s*(?:import type\b|\/\/|\*)/.test(line))return [];
    return forbidden.some(rule=>rule.test(line))?[{line:index+1,source:line.trim()}]:[];
  });
}
test('provider boundary detects SDK imports, default profile reads and dispatch by product name',()=>{
  for(const code of ["import {Runtime} from '../codex/runtime.ts';","const api=require('@google/genai');",
    "process.env['CODEX_SQLITE_HOME']","return agentId==='antigravity';","return 'codex'===target.agentId;","case 'antigravity':"])
    assert.equal(violations(code).length,1,code);
  assert.deepEqual(violations("const label='Codex';\nconst oldUrl='/api/agents/antigravity/history';"),[]);
});
test('Web bootstrap, local workspace, shared contracts and the dispatcher stay provider independent',async()=>{
  const files=['src/server/main.ts','src/server/app.ts','src/server/api.ts','src/projects.ts','src/server/project-creation.ts',
    'src/server/editor-conversations.ts','src/server/conversation-turns.ts','src/server/conversation-attention.ts',
    'src/orchestration/dispatcher.ts','src/orchestration/editor-conversations.ts','src/orchestration/conversation-turns.ts',
    ...['main.tsx','AgentOptions.tsx','ProjectPicker.tsx','Settings.tsx','WebSettings.tsx','useConversationRounds.ts','ConversationUsage.tsx'].map(name=>'src/web/'+name)];
  for(const entry of await readdir(join(root,'src/shared'),{withFileTypes:true})){
    if(entry.isFile()&&entry.name.endsWith('.ts'))files.push('src/shared/'+entry.name);
  }
  // Native package projections and skill compatibility are verified in harness-capabilities.test.ts.
  const projection=new Map([
    ['src/shared/capabilities.ts',[/^\? adapter==='antigravity'$/, /^admission:\[/, /^requiredDuringExecution:/, /^adapter==='codex'\?/]],
    ['src/shared/knowledge.ts',[/^return \(adapter === 'codex' && \(compat === 'codex_only' \|\| compat === 'portable'\)\)$/, /^\|\| \(adapter === 'antigravity' && \(compat === 'agy_only' \|\| compat === 'portable'\)\);$/]],
    // Legacy native protocol, account fences and receipt recovery. Covered by conversation-turns-wire and provider-binding-upgrade.
    ['src/server/api.ts',[/^import \{nativeConversationScope,nativeImageCurrent,nativeNotificationCurrent,type Runtime\}/,
      /^if\(input.agentId&&input.agentId!=='codex'&&\(input.recoverCreation/,/^if\(!options.createEditorSession&&input.agentId!=='codex'\)throw/]],
    ['src/server/conversation-turns.ts',[/^import \{nativeConversationScope,type Runtime\}/]],
    ['src/orchestration/conversation-turns.ts',[/^if\(binding.agentId==='codex'&&row.managed\)this.claimNative/,/^const binding=this.state\(id\)\?\.bindings.find/,
      /^\(binding.agentId==='codex'\|\|this.verifyForegroundScope/,/^if\(turn.agentId==='codex'\|\|turn.deliveryState!=='received'\)return/,
      /^const nativeThreadId=turn.agentId==='codex'&&turn.nativeTurnId/,/^if\(target.agentId==='codex'&&target.scope&&target.nativeSessionId\)/,
      /^if\(agentId==='codex'\)\{$/,/^target.restrictedNative&&binding.agentId==='codex'/,/^if\(this.state\(id\)\?\.bindings.some\(binding=>binding.nativeSessionId&&binding.agentId!=='codex'/]],
    ['src/server/conversation-attention.ts',[/^if\(source.agentId==='codex'&&!native.items.some/,/^\(item.agentId!=='codex'\|\|nativeLive.some/]],
    ['src/orchestration/editor-conversations.ts',[/^const sig=agent.id==='antigravity'&&!commandIdentity/,/^if\(chat.agentId!=='antigravity'\)throw editorError\(409,'A Web name/,/^if\(agent.id!=='codex'\)throw editorError\(409,'This agent has no native conversation driver/]],
    // Legacy label, alias rename, native defaults and the Codex quota renderer. Covered by the existing workspace/browser fixtures.
    ['src/web/main.tsx',[/^const label=row.agentLabel\|\|/,/^\{native\|\|management\?<ConversationMenu /,/^if\(item.agentId==='codex'\)updateNativeSettings/]],
    ['src/web/AgentOptions.tsx',[/^export const legacyAcp=.*!agent\?\.operations&&agentId==='antigravity';$/]],
    ['src/web/ConversationUsage.tsx',[/^return target.agentId==='codex'\?<AccountUsageButton /]],
  ]);
  for(const file of files){
    const path=join(root,file),allowed=projection.get(file)??[];
    const found=violations(await readFile(path,'utf8')).filter(row=>!allowed.some(rule=>rule.test(row.source)));
    assert.deepEqual(found,[],relative(root,path));
  }
});
