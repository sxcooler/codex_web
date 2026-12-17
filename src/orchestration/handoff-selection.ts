import {createHmac} from 'node:crypto';
import {conversationTurnError,type ConversationBinding,type ConversationTarget} from '../shared/conversation-turn-driver.ts';
import type {ConversationHandoff,ConversationTurn,HandoffSelection,SourceAttachment,TurnInput} from '../shared/conversation-turns.ts';

export const handoffSelectionLimit=256;
export const handoffTurnIdLimit=512;

export function canonicalHandoffSelection(selection:HandoffSelection|undefined):HandoffSelection|undefined {
  if(selection===undefined)return undefined;
  const ids=selection?.requiredTurnIds;
  if(!Array.isArray(ids)||ids.length>handoffSelectionLimit||new Set(ids).size!==ids.length
    ||ids.some(id=>typeof id!=='string'||!id||id.length>handoffTurnIdLimit)
    ||selection.acknowledgeAcpReplay!==undefined&&selection.acknowledgeAcpReplay!==true
    ||selection.selectedOnly!==undefined&&selection.selectedOnly!==true){
    throw conversationTurnError(409,'HANDOFF_SELECTION_INVALID','Choose valid user turns from this conversation.');
  }
  return {requiredTurnIds:[...ids].sort(),...(selection.selectedOnly&&{selectedOnly:true}),
    ...(selection.acknowledgeAcpReplay&&{acknowledgeAcpReplay:true})};
}

export function signHandoffSelection(key:Buffer,args:{
  conversationId:string;target:ConversationTarget;binding?:ConversationBinding;input:TurnInput;
  selection:HandoffSelection;draft:ConversationHandoff;memoryRevision?:number;
}){
  const {conversationId,target,binding,input,selection,draft,memoryRevision}=args;
  const scope=[target.cwd,target.projectId,target.nativeProjectId,target.scope,target.nativeSessionId,
    binding?.id,binding?.scope,binding?.account,binding?.nativeSessionId];
  return createHmac('sha256',key).update(JSON.stringify([
    'codex-web-handoff-selection-v1',conversationId,input.expectedVersion,scope,input.agentId,input.text,
    input.model,input.effort,input.permissionMode,selection.requiredTurnIds,memoryRevision,
    draft.bytes,draft.digest,draft.included,draft.omitted,draft.projectMemory,selection.acknowledgeAcpReplay,draft.acpReplayGaps,
    ...(selection.selectedOnly?['selected-only']:[]),...(draft.topicId?['topic',draft.topicId]:[]),
  ])).digest('hex');
}

type IncomingFiles=NonNullable<ConversationTurn['attachments']>;
export function handoffSourceFiles(turn:ConversationTurn):SourceAttachment[]{
  if(turn.attachments?.length)return turn.attachments;
  if(turn.sourceAttachments?.length)return turn.sourceAttachments;
  return turn.unsharedAttachments?[{kind:'unknown'}]:[];
}

const unavailableAttachment=()=>conversationTurnError(409,'HANDOFF_ATTACHMENT_DEPENDENCY_MISSING',
  'The requested historical attachment is unavailable or ambiguous. Attach the specific image or file to this message.');
const unavailableMessage=()=>conversationTurnError(409,'HANDOFF_DEPENDENCY_MISSING',
  'The referenced message is unavailable. Include the shareable source text in this message.');
const viewImage=/(?:查看|看|分析|识别|对照|参考|比较|解读|根据|基于|使用)(?:看|一下|下)?(?:上图|上面的(?:图|截图)|之前的(?:图|截图)|上一张(?:图|截图)|前面(?:的)?(?:图|截图)|上一条消息(?:中的|里的)(?:图|截图))|\b(?:see|look at|inspect|read|analy[sz]e|compare|review|interpret|use)\s+(?:(?:the|that|previous|prior|above|earlier)\s+){1,3}(?:figure|image|picture|screenshot)\b/i;
const imageWord=/图片|截图|上图|读图|\b(?:figure|image|picture|screenshot)\b/i;
const viewFile=/查看|看|分析|识别|对照|参考|解读|\b(?:see|look at|inspect|read|analy[sz]e|compare|review|interpret|use)\b/i;
const fileWord=/附件|文件|\b(?:attachment|file|document)\b/i;

