import {useLocale} from './i18n/LocaleProvider.tsx';
import {msg,type UiText} from './i18n/text.ts';
import {useCallback,useEffect,useId,useLayoutEffect,useRef,useState,type ReactNode} from 'react';
import type {Json} from './api.ts';
import {useConversationScope} from './conversationScope.ts';
import {PreviewShell} from './PreviewShell.tsx';
import {EditorFileTree} from './EditorFileTree.tsx';
import {ProjectFileTree} from './ProjectFileTree.tsx';
import {ImagePreview,imagePath} from './ImagePreview.tsx';
import {GitCommitControls} from './GitChanges.tsx';
import {GitBranches} from './GitBranches.tsx';
import {useGitControls} from './gitControls.ts';
import './gitToolbar.css';
import {GitHistory} from './GitHistory.tsx';
import type {GitFileAction} from './GitFileRow.tsx';
import {afterFileMutation} from './editorPaths.ts';
import {DirectoryFileActions,EditingView,FileOperationDialog,UnsavedFileDialog,useFileEditing,type FileMutation,type FileOperation} from './WorkspaceFileActions.tsx';
import {fileUrl,fileImageUrl,linkedFile,linkFragment,previewFilePath} from './fileLinks.ts';
import {MarkdownView} from './MarkdownView.tsx';
import {SourcePreview} from './SourcePreview.tsx';
import {cacheEntry,loadPanelState,openPanelFile,savePanelState,type PanelState,type PanelTab,type StorageLike} from './panelState.ts';

const lineAnchor=(fragment='')=>/^L([1-9]\d*)(?:C\d+)?(?:-L?(\d+)(?:C\d+)?)?$/.exec(fragment);
const markdownPath=(path:string)=>/\.(md|markdown)$/i.test(path);
const browserStorage=():StorageLike=>{try{return localStorage;}catch{return {getItem:()=>null,setItem:()=>{}};}};
type EntryError={message:UiText;git?:GitFileAction};

