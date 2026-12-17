import type {Locale} from './i18n/types.ts';
import {useLocale} from './i18n/LocaleProvider.tsx';
import {msg,type UiText} from './i18n/text.ts';
import {memo,useEffect,useId,useLayoutEffect,useMemo,useRef,useState,type CSSProperties,type ReactNode} from 'react';
import {GitDiffActions} from './GitChanges.tsx';
import type {GitControls} from './gitControls.ts';
import {PreviewShell} from './PreviewShell.tsx';
import {GitFileRow,gitFileButtonId,type GitFileAction,type GitFileError} from './GitFileRow.tsx';
import {buildGitChangeTree,GitChangeList,GitChangeTree} from './GitChangeTree.tsx';
import {ImageDiff} from './ImagePreview.tsx';
import type {Json} from './api.ts';
import {useConversationScope} from './conversationScope.ts';
import {cacheEntry,initialGitChanges,type PanelState} from './panelState.ts';
import {layoutGitGraph} from './gitGraph.ts';
import {previewFilePath} from './fileLinks.ts';

export const DiffView=memo(function DiffView({content,split=false}:{content:Json;split?:boolean}){const {t}=useLocale();return content.binary?<p>{t('panels.files.binaryMetadata')}</p>:<div className={'diff-view '+(split?'split':'')}>{(content.hunks??[]).map((hunk:Json,index:number)=><section key={index}><div className="hunk-header">@@ −{hunk.oldStart},{hunk.oldLines} +{hunk.newStart},{hunk.newLines} @@</div>{hunk.lines.map((line:Json,n:number)=><div key={n} className={'diff-line '+(line.kind==='add'?'addition':line.kind==='delete'?'deletion':'')}><span className="unified-cell"><span className="line-number">{line.oldLine??''}</span><span className="line-number">{line.newLine??''}</span><code>{line.kind==='add'?'+':line.kind==='delete'?'-':' '} {line.text}</code></span><span className="split-cell"><span className="line-number">{line.oldLine??''}</span><code>{line.kind!=='add'?line.text:''}</code></span><span className="split-cell"><span className="line-number">{line.newLine??''}</span><code>{line.kind!=='delete'?line.text:''}</code></span></div>)}</section>)}</div>;});


type SavedResult={key:string;data:Json};
type Failure={key:string;message:UiText};
type ChangedFile=Json&{path:string};
type Uncommitted={worktree:ChangedFile[];staged:ChangedFile[];count:number;revision:string|null};
const emptyFiles:ChangedFile[]=[];
// ponytail: retain at most 100 pages; virtualize the history before raising this ceiling.
function ChangeGroup({title,scope,count,action,children}:{title:string;scope?:string;count:number;action:ReactNode;children:ReactNode}){
  const id=useId();
  const [closed,setClosed]=useState(()=>{try{return !!scope&&localStorage.getItem(scope)==='closed';}catch{return false;}});
  const toggle=()=>{
    setClosed(!closed);
    if(scope)try{if(closed)localStorage.removeItem(scope);else localStorage.setItem(scope,'closed');}catch{ /* Keep the choice in this view. */ }
  };
  const heading=<>{title} <small>{count}</small></>;
  return <section aria-label={title} className="git-change-group">
    <h4>{scope?<button type="button" className="git-group-heading" aria-expanded={!closed} aria-controls={id} onClick={toggle}><span aria-hidden="true">{closed?'▸':'▾'}</span>{heading}</button>:heading}{action}</h4>
    {scope?<div hidden={closed} id={id}>{children}</div>:children}
  </section>;
}

