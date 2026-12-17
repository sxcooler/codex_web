import type {AgentCatalog,EditorNativeSession,EditorToolStep} from '../../shared/agents.ts';
import {conversationTurnError,type ConversationBinding,type ConversationDriver,type ConversationTarget} from '../../shared/conversation-turn-driver.ts';
import {acpPromptSizer,openAntigravityEditor} from './interactive.ts';
import {agyPromptBytes} from '../../shared/agy-attachments.ts';
import {verifiedProviderSelection} from '../../shared/provider-continuity.ts';
import {openOwnedAcpSession} from '../../shared/acp-ownership.ts';

import {agyPermissionModes,agyPolicy,isAgyPermissionMode} from '../../shared/agy-permissions.ts';

type Open=typeof openAntigravityEditor;
const unavailable=(message:string)=>conversationTurnError(409,'CONVERSATION_CAPABILITY_UNAVAILABLE',message);
const bindingChanged=(message:string)=>conversationTurnError(409,'CONVERSATION_BINDING_CHANGED',message);

export function acpConversationDriver(options:{
  agentId:string;
  scope:()=>string|undefined;
  open?:Open;
  configuredAgent?:string;
  attachments?:boolean;
  queue?:boolean;
  input?:boolean;
  releaseLegacy?:(target:ConversationTarget)=>Promise<boolean>;
  legacyCatalog?:(id:string)=>Promise<AgentCatalog|undefined>;
  legacyLiveCatalog?:(id:string)=>AgentCatalog|undefined;
}):ConversationDriver{
  const open=options.open??openAntigravityEditor;
  const name=options.configuredAgent??'Antigravity';
  const native=!options.configuredAgent&&options.agentId==='antigravity';
  const defaultPermissionMode=native?'auto':'prompt';
  const permissions=native?agyPermissionModes.map(agyPolicy):[{id:'prompt',available:true,writeScope:'unknown',approval:'per-item'}] as const;
  const {attachments=!options.configuredAgent,queue=!options.configuredAgent,input=!options.configuredAgent}=options;
  type Connection={session:EditorNativeSession;dispatch?:()=>void};
  const connections=new Map<string,Connection>();
  let closing=false;
  const scope=()=>{
    const value=options.scope();
    if(!value)throw bindingChanged('The command or host binding for '+name+' is unavailable or changed.');
    return value;
  };
  const verify=(expected?:string)=>{
    const value=scope();
    if(expected!==undefined&&expected!==value)throw bindingChanged('The command or host binding for '+name+' changed.');
    return value;
  };
  const connected=(binding:ConversationBinding)=>{
    const entry=connections.get(binding.id);
    if(!entry||binding.nativeSessionId&&entry.session.nativeSessionId!==binding.nativeSessionId)
      throw bindingChanged('The '+name+' connection is unavailable or no longer belongs to this binding.');
    return entry;
  };
  const catalog=(session:EditorNativeSession)=>({...session.catalog,defaultPermissionMode,permissions:[...permissions],sessionCapabilities:session.sessionCapabilities,
    ...(attachments&&{attachmentTypes:session.attachmentTypes})});
  const capabilities:NonNullable<ConversationDriver['capabilities']>=async(target,binding)=>{
      const current=verify(binding?.scope);
      const existing=binding&&connections.get(binding.id);
      if(existing)return catalog(existing.session);
      const legacy=binding?.legacy&&target.legacyId?await options.legacyCatalog?.(target.legacyId):undefined;
      if(legacy)return {...legacy,defaultPermissionMode,permissions:[...permissions]};
      const known=binding?.nativeSessionId;
      if(known)target.verifyAcpProbe?.(options.agentId,current,known,true);
      const openProbe=(beforeBind?:(id:string)=>void)=>open(target.cwd,known,{strictClose:true,oneTimePermissions:true,beforeBind});
      const probe=target.verifyAcpProbe?await openOwnedAcpSession(openProbe,id=>{
        verify(current);
        target.verifyAcpProbe?.(options.agentId,current,id,!!known);
      }):await openProbe();
      try{
        if(binding?.nativeSessionId&&probe.nativeSessionId!==binding.nativeSessionId)throw bindingChanged('The native session binding changed during model discovery.');
        verify(binding?.scope);
        return catalog(probe);
      }
      finally{await probe.disconnect();}
  };
  return {
    ...(attachments&&{attachments:true}),
    ...(queue&&{queue:native?{permissionMode:'native',permissionModes:agyPermissionModes}:{permissionMode:'prompt'}}),
    ...(input&&{input:true}),
    cancelWhileDispatching:true,
    recordsAcpReplay:true,
    uniqueNativeHandle:true,
    bindingCurrent:binding=>!!binding.scope&&binding.scope===options.scope(),
    capabilities,
    liveCapabilities(target,binding){
      verify(binding?.scope);
      const session=binding&&connections.get(binding.id)?.session;
      if(session)return catalog(session);
      const legacy=binding?.legacy&&target.legacyId?options.legacyLiveCatalog?.(target.legacyId):undefined;
      return {...legacy,models:legacy?.models??[],defaultPermissionMode,permissions:[...permissions]};
    },
    async validate(selection,target,binding,previous){
      verify(binding?.scope);
      const requested=selection.permissionMode;
      if(native?requested!==undefined&&requested!=='native'&&requested!=='prompt'&&!isAgyPermissionMode(requested):requested!=='prompt')
        throw unavailable(name+' uses its native permission policy in this session.');
      const selected={...selection,permissionMode:native?(isAgyPermissionMode(requested)?requested:'native'):'prompt',effort:selection.effort||undefined};
      if(binding?.nativeSessionId&&previous&&(selection.model===undefined||selection.effort===undefined||selection.effort==='')){
        return verifiedProviderSelection(await capabilities(target,binding),selected,previous);
      }
      return selected;
    },
    async inspect({binding,target}){
      const current=verify(binding.scope);
      const originating=target.agentId===options.agentId&&target.nativeSessionId===binding.nativeSessionId;
      const turns=originating?target.loadTurns?.()??target.turns??[]:[];
      return {scope:current,turns,
        blocked:turns.some(turn=>turn.status==='running'||turn.status==='unknown')?'The legacy '+name+' run has an unresolved result.':undefined};
    },
    async open({binding,target,claimNativeHandle,onSessionEvent}){
      const current=verify(binding.scope);
      if(closing)throw bindingChanged('The '+name+' conversation driver is closing.');
      let entry=connections.get(binding.id);
      if(!entry){
        const connection:Partial<Connection>={};
        const openConnection=(beforeBind?:(id:string)=>void)=>open(target.cwd,binding.nativeSessionId,{
          strictClose:true,oneTimePermissions:true,beforeBind,beforePrompt:()=>{
            verify(current);
            if(closing||!connection.dispatch)throw bindingChanged(name+' prompt dispatch could not be verified.');
            connection.dispatch();
          },
        });
        const session=claimNativeHandle?await openOwnedAcpSession(openConnection,id=>{
          verify(current);
          claimNativeHandle(id,current);
        }):await openConnection();
        entry=Object.assign(connection,{session});
        if(closing||options.scope()!==current){
          await session.disconnect();
          throw bindingChanged('The '+name+' host changed while preparing the session.');
        }
        session.onSessionEvent=event=>{if(!closing&&options.scope()===current&&connections.get(binding.id)===entry)onSessionEvent?.(event);};
        connections.set(binding.id,entry);
      }
      return {scope:current,nativeSessionId:entry.session.nativeSessionId,replay:entry.session.takeReplay?.()};
    },
    promptBudget(binding,attachments){
      verify(binding.scope);
      const {session}=connected(binding);
      return {limitBytes:agyPromptBytes,bytes:acpPromptSizer(session.nativeSessionId,attachments)};
    },
    async run({binding,selection,prompt,attachments,events}){
      verify(binding.scope);
      const entry=connected(binding);
      const title=entry.session.catalog.sessionDetails?.title;
      if(title)entry.session.onSessionEvent?.({kind:'title',text:title,time:Date.now()});
      const permissionMode=native?selection.permissionMode??'native':'prompt';
      const readback=await entry.session.select(selection.model,selection.effort,permissionMode);
      const policy=permissions.find(mode=>mode.id===permissionMode);
      const configured={...readback,permissionMode,approval:policy?.approval,writeScope:'unknown'} as const;
      let reply='',timer:NodeJS.Timeout|undefined;
      let toolSteps:EditorToolStep[]|undefined;
      const refresh=()=>{timer??=setTimeout(()=>{timer=undefined;events.update({reply,toolSteps});},100);};
      entry.dispatch=()=>events.dispatch({configured});
      try{
        const result=await entry.session.prompt(prompt,{
          text:delta=>{
            reply+=delta;
            refresh();
          },
          pending:pending=>events.update({pending}),
          permission:permission=>events.update({permission}),
          permissionCleared:()=>events.update({permission:null}),
          permissionHistory:permissionHistory=>events.update({permissionHistory}),
          tool:(_summary,steps)=>{if(steps){toolSteps=steps;refresh();}},
        },attachments);
        // ACP v1 session updates have no prompt request ID. The prompt reply is correlated by RPC ID.
        return {...result,reply,...(toolSteps&&{toolSteps}),received:result.received!==false&&result.status!=='unknown'};
      }finally{
        clearTimeout(timer);
        delete entry.dispatch;
      }
    },
    async release({binding,target}){
      verify(binding.scope);
      if(binding.legacy)return await options.releaseLegacy?.(target)??false;
      const entry=connections.get(binding.id);
      // A handle alone does not prove that a previous Web process closed its writer.
      if(!entry)return !binding.nativeSessionId;
      if(!entry.session.sessionCapabilities?.close)return false;
      await entry.session.close(true);
      connections.delete(binding.id);
      return true;
    },
    async proveRecoveryRelease({binding}){
      const current=verify(binding.scope);
      const entry=connections.get(binding.id);
      if(!binding.scope||!binding.nativeSessionId||binding.legacy||!entry
        ||entry.session.nativeSessionId!==binding.nativeSessionId||entry.dispatch)return undefined;
      if(!await entry.session.closeForRecovery?.()||options.scope()!==current)return undefined;
      connections.delete(binding.id);
      return 'acp-close';
    },
    async cancel({binding,beforeWrite}){
      verify(binding.scope);
      return connected(binding).session.cancel(()=>{verify(binding.scope);beforeWrite();})?'written':'not-sent';
    },
    async answer({binding,requestId,optionId,answer,beforeWrite}){
      verify(binding.scope);
      const entry=connected(binding);
      if(answer!==undefined&&entry.session.respond&&!optionId){
        entry.session.respond(requestId,answer,()=>{verify(binding.scope);beforeWrite();});
        return 'written';
      }
      if(!optionId)throw unavailable('Choose a native '+name+' permission response.');
      entry.session.answer(requestId,optionId,()=>{verify(binding.scope);beforeWrite();});
      return 'written';
    },
    async close(){
      closing=true;
      const released=new Set<string>();
      await Promise.allSettled([...connections].map(async([id,entry])=>{
        await entry.session.close();
        released.add(id);
      }));
      return released;
    },
  };
}