export function GitPanel({id,projectId,workspaceId,projectRoot,tick,visible,openFile,webConversation,archived,model,onAddToChat,rootPicker,filesOnly=false,gitBase='/sessions/'+encodeURIComponent(id)+'/git',fileBase='/sessions/'+encodeURIComponent(id)+'/files'}:{id:string;projectId:string;workspaceId?:string;projectRoot?:string;tick:number;visible:boolean;openFile?:{path:string;fragment?:string};filesOnly?:boolean;webConversation?:string;archived?:boolean;model?:string|null;onAddToChat?:(value:string)=>void;rootPicker?:ReactNode;fileBase?:string;gitBase?:string}){
  const {t,text,locale}=useLocale();
  const zh=locale==='zh-CN';
  const {api,url:scopedUrl}=useConversationScope();
  const [viewState,setViewState]=useState<PanelState>(()=>loadPanelState(browserStorage(),projectId));
  const state=filesOnly?{...viewState,tab:'files' as const}:viewState,stateRef=useRef(state),saveTimer=useRef<ReturnType<typeof setTimeout>|undefined>(undefined);
  const setState=(change:(current:PanelState)=>PanelState)=>setViewState(current=>{if(saveTimer.current){clearTimeout(saveTimer.current);saveTimer.current=undefined;}const next=change(stateRef.current??current);stateRef.current=next;return next;});
  const remember=(change:Partial<PanelState>)=>{stateRef.current={...stateRef.current,...change};if(saveTimer.current)clearTimeout(saveTimer.current);saveTimer.current=setTimeout(()=>{saveTimer.current=undefined;savePanelState(browserStorage(),projectId,stateRef.current);},50);};
  const rememberSection=(tab:'files',change:Partial<PanelState['files']>)=>remember({files:{...stateRef.current[tab],...change}});
  const rememberHistory=(change:Partial<PanelState['history']>)=>remember({history:{...stateRef.current.history,...change}});
  const [contents,setContents]=useState<Record<string,Json>>({}),[failures,setFailures]=useState<Record<string,UiText>>({}),[busy,setBusy]=useState(false);
  const [revision,setRevision]=useState(0),[gitRevision,setGitRevision]=useState(0);
  const refreshFilesAndGit=()=>{setRevision(value=>value+1);setGitRevision(value=>value+1);};
  const git=useGitControls({gitBase,workspaceId,webConversation,archived,model,onAddToChat,tick,
    repository:state.history.repository,active:visible&&!filesOnly&&state.tab==='history',changed:refreshFilesAndGit});
  const panel=useRef<HTMLElement>(null);
  const [width,setWidth]=useState(480);
  useLayoutEffect(()=>{
    if(!panel.current||!git.enabled)return;
    const observer=new ResizeObserver(([entry])=>setWidth(entry.target.getBoundingClientRect().width));
    observer.observe(panel.current);
    return ()=>observer.disconnect();
  },[git.enabled]);
  const controls=git.controls&&{...git.controls,compact:width<360||window.matchMedia('(pointer:coarse)').matches};
  const workPanel=!!(workspaceId&&webConversation&&git.server==='operations');
  const canEditFromGit=workspaceId&&!archived&&(!webConversation||git.server==='legacy'||controls&&!controls.state.writerUnconfirmed);
  const writerNotice=controls?.state.writerUnconfirmed?t('panels.git.writerUnconfirmed'):undefined;
  const gitActionError=git.error===writerNotice?'':git.error;
  const [anchor,setAnchor]=useState<{path:string;fragment?:string}>();
  const [entryError,setEntryError]=useState<EntryError|null>(null),entryGeneration=useRef(0),entryRequest=useRef<{controller:AbortController;git?:GitFileAction}|null>(null);
  const filesTab=useRef<HTMLButtonElement>(null),historyTab=useRef<HTMLButtonElement>(null),focusFilesTab=useRef(false);
  const gitEditOpener=useRef<string|null>(null);
  const cancelEntry=useCallback(()=>{entryGeneration.current++;entryRequest.current?.controller.abort();entryRequest.current=null;},[]);
  const beginEntry=useCallback((git?:GitFileAction)=>{
    cancelEntry();setEntryError(null);
    const controller=new AbortController();
    entryRequest.current={controller,git};
    return {controller,onError:(message:UiText)=>{
      if(controller.signal.aborted)return;
      entryRequest.current=null;setEntryError({message,git});
    }};
  },[cancelEntry]);
  const [operation,setOperation]=useState<FileOperation|null>(null);
  const fileEditOpener=useRef<HTMLElement|null>(null),returnFromEditor=useRef(false);
  const editor=useFileEditing(fileBase,workspaceId,projectRoot,(path:string,fromTree?:boolean)=>{
    const action=entryRequest.current?.git,opener=action?.action==='edit'?action.buttonId:undefined;
    if(opener)gitEditOpener.current=opener;
    cancelEntry();setEntryError(null);
    if(fromTree)return;
    if(stateRef.current.files.path===path){
      if(opener)setState(current=>({...current,tab:'files'}));
      return;
    }
    setAnchor(undefined);
    setState(current=>{
      const next=openPanelFile(current,path);
      return next.files.directory===current.files.directory?{...next,files:{...next.files,listScroll:current.files.listScroll}}:next;
    });
  },refreshFilesAndGit);
  const openEditor=(path:string,opener:HTMLElement)=>{
    fileEditOpener.current=opener;
    cancelEntry();
    editor.open(path);
  };
  const editGitFile=(action:GitFileAction)=>{
    editor.open(action.path,false,beginEntry(action));
  };
  const finishEditor=()=>{
    if(editor.saving||editor.pending)return;
    editor.leave(()=>{
      returnFromEditor.current=true;
      if(gitEditOpener.current)setState(current=>({...current,tab:'history'}));
    });
  };
  const [editorControlsHost,setEditorControlsHost]=useState<HTMLDivElement|null>(null);
  const leave=useRef(editor.leave),openTreeEntry=useRef(editor.open);
  const openFromTree=useCallback((path:string)=>openTreeEntry.current(path,true),[]);
  useLayoutEffect(()=>{leave.current=editor.leave;openTreeEntry.current=editor.open;});
  const changed=(change:FileMutation)=>{
    cancelEntry();setEntryError(null);setAnchor(undefined);
    const previous=change.previous;
    if(previous)setState(current=>({...current,files:afterFileMutation(current.files,previous,change.action==='rename'?change.path:undefined)}));
    setContents({});setFailures({});refreshFilesAndGit();
    if(change.action==='create'&&change.type==='file')editor.open(change.path);
  };
  useLayoutEffect(()=>{cancelEntry();setEntryError(null);return cancelEntry;},[id,projectId,projectRoot,fileBase,visible,state.tab,cancelEntry]);
  useLayoutEffect(()=>{
    if(!focusFilesTab.current)return;
    focusFilesTab.current=false;
    if(visible&&state.tab==='files')filesTab.current?.focus({preventScroll:true});
  },[visible,state.tab]);
  const readEntry=useCallback((target:string,fragment='',git?:GitFileAction)=>{
    if(!target)return;
    const {controller,onError:reportError}=beginEntry(git),generation=entryGeneration.current;
    const signal=AbortSignal.any([controller.signal,AbortSignal.timeout(30_000)]);
    void api(fileBase+'/entry?path='+encodeURIComponent(target),undefined,signal).then(entry=>{
      if(controller.signal.aborted||generation!==entryGeneration.current)return;
      if(typeof entry.path!=='string'||!['file','directory'].includes(entry.type)||entry.type==='file'&&!entry.path)throw Object.assign(new Error('无法识别文件路径类型。'),{i18n:msg('panels.files.invalidEntry')});
      if(git&&entry.type!=='file'){reportError(msg('panels.files.unavailable'));return;}
      if(entry.type==='directory'){
        setAnchor(undefined);setState(current=>({...current,tab:'files',files:{...current.files,directory:entry.path,path:'',collapsed:false,listScroll:0}}));
      }else{
        if(git)focusFilesTab.current=true;
        setAnchor({path:entry.path,fragment});
        setState(current=>{
          const next=openPanelFile(current,entry.path,fragment);
          return git?{...next,files:{...next.files,collapsed:false}}:next;
        });
      }
    }).catch(error=>{
      if(!controller.signal.aborted&&generation===entryGeneration.current)reportError(git&&error.status===404?msg('panels.files.unavailable'):error);
    }).finally(()=>{if(entryRequest.current?.controller===controller)entryRequest.current=null;});
  },[fileBase,beginEntry]);
  const openPath=useCallback((target:string,fragment='',git?:GitFileAction)=>leave.current(()=>readEntry(target,fragment,git)),[readEntry]);
  const openGitFile=(action:GitFileAction)=>openPath(action.path,'',action);
  const [fetching,setFetching]=useState(false),[fetchResult,setFetchResult]=useState<Json|null>(null),[historyRevisions,setHistoryRevisions]=useState<Record<string,number>>({});
  const canFetch=!archived&&(webConversation
    ?git.server==='legacy'||!!controls?.state.writable&&!controls.busy
    :archived===undefined&&!gitBase.startsWith('/projects/'));
  const [fetchTarget,setFetchTarget]=useState<{tab:PanelTab;repository:string}|null>(null);
  const fetchGeneration=useRef(0),fetchInFlight=useRef(false);
  const refreshButton=useRef<HTMLButtonElement>(null),fetchButton=useRef<HTMLButtonElement>(null),refreshFocus=useRef(false);
  useEffect(()=>{if(!busy&&refreshFocus.current){refreshFocus.current=false;if(document.activeElement===document.body)refreshButton.current?.focus({preventScroll:true});}},[busy]);
  const focusFetch=()=>{(fetchButton.current?.disabled?fetchButton.current.closest('.tabs')?.querySelector<HTMLButtonElement>('button.active'):fetchButton.current)?.focus({preventScroll:true});};
  useEffect(()=>{setFetching(false);setFetchResult(null);fetchInFlight.current=false;return()=>{fetchGeneration.current++;};},[id,projectId]);
  const refresh=()=>{
    cancelEntry();setEntryError(null);
    if(stateRef.current.tab==='history'&&!filesOnly){git.refresh();return;}
    refreshFocus.current=document.activeElement===refreshButton.current;setRevision(value=>value+1);
  };
  const fetchRemote=async()=>{
    if(fetchInFlight.current||!canFetch)return;
    const target={tab:'history' as const,repository:stateRef.current.history.repository};
    fetchInFlight.current=true;setFetching(true);setFetchTarget(target);setFetchResult(null);
    const generation=fetchGeneration.current;
    try {const result=controls?await controls.run({action:'fetch'}):await api(gitBase+'/fetch',{repository:target.repository},AbortSignal.timeout(70_000));if(generation===fetchGeneration.current)setFetchResult(result);}
    catch {if(generation===fetchGeneration.current)setFetchResult({error:msg('panels.fetch.unconfirmed')});}
    finally {if(generation===fetchGeneration.current){fetchInFlight.current=false;setFetching(false);setHistoryRevisions(old=>({...old,[target.repository]:(old[target.repository]??0)+1}));}}
  };
  const sectionId=useId(),recentId=useId();
  const listRef=useRef<HTMLDivElement>(null),previewRef=useRef<HTMLDivElement>(null),recentRef=useRef<HTMLDivElement>(null);
  const set=(change:Partial<PanelState>)=>setState(current=>({...current,...change}));
  const updateSection=(tab:'files',change:Partial<PanelState['files']>)=>{
    const apply=()=>{cancelEntry();setEntryError(null);if(change.path!==undefined)setAnchor(undefined);setState(current=>change.path?openPanelFile(current,change.path):({...current,files:{...current[tab],...change}}));};
    if(change.path!==undefined||change.directory!==undefined)editor.leave(apply);else apply();
  };
  const updateHistory=(history:Partial<PanelState['history']>,reconciling?:'repository'|'status')=>{
    if(reconciling!=='status'){
      if(reconciling!=='repository'||entryRequest.current?.git)cancelEntry();
      setEntryError(error=>reconciling!=='repository'||error?.git?null:error);
    }
    setState(current=>({...current,history:{...current.history,...history}}));
  };
  const navigateFile=(direction:'back'|'forward')=>{const target=stateRef.current.files[direction].at(-1);if(!target)return;editor.leave(()=>{cancelEntry();setEntryError(null);setAnchor(target.fragment?{path:target.path,fragment:target.fragment}:undefined);setState(current=>openPanelFile(current,'','',direction));});};
  useEffect(()=>{recentRef.current?.hidePopover();},[id,visible,state.tab,state.files.path]);
  const section=state.files,path=editor.draft?.path??state.files.path,contentKey='files:'+path;
  const contentFailureKey=JSON.stringify([id,projectId,fileBase,contentKey]);
  const content=contents[contentKey],failure=failures[contentFailureKey],previewReady=!!content||imagePath(path);
  const editing=!!editor.draft;
  useLayoutEffect(()=>{
    const id=gitEditOpener.current;
    if(editing)return;
    const restore=returnFromEditor.current,opener=fileEditOpener.current;
    returnFromEditor.current=false;
    gitEditOpener.current=null;
    fileEditOpener.current=null;
    if(id&&visible&&state.tab==='history'){
      const button=document.getElementById(id);
      (button?.getClientRects().length?button:historyTab.current)?.focus({preventScroll:true});
    }else if(restore&&visible&&state.tab==='files'){
      const button=opener?.getClientRects().length?opener:previewRef.current?.closest('dialog')?.querySelector<HTMLElement>('.preview-edit');
      (button??filesTab.current)?.focus({preventScroll:true});
    }
  },[editing,visible,state.tab]);
  const canEditPreview=!!workspaceId&&!imagePath(path)&&!content?.binary&&!content?.truncated;
  const gitError=entryError?.git?{...entryError.git,message:entryError.message}:undefined;
  const resolvePreviewUrl=useCallback((url:string)=>scopedUrl(fileUrl(id,path,url,location.origin,fileBase)),[id,path,fileBase,scopedUrl]);
  const resolvePreviewImage=useCallback((url:string)=>scopedUrl(fileImageUrl(id,path,url,location.origin,projectRoot,fileBase)),[id,path,projectRoot,fileBase,scopedUrl]);
  const openPreviewLink=useCallback((url:string)=>{const fragment=linkFragment(url);if(url.startsWith('#')&&!lineAnchor(fragment))return false;const next=url.startsWith('#')?path:linkedFile(id,path,url,location.origin,fileBase);if(!next)return false;if(url.startsWith('#')){cancelEntry();setEntryError(null);setAnchor({path:next,fragment});setState(current=>openPanelFile(current,next,fragment));}else openPath(next,fragment);return true;},[id,path,fileBase,openPath,cancelEntry]);

  useEffect(()=>{if(openFile)openPath(openFile.path,openFile.fragment);},[openFile]);
  useEffect(()=>savePanelState(browserStorage(),projectId,state),[projectId,state]);
  useEffect(()=>()=>{if(saveTimer.current){clearTimeout(saveTimer.current);savePanelState(browserStorage(),projectId,stateRef.current);}},[projectId]);
  useEffect(()=>{if(!visible||state.tab==='history'||editing||!path||imagePath(path))return;const controller=new AbortController(),signal=AbortSignal.any([controller.signal,AbortSignal.timeout(30_000)]);void api(fileBase+'/content?path='+encodeURIComponent(path),undefined,signal).then(result=>{if(controller.signal.aborted)return;setContents(old=>cacheEntry(old,contentKey,result));setFailures(old=>{const next={...old};delete next[contentFailureKey];return next;});}).catch(e=>{if(!controller.signal.aborted)setFailures(old=>cacheEntry(old,contentFailureKey,e.status===404?msg('panels.files.unavailable'):e));});return()=>controller.abort();},[id,fileBase,tick,visible,state.tab,path,revision,contentKey,contentFailureKey,editing]);
  useLayoutEffect(()=>{if(!visible||state.tab==='history')return;const latest=stateRef.current.files;if(previewRef.current&&!editing&&previewReady&&!(anchor?.path===path&&anchor.fragment))previewRef.current.scrollTop=latest.contentScroll;},[visible,state.tab,contentKey,content,state.files,section.collapsed]);

  const tab=(next:PanelTab)=>{if(next!==state.tab)editor.leave(()=>{cancelEntry();setEntryError(null);set({tab:next});});};
  const currentFetch=fetchTarget?.tab===state.tab&&fetchTarget.repository===(state.tab==='history'?state.history.repository:'');
  const fetchLabel=fetchTarget?.repository||t('panels.repository.main');
  useEffect(()=>{
    const result=fetchResult;
    if(!currentFetch||!result||result.error||!Array.isArray(result.remotes)||result.remotes.some((remote:Json)=>remote.status!=='updated'||remote.error)||(!result.remotes.length&&!['no-remotes','not-repository'].includes(result.skipped)))return;
    const timer=setTimeout(()=>{if(fetchButton.current?.closest('.git-panel')?.querySelector('.fetch-result')?.contains(document.activeElement))focusFetch();setFetchResult(current=>current===result?null:current);},5000);
    return()=>clearTimeout(timer);
  },[fetchResult,currentFetch,id,projectId,state.tab,state.history.repository]);
  return <aside ref={panel} id="right-sidebar" aria-label={t('panels.project.panel')} className="git-panel" hidden={!visible}>
    {rootPicker}
    <div className="tabs"><button ref={filesTab} aria-pressed={state.tab==='files'} className={state.tab==='files'?'active':''} onClick={()=>tab('files')}>{t('panels.tab.files')}</button>{!filesOnly?<button ref={historyTab} aria-pressed={state.tab==='history'} className={state.tab==='history'?'active':''} onClick={()=>tab('history')}>{webConversation&&git.server==='operations'?'Git':t('panels.tab.history')}</button>:null}<button ref={refreshButton} className="panel-refresh" disabled={state.tab==='files'&&busy} onClick={refresh} title={t(state.tab==='files'?'panels.refresh.files':'panels.refresh.history')}>{t('panels.refresh.button')}</button>{state.tab==='history'?<button ref={fetchButton} disabled={fetching||!canFetch} onClick={()=>void fetchRemote()} title={t('panels.refresh.title')}>{controls?(zh?'获取':'Fetch'):t('panels.fetch.button')}</button>:null}</div>
    {editor.loading&&!editing?<p role="status" className="muted small">{t('editor.loading')}</p>:null}
    {!editor.draft&&editor.error?<p className="notice error" role="alert">{text(editor.error)}</p>:null}
    {entryError&&!entryError.git?<p className="notice error" role="alert">{text(entryError.message)}</p>:null}
    {currentFetch&&fetching?<p className="muted small" role="status">{t('panels.fetch.loading',fetchLabel)}</p>:currentFetch&&fetchResult?<div className="fetch-result small" role={fetchResult.error||fetchResult.remotes?.some((remote:Json)=>remote.status!=='updated')?'alert':'status'}><div className="fetch-result-heading"><p className="muted">{t('panels.fetch.target',fetchLabel)}</p><button type="button" className="quiet" aria-label={t('common.closeNotice')} onClick={()=>{setFetchResult(null);focusFetch();}}>{t('common.close')}</button></div>{fetchResult.error?<p className="notice error">{text(fetchResult.error)}</p>:fetchResult.skipped?<p className="muted">{fetchResult.skipped==='no-remotes'?t('panels.fetch.noRemotes'):t('panels.fetch.notRepository')}</p>:fetchResult.remotes?.map((remote:Json)=><p key={remote.name} className={remote.status==='updated'?'muted':'notice error'}>{remote.name}：{remote.status==='updated'?t('panels.fetch.updated'):remote.error}</p>)}</div>:null}
    {git.enabled&&(controls||git.error)?<div className="git-operations">
      {controls?<div className="git-work-actions" key={controls.state.identity}>
        <GitBranches controls={controls}/>
        <GitCommitControls controls={controls}/>
      </div>:null}
      {writerNotice?<p className="muted small" role="status">{writerNotice}</p>:null}
      {controls?.state.reason?<p className="muted small">{controls.state.reason}</p>:null}
      {controls?.state.restricted?<p className="git-restricted" role="status">{zh?
        '已隐藏 '+controls.state.restricted+' 个受限项'+(controls.state.restrictedStaged||controls.state.restrictedConflicts?'，请先在本机处理受限的暂存项或冲突。':'。'):
        controls.state.restricted+' restricted items hidden.'+(controls.state.restrictedStaged||controls.state.restrictedConflicts?' Resolve restricted index entries locally.':'')}</p>:null}
      {gitActionError||git.notice?<div className="git-action-message" role={gitActionError?'alert':'status'}><span>{gitActionError||git.notice}</span>
        <button type="button" onClick={git.dismiss}>{t('common.close')}</button></div>:null}
    </div>:null}
    {!filesOnly?<div className="history-panel" hidden={state.tab!=='history'}><GitHistory controls={controls} workPanel={workPanel} id={id} gitBase={gitBase} projectRoot={projectRoot} tick={tick+(historyRevisions[state.history.repository]??0)+gitRevision} visible={visible&&state.tab==='history'} state={state.history} onChange={updateHistory} onScroll={rememberHistory} onOpenFile={openGitFile} onEditFile={canEditFromGit?editGitFile:undefined} openFileError={state.tab==='history'?gitError:undefined}/></div>:null}
    <div className="panel-sections" data-collapsed={section.collapsed} hidden={state.tab==='history'}>
      <div className="panel-list-section">
      <button className="panel-section-toggle" aria-expanded={!section.collapsed} aria-controls={sectionId} onClick={()=>updateSection('files',{collapsed:!section.collapsed})}><span aria-hidden="true">{section.collapsed?'▸':'▾'}</span><span>{t('panels.files.list')+(section.collapsed?' · '+(state.files.directory||'/'):'')}</span></button>
      <div id={sectionId} className="panel-list-body" hidden={section.collapsed}>
      <div className="directory-navigation"><span className="path directory-path" title={section.directory||'/'}>{section.directory||'/'}</span>{workspaceId?<button type="button" onClick={event=>{fileEditOpener.current=event.currentTarget;setOperation({action:'create',directory:section.directory});}}>{t('editor.new')}</button>:null}</div>
      <ProjectFileTree key={JSON.stringify([id,projectId,fileBase,workspaceId,projectRoot])} treeRef={listRef} fileBase={fileBase}
        active={visible&&state.tab==='files'&&!section.collapsed&&!editing} revision={tick+':'+revision}
        directory={section.directory} selected={section.path} onOpen={path=>updateSection('files',{path})}
        onDirectory={directory=>updateSection('files',{directory})}
        actions={workspaceId?entry=><DirectoryFileActions {...entry} onEdit={event=>openEditor(entry.path,event.currentTarget)} onAction={setOperation}/>:undefined}
        onBusy={setBusy} onFocusFallback={()=>refreshButton.current?.focus({preventScroll:true})}
        savedScroll={()=>stateRef.current.files.listScroll} onScroll={event=>visible&&!section.collapsed&&!editing&&rememberSection('files',{listScroll:event.currentTarget.scrollTop})}/>
      </div>
      </div>
      {path?<PreviewShell label={path} filePath={previewFilePath(projectRoot,path)} active={visible&&state.tab==='files'} resetKey={id+'|'+projectId+'|'+state.tab} onEditorExit={editing?finishEditor:undefined} headingControls={editing?<>{editor.loading?<span role="status" className="muted small editor-file-opening">{t('editor.loading')}</span>:null}<div ref={setEditorControlsHost} className="editor-heading-controls"/></>:null} controls={editing?undefined:<>{canEditPreview?<button type="button" className="preview-edit" onClick={event=>openEditor(path,event.currentTarget)}>{t('editor.edit')}</button>:null}{markdownPath(path)?<div className="markdown-file-controls"><button aria-pressed={state.files.mode==='preview'} onClick={()=>updateSection('files',{mode:'preview'})}>{t('panels.files.preview')}</button><button aria-pressed={state.files.mode==='source'} onClick={()=>updateSection('files',{mode:'source'})}>{t('panels.files.source')}</button></div>:null}<div className="file-preview-navigation" role="group" aria-label={t('panels.files.navigation')}>
        <button aria-label={t('panels.files.back')} title={t('panels.files.back')} disabled={!state.files.back.length} onClick={()=>navigateFile('back')}>←</button>
        <button aria-label={t('panels.files.forward')} title={t('panels.files.forward')} disabled={!state.files.forward.length} onClick={()=>navigateFile('forward')}>→</button>
        <button className="file-recent-button" aria-label={t('panels.files.recent')} title={t('panels.files.recent')} popoverTarget={recentId}><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M3 11a9 9 0 1 1 2.6 7M3 4v7h7M12 7v5l3 2"/></svg></button>
        <div id={recentId} ref={recentRef} popover="auto" className="recent-files-popover" aria-label={t('panels.files.recentOpened')}><h4>{t('panels.files.recent')}</h4>{state.files.recent.map(recentPath=><button key={recentPath} title={recentPath} aria-current={recentPath===path?'page':undefined} onClick={()=>{recentRef.current?.hidePopover();updateSection('files',{path:recentPath});}}><span>{recentPath.split('/').pop()}</span><small dir="rtl">{recentPath.split('/').slice(0,-1).join('/')||'/'}</small></button>)}</div>
      </div></>}><div className={editing?'preview-content editing':'preview-content'} ref={previewRef} tabIndex={editing?-1:0} aria-label={t('panels.files.content')} onScroll={event=>{if(event.target===event.currentTarget&&previewReady&&!editing)rememberSection('files',{contentScroll:event.currentTarget.scrollTop,fragment:''});}}>{editing?<>{editor.error?<div role="alert" className="notice error editor-file-error">{text(editor.error)} {editor.conflict?<button type="button" onClick={editor.reload}>{t('editor.reload')}</button>:null}</div>:null}<div className="editor-layout"><EditorFileTree key={JSON.stringify([fileBase,workspaceId,projectRoot])} controlsHost={editorControlsHost} fileBase={fileBase} selected={path} active={visible&&state.tab==='files'} revision={tick+':'+revision} onOpen={openFromTree}/><div className="editor-reading-column"><EditingView editor={editor} onFinish={finishEditor}/></div></div></>:imagePath(path)?<ImagePreview key={fileBase+'|'+path+'|'+tick+'|'+revision} id={id} fileBase={fileBase} path={path} version={tick+'-'+revision}/>:<>{failure?<p className="notice error" role="alert">{text(failure)}</p>:null}{!content&&!failure?<p className="muted">{t('panels.files.reading')}</p>:content?<>{content.binary?<p>{t('panels.files.binaryMetadata')}</p>:markdownPath(path)&&state.files.mode==='preview'?<MarkdownView text={content.text??''} anchor={anchor?.path===path?anchor:undefined} linkScope={fileBase+'|'+path} resolveUrl={resolvePreviewUrl} resolveImage={resolvePreviewImage} onLink={openPreviewLink}/>:<SourcePreview path={path} text={content.text??''} anchor={anchor?.path===path?anchor:undefined}/>}{content.truncated?<p className="notice">{t('panels.files.truncated')}</p>:null}</>:null}</>}</div></PreviewShell>:<p className="muted small">{t('panels.files.choose')}</p>}
    </div>
    {operation&&workspaceId?<FileOperationDialog base={fileBase} workspaceId={workspaceId} operation={operation} editor={editor} onChanged={changed} onClose={()=>setOperation(null)}/>:null}
    <UnsavedFileDialog editor={editor}/>
  </aside>;
}

