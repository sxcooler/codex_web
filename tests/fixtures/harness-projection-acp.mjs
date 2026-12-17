import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

const cwd=process.cwd(),sessionId='synthetic-projected-acp';
const propose=process.argv[2]==='propose';
const send=message=>process.stdout.write(JSON.stringify({jsonrpc:'2.0',...message})+'\n');
let rpc;
for await (const line of createInterface({input:process.stdin})) {
  const {id,method,params}=JSON.parse(line);
  if (method==='initialize') {
    send({id,result:{protocolVersion:1,agentCapabilities:{mcpCapabilities:{http:true}}}});
  } else if (method==='session/new') {
    assert.equal(params.cwd,cwd);
    assert.equal(await readFile(join(cwd,'AGENTS.md'),'utf8'),'Bound the review to synthetic sources.');
    assert.match(await readFile(join(cwd,'.agents','rules','harness-review.md'),'utf8'),/trigger: always_on/);
    assert.match(await readFile(join(cwd,'.agents','skills','reviewer','SKILL.md'),'utf8'),/name: reviewer/);
    assert.match(await readFile(join(cwd,'.agents','hooks.json'),'utf8'),/PreToolUse/);
    assert.equal(params.mcpServers.length,1);
    const [server]=params.mcpServers;
    assert.equal(server.name,'codex_web_harness');
    assert.equal(server.type,'http');
    rpc=async (method,params)=>{
      const response=await fetch(server.url,{method:'POST',headers:{
        'content-type':'application/json',...Object.fromEntries(server.headers.map(item=>[item.name,item.value])),
      },body:JSON.stringify({jsonrpc:'2.0',id:1,method,params})});
      assert.equal(response.status,200);
      return (await response.json()).result;
    };
    const tools=(await rpc('tools/list')).tools.map(tool=>tool.name);
    assert.ok(tools.includes('memory_get')&&tools.includes('artifact_read'));
    assert.equal(tools.includes('memory_propose'),propose);
    send({id,result:{sessionId}});
  } else if (method==='session/prompt') {
    assert.equal(params.sessionId,sessionId);
    const memory=await rpc('tools/call',{name:'memory_get',arguments:{id:'host-approved'}});
    assert.equal(memory._meta.source.taskVersion,8);
    assert.equal(memory._meta.source.kind,'approve');
    const artifact=await rpc('tools/call',{name:'artifact_read',arguments:{id:'spec'}});
    assert.equal(artifact.content[0].text,'Shared synthetic spec');
    if(propose){
      const candidate=await rpc('tools/call',{name:'memory_propose',arguments:{quote:artifact.content[0].text,artifactId:'spec'}});
      assert.equal(JSON.parse(candidate.content[0].text).status,'proposed');
    }
    send({method:'session/update',params:{sessionId,update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'Projection inspected'}}}});
    send({id,result:{stopReason:'end_turn'}});
  } else assert.fail('Unexpected ACP method');
}
