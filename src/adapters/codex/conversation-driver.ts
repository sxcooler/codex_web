import {randomUUID} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {pathKey} from '../../projects.ts';
import {conversationTurnError,type ConversationDriver} from '../../shared/conversation-turn-driver.ts';
import type {HandoffStatus,TurnSelection,TurnSettings} from '../../shared/conversation-turns.ts';
import {nativeConversationScope,type Runtime} from './runtime.ts';
import type {PermissionMode,PermissionPolicy} from './permissions.ts';
import type {NativeFirstMemory} from '../../shared/project-memory.ts';
import {originalFirstMemoryItem} from './first-memory-projection.ts';
import {verifiedProviderSelection} from '../../shared/provider-continuity.ts';
import {conversationWriteCeilingUnsupported} from '../../shared/conversation-write-ceiling.ts';
import {encodedUploadName,type NativeUploadSource} from '../../shared/native-upload.ts';

const rejected=(message:string)=>conversationTurnError(409,'CONVERSATION_BINDING_CHANGED',message);
const unavailable=(message:string)=>conversationTurnError(409,'CONVERSATION_CAPABILITY_UNAVAILABLE',message);
type NativeTurn={id?:unknown;status?:unknown;itemsView?:unknown;items?:readonly Record<string,any>[]};
type ReadUploadSources=(clientId:string)=>NativeUploadSource[];
export function nativeHandoffTurns(turns:readonly NativeTurn[],bindingId:string,firstMemory?:NativeFirstMemory,readUploads?:ReadUploadSources){
  return turns.map(turn=>{
    if(typeof turn.id!=='string'||!turn.id){
      throw conversationTurnError(409,'HANDOFF_HISTORY_INCOMPLETE','The native thread has unread history.');
    }
    const user:string[]=[],replies:string[]=[];
    let memory:NativeFirstMemory|undefined;
    const sourceAttachments:{kind:'image'|'file'|'unknown';uploadId?:string;name?:string}[]=[];
    let historyIncomplete=!Array.isArray(turn.items)||turn.itemsView==='notLoaded';
    for(const item of historyIncomplete?[]:turn.items!){
      if(item.type==='userMessage'){
        const original=firstMemory&&originalFirstMemoryItem(firstMemory,turn.id,item);
        if(original)memory=firstMemory;
        const content=original?.content??item.content;
        if(!Array.isArray(content)){historyIncomplete=true;continue;}
        let uploads:NativeUploadSource[]|undefined;
        for(const part of content){
          const image=part?.type==='image'||part?.type==='localImage';
          const name=part?.type==='text'&&typeof part.text==='string'?encodedUploadName(part.text):undefined;
          if(image||name){
            uploads??=typeof item.clientId==='string'?readUploads?.(item.clientId)??[]:[];
            const source=uploads.find(({input})=>input.type===part.type&&(input.type==='text'?input.text===part.text:input.path===part.path));
            sourceAttachments.push(source?{kind:source.kind,name:source.name,uploadId:source.uploadId}:name?{kind:'file',name}:{kind:'image'});
          }else if(part?.type==='text'&&typeof part.text==='string')user.push(part.text);
          else sourceAttachments.push({kind:'unknown'});
        }
      }else if(item.type==='agentMessage'&&(item.phase==null||item.phase==='final_answer')&&item.delivery!=='async'&&typeof item.text==='string')replies.push(item.text);
    }
    const status:HandoffStatus=turn.status==='interrupted'?'cancelled':turn.status==='inProgress'?'running'
      :turn.status==='completed'||turn.status==='failed'?turn.status:'unknown';
    return {id:bindingId+'/'+turn.id,agentId:'codex',status,user:user.join('\n'),reply:replies.join('\n'),
      ...(memory&&{projectMemory:memory.projectMemory}),...(historyIncomplete&&{historyIncomplete:true as const}),
      ...(sourceAttachments.length&&{unsharedAttachments:true as const,sourceAttachments})};
  });
}
const approvals=(policy:PermissionPolicy):TurnSettings['approval']=>policy.approvalPolicy==='never'?'none'
  :policy.approvalsReviewer==='auto_review'?'auto-review':policy.approvalPolicy==='on-request'?'per-item':undefined;
