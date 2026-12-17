import {checkedContent,sha256} from '../shared/knowledge.ts';
import type {ConversationHandoff,ConversationRequirementChange,ConversationTopic,HandoffBudgetFailure,HandoffMaterial,HandoffOmission,HandoffStatus,ProjectMemoryDelivery,ProjectMemoryReadState,ProjectMemoryReference,TurnLateEvidence} from '../shared/conversation-turns.ts';
import type {ProjectMemorySnapshot} from '../shared/project-memory.ts';
import type {ConversationPromptBudget} from '../shared/conversation-turn-driver.ts';
import type {AcpReplayCoverage} from '../shared/acp-replay.ts';

export type HandoffTurn={id:string;agentId:string;status:HandoffStatus;user:string;reply:string;sourceOnlyAttachments?:boolean;
  attachmentKinds?:readonly ('image'|'file'|'unknown')[];
  historyIncomplete?:true;
  lateTerminal?:Pick<TurnLateEvidence,'status'|'nativeTurnId'>;requirementChange?:ConversationRequirementChange;ownBinding?:boolean};
export const requirementDeliveryKey=(id:string)=>'requirement:'+id;
const fail=(code:string,message:string)=>Object.assign(new Error(message),{statusCode:409,code});
export const handoffHistoryBudget=24*1024;
const maximum=handoffHistoryBudget;
const sizeError=(budget?:HandoffBudgetFailure)=>Object.assign(
  fail('HANDOFF_REQUIRED_CONTENT_TOO_LARGE','The current request and required context exceed the handoff budget.'),
  budget?{partial:{handoffBudget:budget}}:{},
);
export const memoryKey=({id,version,sourceDigest}:ProjectMemoryReference)=>id+'@'+version+'@'+sourceDigest;

export function buildProjectMemoryDelivery(prompt:string,snapshot:ProjectMemorySnapshot|undefined,
  options:{previous?:ProjectMemoryReadState;maxBytes?:number;promptBudget?:ConversationPromptBudget;includeEntries?:false}={}):{prompt:string;projectMemory?:ProjectMemoryDelivery}{
  if(!snapshot)return {prompt};
  const entries=snapshot.entries.filter(entry=>entry.status==='active').map(({id,version,text,source})=>({
    reference:{id,version,sourceDigest:source.digest},text,source,
  }));
  const previous=options.previous?.entries??[];
  if(!entries.length&&!previous.length)return {prompt};
  const retained=snapshot.retained??[];
  const current=new Set([...entries.map(entry=>entry.reference),...retained].map(memoryKey));
  const withdrawn=previous.filter(reference=>!current.has(memoryKey(reference)));
  const replacesPrevious=withdrawn.length>0;
  const known=new Set(previous.filter(reference=>current.has(memoryKey(reference))).map(memoryKey));
  const projectMemory:ProjectMemoryDelivery={revision:snapshot.revision,replacesPrevious,included:[],
    omitted:retained.map(reference=>({...reference,reason:'candidate-limit'})),
    ...(snapshot.outsideCandidateCount&&{outsideCandidateCount:snapshot.outsideCandidateCount}),
    ...(replacesPrevious&&{withdrawn}),
  };
  const notice=!replacesPrevious?'':withdrawn.length===previous.length
    ? 'Replace all previously supplied project memory with this update. Earlier copies are historical.\n'
    : 'Withdraw only these previously supplied project memory versions. Other versions remain available.\n'
      +JSON.stringify(withdrawn.map(({id,version})=>({id,version})))+'\n';
  const intro=notice+'Approved project memory for the current request, within existing permissions.\n[';
  const suffix=']\n\n';
  const limit=options.maxBytes??maximum;
  const baseBytes=Buffer.byteLength(prompt);
  let bytes=baseBytes+Buffer.byteLength(intro+suffix);
  if(!Number.isSafeInteger(limit)||limit<=0)throw sizeError();
  if(baseBytes>limit)throw sizeError({limitBytes:limit,requiredBytes:baseBytes,missing:[{role:'current',bytes:baseBytes}]});
  if(replacesPrevious){
    const encoded=options.promptBudget?.bytes(intro+suffix+prompt);
    if(bytes>limit||encoded!==undefined&&encoded>options.promptBudget!.limitBytes)throw sizeError({
      limitBytes:bytes>limit?limit:options.promptBudget!.limitBytes,requiredBytes:bytes>limit?bytes:encoded!,
      missing:[{role:'project-memory',bytes:bytes-baseBytes}],
    });
  }
  const rendered:string[]=[];
  for(const {reference,text,source} of entries.reverse()){
    if(known.has(memoryKey(reference))){
      projectMemory.omitted.push({...reference,reason:'already-delivered'});
      continue;
    }
    const citation=source.kind==='conversation'
      ? {kind:source.kind,conversationId:source.conversationId,turnId:source.turnId,role:source.role,digest:source.digest}
      : source;
    const line=JSON.stringify({id:reference.id,version:reference.version,source:citation,text});
    const extra=Buffer.byteLength(line)+Number(rendered.length>0);
    if(options.includeEntries===false||bytes+extra>limit||options.promptBudget&&
      options.promptBudget.bytes(intro+[...rendered,line].join(',')+suffix+prompt)>options.promptBudget.limitBytes){
      projectMemory.omitted.push({...reference,reason:'budget'});
      continue;
    }
    bytes+=extra;
    projectMemory.included.push(reference);
    rendered.push(line);
  }
  const memoryPrefix=rendered.length||replacesPrevious?intro+rendered.join(',')+suffix:'';
  return {prompt:memoryPrefix+prompt,projectMemory};
}

