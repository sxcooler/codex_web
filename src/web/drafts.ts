import type { TurnSettings } from './TurnOptions.tsx';
import type { Attachment } from './Attachments.tsx';
import type { Submission,Outgoing } from './submission.ts';
import type {Json} from './api.ts';
import type {UiText} from './i18n/types.ts';
import type {ConversationWriteCeiling,HandoffSelection,QueueTurnInput,TurnAction,TurnCommand} from '../harness.ts';
import {canonicalConversationId} from './conversationIdentity.ts';
export type ForkResult={status:'pending'|'created'|'failed'|'unknown';threadId?:string;href?:string;message?:UiText};
export type RoundDraft={agentId?:string;settings:TurnSettings;intent?:TurnCommand;projectMemory?:boolean;proposeProjectMemory?:true;handoffSelection?:HandoffSelection;
  action?:Pick<TurnAction,'clientRequestId'|'turnId'|'requestId'>;ceilingDraft?:{mode:ConversationWriteCeiling;version:number};queueIntent?:QueueTurnInput};
export type Draft={initialSnapshot?:Json;creation?:{references?:string[];mode:string;projectId:string;nativeSelection?:string;selectedWorkspace?:string;name:string;folder:string;repo:string;agentId?:string};retainCreation?:boolean;text:string;settings:TurnSettings;attachments:Attachment[];outgoing?:Outgoing[];top?:number;follow?:boolean;intent?:Submission['current'];uncertain?:boolean;forkResults?:Record<string,ForkResult>;round?:RoundDraft};
const roundDraftPrefix='codex-web:round-draft:v1:';
const nativeCreationPrefix='codex-web:native-creation:v1:';
const creationDraftPrefix='codex-web:creation-draft:v1:';
const nativeTabKey='codexWebNativeCreationTab';
const canonicalKey=(key:string)=>key.startsWith('web:')&&!!canonicalConversationId('/conversations/'+key.slice(4));
const creationKey=(key:string)=>/^new:(?:\?(?:project=[a-f0-9]{16,24}|workspace=ws-[0-9a-f-]{36}))?$/.test(key);
const requestId=/^[a-zA-Z0-9_-]{8,128}$/;
const uploadId=/^[a-f0-9-]{36}$/;
type RetainedRoundDraft={scope:string;text:string;round:RoundDraft;attachments?:Attachment[]};
type FrozenNativeRequest=NonNullable<NonNullable<Draft['intent']>['nativeCreation']>;
type RetainedNativeCreation={scope:string;tab:string;request:FrozenNativeRequest;attachments:Attachment[];visibleText?:string};
const isRecord=(value:unknown):value is Record<string,unknown>=>typeof value==='object'&&value!==null&&!Array.isArray(value);
const draftText=(value:unknown)=>typeof value==='string'&&value.length<=12000?value:undefined;
const submittedText=({body}:FrozenNativeRequest):string=>body.prompt??body.initialPrompt??'';
const editedText=(value:string,request:FrozenNativeRequest)=>value===submittedText(request)?undefined:draftText(value);

function nativeTab(create=false){
  try{
    const token=history.state?.[nativeTabKey];
    if(typeof token==='string'&&uploadId.test(token))return token;
    if(!create)return;
    const next=crypto.randomUUID();
    history.replaceState({...history.state,[nativeTabKey]:next},'');
    return next;
  }catch{return;}
}

function safeRepository(value:unknown):value is string{
  if(typeof value!=='string'||value.length>2048||/[\s\x00-\x1f\\]/.test(value))return false;
  if(/^[a-zA-Z0-9_.]+@[a-zA-Z0-9.-]+:[a-zA-Z0-9_][a-zA-Z0-9_./-]*$/.test(value))return true;
  try{
    const url=new URL(value);
    return ['https:','ssh:'].includes(url.protocol)&&!!url.hostname&&!url.password&&!url.search&&!url.hash
      &&(url.protocol!=='https:'||!url.username)&&/^\/[a-zA-Z0-9_]/.test(url.pathname);
  }catch{return false;}
}