function referenceId(raw:string){
  try{return decodeURIComponent(raw);}catch{return raw;}
}

export function resolveHandoffDependencies(text:string,turns:readonly ConversationTurn[],receiverId?:string,current:IncomingFiles=[]){
  const referenced=new Set<ConversationTurn>();
  const files=turns.filter(turn=>!turn.recovery).flatMap(turn=>handoffSourceFiles(turn).map(file=>({turn,file})));
  const receivedIds=new Set(files.filter(entry=>entry.turn.bindingId===receiverId).map(({file})=>file.uploadId));
  const available=({turn,file}:typeof files[number])=>turn.bindingId===receiverId||!!file.uploadId&&receivedIds.has(file.uploadId);
  const use=(candidates:typeof files,replacement:(file:IncomingFiles[number])=>boolean)=>{
    const attached=current.filter(replacement);
    const sameUpload=candidates[0]?.file.uploadId&&candidates.every(({file})=>file.uploadId===candidates[0].file.uploadId);
    if(attached.length===1||!attached.length&&(candidates.length===1||sameUpload)&&candidates.some(available))return;
    throw unavailableAttachment();
  };
  for(const match of text.matchAll(/(?:\b(?:turn|message):|[?&]roundId=)([^\s<>()\[\]"'&，。]+)/gi)){
    const id=referenceId(match[1]);
    const matches=turns.filter(turn=>turn.id===id||turn.nativeTurnId===id||turn.sourceTurnId===id);
    const bracket=text[match.index!-1];
    const explicit=match[0].startsWith('?')||match[0].startsWith('&')||bracket==='['||bracket==='<'||
      /^[a-f\d-]{36}(?:\/|$)/i.test(id);
    if(!matches.length&&!explicit)continue;
    if(matches.length!==1||matches[0].historyIncomplete&&matches[0].bindingId!==receiverId)throw unavailableMessage();
    referenced.add(matches[0]);
  }
  const explicitNames=new Set<string>();
  let imageNamed=false;
  for(const [,id] of text.matchAll(/\battachment:([a-f\d-]{36})(?![a-f\d-])/gi)){
    const candidates=files.filter(({file})=>file.uploadId===id);
    use(candidates,file=>file.uploadId===id);
    imageNamed||=candidates.some(({file})=>file.kind==='image')||current.some(file=>file.uploadId===id&&file.kind==='image');
    for(const {file} of candidates)if(file.name)explicitNames.add(file.name.toLowerCase());
  }
  for(const name of new Set(files.flatMap(({file})=>file.name?[file.name.toLowerCase()]:[]))){
    if(explicitNames.has(name))continue;
    const escaped=name.replace(/[.*+?^$(){}|[\]\\]/g,'\\$&');
    if(new RegExp('(?<![a-z0-9_.-])'+escaped+'(?![a-z0-9_-]|\\.[a-z0-9])','iu').test(text)){
      const candidates=files.filter(({file})=>file.name?.toLowerCase()===name);
      use(candidates,file=>file.name.toLowerCase()===name&&candidates.some(candidate=>candidate.file.kind===file.kind||candidate.file.kind==='unknown'));
      imageNamed||=candidates.some(({file})=>file.kind==='image');
    }
  }
  if(!imageNamed&&(viewImage.test(text)||referenced.size&&imageWord.test(text)&&viewFile.test(text))){
    const candidates=referenced.size?files.filter(({turn})=>referenced.has(turn)):
      files.filter(({file})=>file.kind!=='file');
    const lastTurn=referenced.size?undefined:candidates.at(-1)?.turn;
    const images=candidates.filter(({turn,file})=>(!lastTurn||turn===lastTurn)&&file.kind!=='file');
    if(images.length!==1||images[0].file.kind==='unknown'){
      if(current.filter(file=>file.kind==='image').length!==1)throw unavailableAttachment();
    }else use(images,file=>file.kind==='image');
  }else if(!imageNamed&&referenced.size&&fileWord.test(text)&&viewFile.test(text)){
    const selected=files.filter(({turn})=>referenced.has(turn));
    use(selected,()=>true);
  }
  return new Set([...referenced].map(turn=>turn.id));
}
