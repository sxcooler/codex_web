import {requireNative} from '../adapters/codex/registration.ts';
import {createHash,randomUUID} from 'node:crypto';
import {nativeConversationScope,type Runtime} from '../codex/runtime.ts';
import {validConversationSourceId} from '../orchestration/conversation-identities.ts';
import type {EditorConversations} from '../orchestration/editor-conversations.ts';
import type {ConversationTurns} from '../orchestration/conversation-turns.ts';
import type {Projects} from '../projects.ts';
import type {ConversationDirectoryRow,DirectoryPosition,DirectorySourceState} from '../shared/agents.ts';
import {directorySecond,type DirectoryAccess,type MetadataStore,type SessionMetadata} from './metadata.ts';
import {rootKey,type ProjectCatalog} from './project-catalog.ts';
import type {SessionQuery} from './shared-client-state.ts';
import {reconcileLegacyNativeMetadata} from './conversation-management.ts';

const pageSize=30, nativePageLimit=5, supplementLimit=24;
const cursorInvalid=()=>Object.assign(new Error('Session cursor is invalid; refresh the list'),{statusCode:400,code:'SESSION_CURSOR_INVALID'});
const paginationInvalid=()=>Object.assign(new Error('Native session pagination is invalid'),{statusCode:503,code:'RUNTIME_UNAVAILABLE'});
export const isDirectoryRequestError=(error:unknown)=>{
  const status=(error as {statusCode?:number})?.statusCode;
  return typeof status==='number'&&status>=400&&status<500;
};
type Row=ConversationDirectoryRow & {metadata?:SessionMetadata|null;activityAgent?:string;[key:string]:unknown};
type NativeAccess=DirectoryAccess & {current?:()=>boolean};
type NativeWindow={
  rows:Row[]; cursor?:string|null; scope?:string; account?:string; frontier:number; supplementAfter:string|null;
  consumed:Set<string>; seenCursors:Set<string>;
};
type NativeRead={window?:NativeWindow;failed?:boolean;forksReadFailed?:boolean;stale?:boolean;pending?:boolean;deferred?:boolean};
type ProjectedNativePage={rows:Row[];more:boolean;stale:boolean;emptyAfter?:DirectoryPosition};
type Position={native?:NativeWindow;access?:DirectoryAccess;projectedAfter?:DirectoryPosition;editorAfter?:DirectoryPosition;editorRows?:Row[]};
const emptyWindow=():NativeWindow=>({rows:[],frontier:Infinity,supplementAfter:'',consumed:new Set(),seenCursors:new Set()});
const identity=(q:SessionQuery)=>JSON.stringify([q.sortKey,q.archived,q.includeHidden,q.searchTerm]);
const time=(row:ConversationDirectoryRow,q:SessionQuery)=>q.sortKey==='created_at'?row.createdAt:row.recencyAt;
const order=(a:string,b:string)=>a<b?-1:a>b?1:0;
const rowKey=(row:Row)=>row.source+':'+row.id;
const rank=(row:Row,q:SessionQuery)=>time(row,q)??Number.MIN_SAFE_INTEGER;
const favorite=(row:Row)=>row.management?.favorite??row.metadata?.favorite??false;
const sortRows=(q:SessionQuery)=>(a:Row,b:Row)=>Number(favorite(b))-Number(favorite(a))||rank(b,q)-rank(a,q)||order(rowKey(a),rowKey(b));
const sourceRecency=(thread:any)=>directorySecond(thread.recencyAt)??directorySecond(thread.createdAt);
const matches=(query:SessionQuery,row:Row)=>row.management?.archived===query.archived&&(query.archived||query.includeHidden||!row.management?.hidden);
const complete=(window:NativeWindow)=>window.cursor===null&&window.supplementAfter===null;
const emitReady=(window:NativeWindow,row:Row,query:SessionQuery)=>
  window.supplementAfter===null&&(window.cursor===null||favorite(row)||rank(row,query)>window.frontier);

