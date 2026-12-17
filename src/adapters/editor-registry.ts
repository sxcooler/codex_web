import {agyPermissionModes} from '../shared/agy-permissions.ts';
import {access,stat} from 'node:fs/promises';
import {constants} from 'node:fs';
import {delimiter,isAbsolute,join} from 'node:path';
import type {Runtime} from './codex/runtime.ts';
import {openAntigravityEditor} from './antigravity/interactive.ts';
import {acpConversationDriver} from './antigravity/conversation-driver.ts';
import {antigravityHistory} from './antigravity/history.ts';
import {antigravityPlugins} from './antigravity/plugins.ts';
import {antigravityUsage} from './antigravity/usage.ts';
import {antigravityUserHome,resolveAntigravityCli} from './antigravity/cli.ts';
import {antigravityModelDiscovery} from './antigravity/models.ts';
import {readAntigravityPermissions} from './antigravity/permissions.ts';
import {codexConversationDriver} from './codex/conversation-driver.ts';
import type {EditorAgent,LegacyEditorBinding} from '../shared/agents.ts';
import type {ConversationDriver} from '../shared/conversation-turn-driver.ts';
import type {NativeFirstMemoryReader} from '../shared/project-memory.ts';
import {configuredForegroundAgents} from './foreground-acp.ts';

type RegisteredEditor=EditorAgent&{conversation?:ConversationDriver};

export function nativeEditorAgent(runtime:Runtime,firstMemory?:NativeFirstMemoryReader,uploads?:Parameters<typeof codexConversationDriver>[2]):RegisteredEditor&{conversation:ConversationDriver}{
  return {id:'codex',label:'Codex',view:'native',nativeSettings:true,nativeAccountUsage:true,conversation:codexConversationDriver(runtime,firstMemory,uploads),
    available:()=>available(runtime.modelInfo().executable),async models(){
      const {data}=await runtime.models();
      const visible=data.filter(item=>!item.hidden&&typeof item.model==='string');
      const preferred=visible.find(item=>item.isDefault);
      return {models:visible.map(item=>({id:item.model,label:item.displayName||item.model,
        efforts:(item.supportedReasoningEfforts??[]).map((entry:any)=>typeof entry==='string'?entry:entry.reasoningEffort).filter(Boolean)})),
        defaultModel:preferred?.model,defaultEffort:preferred?.defaultReasoningEffort};
    },
  };
}

export function editorAgents(runtime:Runtime|undefined,options:{
  dataDir:string;warn:(message:string)=>void;
  legacy:LegacyEditorBinding;
  antigravityProxyFile?:string;
  verifyAcpProbe?:(agentId:string,scope:string,nativeSessionId:string)=>void;
  firstNativeMemory?:NativeFirstMemoryReader;
  nativeUploadSources?:Parameters<typeof codexConversationDriver>[2];
  nativeUnavailableReason?:string;
  agents?:EditorAgent[];drivers?:Partial<Record<string,ConversationDriver>>;
}):RegisteredEditor[] {
  const proxyFile=options.antigravityProxyFile;
  const openAgy:typeof openAntigravityEditor=(cwd,id,settings)=>openAntigravityEditor(cwd,id,{...settings,proxyFile});
  const discoverAgy=antigravityModelDiscovery(proxyFile);
  const native:RegisteredEditor=runtime?nativeEditorAgent(runtime,options.firstNativeMemory,options.nativeUploadSources):{
    id:'codex',label:'Codex',view:'native',available:async()=>false,models:async()=>({models:[]}),unavailableReason:options.nativeUnavailableReason??'Codex CLI unavailable.',
  };
  const builtin:EditorAgent[]=[
    native,
    {id:'antigravity',permissionModes:agyPermissionModes, label:'Antigravity', view:'standard', available:async()=>!!(await resolveAntigravityCli(proxyFile)),
      history:antigravityHistory(proxyFile),
      async discoverModels(cwd,owner,refresh){
        const result=await discoverAgy(cwd,owner,refresh);
        const cli=await resolveAntigravityCli(proxyFile).catch(()=>undefined);
        const nativePermissions=await readAntigravityPermissions(cli&&antigravityUserHome(cli.env),cwd);
        return {...result,defaultPermissionMode:'native',nativePermissions};
      },
      open:openAgy,plugins:()=>antigravityPlugins(proxyFile),usage:(model,context)=>antigravityUsage(model,context,proxyFile),passiveUsage:true,attachmentUploads:true,
      openOwned:(cwd,id,beforeBind)=>openAgy(cwd,id,{beforeBind}),
      conversation:acpConversationDriver({agentId:'antigravity',...options.legacy,open:openAgy,attachments:true,queue:true,input:true}),
      async models(cwd) {
        const scope=options.legacy.scope();
        const session=await openAgy(cwd,undefined,{beforeBind:id=>{
          if(!scope||scope!==options.legacy.scope())throw new Error('The ACP host scope changed during model discovery.');
          options.verifyAcpProbe?.('antigravity',scope,id);
        }});
        try { return {...session.catalog,attachmentTypes:session.attachmentTypes,sessionCapabilities:session.sessionCapabilities}; }
        finally { await session.disconnect(); }
      }},
  ];
  const installed=options.agents?.map(agent=>agent.id===native.id&&agent.view==='native'
    ? {...agent,conversation:agent.conversation??native.conversation}:agent)??builtin;
  const reserved=new Set(['local',...builtin.map(agent=>agent.id),...installed.map(agent=>agent.id),...Object.keys(options.drivers??{})]);
  return [...installed,...configuredForegroundAgents(options.dataDir,reserved,options.warn,options.verifyAcpProbe)].map(agent=>{
    const override=ownDriver(options.drivers,agent.id),driver=override??agent.conversation;
    return {...agent,nativeAccountUsage:agent===native&&!override?native.nativeAccountUsage:undefined,
      conversation:typeof driver==='function'?driver(options.legacy):driver};
  });
}

async function available(executable:string){
  const commands=process.platform==='win32'&&!/\.(exe|com)$/i.test(executable)?[executable,executable+'.exe']:[executable];
  const candidates=commands.flatMap(command=>isAbsolute(command)?[command]:
    (process.env.PATH??'').split(delimiter).filter(isAbsolute).map(path=>join(path,command)));
  const found=await Promise.all(candidates.map(async path=>{
    try{await access(path,constants.X_OK);return (await stat(path)).isFile();}
    catch{return false;}
  }));
  return found.some(Boolean);
}

function ownDriver(drivers:Partial<Record<string,ConversationDriver>>|undefined,id:string){
  return drivers&&Object.hasOwn(drivers,id)?drivers[id]:undefined;
}