type HandoffOptions={
  known?:ReadonlySet<string>;maxBytes?:number;projectMemory?:ProjectMemorySnapshot;previousMemory?:ProjectMemoryReadState;requiredTurnIds?:readonly string[];selectedOnly?:true;
  topic?:ConversationTopic;requirementsOnly?:true;
  automatic?:true;referenceTurnIds?:ReadonlySet<string>;acpReplayGaps?:AcpReplayCoverage[];promptBudget?:ConversationPromptBudget;
};
export function buildConversationHandoff(turns:readonly HandoffTurn[],request:string,options:HandoffOptions={}):ConversationHandoff&{prompt:string}{
  if(options.automatic)return buildAutomaticHandoff(turns,request,options);
  const limit=Math.min(options.maxBytes??maximum,maximum);
  const requiredIds=options.requiredTurnIds&&new Set(options.requiredTurnIds);
  if(options.selectedOnly&&!requiredIds)throw fail('HANDOFF_SELECTION_INVALID','Choose the turns for this handoff.');
  const inScope=(turn:HandoffTurn)=>!options.requirementsOnly&&!turn.requirementChange&&(!options.selectedOnly||requiredIds?.has(turn.id));
  const attachmentNotice=turns.some(turn=>turn.sourceOnlyAttachments&&inScope(turn))
    ?'Prior attachments remain in the source conversation. Use only the text supplied here.\n':'';
  const topic=options.topic?.id?'Current conversation topic: '+JSON.stringify({id:options.topic.id,title:options.topic.title})+'\n':'';
  const changes=turns.some(turn=>turn.requirementChange)
    ?'Requirement changes apply to the cited user message and supersede every earlier version of that requirement. An optional superseded original is historical evidence only.\n':'';
  const prefix=topic+attachmentNotice+changes+'Prior visible conversation. Each record identifies its original role, turn and reported outcome.\n[';
  const suffix=']\n\nCurrent user request:\n'+request;
  let bytes=Buffer.byteLength(prefix)+Buffer.byteLength(suffix);
  if(!Number.isSafeInteger(limit)||limit<=0)throw sizeError();
  if(bytes>limit)throw sizeError({limitBytes:limit,requiredBytes:bytes,missing:[{role:'current',bytes:Buffer.byteLength(request)}]});
  try{checkedContent(request,limit);}catch{throw fail('HANDOFF_RESTRICTED_CONTENT','The current request cannot be included in the handoff.');}
  if(requiredIds){
    const eligible=new Set(turns.filter(turn=>!options.requirementsOnly&&!turn.requirementChange&&(options.selectedOnly||turn.user)).map(turn=>turn.id));
    if([...requiredIds].some(id=>!eligible.has(id)))throw fail('HANDOFF_SELECTION_INVALID','Choose valid turns from this conversation.');
  }
  const selected:{material:HandoffMaterial;json:string;bytes:number;sequence:number}[]=[];
  const optional:typeof selected=[];
  const omitted:HandoffOmission[]=[];
  const missing:HandoffBudgetFailure['missing']=[];
  let requiredBytes=bytes,requiredCount=0;
  function include(item:typeof selected[number]){
    const extra=item.bytes+Number(selected.length>0);
    if(bytes+extra>limit)return false;
    bytes+=extra;selected.push(item);
    return true;
  }
  function requireItem(item:typeof selected[number],role:'user'|'status'|'requirement'){
    requiredBytes+=item.bytes+Number(requiredCount++>0);
    if(!include(item))missing.push({turnId:item.material.turnId,role,bytes:item.bytes});
  }
  for(const [index,turn] of turns.entries()){
    if(turn.status==='running')throw fail('HANDOFF_SOURCE_BUSY','The source turn is still active.');
    if(inScope(turn)&&(turn.historyIncomplete||turn.attachmentKinds?.includes('unknown')))
      throw fail('HANDOFF_HISTORY_INCOMPLETE','The selected source has unread or unrecognized native history.');
    if(turn.requirementChange){
      const {id:changeId,...change}=turn.requirementChange;
      const source={turnId:turn.id,agentId:turn.agentId,status:turn.status};
      const fields={...source,role:'requirement' as const,changeId};
      const json=JSON.stringify({...fields,sourceRole:'user',...change});
      const material={...fields,digest:sha256(json)};
      if(options.known?.has(requirementDeliveryKey(changeId))){
        omitted.push({...material,reason:'already-delivered'});
      }else{
        requireItem({material,json,bytes:Buffer.byteLength(json),sequence:index*2},'requirement');
        const original=JSON.stringify({turnId:turn.id,agentId:turn.agentId,role:'user',status:turn.status,text:turn.user,
          ...(turn.sourceOnlyAttachments&&{attachments:'source-only'})});
        if(turn.ownBinding||options.known?.has(sha256(original))){
          const history={...source,role:'superseded-original' as const,changeId};
          let safeOriginal:string|undefined;
          try{safeOriginal=checkedContent(turn.user,limit);}catch{/* The source digest remains available. */}
          if(safeOriginal){
            const historical=JSON.stringify({...history,text:safeOriginal});
            optional.push({material:{...history,digest:sha256(historical)},json:historical,bytes:Buffer.byteLength(historical),sequence:index*2+1});
          }
        }
      }
      const superseded={...source,role:'turn' as const,reason:'superseded' as const};
      omitted.push({...superseded,digest:sha256(JSON.stringify(superseded))});
      continue;
    }
    if(!inScope(turn)){
      if(options.requirementsOnly)continue;
      const fields={turnId:turn.id,agentId:turn.agentId,role:'turn' as const,status:turn.status,reason:'outside-selection' as const};
      omitted.push({...fields,digest:sha256(JSON.stringify(fields))});
      continue;
    }
    if(turn.sourceOnlyAttachments){
      const fields={turnId:turn.id,agentId:turn.agentId,role:'attachment' as const,status:turn.status,reason:'source-only' as const};
      omitted.push({...fields,digest:sha256(JSON.stringify(fields))});
    }
    const statusOnly=!turn.user&&!turn.reply&&(turn.status!=='completed'||options.selectedOnly);
    const unselectedOutcome=turn.status!=='completed'&&requiredIds&&!requiredIds.has(turn.id);
    if(statusOnly||unselectedOutcome){
      const fields={turnId:turn.id,agentId:turn.agentId,role:'status' as const,status:turn.status};
      const json=JSON.stringify({...fields,...(turn.lateTerminal&&{lateTerminal:turn.lateTerminal})});
      requireItem({material:{...fields,digest:sha256(json)},json,bytes:Buffer.byteLength(json),sequence:index*2},'status');
    }
    for(const role of ['user','assistant'] as const){
      const text=role==='user'?turn.user:turn.reply;
      if(!text)continue;
      const fields={turnId:turn.id,agentId:turn.agentId,role,status:turn.status};
      const json=JSON.stringify({...fields,text,...(role==='user'&&turn.sourceOnlyAttachments&&{attachments:'source-only'})});
      const material={...fields,digest:sha256(json)};
      const item={material,json,bytes:Buffer.byteLength(json),sequence:index*2+Number(role==='assistant')};
      const required=role==='user'&&(!requiredIds||requiredIds.has(turn.id));
      if(role==='assistant'&&options.known?.has(material.digest)){
        omitted.push({...material,reason:'already-delivered'});continue;
      }
      if(item.bytes>limit){
        if(required)requireItem(item,'user');
        else omitted.push({...material,reason:'budget'});
        continue;
      }
      try{checkedContent(text,limit);}catch{
        if(required)throw fail('HANDOFF_RESTRICTED_CONTENT','A previous user instruction requires review before sharing.');
        const withheld={...fields,reason:'restricted' as const};
        omitted.push({...withheld,digest:sha256(JSON.stringify(withheld))});continue;
      }
      if(required)requireItem(item,'user');
      else optional.push(item);
    }
  }
  if(missing.length)throw sizeError({limitBytes:limit,requiredBytes,missing});
  const render=()=>prefix+selected.map(item=>item.json).join(',')+suffix;
  const required=render();
  const memory=buildProjectMemoryDelivery(required,options.projectMemory,{maxBytes:limit,previous:options.previousMemory});
  const memoryPrefix=memory.prompt.slice(0,memory.prompt.length-required.length);
  bytes+=Buffer.byteLength(memoryPrefix);
  for(const item of optional.reverse())if(!include(item))omitted.push({...item.material,reason:'budget'});
  selected.sort((a,b)=>a.sequence-b.sequence);
  const prompt=memoryPrefix+render();
  return {prompt,bytes,digest:sha256(prompt),included:selected.map(item=>item.material),omitted,...(options.topic?.id&&{topicId:options.topic.id}),
    ...(memory.projectMemory&&{projectMemory:memory.projectMemory})};
}