class RecentEntries<T>{
  private entries=new Map<string,{value:T;until:number}>();
  get(key:string){
    const entry=this.entries.get(key);
    if(!entry)return;
    this.entries.delete(key);
    if(entry.until<=Date.now())return;
    this.set(key,entry.value);
    return entry.value;
  }
  set(key:string,value:T){
    this.entries.delete(key);
    this.entries.set(key,{value,until:Date.now()+5*60_000});
    if(this.entries.size>128)this.entries.delete(this.entries.keys().next().value!);
  }
  clear(){this.entries.clear();}
}

export class ConversationDirectory{
  private readonly cursors=new RecentEntries<{query:string;position:Position}>();
  private readonly editorKnown=new RecentEntries<Row[]>();
  private readonly accessSalt=randomUUID();
  private generation=0;
  private readonly source:Runtime|undefined;
  private get runtime(){return requireNative(this.source);}
  private readonly metadata:MetadataStore;
  private readonly projects:Projects;
  private readonly catalog:ProjectCatalog;
  private readonly editor:()=>EditorConversations|undefined;
  private readonly turns?:Pick<ConversationTurns,'nativeOwner'|'nativeBinding'|'latestAgent'|'bindingCount'|'managed'>;
  constructor(
    runtime:Runtime|undefined,metadata:MetadataStore,projects:Projects,catalog:ProjectCatalog,editor:()=>EditorConversations|undefined,turns?:ConversationDirectory['turns'],
  ){
    this.source=runtime;this.metadata=metadata;this.projects=projects;this.catalog=catalog;this.editor=editor;this.turns=turns;
  }
  invalidate(){this.generation++;this.cursors.clear();this.editorKnown.clear();}
  private async nativeAccess(scope=this.source?.currentConversationScope?.(),passive=false):Promise<NativeAccess>{
    if(!scope)return {};
    const read=()=>this.runtime.conversationAccount();
    const account=await (passive?this.runtime.background(read):read()).catch(()=>undefined);
    const current=()=>this.runtime.currentConversationScope?.()===scope&&(account?.current()??true);
    return current()?{scope,account:account?.identity,current}:{};
  }
  private visibleNative(access:DirectoryAccess,id:string){
    if(this.linkedNative(access.scope,id))return false;
    const binding=access.scope?this.metadata.conversations.findByAlias('native',access.scope,id):undefined;
    const native=binding?this.turns?.nativeBinding(binding.conversationId):undefined;
    const legacy=binding?this.metadata.legacyNativeMetadataAccount(binding.conversationId):undefined;
    return (!native?.account||native.account===access.account)&&(!legacy||legacy===access.account);
  }
  private rememberHeader(thread:any,archived:boolean,access:DirectoryAccess){
    const binding=access.scope&&this.metadata.conversations.findByAlias('native',access.scope,thread.id);
    if(binding&&this.turns?.managed(binding.conversationId))
      this.metadata.rememberNativeHeader(binding.conversationId,thread,archived,access.account);
  }
  private linkedNative(scope:string|undefined,id:string){
    const owner=scope&&this.turns?.nativeOwner(scope,id);
    if(!owner)return false;
    const root=this.metadata.conversations.findById(owner);
    return root?.source!=='native'||root.scope!==scope||root.sourceId!==id;
  }
  private bindRows(rows:Row[],scope:string|undefined){
    if(!scope)return;
    const confirmed=rows.filter(row=>validConversationSourceId(row.id));
    const bindings=this.metadata.conversations.bindBatch(confirmed.map(row=>({source:row.source,scope,sourceId:row.id,agentId:row.agentId})));
    for(const [index,{conversationId}] of bindings.entries()){
      confirmed[index].conversationId=conversationId;
      confirmed[index].canonicalUrl='/conversations/'+conversationId;
    }
  }
  position(query:SessionQuery):Position{
    if(!query.cursor)return {};
    const cursor=this.cursors.get(query.cursor);
    if(!cursor||cursor.query!==identity(query))throw cursorInvalid();
    return cursor.position;
  }
  private cursor(query:SessionQuery,position:Position){
    const window=position.native;
    const hash=createHash('sha256').update(JSON.stringify([this.generation,identity(query),position.access,position.projectedAfter,position.editorAfter,position.editorRows,window&&{
      ...window,consumed:[...window.consumed],seenCursors:[...window.seenCursors],
    }])).digest('base64url');
    const token='directory1:'+hash;
    this.cursors.set(token,{query:identity(query),position});
    return token;
  }
  private nativeRow(thread:any,scope:string|undefined,archived:boolean):Row{
    const createdAt=directorySecond(thread.createdAt);
    const binding=scope&&this.metadata.conversations.findByAlias('native',scope,thread.id);
    const mixed=!!binding&&(this.turns?.bindingCount(binding.conversationId)??0)>1;
    const state=binding?this.metadata.management.read(binding.conversationId,this.metadata.nativeManagementDefaults(binding,mixed?false:archived)):undefined;
    const metadata=binding?this.metadata.nativeManagementMetadata(binding,state):scope||this.metadata.hasLegacyNativeMetadata(thread.id)?null:this.metadata.get(thread.id);
    const management=state&&(state.pending||mixed)?state:{favorite:metadata?.favorite??false,hidden:metadata?.hidden??false,archived,version:state?.version??0};
    const nativeTime=sourceRecency(thread),activity=binding&&this.metadata.directoryActivity(binding.conversationId);
    const recent=activity&&(nativeTime===null||activity.time>=nativeTime)?activity:undefined;
    return {...thread,source:'native',id:thread.id,conversationUrl:'/sessions/'+encodeURIComponent(thread.id),
      agentId:'codex',agentLabel:'Codex',workspaceId:null,name:thread.name||metadata?.web_title||thread.preview||'',
      createdAt,recencyAt:recent?.time??nativeTime,activityAgent:recent?.agentId??(activity?'codex':undefined),metadata,management};
  }
  async native(query:SessionQuery,signal:AbortSignal,previous?:NativeRead):Promise<NativeRead>{
    const base=this.position(query).native??emptyWindow();
    const window:NativeWindow={...base,rows:[...base.rows],seenCursors:new Set(base.seenCursors)};
    const rows=new Map(window.rows.map(row=>[row.id,row])),deadline=Date.now()+5000;
    let access:NativeAccess|undefined;
    let progressed=false,failed=false,forksReadFailed=false;
    const remember=(row:Row)=>{
      if(matches(query,row)&&!window.consumed.has(row.id))rows.set(row.id,row);
    };
    try{
      for(let pages=0;window.cursor!==null&&pages<nativePageLimit&&Date.now()<deadline;pages++){
        signal.throwIfAborted();
        if([...rows.values()].filter(row=>rank(row,query)>window.frontier).length>=pageSize)break;
        const response=await this.runtime.list(window.cursor,query.archived,query.sortKey,query.searchTerm);
        signal.throwIfAborted();
        const scope=nativeConversationScope(response);
        if(window.cursor!==undefined&&window.scope!==scope)throw cursorInvalid();
        access??=scope?await this.nativeAccess(scope):{};
        signal.throwIfAborted();
        if(scope&&(access.scope!==scope||access.current?.()===false)||window.cursor!==undefined&&window.account!==access.account)throw cursorInvalid();
        window.scope=scope;
        window.account=access.account;
        if(response.nextCursor&&window.seenCursors.has(response.nextCursor))throw paginationInvalid();
        if(response.nextCursor)window.seenCursors.add(response.nextCursor);
        window.cursor=response.nextCursor;
        const {recovery}=await reconcileLegacyNativeMetadata(this.runtime,this.metadata,response.data.map(thread=>thread.id),access,Math.max(1,deadline-Date.now()));
        signal.throwIfAborted();
        if(access.current?.()===false)throw cursorInvalid();
        const threads=response.data.filter(thread=>this.visibleNative(access!,thread.id));
        const visible=threads.map(thread=>{
          const row=this.nativeRow(thread,scope,query.archived);
          if(recovery.has(thread.id))row.legacyPreferenceRecovery=this.metadata.legacyNativeRecoveryOffer(thread,access!);
          return row;
        });
        this.bindRows(visible,scope);
        for(const thread of response.data){
          const time=query.sortKey==='created_at'?directorySecond(thread.createdAt):sourceRecency(thread);
          window.frontier=Math.min(window.frontier,time??Number.MIN_SAFE_INTEGER);
        }
        for(const thread of threads)this.rememberHeader(thread,query.archived,access);
        visible.forEach(remember);
        progressed=true;
      }
      if(window.supplementAfter!==null){
        const candidates=this.metadata.directorySupplements(window.supplementAfter,supplementLimit+1,window.scope);
        if(!candidates.length)window.supplementAfter=null;
        const batch=candidates.slice(0,supplementLimit);
        for(let offset=0;offset<batch.length&&Date.now()<deadline;offset+=4){
          signal.throwIfAborted();
          const group=batch.slice(offset,offset+4);
          const unseen=group.filter(({id})=>!rows.has(id)&&!window.consumed.has(id));
          const {matched:upgraded}=await reconcileLegacyNativeMetadata(this.runtime,this.metadata,unseen.map(({id})=>id),access??{},Math.max(1,deadline-Date.now()),true);
          const reads=await Promise.allSettled(unseen.map(async({id,favorite})=>{
            const source={scope:window.scope,account:window.account};
            if(!this.visibleNative(source,id))return;
            const timeout=Math.max(1,deadline-Date.now());
            const proof=upgraded.get(id);
            if(!proof&&window.scope&&this.metadata.legacyNativeMetadataPending(id,window.scope))return;
            const header=proof??await (favorite?this.runtime.favoriteListHeader(id,timeout):this.runtime.forkListHeader(id,timeout))
              .catch(error=>{
                if(['RUNTIME_NOT_FOUND','RUNTIME_THREAD_NOT_LOADED','RUNTIME_SUBAGENT_THREAD'].includes((error as {code?:string})?.code??''))return null;
                throw error;
              });
            if(!header)return;
            const scope=proof?source.scope:nativeConversationScope(header);
            if(!scope&&window.scope)return;
            if(window.scope!==scope)throw cursorInvalid();
            if(access?.current?.()===false)throw cursorInvalid();
            this.rememberHeader(header.thread,header.archived,source);
            const row=this.nativeRow(header.thread,window.scope,header.archived);
            if(matches(query,row)&&row.name.toLowerCase().includes(query.searchTerm.toLowerCase()))return row;
          }));
          signal.throwIfAborted();
          const failures=reads.flatMap((read,index)=>read.status==='rejected'?[{error:read.reason,fork:!unseen[index].favorite}]:[]);
          const rejected=failures.find(failure=>isDirectoryRequestError(failure.error));
          if(rejected)throw rejected.error;
          if(failures.length){forksReadFailed=failures.some(failure=>failure.fork);throw failures[0].error;}
          const supplements=reads.flatMap(read=>read.status==='fulfilled'&&read.value?[read.value]:[]);
          this.bindRows(supplements,window.scope);
          supplements.forEach(remember);
          progressed=true;
          window.supplementAfter=group.at(-1)!.id;
        }
        if(candidates.length<=supplementLimit&&window.supplementAfter===candidates.at(-1)?.id)window.supplementAfter=null;
      }
    }catch(error){
      signal.throwIfAborted();
      if(!progressed||isDirectoryRequestError(error)||(error as {code?:string})?.code==='RUNTIME_BACKGROUND_DEFERRED')throw error;
      failed=true;
      if(previous?.window?.scope===window.scope&&previous?.window?.account===window.account)
        for(const prior of previous?.window?.rows??[])if(!rows.has(prior.id))remember(prior);
    }
    window.rows=[...rows.values()];
    return {window,failed,forksReadFailed};
  }
  private editorRows(query:SessionQuery,after:DirectoryPosition|undefined,buffered:Row[]|undefined,access:DirectoryAccess):{rows:Row[];state:DirectorySourceState}{
    const key=JSON.stringify([identity(query),after,access.scope,access.account]);
    try {
      const editor=this.editor();
      if(!editor)return {rows:[],state:'unavailable'};
      const rows=editor.directoryRows(query.sortKey,query.searchTerm,after,pageSize+1,query,access);
      this.bindRows(rows,editor.conversationScope);
      this.editorKnown.set(key,rows);
      return {rows,state:'ready'};
    }catch(error){
      if(isDirectoryRequestError(error))throw error;
      const rows=this.editorKnown.get(key)??buffered;
      return rows?{rows,state:'stale'}:{rows:[],state:'unavailable'};
    }
  }
  private async projectedNative(query:SessionQuery,access:NativeAccess,after:DirectoryPosition|undefined,online:boolean,window:NativeWindow|undefined,passive:boolean):Promise<ProjectedNativePage>{
    if(!access.scope)return {rows:[],more:false,stale:false};
    const candidates=this.metadata.directoryProjection(query,access,after,online,pageSize+1);
    const listed=new Map(window?.rows.map(row=>[row.id,row]));
    let stale=false;
    const rows=(await Promise.all(candidates.map(async candidate=>{
      if(window?.consumed.has(candidate.id)||!this.visibleNative(access,candidate.id))return;
      const fresh=listed.get(candidate.id);
      if(fresh)return fresh;
      if(online){
        try{
          const read=()=>this.runtime.threadHeaderRead(candidate.id,2000);
          const header=await (passive?this.runtime.background(read):read());
          if(access.current?.()===false||nativeConversationScope(header)!==access.scope)return;
          const archived=this.runtime.conversationArchived(header);
          this.rememberHeader(header,archived,access);
          const row=this.nativeRow(header,access.scope,archived);
          if(matches(query,row)&&row.name.toLowerCase().includes(query.searchTerm.toLowerCase()))return row;
          return;
        }catch(error){if(isDirectoryRequestError(error))return;stale=true;}
      }
      if(candidate.mixed&&access.account&&candidate.account===access.account){
        stale=true;
        return this.nativeRow(JSON.parse(candidate.header),access.scope,!!candidate.nativeArchived);
      }
    }))).filter((row):row is Row=>!!row);
    if(access.current?.()===false)return {rows:[],more:false,stale:true};
    this.bindRows(rows,access.scope);
    const last=candidates.at(-1);
    return {rows,more:candidates.length>pageSize,stale,
      ...(last&&rows.length===0?{emptyAfter:{id:last.id,time:last.position,favorite:!!last.favorite}}:{})};
  }
  async read(query:SessionQuery,readNative:()=>Promise<NativeRead>,passive=false){
    const base=this.position(query);
    const generation=this.generation;
    let native:NativeRead,unavailable=false;
    try{native=await readNative();}
    catch(error){
      if(isDirectoryRequestError(error))throw error;
      native={};
      unavailable=true;
    }
    const access=await this.nativeAccess(undefined,passive);
    if(query.cursor&&(generation!==this.generation||base.access?.scope!==access.scope||base.access?.account!==access.account))throw cursorInvalid();
    let window=native.window??base.native;
    let nativeState:DirectorySourceState=native.stale||native.failed||((unavailable||native.pending||native.deferred)&&window)?'stale'
      :unavailable?'unavailable':native.pending||native.deferred?'pending':'ready';
    if(window?.scope&&(window.scope!==access.scope||window.account!==access.account||nativeState!=='ready'&&!access.account)){
      window=undefined;
      nativeState=native.pending||native.deferred?'pending':'unavailable';
    }
    const projected=await this.projectedNative(query,access,base.projectedAfter,nativeState==='ready',window,passive);
    if(access.current?.()===false){
      if(query.cursor)throw cursorInvalid();
      const local=this.editorRows(query,undefined,undefined,{});
      return {data:local.rows.slice(0,pageSize),nextCursor:null,sources:{native:'pending',editor:local.state},directoryAccess:null,pending:true};
    }
    const editor=this.editorRows(query,base.editorAfter,base.editorRows,access);
    const promoted=new Set(projected.rows.map(rowKey));
    const knownRows=[...new Map([...(window?.rows??[]),...projected.rows,...editor.rows].map(row=>[rowKey(row),row])).values()];
    const eligible=nativeState==='ready'&&window&&!complete(window)?knownRows.filter(row=>emitReady(window,row,query)):knownRows;
    const data=eligible.sort(sortRows(query)).slice(0,pageSize).map(row=>{
      const {activityAgent,...display}=row;
      const current=activityAgent??(row.conversationId?this.turns?.latestAgent(row.conversationId):undefined);
      if(!current||current===row.agentId)return display;
      return {...display,agentId:current,agentLabel:this.editor()?.agents.get(current)?.label??current};
    });
    const ids=new Set(data.map(rowKey)),lastEditor=data.findLast(row=>row.source==='editor');
    const editorRemaining=editor.rows.filter(row=>!ids.has(rowKey(row)));
    const nativeMore=window&&(nativeState==='ready'&&!complete(window)||window.rows.some(row=>!ids.has(rowKey(row))));
    const projectedMore=projected.more||projected.rows.some(row=>!ids.has(rowKey(row)));
    const lastProjected=data.findLast(row=>promoted.has(rowKey(row)));
    const nextCursor=nativeMore||projectedMore||editorRemaining.length?this.cursor(query,{
      native:window&&{...window,rows:window.rows.filter(row=>!ids.has(rowKey(row))),consumed:new Set([...window.consumed,...data.filter(row=>row.source==='native').map(row=>row.id)])},
      access:{scope:access.scope,account:access.account},
      projectedAfter:lastProjected?{time:time(lastProjected,query),id:lastProjected.id,favorite:favorite(lastProjected)}:projected.emptyAfter??base.projectedAfter,
      editorAfter:lastEditor?{time:time(lastEditor,query),id:lastEditor.id,favorite:favorite(lastEditor)}:base.editorAfter,
      editorRows:editorRemaining.length?editorRemaining:undefined,
    }):null;
    const natives=data.filter(row=>row.source==='native');
    let projectedNativeState:DirectorySourceState=projected.stale?'stale':nativeState;
    if(natives.length){
      try{await this.assignWorkspaces(natives);}
      catch{projectedNativeState='stale';}
    }
    if(access.current?.()===false){
      if(query.cursor)throw cursorInvalid();
      return {data:[],nextCursor:null,sources:{native:'pending',editor:'pending'},directoryAccess:null,pending:true};
    }
    const directoryAccess=access.scope&&access.account
      ?createHash('sha256').update(JSON.stringify([this.accessSalt,access.scope,access.account])).digest('base64url'):null;
    return {data,nextCursor,sources:{native:projectedNativeState,editor:editor.state},
      directoryAccess,
      forksPending:!!window&&window.supplementAfter!==null,forkReadsFailed:!!native.forksReadFailed,
      ...(native.pending?{pending:true}:{}),...(native.deferred?{deferred:true}:{}),
      ...(projectedNativeState==='stale'||editor.state==='stale'?{stale:true}:{}),
    };
  }
  private async assignWorkspaces(rows:Row[]){
    const projects=await this.projects.list(),registered=new Map(projects.map(p=>[rootKey(p.path),p.id]));
    const registeredIds=new Set(registered.values()),catalog=this.catalog.snapshot();
    const roots=new Map(catalog.projects.map(project=>[project.id,
      [...new Set(project.roots.flatMap(root=>root.workspaceId&&registeredIds.has(root.workspaceId)?[root.workspaceId]:[]))],
    ]));
    for(const row of rows){
      const metaPath=row.metadata?.project_path;
      if(metaPath){
        row.workspaceId=registered.get(rootKey(metaPath))??null;
        continue;
      }
      const cwd=typeof row.cwd==='string'&&row.cwd?rootKey(row.cwd):null;
      const nativeRoots=catalog.state==='ready'?roots.get(String(row.projectId)):undefined;
      row.workspaceId=(cwd?registered.get(cwd):undefined)??(nativeRoots?.length===1?nativeRoots[0]:null);
    }
  }
}