function frozenRequest(value:unknown):FrozenNativeRequest|undefined{
  if(!isRecord(value)||!isRecord(value.body))return;
  const {path,body}=value;
  if(path!=='/sessions'&&path!=='/projects'&&path!=='/projects/clone')return;
  if(typeof body.clientRequestId!=='string'||!requestId.test(body.clientRequestId)||body.agentId!==undefined&&body.agentId!=='codex')return;
  const cleaned:Json={clientRequestId:body.clientRequestId};
  if(body.agentId==='codex')cleaned.agentId=body.agentId;
  const strings:Record<string,number>=path==='/sessions'?{projectId:120,nativeProjectId:120,prompt:12000}
    :{name:120,folderName:80,initialPrompt:12000};
  for(const [field,max] of Object.entries({...strings,model:120,effort:120,permissionMode:64})){
    const fieldValue=body[field];
    if(fieldValue===undefined)continue;
    if(field==='nativeProjectId'&&fieldValue===null){cleaned[field]=null;continue;}
    if(typeof fieldValue!=='string'||fieldValue.length>max)return;
    cleaned[field]=fieldValue;
  }
  if(path!=='/sessions'&&(!cleaned.name||!cleaned.folderName||/[\\/\x00-\x1f]/.test(cleaned.folderName)))return;
  if(path==='/projects/clone'){
    if(!safeRepository(body.repoUrl))return;
    cleaned.repoUrl=body.repoUrl;
  }
  if(typeof body.useLastTaskSettings==='boolean')cleaned.useLastTaskSettings=body.useLastTaskSettings;
  if(body.attachmentIds!==undefined){
    if(!Array.isArray(body.attachmentIds)||body.attachmentIds.length>5||new Set(body.attachmentIds).size!==body.attachmentIds.length
      ||!body.attachmentIds.every(id=>typeof id==='string'&&uploadId.test(id)))return;
    cleaned.attachmentIds=body.attachmentIds;
  }
  return {path,body:cleaned};
}

function attachmentLabels(value:unknown,ids:readonly string[]=[]):Attachment[]{
  if(!Array.isArray(value))return [];
  return ids.flatMap(id=>{
    const item=value.find(file=>isRecord(file)&&file.uploadId===id);
    if(!isRecord(item)||typeof item.name!=='string'||typeof item.size!=='number'||!Number.isSafeInteger(item.size)||item.size<0)return [];
    const name=item.name.split(/[\\/]/).at(-1)?.replace(/[\x00-\x1f]/g,'').slice(0,255);
    return name?[{key:id,uploadId:id,name,size:item.size,status:'unconfirmed'}]:[];
  });
}

function creationAttachments(value:unknown){
  if(!Array.isArray(value))return [];
  const ids=[...new Set(value.flatMap(item=>isRecord(item)&&typeof item.uploadId==='string'&&uploadId.test(item.uploadId)?[item.uploadId]:[]))].slice(0,5);
  return attachmentLabels(value,ids).map(item=>{
    const saved=value.find(file=>isRecord(file)&&file.uploadId===item.uploadId);
    return saved?.status==='ready'?{...item,status:'ready' as const}:item;
  });
}

function restoredCreation(request:FrozenNativeRequest,labels:unknown,visibleText?:string):Draft{
  const {path,body}=request,projectId=body.projectId??'';
  const ids=body.attachmentIds??[];
  const settings:TurnSettings={};
  for(const setting of ['model','effort','permissionMode'] as const){
    if(typeof body[setting]==='string')settings[setting]=body[setting];
  }
  return {text:visibleText??submittedText(request),uncertain:true,attachments:attachmentLabels(labels,ids),settings,
    creation:{mode:path==='/sessions'?'existing':path==='/projects/clone'?'clone':'new',projectId,agentId:body.agentId,
      nativeSelection:body.nativeProjectId?'native:'+body.nativeProjectId:projectId?'workspace:'+projectId:'',
      selectedWorkspace:projectId,name:body.name??'',folder:body.folderName??'',repo:body.repoUrl??''},
    intent:{signature:'',id:body.clientRequestId,hasAttachments:ids.length>0,nativeCreation:request}};
}

class Drafts extends Map<string,Draft>{
  private scope='';
  private retained=new Set<string>();
  private nativeRetained=new Map<string,RetainedNativeCreation>();

