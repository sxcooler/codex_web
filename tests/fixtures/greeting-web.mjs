import {spawn} from 'node:child_process';
import {mkdir} from 'node:fs/promises';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {openAntigravityEditor} from '../../src/adapters/antigravity/interactive.ts';
import {acpConversationDriver} from '../../src/adapters/antigravity/conversation-driver.ts';
import {Runtime} from '../../src/codex/runtime.ts';
import {Projects} from '../../src/projects.ts';
import {buildServer} from '../../src/server/app.ts';
import {initializeAuth} from '../../src/server/auth.ts';

export const greetingPassword='synthetic-greeting-test';
export async function openGreetingWeb(dir,origin,distDir,conversationDrivers,{verifiedAccount=false}={}) {
  const native=join(dir,'native'), work=join(dir,'work'), dataDir=join(dir,'web');
  await Promise.all([mkdir(native),mkdir(work),initializeAuth(dataDir,greetingPassword)]);
  const fixture=name=>fileURLToPath(new URL(name,import.meta.url));
  const runtime=new Runtime({cwd:native,executable:process.execPath,args:[fixture('runtime-server.mjs'),'greeting',...(verifiedAccount?['verified-account']:[])],idleMs:120_000});
  const projects=new Projects(work);
  const project=await projects.create({name:'Greeting project',folderName:'greeting'});
  const open=(cwd,id,options)=>openAntigravityEditor(cwd,id,{...options,launch:()=>spawn(process.execPath,[fixture('editor-foreground-acp.mjs'),'greeting'],{cwd,stdio:'pipe',windowsHide:true,detached:process.platform!=='win32'})});
  const editorAgents=[
    {id:'codex',label:'Codex',view:'native',available:async()=>true,models:async()=>({models:[{id:'fixture',label:'Fixture'}],defaultModel:'fixture'})},
    {id:'antigravity',label:'Antigravity',view:'standard',available:async()=>true,open,
      openOwned:(cwd,id,beforeBind)=>open(cwd,id,{beforeBind}),
      conversation:legacy=>acpConversationDriver({agentId:'antigravity',...legacy,open}),
      async models(cwd){const session=await open(cwd);try{return session.catalog;}finally{await session.disconnect();}}},
  ];
  try {
    const app=await buildServer({origin,distDir,dataDir,runtime,projects,editorAgents,conversationDrivers});
    return {app,runtime,project,async close(){try{await app.close();}finally{await runtime.close();}}};
  } catch (error) {await runtime.close();throw error;}
}