export function TestReport({threadId,turnId,itemId}:{threadId:string;turnId:string;itemId:string}){
  const {t,text}=useLocale();
  const {api}=useConversationScope();
  const [path,setPath]=useState(''),[report,setReport]=useState<Json|null>(null),[error,setError]=useState<UiText>(''),[busy,setBusy]=useState(false);
  return <details className="test-report"><summary>{t('panels.report.title')}</summary><p className="muted small">{t('panels.report.description')}</p><form onSubmit={async event=>{event.preventDefault();setBusy(true);setError('');try{setReport(await api('/sessions/'+threadId+'/test-reports',{turnId,commandItemId:itemId,relativePath:path,format:'junit'}));}catch(e:any){setError(e);}finally{setBusy(false);}}}><label>{t('panels.report.path')}<input required placeholder="test-results/junit.xml" value={path} onChange={e=>setPath(e.target.value)}/></label><button disabled={busy}>{busy?t('panels.files.loading'):t('panels.report.import')}</button></form>{error?<p className="notice error">{text(error)}</p>:null}{report?<><p>{t('panels.report.summary',report.summary.passed,report.summary.failed,report.summary.skipped,report.summary.errors)}</p><p className="path">{t('panels.report.source',report.source?.relativePath??path)}</p>{report.source?.stale?<p className="notice">{t('panels.report.stale')}</p>:null}{report.truncated?<p>{t('panels.report.truncated')}</p>:null}<ul>{report.cases.map((item:Json,index:number)=><li key={index}>{item.status} · {item.suite} / {item.name}{item.message?<pre>{item.message}</pre>:null}</li>)}</ul></>:null}</details>;
}