  setRoundScope(scope:unknown){
    const next=typeof scope==='string'&&/^[a-f0-9]{64}$/.test(scope)?scope:'';
    if(next&&next===this.scope)return;
    super.clear();this.retained.clear();this.nativeRetained.clear();this.scope=next;
    const tab=next?nativeTab():undefined;
    try{
      for(let index=sessionStorage.length-1;index>=0;index--){
        const storedKey=sessionStorage.key(index);
        if(storedKey?.startsWith(creationDraftPrefix)){
          const key=storedKey.slice(creationDraftPrefix.length);
          let record:unknown;
          try{record=JSON.parse(sessionStorage.getItem(storedKey)??'null');}catch{}
          const value=tab&&isRecord(record)&&record.scope===next&&record.tab===tab&&creationKey(key)&&isRecord(record.draft)?record.draft:undefined;
          const creation=value?.creation;
          if(!value||!isRecord(creation)||typeof creation.agentId!=='string'||!creation.agentId||!['existing','new','clone'].includes(String(creation.mode))||
            !['projectId','name','folder','repo'].every(field=>typeof creation[field]==='string')){sessionStorage.removeItem(storedKey);continue;}
          if(!this.nativeRetained.has(key))super.set(key,{creation:creation as Draft['creation'],retainCreation:true,text:draftText(value.text)??'',
            settings:{},attachments:creationAttachments(value.attachments),
            ...(isRecord(value.intent)&&typeof value.intent.id==='string'&&requestId.test(value.intent.id)&&typeof value.intent.signature==='string'
              ?{intent:{id:value.intent.id,signature:value.intent.signature,hasAttachments:value.intent.hasAttachments===true},uncertain:value.uncertain===true}:{})});
        }else if(storedKey?.startsWith(nativeCreationPrefix)){
          const key=storedKey.slice(nativeCreationPrefix.length);
          let record:unknown;
          try{record=JSON.parse(sessionStorage.getItem(storedKey)??'null');}catch{}
          const request=tab&&creationKey(key)&&isRecord(record)&&record.scope===next&&record.tab===tab?frozenRequest(record.request):undefined;
          if(!request||!tab||!isRecord(record)){sessionStorage.removeItem(storedKey);continue;}
          const visibleText=draftText(record.visibleText);
          const draft=restoredCreation(request,record.attachments,visibleText);
          super.set(key,draft);this.nativeRetained.set(key,{scope:next,tab,request,attachments:draft.attachments,visibleText});
          continue;
        }
        if(!storedKey?.startsWith(roundDraftPrefix))continue;
        const key=storedKey.slice(roundDraftPrefix.length);
        let record:Partial<RetainedRoundDraft>|null=null;
        try{record=JSON.parse(sessionStorage.getItem(storedKey)??'null');}catch{}
        const limit=record?.round?.ceilingDraft;
        const queue=record?.round?.queueIntent;
        if(!next||record?.scope!==next||!canonicalKey(key)||typeof record.text!=='string'||!record.round?.settings
          ||limit&&(!['inherit','read-only','workspace'].includes(limit.mode)||!Number.isSafeInteger(limit.version)||limit.version<0)
          ||queue&&(typeof queue.clientRequestId!=='string'||!requestId.test(queue.clientRequestId)||typeof queue.expectedTurnId!=='string'||draftText(queue.text)===undefined)
          ||record.round.intent&&(record.round.intent.text!==record.text||typeof record.round.intent.clientRequestId!=='string')){
          sessionStorage.removeItem(storedKey);continue;
        }
        const {text,round}=record;
        const files=Array.isArray(record.attachments)?record.attachments.slice(0,5):[];
        const ids=files.flatMap(item=>typeof item?.uploadId==='string'&&uploadId.test(item.uploadId)?[item.uploadId]:[]);
        const attachments=attachmentLabels(files,ids).map(file=>({...file,status:'ready'} as const));
        super.set(key,{text,round,settings:{},attachments});this.retained.add(key);
      }
    }catch{}
  }