type HistoryItem={material:HandoffMaterial;json:string;bytes:number;sequence:number};
type RequiredItem=HandoffBudgetFailure['missing'][number];
const plainPromptBudget:ConversationPromptBudget={limitBytes:Number.MAX_SAFE_INTEGER,bytes:Buffer.byteLength};

function validateCurrentPrompt(request:string,budget:ConversationPromptBudget,withHistory:boolean){
  validatePromptBudget(request,budget);
  if(withHistory&&request.trim())try{checkedContent(request,Infinity);}
  catch{throw fail('HANDOFF_RESTRICTED_CONTENT','The current request cannot be included in the handoff.');}
}

export function validatePromptBudget(prompt:string,budget:ConversationPromptBudget){
  const requiredBytes=budget.bytes(prompt);
  if(requiredBytes>budget.limitBytes)throw sizeError({limitBytes:budget.limitBytes,requiredBytes,
    missing:[{role:'current',bytes:Buffer.byteLength(prompt)}]});
}

function buildAutomaticHandoff(turns:readonly HandoffTurn[],request:string,options:HandoffOptions){
  request=request.trim()?request:'';
  const budget=options.promptBudget??plainPromptBudget;
  const cap=Math.min(options.maxBytes??maximum,maximum);
  if(!Number.isSafeInteger(cap)||cap<=0)throw sizeError();
  const currentBytes=Buffer.byteLength(request);
  const required:HistoryItem[]=[],statusItems:HistoryItem[][]=[],complete:HistoryItem[][]=[],background:HistoryItem[][]=[];
  const omitted:HandoffOmission[]=[];
  const sourceAttachments={image:0,file:0,unknown:0};
  const known=options.known;
  const mixed=turns.some(turn=>!turn.ownBinding&&(!options.requirementsOnly||options.referenceTurnIds?.has(turn.id)));
  function item(fields:Omit<HandoffMaterial,'digest'>,extra:object,sequence:number):HistoryItem{
    const {turnId,agentId,role,status,changeId}=fields;
    const json=JSON.stringify({turnId,agentId,role,status,changeId,...extra});
    return {material:{...fields,digest:sha256(json)},json,bytes:Buffer.byteLength(json),sequence};
  }
  function omit(entry:HistoryItem,reason:HandoffOmission['reason']){
    omitted.push({...entry.material,reason});
  }
  for(const [index,turn] of turns.entries()){
    if(turn.status==='running')throw fail('HANDOFF_SOURCE_BUSY','The source turn is still active.');
    const fields={turnId:turn.id,agentId:turn.agentId,status:turn.status};
    const sequence=index*4;
    const attachments=turn.attachmentKinds??(turn.sourceOnlyAttachments?['unknown'] as const:[]);
    const referenced=options.referenceTurnIds?.has(turn.id)===true;
    if(!turn.ownBinding&&attachments.length&&(!options.requirementsOnly||referenced)){
      const marker=item({...fields,role:'attachment'},{attachments,availability:'source-only'},sequence+3);
      omitted.push({...marker.material,reason:'source-only',attachmentKinds:[...attachments]});
      for(const kind of attachments)sourceAttachments[kind]++;
    }
    if(turn.requirementChange){
      const {id:changeId,...change}=turn.requirementChange;
      const correction=item({...fields,role:'requirement',changeId},{sourceRole:'user',...change},sequence);
      if(known?.has(requirementDeliveryKey(changeId))||known?.has(correction.material.digest))omit(correction,'already-delivered');
      else required.push(correction);
      omit(item({...fields,role:'turn'},{},sequence),'superseded');
      continue;
    }
    if(options.requirementsOnly&&!referenced)continue;
    if(turn.ownBinding){
      if(mixed)for(const role of ['user','assistant'] as const){
        const text=role==='user'?turn.user:turn.reply;
        if(text.trim())omit(item({...fields,role},{text},sequence),'already-delivered');
      }
      continue;
    }
    if(turn.historyIncomplete)omit(item({...fields,role:'turn'},{},sequence),'history-incomplete');
    const rows:HistoryItem[]=[];
    const outcome=turn.status==='completed'?undefined:item({...fields,role:'status'},
      {...(turn.lateTerminal&&{lateTerminal:turn.lateTerminal})},sequence);
    if(outcome){
      if(known?.has(outcome.material.digest))omit(outcome,'already-delivered');
      else if(referenced)required.push(outcome);
      else statusItems.push([outcome]);
    }
    let hasRestricted=false;
    for(const [position,role] of (['user','assistant'] as const).entries()){
      const text=role==='user'?turn.user:turn.reply;
      if(!text.trim()||turn.historyIncomplete)continue;
      const entry=item({...fields,role},{text,...(role==='user'&&attachments.length&&{attachments:'source-only'})},sequence+position+1);
      if(known?.has(entry.material.digest)){omit(entry,'already-delivered');continue;}
      try{checkedContent(text,Infinity);}
      catch{
        if(referenced)throw fail('HANDOFF_DEPENDENCY_MISSING','The referenced message contains material that cannot be shared. Quote the shareable text in your message.');
        hasRestricted=true;
        omit(item({...fields,role},{restricted:true},entry.sequence),'restricted');
        continue;
      }
      if(referenced)required.push(entry);
      else rows.push(entry);
    }
    if(!rows.length)continue;
    if(turn.status==='completed'&&turn.user.trim()&&turn.reply.trim()&&!hasRestricted)complete.push(rows);
    else background.push(rows);
  }
  const replayGaps=options.acpReplayGaps;
  const ruleVersion=2 as const;
  const hasHistory=!!(required.length||statusItems.length||complete.length||background.length||replayGaps?.length||
    omitted.some(entry=>entry.reason!=='already-delivered'));
  validateCurrentPrompt(request,budget,mixed||hasHistory);
  const missingFrom=(entry:HistoryItem):RequiredItem=>({turnId:entry.material.turnId,
    role:entry.material.role as RequiredItem['role'],bytes:entry.bytes});
  const heading=(options.topic?.id?'Current conversation topic: '+JSON.stringify({id:options.topic.id,title:options.topic.title})+'\n':'')+
    (required.some(entry=>entry.material.role==='requirement')?
      'Requirement changes supersede earlier versions of the cited user message.\n':'');
  const replayNotice=replayGaps?.length?'Some native ACP history was observed only as replay fingerprints. Missing fragments: '+
    replayGaps.reduce((count,gap)=>count+gap.fragments.length,0)+(replayGaps.some(gap=>gap.limited)?' or more.':'.'):'';
  const width=String(turns.length*5+1).length;
  const restricted=omitted.filter(entry=>entry.reason==='restricted').length;
  const sourceOnly=omitted.filter(entry=>entry.reason==='source-only').length;
  const unread=omitted.filter(entry=>entry.reason==='history-incomplete').length;
  const sourceKinds=sourceOnly?' ('+sourceAttachments.image+' images, '+sourceAttachments.file+' files, '+sourceAttachments.unknown+' unknown)':'';
  const prefix=(budgetCount:number)=>heading+(replayNotice?replayNotice+'\n':'')+
    'History unavailable here. Budget: '+String(budgetCount).padStart(width,'0')+
    ', restricted: '+restricted+', source-only attachments: '+sourceOnly+sourceKinds+', unread native turns: '+unread+
    '. Preserve any stated failed, cancelled or unconfirmed outcomes.\n'+
    'Prior visible conversation. Each record identifies its original role, turn and reported outcome.\n[';
  const suffix=']'+(request?'\n\nCurrent user request:\n'+request:'');
  const render=(rows:HistoryItem[],budgetCount=0)=>prefix(budgetCount)+
    [...rows].sort((a,b)=>a.sequence-b.sequence).map(entry=>entry.json).join(',')+suffix;
  const fits=(prompt:string)=>budget.bytes(prompt)<=budget.limitBytes;
  let selected=[...required];
  let wrap=hasHistory;
  let basePrompt=wrap?render(selected):request;
  if(!fits(basePrompt)){
    if(required.length)throw sizeError({limitBytes:budget.limitBytes,requiredBytes:budget.bytes(basePrompt),missing:required.map(missingFrom)});
    wrap=false;basePrompt=request;
  }

  const memoryOptions={previous:options.previousMemory,maxBytes:Math.max(currentBytes+cap,Buffer.byteLength(basePrompt)),
    promptBudget:budget};
  let mandatoryMemory:ReturnType<typeof buildProjectMemoryDelivery>;
  try{
    mandatoryMemory=buildProjectMemoryDelivery(basePrompt,options.projectMemory,{...memoryOptions,maxBytes:Number.MAX_SAFE_INTEGER,includeEntries:false});
  }catch(error){
    if((error as {code?:string}).code!=='HANDOFF_REQUIRED_CONTENT_TOO_LARGE')throw error;
    if(!required.length&&wrap){
      wrap=false;basePrompt=request;
      mandatoryMemory=buildProjectMemoryDelivery(basePrompt,options.projectMemory,{...memoryOptions,maxBytes:Number.MAX_SAFE_INTEGER,includeEntries:false});
    }else throw error;
  }
  let memoryPrefix=mandatoryMemory.prompt.slice(0,mandatoryMemory.prompt.length-basePrompt.length);
  function fill(groups:HistoryItem[][]){
    for(const group of groups.reverse()){
      const room=currentBytes+cap-Buffer.byteLength(memoryPrefix+basePrompt);
      const added=group.reduce((bytes,entry)=>bytes+entry.bytes+1,0)-Number(!selected.length);
      if(wrap&&added<=room){
        const candidate=[...selected,...group];
        const prompt=render(candidate);
        if(fits(memoryPrefix+prompt)){
          selected=candidate;basePrompt=prompt;
          continue;
        }
      }
      for(const entry of group)omit(entry,'budget');
    }
  }
  const latestStatus=statusItems.pop();
  if(latestStatus)fill([latestStatus]);
  fill(complete);
  const memory=buildProjectMemoryDelivery(basePrompt,options.projectMemory,
    {...memoryOptions,maxBytes:Math.max(currentBytes+cap,Buffer.byteLength(memoryPrefix+basePrompt))});
  memoryPrefix=memory.prompt.slice(0,memory.prompt.length-basePrompt.length);
  fill([...statusItems,...background].sort(([a],[b])=>a.sequence-b.sequence));
  const prompt=memoryPrefix+(wrap?render(selected,omitted.filter(entry=>entry.reason==='budget').length):request);
  const bytes=Buffer.byteLength(prompt);
  return {prompt,bytes,digest:sha256(prompt),included:selected.sort((a,b)=>a.sequence-b.sequence).map(entry=>entry.material),
    omitted,ruleVersion,historyBytes:bytes-currentBytes,...(options.topic?.id&&{topicId:options.topic.id}),
    ...(memory.projectMemory&&{projectMemory:memory.projectMemory}),...(replayGaps?.length&&{acpReplayGaps:replayGaps})};
}