const rowHeight=48;
const colors=['#82d9b4','#87b7ec','#d8a4e8','#e6c47a','#e8999a'];
const date=(value:string,locale:Locale)=>Number.isNaN(Date.parse(value))?value:new Date(value).toLocaleString(locale);
export function GitHistory({controls,workPanel=false,id,gitBase='/sessions/'+encodeURIComponent(id)+'/git',projectRoot,tick,visible,state,onChange,onScroll=onChange,onOpenFile,onEditFile,openFileError}:{controls?:GitControls;workPanel?:boolean;id:string;gitBase?:string;projectRoot?:string;tick:number;visible:boolean;state:PanelState['history'];onChange:(next:Partial<PanelState['history']>,reconciling?:'repository'|'status')=>void;onScroll?:(next:Partial<PanelState['history']>)=>void;onOpenFile?:(action:GitFileAction)=>void;onEditFile?:(action:GitFileAction)=>void;openFileError?:GitFileError}){
  const {locale,t,text}=useLocale();
  const {api,url}=useConversationScope();
  const repository=state.repository??'',imageBase=gitBase.startsWith('/projects/')?gitBase:undefined;
  const scopeKey=JSON.stringify([gitBase,projectRoot]),repositoryKey=JSON.stringify([gitBase,projectRoot,repository]);
  const changes=state.changes??initialGitChanges();
  const [localStatus,setLocalStatus]=useState<{key:string;data:Uncommitted}|null>(null);
  const [statusError,setStatusError]=useState<Failure|null>(null),[retryStatus,setRetryStatus]=useState(0);
  const [localDiff,setLocalDiff]=useState<SavedResult|null>(null),[localDiffError,setLocalDiffError]=useState<Failure|null>(null);
  const currentChanges=localStatus?.key===repositoryKey?localStatus.data:null;
  const worktreeStatuses=useMemo(()=>new Map<string,string>(currentChanges?.worktree.map(file=>[file.path,file.status])),[currentChanges]);
  const hasChanges=!!currentChanges?.count;
  const focusChanges=workPanel&&state.uncommitted;
  const showChanges=focusChanges||hasChanges&&state.uncommitted;
  const logHidden=focusChanges||state.listCollapsed;
  const currentChangeGroup=currentChanges?.[changes.staged?'staged':'worktree']??[];
  const changeAvailable=showChanges&&currentChangeGroup.some(file=>file.path===changes.path);
  const changeQuery=new URLSearchParams({repository,staged:String(changes.staged),path:changes.path});
  const changeDiffKey=repositoryKey+'|'+changeQuery,currentChangeDiff=localDiff?.key===changeDiffKey?localDiff.data:null;
  const changesRef=useRef<HTMLDivElement>(null),changePreviewRef=useRef<HTMLDivElement>(null);
  const logHeading=useRef<HTMLButtonElement>(null),returnToLog=useRef<HTMLButtonElement>(null),uncommittedEntry=useRef<HTMLButtonElement>(null);
  const focusViewToggle=useRef(false);
  useLayoutEffect(()=>{
    if(!focusViewToggle.current)return;
    focusViewToggle.current=false;
    const historyTarget=uncommittedEntry.current?.getClientRects().length?uncommittedEntry.current:logHeading.current;
    (focusChanges?returnToLog.current:historyTarget)?.focus({preventScroll:true});
  },[focusChanges]);
  const changeScrolls=useRef({listScroll:changes.listScroll,contentScroll:changes.contentScroll});
  const updateChanges=(patch:Partial<typeof changes>,reconciling?:'status')=>onChange({changes:{...changes,...changeScrolls.current,...patch}},reconciling);
  const scrollChanges=(patch:Partial<typeof changeScrolls.current>)=>{
    changeScrolls.current={...changeScrolls.current,...patch};
    onScroll({changes:{...changes,...changeScrolls.current}});
  };
  const previewContext=JSON.stringify([gitBase,projectRoot,repository,state.ref,state.commit,state.parent,showChanges]);
  const [openContext,setOpenContext]=useState<string|null>(null),previewOpen=visible&&openContext===previewContext;
  const opener=useRef<HTMLButtonElement|null>(null),filesHeading=useRef<HTMLButtonElement>(null),navigation=useRef<HTMLDivElement>(null),navigationFocus=useRef(false);
  const closePreview=(restoreFocus=true)=>{setOpenContext(null);if(restoreFocus)(opener.current?.isConnected?opener.current:filesHeading.current)?.focus({preventScroll:true});};
  const openPreview=(path:string,trigger:HTMLButtonElement)=>{opener.current=trigger;onChange(path===state.path?{path}:{path,scroll:0});setOpenContext(previewContext);};
  useLayoutEffect(()=>{setOpenContext(null);opener.current=null;},[previewContext,visible]);
  const [repositoryList,setRepositoryList]=useState<SavedResult|null>(null),[repositoryError,setRepositoryError]=useState<Failure|null>(null),[repositoryNotice,setRepositoryNotice]=useState<Failure|null>(null);
  const repositories:Json[]=repositoryList?.key===scopeKey?repositoryList.data.repositories??[]:[];
  const repositoryLabel=(entry:Json)=>(entry.path||entry.name)+' · '+(entry.kind==='main'?t('panels.repository.main'):entry.kind==='submodule'?t('panels.repository.submodule'):t('panels.repository.nested'))+(entry.available?'':' · '+(entry.reason||t('panels.repository.unavailable')));
  const resetSelection=()=>({commit:'',parent:'',path:'',scroll:0,listScroll:0,pages:1,filesScroll:0,changes:{...initialGitChanges(),collapsed:changes.collapsed,split:changes.split}});
  const selectRepository=(next:string,reconciling?:'repository')=>onChange({repository:next,ref:'HEAD',...resetSelection()},reconciling);
  useEffect(()=>{
    if(!visible)return;let disposed=false;const controller=new AbortController();setRepositoryError(null);
    void api(gitBase+'/repositories',undefined,controller.signal).then(data=>{if(!disposed)setRepositoryList({key:scopeKey,data});}).catch(error=>{if(!disposed)setRepositoryError({key:scopeKey,message:error});});
    return()=>{disposed=true;controller.abort();};
  },[gitBase,scopeKey,tick,visible]);
  useEffect(()=>{
    if(!repository||repositoryList?.key!==scopeKey)return;
    const selected=repositories.find(entry=>entry.path===repository);
    if(selected?.available||!selected&&!repositoryList.data.complete)return;
    setRepositoryNotice({key:scopeKey,message:msg('panels.history.returned',repository)});selectRepository('','repository');
  },[scopeKey,repository,repositoryList]);
  const [log,setLog]=useState<SavedResult|null>(null),[detail,setDetail]=useState<SavedResult|null>(null),[diff,setDiff]=useState<SavedResult|null>(null);
  const [listError,setListError]=useState<Failure|null>(null),[detailError,setDetailError]=useState<Failure|null>(null),[diffError,setDiffError]=useState<Failure|null>(null),[busy,setBusy]=useState(false);
  const listRef=useRef<HTMLDivElement>(null),previewRef=useRef<HTMLDivElement>(null),filesRef=useRef<HTMLDivElement>(null),infoRef=useRef<HTMLDivElement>(null);
  const scrolls=useRef({list:state.listScroll??0,preview:state.scroll,files:state.filesScroll});
  const sectionId=useId(),infoId=useId();
  useEffect(()=>{infoRef.current?.hidePopover();},[scopeKey,visible,state.commit,state.filesCollapsed,showChanges]);
  const loaded=useRef<{signature:string;pages:number;data:Json}|null>(null);
  const detailCache=useRef<Record<string,Json>>({}),diffCache=useRef<Record<string,Json>>({});
  const listKey=repositoryKey+'|'+state.ref,detailKey=repositoryKey+'|'+state.commit+'|'+state.parent,diffKey=detailKey+'|'+state.path,pages=state.pages??1;
  const currentLog=log?.key===listKey?log.data:null,currentDiff=diff?.key===diffKey?diff.data:null;
  const notRepository=currentLog?.repository===false;
  const currentDetail=detail?.key===detailKey?detail.data:null;
  const files:ChangedFile[]=currentDetail?.files??emptyFiles,fileIndex=files.findIndex(file=>file.path===state.path),fileAvailable=fileIndex>=0;
  const commitTree=useMemo(()=>buildGitChangeTree(files,'commit'),[files]);
  const changeTrees=useMemo(()=>{
    const worktree=buildGitChangeTree(currentChanges?.worktree??emptyFiles,'worktree');
    const staged=buildGitChangeTree(currentChanges?.staged??emptyFiles,'staged');
    return {worktree,staged,directories:[...worktree.directories,...staged.directories]};
  },[currentChanges]);
  const workspacePath=(path:string)=>repository?repository+'/'+path:path;
  const repositoryId=sectionId+'-'+encodeURIComponent(repository);
  const changeListId=(staged:boolean)=>repositoryId+(staged?'-staged':'-worktree');
  const commitListId=repositoryId+'-commit-'+state.commit;
  const canOpenChange=(file:Json)=>(worktreeStatuses.get(file.path)??file.status)!=='D';
  const errorMatches=(listId:string,file:Json)=>openFileError?.buttonId===gitFileButtonId(listId,workspacePath(file.path),openFileError?.action??'open');
  const errorHasRow=openFileError&&(showChanges
    ? currentChanges?.worktree.some(file=>canOpenChange(file)&&errorMatches(changeListId(false),file))||currentChanges?.staged.some(file=>canOpenChange(file)&&errorMatches(changeListId(true),file))
    : files.some(file=>errorMatches(commitListId,file)));
  const orphanError=openFileError&&!errorHasRow?<p className="notice error" role="alert">{openFileError.path} · {text(openFileError.message)}</p>:null;
  const fileMissing=!!currentDetail&&!!state.path&&!fileAvailable;
  const movePreviewFile=(delta:-1|1)=>{if(!fileAvailable)return;const file=files[fileIndex+delta];if(!file)return;navigationFocus.current=!!navigation.current?.contains(document.activeElement);onChange({path:file.path,scroll:0});};
  const update=onChange;
  useEffect(()=>{
    if(!visible||notRepository)return;
    const controller=new AbortController(),signal=AbortSignal.any([controller.signal,AbortSignal.timeout(30_000)]);
    const read=(staged:'both'|'false'|'true')=>api(gitBase+'/files?'+new URLSearchParams({repository,staged}),undefined,signal);
    void (async():Promise<Uncommitted>=>{
      const snapshot=await read('both').catch(error=>{
        if(error.status!==400||!['REQUEST_VALIDATION_FAILED','FST_ERR_VALIDATION'].includes(error.data?.code))throw error;
        return null;
      });
      if(snapshot&&!Array.isArray(snapshot.files)){
        if(!Array.isArray(snapshot.worktree)||!Array.isArray(snapshot.staged)||!Number.isSafeInteger(snapshot.count)||snapshot.count<0||!(snapshot.revision===null||typeof snapshot.revision==='string'))throw msg('panels.history.statusInvalid');
        return snapshot;
      }
      const [worktree,staged]=await Promise.all([snapshot??read('false'),read('true')]);
      if(!Array.isArray(worktree.files)||!Array.isArray(staged.files))throw msg('panels.history.statusInvalid');
      return {worktree:worktree.files,staged:staged.files,count:new Set([...worktree.files,...staged.files].map(file=>file.path)).size,revision:typeof worktree.revision==='string'&&worktree.revision===staged.revision?worktree.revision:null};
    })().then(data=>{
      if(controller.signal.aborted)return;
      setLocalStatus({key:repositoryKey,data});
      setStatusError(null);
    }).catch(error=>{if(!controller.signal.aborted)setStatusError({key:repositoryKey,message:error});});
    return()=>controller.abort();
  },[visible,notRepository,gitBase,repository,repositoryKey,tick,retryStatus]);
  useEffect(()=>{
    if(!visible||!currentChanges||statusError?.key===repositoryKey)return;
    if(changes.path&&!currentChangeGroup.some(file=>file.path===changes.path))updateChanges({path:'',contentScroll:0},'status');
  },[visible,currentChanges,statusError,repositoryKey,changes.path,changes.staged]);
  useEffect(()=>{
    if(!visible||!changeAvailable)return;
    const controller=new AbortController(),signal=AbortSignal.any([controller.signal,AbortSignal.timeout(30_000)]);
    void api(gitBase+'/diff?'+changeQuery,undefined,signal).then(data=>{
      if(!controller.signal.aborted){setLocalDiff({key:changeDiffKey,data});setLocalDiffError(null);}
    }).catch(error=>{if(!controller.signal.aborted)setLocalDiffError({key:changeDiffKey,message:error});});
    return()=>controller.abort();
  },[visible,changeAvailable,gitBase,changeDiffKey,tick,retryStatus]);
  useLayoutEffect(()=>{changeScrolls.current={listScroll:changes.listScroll,contentScroll:changes.contentScroll};},[repositoryKey,state.ref]);
  useLayoutEffect(()=>{changeScrolls.current.contentScroll=changes.contentScroll;},[changeDiffKey]);
  useLayoutEffect(()=>{if(visible&&showChanges&&changesRef.current)changesRef.current.scrollTop=changeScrolls.current.listScroll;},[visible,showChanges,currentChanges,changes.collapsed]);
  useLayoutEffect(()=>{
    const list=changesRef.current,selected=list?.querySelector('.git-file-diff[aria-selected=true]');
    if(!changeAvailable||!list||!selected)return;
    const area=list.getBoundingClientRect(),row=(selected.closest('.git-file-row')??selected).getBoundingClientRect();
    if(row.bottom>area.bottom)list.scrollTop+=row.bottom-area.bottom;
    else if(row.top<area.top)list.scrollTop-=area.top-row.top;
  },[changeAvailable,changeDiffKey]);
  useLayoutEffect(()=>{if(visible&&changePreviewRef.current)changePreviewRef.current.scrollTop=changeScrolls.current.contentScroll;},[visible,changeDiffKey,currentChangeDiff,changeAvailable]);
  useEffect(()=>{
    if(!visible)return;
    const signature=listKey+'|'+tick,cached=loaded.current;
    if(cached?.signature===signature&&cached.pages>=pages)return;
    let disposed=false;const controller=new AbortController();setBusy(true);setListError(null);
    void (async()=>{
      const reuse=cached?.signature===signature;let count=reuse?cached.pages:0,result:Json=reuse?cached.data:{commits:[],nextCursor:null},commits:Json[]=reuse?[...result.commits]:[];
      let revision=result.revision;
      while(count<pages){
        if(count&&!result.nextCursor)break;
        const query=new URLSearchParams({ref:state.ref,repository});if(count)query.set('cursor',result.nextCursor);
        result=await api(gitBase+'/log?'+query,undefined,controller.signal);if(disposed)return;
        if(!count)revision=result.revision;else if(revision!==result.revision)revision=null;
        commits.push(...result.commits);++count;
      }
      result={...result,commits,revision};loaded.current={signature,pages:count,data:result};setLog({key:listKey,data:result});
    })().catch(e=>{if(!disposed)setListError({key:listKey,message:e});}).finally(()=>{if(!disposed)setBusy(false);});
    return()=>{disposed=true;controller.abort();};
  },[gitBase,listKey,tick,visible,state.ref,pages]);
  useEffect(()=>{
    if(!visible||showChanges||!state.commit)return;const cacheKey=detailKey+'|'+tick,cached=detailCache.current[cacheKey];if(cached){setDetailError(null);setDetail(current=>current?.key===detailKey&&current.data===cached?current:{key:detailKey,data:cached});return;}let disposed=false;const controller=new AbortController();setDetailError(null);
    const query=new URLSearchParams({commit:state.commit,repository});if(state.parent)query.set('parent',state.parent);
    void api(gitBase+'/commit?'+query,undefined,controller.signal).then(data=>{if(!disposed){detailCache.current=cacheEntry(detailCache.current,cacheKey,data);setDetail({key:detailKey,data});}}).catch(e=>{if(!disposed)setDetailError({key:detailKey,message:e});});
    return()=>{disposed=true;controller.abort();};
  },[gitBase,visible,showChanges,detailKey,state.commit,state.parent,tick]);
  useEffect(()=>{
    if(!previewOpen||!state.commit||!state.path||!fileAvailable)return;const cacheKey=diffKey+'|'+tick,cached=diffCache.current[cacheKey];if(cached){setDiffError(null);setDiff(current=>current?.key===diffKey&&current.data===cached?current:{key:diffKey,data:cached});return;}let disposed=false;const controller=new AbortController();setDiffError(null);
    const query=new URLSearchParams({commit:state.commit,path:state.path,repository});if(state.parent)query.set('parent',state.parent);
    void api(gitBase+'/commit/diff?'+query,undefined,controller.signal).then(data=>{if(!disposed){diffCache.current=cacheEntry(diffCache.current,cacheKey,data);setDiff({key:diffKey,data});}}).catch(e=>{if(!disposed)setDiffError({key:diffKey,message:e});});
    return()=>{disposed=true;controller.abort();};
  },[gitBase,previewOpen,fileAvailable,diffKey,state.commit,state.parent,state.path,tick]);
  const commits:Json[]=currentLog?.commits??[];
  const worktreeHead=hasChanges&&!notRepository?(currentChanges?.revision===currentLog?.revision?currentChanges?.revision??null:null):undefined;
  const graph=useMemo(()=>layoutGitGraph(commits as {id:string;parents:string[]}[],worktreeHead),[currentLog,worktreeHead]);
  const graphWidth=Math.max(24,graph.columns*16+12),graphOffset=graph.worktree?1:0;
  const graphLaneOffset=graph.worktree?.target&&graph.worktree.target.row>1?1:0;
  useLayoutEffect(()=>{scrolls.current.list=state.listScroll??0;},[listKey]);
  useLayoutEffect(()=>{scrolls.current.preview=state.scroll;},[diffKey]);
  useLayoutEffect(()=>{scrolls.current.files=state.filesScroll;},[detailKey]);
  useLayoutEffect(()=>{if(visible&&!logHidden&&listRef.current)listRef.current.scrollTop=scrolls.current.list;},[visible,listKey,currentLog,graphOffset,logHidden]);
  useLayoutEffect(()=>{if(visible&&previewOpen&&previewRef.current)previewRef.current.scrollTop=scrolls.current.preview;},[visible,previewOpen,diffKey,currentDiff]);
  useLayoutEffect(()=>{if(visible&&!state.filesCollapsed&&filesRef.current)filesRef.current.scrollTop=scrolls.current.files;},[visible,showChanges,detailKey,currentDetail,state.filesCollapsed]);
  useLayoutEffect(()=>{if(!navigationFocus.current)return;navigationFocus.current=false;if(!previewOpen)return;const active=document.activeElement;if(!navigation.current?.contains(active)||(active as HTMLButtonElement).disabled)(navigation.current?.querySelector<HTMLButtonElement>('button:not(:disabled)')??previewRef.current?.closest('dialog')?.querySelector<HTMLButtonElement>('.preview-close'))?.focus({preventScroll:true});},[previewOpen,diffKey]);
  const failure=(error:Failure|null,key:string,hasData:boolean)=>error?.key===key?<p role="alert" className="notice error">{hasData?text(msg('panels.history.retained',error.message)):text(error.message)}</p>:null;
  const branch=currentLog?.branches?.find((branch:Json)=>branch.current)?.name;
  const zh=locale==='zh-CN';
  const stage=(staged:boolean,paths:string[],label:string)=>{
    if(!controls||!paths.length||!controls.state.writable||controls.state.progress)return null;
    const action=staged?'unstage':'stage';
    const title=(staged?(zh?'取消暂存 ':'Unstage '):(zh?'暂存 ':'Stage '))+label;
    return <button className="git-stage-button" type="button" aria-label={title} title={title}
      disabled={controls.busy||!!statusError||paths.length>2048}
      onClick={()=>void controls.run({action,paths}).catch(()=>{})}>{staged?'−':'+'}</button>;
  };
  const statusFailed=!notRepository&&statusError?.key===repositoryKey;
  return <section className="git-history" aria-busy={busy} data-selected={showChanges||!!state.commit} data-list-collapsed={logHidden} data-files-collapsed={showChanges?changes.collapsed:state.filesCollapsed} data-change-preview={changeAvailable}>
    <div className="panel-list-section">
    <div className="git-history-controls"><label>{t('panels.repository.label')}{repositories.length>1||repository&&!repositories.some(entry=>entry.path===repository)?<select aria-label={t('panels.repository.select')} value={repository} onChange={e=>{setRepositoryNotice(null);selectRepository(e.target.value);}}>{repositories.map(entry=><option key={entry.path} value={entry.path} disabled={!entry.available}>{repositoryLabel(entry)}</option>)}{repository&&!repositories.some(entry=>entry.path===repository)?<option value={repository}>{repository}</option>:null}</select>:<span className="git-repository-name" title={repositories[0]?repositoryLabel(repositories[0]):t('panels.repository.main')}>{repositories[0]?repositoryLabel(repositories[0]):t('panels.repository.main')}</span>}</label>
    {!logHidden?<label>{t('panels.history.branch')}<select aria-label={t('panels.history.branchSelect')} value={state.ref} onChange={e=>update({ref:e.target.value,...resetSelection()})}><option value="HEAD">{t('panels.history.currentBranch')}</option><option value="all">{t('panels.history.allBranches')}</option>{(currentLog?.branches??[]).map((branch:Json)=><option key={branch.ref} value={branch.ref}>{branch.name}</option>)}{state.ref!=='HEAD'&&state.ref!=='all'&&!currentLog?.branches?.some((b:Json)=>b.ref===state.ref)?<option value={state.ref}>{state.ref.replace(/^refs\/(heads|remotes|tags)\//,'')}</option>:null}</select></label>:null}</div>
    {repositoryError?.key===scopeKey?<p className="notice error git-repository-notice" role="alert">{text(msg('panels.history.repositoryFailed',repositoryError.message))}</p>:null}
    {repositoryList?.key===scopeKey&&repositoryList.data.complete===false?<p className="notice small git-repository-notice" role="status">{t('panels.repository.partial')}</p>:null}
    {repositoryNotice?.key===scopeKey?<p className="notice small git-repository-notice" role="status">{text(repositoryNotice.message)}</p>:null}
    {focusChanges?<button ref={returnToLog} type="button" className="panel-section-toggle git-return-log" onClick={()=>{focusViewToggle.current=true;update({uncommitted:false});}}>
      <span aria-hidden="true">←</span><span>{zh?'提交记录':'History'}</span>
    </button>:<button ref={logHeading} className="panel-section-toggle" aria-expanded={!state.listCollapsed} aria-controls={sectionId+'-log'} onClick={()=>update({listCollapsed:!state.listCollapsed})}><span aria-hidden="true">{state.listCollapsed?'▸':'▾'}</span><span>{t('panels.history.records',state.ref==='HEAD'?t('panels.history.currentBranch'):state.ref==='all'?t('panels.history.allBranches'):state.ref.replace(/^refs\/(heads|remotes|tags)\//,''))}</span></button>}
    {statusFailed?<div className="git-status-error" role="alert">{text(msg('panels.history.statusFailed',statusError.message))}<button type="button" onClick={()=>setRetryStatus(value=>value+1)}>{t('panels.retry')}</button></div>:null}
    {focusChanges&&!currentChanges&&!statusFailed?<p className="muted small" role="status">{t(notRepository?'panels.history.notRepository':'panels.files.loading')}</p>:null}
    <div id={sectionId+'-log'} className="panel-list-body" hidden={logHidden}>
    {!showChanges&&!state.commit?orphanError:null}
    {failure(listError,listKey,!!currentLog)}{busy?<p className="muted small" role="status">{t('panels.history.loading')}</p>:null}
    {notRepository?<p className="muted">{t('panels.history.notRepository')}</p>:currentLog&&!commits.length&&!hasChanges?<p className="muted">{t('panels.history.noCommits')}</p>:null}
    <div className="git-graph-list" ref={listRef} onScroll={event=>{if(visible&&!state.listCollapsed){scrolls.current.list=event.currentTarget.scrollTop;onScroll({listScroll:scrolls.current.list});}}}>
      <div className="git-commit-graph" style={{'--git-graph-width':graphWidth+'px'} as CSSProperties}>
        {commits.length||graph.worktree?<svg className="git-graph" width={graphWidth} height={(commits.length+graphOffset)*rowHeight} aria-hidden="true">
          {graph.worktree?.target?<path className="git-worktree-link" fill="none" d={`M ${graph.worktree.column*16+8} ${rowHeight/2+4} V ${graph.worktree.target.row*rowHeight} Q ${graph.worktree.column*16+8} ${graph.worktree.target.row*rowHeight+rowHeight/2} ${graph.worktree.target.column*16+8} ${graph.worktree.target.row*rowHeight+rowHeight/2}`}/>:null}
          {graph.worktree?<circle className="git-worktree-node" cx={graph.worktree.column*16+8} cy={rowHeight/2} r="4" fill="none"/>:null}
          {graph.rows.flatMap((row,index)=>{
            const top=(index+graphOffset)*rowHeight,center=top+rowHeight/2;
            return [...row.lines.map((line,n)=>{
              const y=line.incoming?top:center;
              const y2=line.toRow!==undefined?(line.toRow+graphOffset)*rowHeight+rowHeight/2:line.incoming?center:top+rowHeight;
              const x=line.from*16+8,x2=line.to*16+8,via=(line.via??0)*16+8;
              const path=line.via!==undefined
                ?`M ${x} ${y} C ${via} ${y}, ${via} ${y}, ${via} ${y-rowHeight/2} L ${via} ${y2+rowHeight/2} C ${via} ${y2}, ${via} ${y2}, ${x2} ${y2}`
                :`M ${x} ${y} C ${x} ${(y+y2)/2}, ${x2} ${(y+y2)/2}, ${x2} ${y2}`;
              return <path key={index+'-'+n} d={path} fill="none" stroke={colors[(line.from-graphLaneOffset)%colors.length]}/>;
            }),<circle key={'node-'+index} cx={row.column*16+8} cy={center} r="4" fill={colors[(row.column-graphLaneOffset)%colors.length]}/>];
          })}
        </svg>:null}
        <div className="git-commit-rows">
          {graph.worktree&&currentChanges?<button ref={uncommittedEntry} type="button" className="git-uncommitted" aria-pressed={showChanges} onClick={()=>{focusViewToggle.current=workPanel;update({uncommitted:true});}}>
            <span className="commit-summary">{t('panels.history.uncommitted',currentChanges.count)}</span>
            <small title={branch}>{branch?t('panels.history.worktreeBranch',branch):t('panels.history.worktree')}</small>
          </button>:null}
          {commits.map(commit=><button className={'git-commit '+(!showChanges&&state.commit===commit.id?'active':'')} aria-pressed={!showChanges&&state.commit===commit.id} title={commit.subject+'\n'+commit.id} key={commit.id} onClick={()=>{if(state.commit===commit.id){if(showChanges)update({uncommitted:false});}else update({uncommitted:false,commit:commit.id,parent:commit.parents[0]??'',path:'',scroll:0,filesScroll:0,filesCollapsed:false});}}><span className="commit-summary"><span className="commit-refs" title={(commit.refs??[]).join('\n')}>{(commit.refs??[]).map((ref:string)=><span key={ref} className={'git-ref '+(ref.startsWith('refs/remotes/')?'remote':ref.startsWith('refs/tags/')?'tag':'local')} title={ref}><svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" aria-hidden="true">{ref.startsWith('refs/tags/')?<><path d="M2 2h6l6 6-6 6-6-6Z"/><circle cx="5" cy="5" r="1"/></>:ref.startsWith('refs/remotes/')?<><circle cx="8" cy="8" r="6"/><ellipse cx="8" cy="8" rx="2.5" ry="6"/><path d="M2 8h12"/></>:<><circle cx="4" cy="3" r="1.5"/><circle cx="12" cy="3" r="1.5"/><circle cx="4" cy="13" r="1.5"/><path d="M4 4.5v7M12 4.5C12 8 4 7 4 10"/></>}</svg>{ref.replace(/^refs\/(heads|remotes|tags)\//,'')}</span>)}</span>{commit.subject||t('panels.history.untitled')}</span><small>{commit.id.slice(0,8)} · {commit.author} · {date(commit.date,locale)}</small></button>)}</div></div></div>
    <div className="git-history-footer">{!showChanges&&!state.commit&&commits.length?<p className="muted small">{t('panels.history.chooseCommit')}</p>:null}{graph.pending.length?<p className="muted small">{t('panels.history.pendingEdges',graph.pending.length)}</p>:null}
    {currentLog?.nextCursor?<button disabled={busy||pages>=100} onClick={()=>update({pages:pages+1})}>{pages>=100?t('panels.history.maxLoaded'):t('panels.history.loadEarlier')}</button>:null}
    </div></div></div>
    {showChanges&&currentChanges?<section key="uncommitted" className="change-details">
      <div className="panel-list-section uncommitted-files-section">
        <GitChangeList key={repositoryKey} directories={changeTrees.directories} sectionCollapsed={changes.collapsed} listId={sectionId+'-change-tree'}
          heading={<button className="panel-section-toggle" aria-expanded={!changes.collapsed} aria-controls={sectionId+'-changes'} onClick={()=>updateChanges({collapsed:!changes.collapsed})}><span aria-hidden="true">{changes.collapsed?'▸':'▾'}</span>{workPanel?t('panels.history.uncommitted',currentChanges.count):t('panels.history.changedFiles')}</button>}>
        {expansion=><div id={sectionId+'-changes'} className="panel-list-body" hidden={changes.collapsed}>
          {orphanError}
          <div id={sectionId+'-change-tree'} className="file-list" ref={changesRef} onScroll={event=>{if(visible&&!changes.collapsed)scrollChanges({listScroll:event.currentTarget.scrollTop});}}>
            {(workPanel?[true,false]:[false,true]).map(staged=>{
              const title=t(staged?'panels.files.staged':'panels.files.worktree'),group=staged?currentChanges.staged:currentChanges.worktree;
              const scope=controls?'codex.git.group.'+controls.state.identity+'.'+(staged?'staged':'worktree'):undefined;
              return <ChangeGroup key={scope??String(staged)} title={title} scope={scope} count={group.length}
                action={stage(staged,group.map(file=>file.path),zh?'全部可见文件':'all visible files')}>
                {group.length?<GitChangeTree {...expansion} tree={staged?changeTrees.staged:changeTrees.worktree} label={title} selectedPath={changes.staged===staged?changes.path:undefined}
                  renderDirectoryAction={controls?directory=>stage(staged,group.filter(file=>file.path.startsWith(directory+'/')).map(file=>file.path),directory+'/'):undefined}
                  errorPath={openFileError?group.find(file=>canOpenChange(file)&&errorMatches(changeListId(staged),file))?.path:undefined} renderFile={(file,name,level,tabIndex)=>{
                  const path=workspacePath(file.path),active=changes.staged===staged&&changes.path===file.path;
                  return <GitFileRow compact={controls?.compact} stageAction={stage(staged,[file.path],file.path)} listId={changeListId(staged)} path={path} treePath={file.path} level={level} tabIndex={tabIndex} label={name} title={file.oldPath&&['renamed','C'].includes(file.status)?file.oldPath+' → '+file.path:file.path} active={active}
                    summary={<small className="file-change-counts">{file.status==='untracked'&&controls?(zh?'未跟踪':'Untracked'):file.status??''}{file.binary?' '+t('panels.files.binary'):file.added!==undefined?<>{' '}<span className="added">+{file.added}</span>{' '}<span className="deleted">−{file.deleted}</span></>:null}</small>}
                    onDiff={()=>updateChanges({staged,path:file.path,...(active?{}:{contentScroll:0})})} onOpenFile={canOpenChange(file)?onOpenFile:undefined} onEditFile={onEditFile} error={openFileError}/>;
                }}/>:<p className="muted small">{t('panels.files.noChanges')}</p>}
              </ChangeGroup>;
            })}
          </div>
        </div>}
        </GitChangeList>
      </div>
      {changeAvailable?<PreviewShell label={workspacePath(changes.path)} filePath={previewFilePath(projectRoot,changes.path,repository)} active={visible} resetKey={repositoryKey}
        controls={<><button className="split-toggle" aria-pressed={changes.split} onClick={()=>updateChanges({split:!changes.split})}>{changes.split?t('panels.files.unified'):t('panels.files.split')}</button><a href={url('/api'+gitBase+'/diff/patch?'+changeQuery)}>{t('panels.files.downloadPatch')}</a></>}>
        <div className="preview-content" ref={changePreviewRef} tabIndex={0} aria-label={t('panels.history.diff')} onScroll={event=>{if(visible&&event.target===event.currentTarget&&currentChangeDiff)scrollChanges({contentScroll:event.currentTarget.scrollTop});}}>
          {failure(localDiffError,changeDiffKey,!!currentChangeDiff)}
          {controls&&currentChangeDiff&&!localDiffError?<GitDiffActions key={changeDiffKey} controls={controls} path={changes.path} staged={changes.staged}
            hunks={currentChangeDiff.truncated||currentChangeDiff.binary||currentChangeDiff.images?0:currentChangeDiff.hunks?.length??0}/>:null}
          {currentChangeDiff?<>{currentChangeDiff.images?<ImageDiff id={id} fileBase={imageBase} images={currentChangeDiff.images} repository={repository} version={String(tick)} split={changes.split}/>:<DiffView content={currentChangeDiff} split={changes.split}/>}
            {!currentChangeDiff.images&&!currentChangeDiff.binary&&!currentChangeDiff.hunks?.length?<p className="muted">{t('panels.history.noTextDiff')}</p>:null}
            {currentChangeDiff.truncated?<p className="notice">{t('panels.history.diffTruncated')}</p>:null}
          </>:localDiffError?.key!==changeDiffKey?<p className="muted">{t('panels.history.readingDiff')}</p>:null}
        </div>
      </PreviewShell>:null}
    </section>:!showChanges&&state.commit?<section key="commit" className="commit-details">
      <div className="commit-files-section panel-list-section">
      <GitChangeList key={detailKey} directories={commitTree.directories} sectionCollapsed={state.filesCollapsed} listId={sectionId+'-commit-tree'}
        heading={<button ref={filesHeading} className="panel-section-toggle" aria-expanded={!state.filesCollapsed} aria-controls={sectionId+'-files'} onClick={()=>update({filesCollapsed:!state.filesCollapsed})}><span aria-hidden="true">{state.filesCollapsed?'▸':'▾'}</span><span>{t('panels.history.files',state.commit.slice(0,8),currentDetail?' · '+currentDetail.files.length:'')}</span></button>}>
      {expansion=><div id={sectionId+'-files'} className="panel-list-body" hidden={state.filesCollapsed}>
      {failure(detailError,detailKey,!!currentDetail)}
      {currentDetail?<div className="commit-metadata"><h3 title={currentDetail.commit.subject}>{currentDetail.commit.subject||t('panels.history.untitled')}</h3>{controls?.addToChat?<button type="button" onClick={()=>controls.addToChat?.((zh?'请解释提交 ':'Explain commit ')+state.commit+(repository?' · '+repository:''))}>{zh?'添加到会话':'Add to chat'}</button>:null}<button popoverTarget={infoId}>{t('panels.history.info')}</button></div>:detailError?.key!==detailKey?<p className="muted">{t('panels.history.readingCommit')}</p>:null}
      {orphanError}
      <div id={sectionId+'-commit-tree'} className="file-list" ref={filesRef} onScroll={event=>{if(visible&&!state.filesCollapsed){scrolls.current.files=event.currentTarget.scrollTop;onScroll({filesScroll:scrolls.current.files});}}}>
        {files.length?<GitChangeTree {...expansion} tree={commitTree} label={t('panels.history.files',state.commit.slice(0,8),'')} selectedPath={state.path}
          errorPath={openFileError?files.find(file=>errorMatches(commitListId,file))?.path:undefined} renderFile={(file,name,level,tabIndex)=>{
          const label=file.oldPath?file.oldPath+' → '+file.path:file.path;
          const path=workspacePath(file.path);
          return <GitFileRow listId={commitListId} path={path} treePath={file.path} level={level} tabIndex={tabIndex} label={file.oldPath?file.oldPath+' → '+name:name} title={label} active={state.path===file.path}
            summary={<small className="file-change-counts" title={file.status??''}>{file.binary?t('panels.files.binary'):file.added!==undefined&&file.deleted!==undefined?<><span className="added">+{file.added}</span>{' '}<span className="deleted">−{file.deleted}</span></>:file.status??''}</small>}
            onDiff={event=>openPreview(file.path,event.currentTarget)} onOpenFile={onOpenFile} onEditFile={onEditFile} error={openFileError}/>;
        }}/>:null}
        {currentDetail&&!files.length?<p className="muted">{t('panels.history.noFiles')}</p>:null}
      </div>
      {!state.path?<p className="muted small">{t('panels.history.chooseFile')}</p>:null}
      </div>}
      </GitChangeList>
      <div id={infoId} ref={infoRef} popover="auto" className="commit-info-popover" role="dialog" aria-label={t('panels.history.commitInfo')}>
      <button className="commit-info-close" popoverTarget={infoId} popoverTargetAction="hide" aria-label={t('panels.history.closeInfo')}>×</button>
      {currentDetail?<><h3>{currentDetail.commit.subject||t('panels.history.untitled')}</h3><code className="commit-hash">{currentDetail.commit.id}</code><p className="small muted">{currentDetail.commit.author} · {date(currentDetail.commit.date,locale)}</p><p className="commit-message">{currentDetail.commit.message}</p>{currentDetail.commit.parents?.length>1?<label>{t('panels.history.parent')}<select aria-label={t('panels.history.parent')} value={currentDetail.parent??''} onChange={e=>update({parent:e.target.value,path:'',filesScroll:0})}>{currentDetail.commit.parents.map((parent:string,index:number)=><option value={parent} key={parent}>{t('panels.history.parentOption',index+1,parent.slice(0,8))}</option>)}</select></label>:<p className="muted small">{currentDetail.parent?t('panels.history.compareParent',currentDetail.parent.slice(0,8)):t('panels.history.root')}</p>}</>:null}
      </div></div>
      {state.path?<PreviewShell label={repository?repository+'/'+state.path:state.path} filePath={previewFilePath(projectRoot,state.path,repository)} active={visible} modal={{open:previewOpen,onClose:()=>closePreview()}} resetKey={previewContext} controls={<><code title={state.commit}>{state.commit.slice(0,8)}</code>{fileAvailable?<span role="status" className="history-file-position">{t('panels.history.filePosition',fileIndex+1,files.length)}</span>:null}<div ref={navigation} className="file-preview-navigation history-file-navigation"><button type="button" disabled={!fileAvailable||fileIndex===0} aria-label={t('panels.history.previousFile')} title={t('panels.history.previousFile')} onClick={()=>movePreviewFile(-1)}>←</button><button type="button" disabled={!fileAvailable||fileIndex===files.length-1} aria-label={t('panels.history.nextFile')} title={t('panels.history.nextFile')} onClick={()=>movePreviewFile(1)}>→</button></div></>}><div className="preview-content" ref={previewRef} tabIndex={0} aria-label={t('panels.history.diff')} onScroll={event=>{if(previewOpen&&event.target===event.currentTarget){scrolls.current.preview=event.currentTarget.scrollTop;onScroll({scroll:scrolls.current.preview});}}}>{fileMissing?<p className="notice" role="status">{t('panels.files.unavailable')}</p>:<>{failure(diffError,diffKey,!!currentDiff)}{currentDiff?<>{currentDiff.images?<ImageDiff id={id} fileBase={imageBase} images={currentDiff.images} repository={repository} version={String(tick)}/>:<DiffView content={currentDiff}/>}{!currentDiff.images&&!currentDiff.binary&&!currentDiff.hunks?.length?<p className="muted">{t('panels.history.noTextDiff')}</p>:null}{currentDiff.truncated?<p className="notice">{t('panels.history.diffTruncated')}</p>:null}</>:diffError?.key!==diffKey?<p className="muted">{t('panels.history.readingDiff')}</p>:null}</>}</div></PreviewShell>:null}
    </section>:null}
  </section>;
}