  private saveRound(key:string,value:Draft){
    if(!this.scope||!canonicalKey(key))return false;
    try{
      const ids=value.round?.intent?.attachmentIds??value.attachments.flatMap(item=>item.status==='ready'&&item.uploadId?[item.uploadId]:[]);
      const attachments=attachmentLabels(value.attachments,ids);
      if(!value.round?.intent&&!value.round?.action&&!value.round?.ceilingDraft&&!value.round?.queueIntent&&!value.text&&!attachments.length){
        sessionStorage.removeItem(roundDraftPrefix+key);this.retained.delete(key);
      }else{
        sessionStorage.setItem(roundDraftPrefix+key,JSON.stringify({scope:this.scope,text:value.text,round:value.round,...(attachments.length&&{attachments})}));
        this.retained.add(key);
      }
      return true;
    }catch{return false;}
  }

  freezeRound(key:string,value:Draft){
    if(!this.saveRound(key,value))return false;
    super.set(key,value);return true;
  }

  setReadingPosition(key:string,top:number,follow:boolean){
    const cached=this.get(key)??{text:'',settings:{},attachments:[]};
    if(cached.top===top&&cached.follow===follow)return;
    // Reading position is tab-local. A scroll must not rewrite a retained submission.
    super.set(key,{...cached,top,follow});
  }

  freezeNativeCreation(key:string,value:Draft){
    this.set(key,value);
    if(!this.scope||!creationKey(key))return false;
    const request=frozenRequest(value.intent?.nativeCreation);
    if(!request||request.body.clientRequestId!==value.intent?.id)return false;
    const tab=nativeTab(true);
    if(!tab)return false;
    const attachments=attachmentLabels(value.attachments,request.body.attachmentIds);
    return this.saveNativeCreation(key,{scope:this.scope,tab,request,attachments,visibleText:editedText(value.text,request)});
  }

  private saveNativeCreation(key:string,record:RetainedNativeCreation){
    try{
      sessionStorage.setItem(nativeCreationPrefix+key,JSON.stringify(record));
      this.nativeRetained.set(key,record);
      return true;
    }catch{return false;}
  }

  private forgetNativeCreation(key:string){
    if(this.nativeRetained.delete(key))try{sessionStorage.removeItem(nativeCreationPrefix+key);}catch{}
  }

  override set(key:string,value:Draft){
    if(this.retained.has(key))this.saveRound(key,value);
    const frozen=this.nativeRetained.get(key);
    if(frozen){
      if(!value.intent?.nativeCreation||value.intent.id!==frozen.request.body.clientRequestId)this.forgetNativeCreation(key);
      else {
        const visibleText=editedText(value.text,frozen.request);
        if(visibleText!==frozen.visibleText)this.saveNativeCreation(key,{...frozen,visibleText});
      }
    }
    if(this.scope&&creationKey(key))try{
      const {creation,text,uncertain,intent}=value;
      const tab=value.retainCreation&&creation?.agentId&&!intent?.nativeCreation?nativeTab(true):undefined;
      if(creation&&tab){
        const attachments=creationAttachments(value.attachments),repo=creation.repo&&safeRepository(creation.repo)?creation.repo:'';
        const savedIntent=intent&&repo===creation.repo?{id:intent.id,signature:intent.signature,hasAttachments:intent.hasAttachments}:undefined;
        sessionStorage.setItem(creationDraftPrefix+key,JSON.stringify({scope:this.scope,tab,draft:{creation:{...creation,repo},text,uncertain,attachments,intent:savedIntent}}));
      }else sessionStorage.removeItem(creationDraftPrefix+key);
    }catch{}
    return super.set(key,value);
  }

  override delete(key:string){
    if(this.retained.delete(key))try{sessionStorage.removeItem(roundDraftPrefix+key);}catch{}
    this.forgetNativeCreation(key);
    if(creationKey(key))try{sessionStorage.removeItem(creationDraftPrefix+key);}catch{}
    return super.delete(key);
  }

  override clear(){this.setRoundScope(undefined);}
}

export const drafts=new Drafts();
export function suggestedDraft(current:string,value:unknown):string|null{
 if(typeof value!=='string'||!value.trim()||value.length>12000)return null;
 const next=current?current+'\n\n'+value:value;
 return next.length<=12000?next:null;
}