function confirmedSettings(receipt:{model:string;reasoningEffort?:string|null;permissions:PermissionPolicy}|undefined,cwd:string):TurnSettings|undefined{
  if(!receipt)return;
  const settings:TurnSettings={};
  if(typeof receipt.model==='string'&&receipt.model)settings.model=receipt.model;
  if(typeof receipt.reasoningEffort==='string'&&receipt.reasoningEffort)settings.effort=receipt.reasoningEffort;
  const policy=receipt.permissions;
  if(policy){
    const sandbox=policy.sandbox;
    settings.permissionMode=policy.mode;
    settings.approval=approvals(policy);
    settings.writeScope=sandbox.type==='readOnly'?'read-only':sandbox.type==='dangerFullAccess'?'full'
      :sandbox.type==='workspaceWrite'&&sandbox.excludeTmpdirEnvVar&&sandbox.excludeSlashTmp
        &&sandbox.writableRoots.every((root:string)=>pathKey(root)===pathKey(cwd))?'workspace':'unknown';
  }
  if(Object.keys(settings).length)return settings;
}
const mode=(selection:TurnSelection)=>(selection.permissionMode??'ask') as PermissionMode;
type DriverInput=Parameters<ConversationDriver['inspect']>[0];

export function codexConversationDriver(runtime:Runtime,firstMemory?:(scope:string,threadId:string)=>NativeFirstMemory|undefined,readUploads?:ReadUploadSources):ConversationDriver {
  const closing=new AbortController();
  const verify=(thread:any,target:DriverInput['target'])=>{
    if(typeof thread?.cwd!=='string'||pathKey(thread.cwd)!==pathKey(target.cwd)
      ||target.nativeProjectId!==undefined&&thread.projectId!==target.nativeProjectId||thread.ephemeral){
      throw rejected('Codex did not confirm the conversation workspace.');
    }
  };
  const account=async(binding?:DriverInput['binding'])=>{
    const proof=await runtime.conversationAccount();
    if(binding?.account!==undefined&&binding.account!==proof.identity)throw rejected('The Codex login or workspace changed.');
    return proof;
  };
  const snapshot=async(input:DriverInput,scope:string,window:boolean)=>{
    const {binding,target}=input;
    if(!binding.nativeSessionId)throw rejected('The Codex binding has no native session.');
    const read=await runtime.snapshot(binding.nativeSessionId,{window,signal:closing.signal});
    if(nativeConversationScope(read)!==scope&&!read.unmaterialized)throw rejected('The Codex data scope could not be verified.');
    verify(read.thread,target);
    return read;
  };
  const verified=<T,>(input:DriverInput,operation:(scope:string,check:()=>void)=>Promise<T>)=>
    runtime.withConversationScope(input.binding.scope,async(scope,current)=>{
      const expected=await account(input.binding);
      const check=()=>{if(!current()||!expected.current())throw rejected('The Codex scope changed.');};
      check();
      return operation(scope,check);
    });
  const controls:NonNullable<ConversationDriver['controls']>=async target=>{
    const permissions=await runtime.permissionModes(target.cwd,{includeWriteCeilings:true});
    return {
      defaultModel:permissions.model??undefined,defaultEffort:permissions.effort??undefined,
      writeCeilings:permissions.writeCeilings,
      permissions:permissions.modes.map(({id,available,reason,summary})=>({
        id,available,reason,writeScope:summary.sandbox==='read-only'?'read-only':summary.sandbox==='danger-full-access'?'full'
          :summary.sandbox==='workspace-write'&&id!=='custom'?'workspace':'unknown',
        approval:summary.approvalPolicy==='never'?'none':summary.approvalsReviewer==='auto_review'?'auto-review'
          :summary.approvalPolicy==='on-request'?'per-item':undefined,
      })),
    };
  };
  const capabilities:NonNullable<ConversationDriver['capabilities']>=async target=>{
    const [catalog,metadata]=await Promise.all([runtime.models(),controls(target)]);
    const entries=catalog.data.filter(row=>!row.hidden&&typeof row.model==='string');
    const preferred=entries.find(row=>row.isDefault);
    return {
      ...metadata,
      models:entries.map(row=>({id:row.model,label:row.displayName||row.model,inputModalities:row.inputModalities,efforts:(row.supportedReasoningEfforts??[])
        .map((effort:any)=>typeof effort==='string'?effort:effort.reasoningEffort).filter(Boolean)})),
      defaultModel:metadata.defaultModel??preferred?.model,defaultEffort:metadata.defaultEffort??preferred?.defaultReasoningEffort,
    };
  };
  return {
    input:true,
    attachments:'native',
    nativeRequestNotifications:true,
    controls,
    capabilities,
    async verifyWriteCeiling(target,ceiling,binding){
      const nativeScope=binding?.scope??(target.agentId==='codex'?target.scope:undefined);
      await runtime.withConversationScope(nativeScope,async(_scope,current)=>{
        const proof=await account(binding);
        await runtime.verifyConversationWriteCeiling(target.cwd,ceiling);
        if(!current()||!proof.current())throw rejected('The Codex scope changed before admitting the write ceiling.');
      });
    },
    async validate(selection,target,_binding,previous,writeCeiling){
      const choices=await capabilities(target);
      const verified=verifiedProviderSelection(choices,selection,previous);
      const policy=choices.permissions.find(entry=>entry.id===mode(selection));
      if(writeCeiling){
        if(!choices.writeCeilings?.includes(writeCeiling)){
          throw conversationTurnError(409,conversationWriteCeilingUnsupported,'Codex could not verify the conversation file write ceiling.');
        }
      }else if(!policy?.available)throw unavailable(policy?.reason??'Codex cannot enforce the selected permission policy.');
      const model=choices.models.find(entry=>entry.id===(verified.model??choices.defaultModel));
      if(verified.model&&!model)throw unavailable('The selected Codex model is unavailable.');
      if(verified.effort&&!model?.efforts?.includes(verified.effort))throw unavailable('The selected Codex model cannot use that reasoning effort.');
      return selection.effort===''&&model?.id===choices.defaultModel&&model?.efforts?.includes(choices.defaultEffort??'')
        ? {...verified,effort:choices.defaultEffort}:verified;
    },
    async inspect(input){
      return runtime.withConversationScope(input.binding.scope,async(scope,current)=>{
        const {identity,current:currentAccount}=await account(input.binding);
        if(!input.binding.nativeSessionId)return {scope,account:identity,turns:[]};
        const read=await snapshot(input,scope,false);
        if(!current()||!currentAccount())throw rejected('The Codex scope changed while reading history.');
        const origin=firstMemory?.(scope,input.binding.nativeSessionId);
        if(origin&&origin.projectId!==input.target.projectId)throw rejected('The native first turn belongs to a different project.');
        const turns=nativeHandoffTurns(read.thread.turns,input.binding.id,origin,readUploads).map((turn,index)=>{
          const raw=read.thread.turns[index];
          const clientRequestId=raw.items?.find((item:any)=>item.type==='userMessage'&&typeof item.clientId==='string')?.clientId;
          return {nativeTurnId:raw.id,clientRequestId,text:turn.user,reply:turn.reply,status:turn.status,
            projectMemory:turn.projectMemory,unsharedAttachments:turn.unsharedAttachments,sourceAttachments:turn.sourceAttachments,historyIncomplete:turn.historyIncomplete,
            routedModel:runtime.conversationModelRoute(input.binding.nativeSessionId!,raw.id)};
        });
        const awaitingWorkspaceResume=read.phase==='UNKNOWN'&&['idle','notLoaded'].includes(read.thread.status?.type)
          &&runtime.awaitingWorkspaceResume(input.binding.nativeSessionId,input.target.cwd,input.target.nativeProjectId);
        const blocked=runtime.conversationArchived(read.thread)?'The native Codex thread is archived.'
          :!awaitingWorkspaceResume&&['RUNNING','WAITING_APPROVAL','WAITING_INPUT','EXTERNAL','UNKNOWN'].includes(read.phase)
          ||read.pending?.length||read.syncConflict?'Codex still has active or unverified work.':undefined;
        return {scope,account:identity,turns,blocked};
      });
    },
    async open({binding,target,selection,writeCeiling}){
      return runtime.withConversationScope(binding.scope,async(scope,current)=>{
        const {identity,current:currentAccount}=await account(binding);
        let nativeSessionId=binding.nativeSessionId;
        if(!nativeSessionId){
          const created=await runtime.create({cwd:target.cwd,nativeProjectId:target.nativeProjectId,clientRequestId:randomUUID(),
            model:selection.model,permissionMode:mode(selection)},undefined,undefined,writeCeiling);
          if(nativeConversationScope(created)!==scope)throw rejected('Codex did not confirm the expected data scope.');
          nativeSessionId=created.threadId;
        }else{
          await runtime.assertConversationWritable(nativeSessionId);
          const header=await runtime.threadHeaderRead(nativeSessionId);
          verify(header,target);
          await runtime.cancelRelease(nativeSessionId);
          const result=await runtime.open(nativeSessionId,writeCeiling&&{cwd:target.cwd,mode:writeCeiling,projectId:target.nativeProjectId});
          if(result.phase!=='IDLE')throw rejected('Codex did not confirm an idle native thread.');
        }
        if(!current()||!currentAccount())throw rejected('The Codex scope changed during preparation.');
        return {scope,account:identity,nativeSessionId};
      });
    },
    async release(input){
      if(!input.binding.nativeSessionId)return true;
      const result=await verified(input,async()=>runtime.release(input.binding.nativeSessionId!)) as {handoffReady?:boolean};
      return result.handoffReady===true;
    },
    async proveRecoveryRelease(input){
      const {binding,target}=input;
      if(!binding.scope||!binding.nativeSessionId)return undefined;
      const sessionId=binding.nativeSessionId;
      return runtime.withConversationScope(binding.scope,async(scope,current)=>{
        const proof=await account(binding);
        const read=await snapshot(input,scope,false);
        verify(read.thread,target);
        if(!current()||!proof.current()||read.activeTurnId||read.pending?.length||read.syncConflict
          ||read.phase==='EXTERNAL'||!['idle','notLoaded'].includes(read.thread.status?.type))return undefined;
        const result=await runtime.release(sessionId,false,thread=>{
          if(!current()||!proof.current())throw rejected('The Codex scope changed before writer release.');
          verify(thread,target);
        });
        return current()&&proof.current()&&result.writerProof==='positive-lock'?'codex-writer':undefined;
      });
    },
    async run(input){
      const {binding,target,selection,clientRequestId,prompt,events,writeCeiling}=input;
      return runtime.withConversationScope(binding.scope,async(scope,current)=>{
        const proof=await account(binding),sessionId=binding.nativeSessionId!;
        const assertCurrent=()=>{
          if(closing.signal.aborted||!current()||!proof.current())throw rejected('The Codex scope changed before dispatch.');
        };
        if(input.nativeInput?.some(part=>part.type==='localImage')){
          const catalog=await capabilities(target,binding);
          const model=catalog.models.find(item=>item.id===(selection.model??catalog.defaultModel));
          if(model?.inputModalities?.length&&!model.inputModalities.includes('image')){
            throw conversationTurnError(415,'CONVERSATION_MODEL_IMAGE_UNSUPPORTED','The selected model cannot receive this image.');
          }
        }
        const accepted=await runtime.send(sessionId,{
          text:prompt,clientRequestId,model:selection.model,effort:selection.effort,permissionMode:mode(selection),nativeInput:input.nativeInput,
        },undefined,{assertCurrent,writeCeiling:writeCeiling&&{cwd:target.cwd,mode:writeCeiling,projectId:target.nativeProjectId},beforeDispatch:configuration=>{
          const configured=confirmedSettings(configuration,target.cwd);
          events.dispatch(configured?{configured}:undefined);
        }});
        const nativeTurnId=accepted.turnId;
        events.receive({nativeTurnId,routedModel:runtime.conversationModelRoute(sessionId,nativeTurnId)});
        let previous='';
        while(!closing.signal.aborted&&current()&&proof.current()){
          const read=await snapshot(input,scope,true);
          const raw=read.thread.turns.find((turn:any)=>turn.id===nativeTurnId);
          const confirmed=raw?nativeHandoffTurns([raw],binding.id)[0]:undefined;
          const routedModel=runtime.conversationModelRoute(sessionId,nativeTurnId);
          const pending=(read.pending??[]).filter((req:any)=>(req.params?.turnId??read.activeTurnId)===nativeTurnId)
            .map(({requestId,method,params}:any)=>({id:requestId,kind:['item/tool/requestUserInput','mcpServer/elicitation/request']
              .includes(method)?'input':'approval',method,data:params}));
          if(confirmed&&['completed','failed','cancelled'].includes(confirmed.status)&&!pending.length
            &&!read.syncConflict&&!read.activeTurnId&&['IDLE','RELEASED'].includes(read.phase)){
            return {status:confirmed.status,nativeTurnId,reply:confirmed.reply,routedModel};
          }
          if(['UNKNOWN','EXTERNAL'].includes(read.phase))break;
          const update={nativeTurnId,reply:confirmed?.reply??'',pending,routedModel};
          const serialized=JSON.stringify(update);
          if(serialized!==previous){events.update(update);previous=serialized;}
          await delay(500,undefined,{signal:closing.signal});
        }
        return {status:'unknown',nativeTurnId,error:'Codex did not confirm the native turn outcome.'};
      });
    },
    async cancel(input){
      if(!input.turn.nativeTurnId)throw rejected('The Codex turn has no verified native ID.');
      const result=await verified(input,async(_scope,check)=>runtime.abort(input.binding.nativeSessionId!,input.turn.nativeTurnId,()=>{check();input.beforeWrite();}));
      return result.status==='accepted'?'accepted':result.status==='rejected'?'rejected':'not-sent';
    },
    async answer(input){
      if(input.answer===undefined)throw unavailable('Choose a native Codex response.');
      await verified(input,async(_scope,check)=>runtime.respond(input.binding.nativeSessionId!,input.requestId,input.answer,
        ()=>{check();input.beforeWrite();},input.turn.nativeTurnId));
      return 'written';
    },
    async close(){closing.abort();},
  };
}
