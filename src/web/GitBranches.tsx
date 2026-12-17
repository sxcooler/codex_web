import {useEffect,useId,useRef,useState} from 'react';
import {createPortal} from 'react-dom';
import type {GitAction,GitCommand,GitPreview} from '../server/git/contracts.ts';
import type {GitControls} from './gitControls.ts';
import {useLocale} from './i18n/LocaleProvider.tsx';
import {GitBranchConflict,type ConflictDraft} from './GitBranchConflict.tsx';
import './gitBranches.css';

type Dialog='branches'|'sync'|'stashes'|'progress';
type Review={command:GitCommand;value:GitPreview};
const commitId=/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const actionLabels:Partial<Record<GitAction,[string,string]>>={
  switch:['切换','Switch'],create:['创建并切换','Create and switch'],rename:['重命名','Rename'],delete:['删除分支','Delete branch'],
  compare:['比较','Compare'],merge:['合并','Merge'],squashMerge:['压缩合并','Squash merge'],rebase:['变基','Rebase'],
  stash:['储藏','Stash'],apply:['应用储藏','Apply stash'],pop:['应用并移除储藏','Pop stash'],dropStash:['删除储藏','Drop stash'],
  resolve:['保存并暂存文件','Save and stage file'],continue:['继续','Continue'],skip:['跳过当前提交','Skip current commit'],abort:['中止操作','Abort operation'],
};
const destructive=new Set<GitAction>(['delete','dropStash','abort','skip']);

export function GitBranches({controls}:{controls:GitControls}){
  const {locale}=useLocale(),zh=locale==='zh-CN';
  const l=(a:string,b:string)=>zh?a:b;
  const label=(action:GitAction)=>actionLabels[action]?.[zh?0:1]??action;
  const {state,busy}=controls;
  const [mode,setMode]=useState<Dialog>();
  const [review,setReview]=useState<Review>();
  const [waiting,setWaiting]=useState(false),[error,setError]=useState(''),[notice,setNotice]=useState('');
  const [query,setQuery]=useState(''),[selected,setSelected]=useState('');
  const [name,setName]=useState(''),[form,setForm]=useState<'create'|'rename'|undefined>();
  const [stashMessage,setStashMessage]=useState(''),[includeUntracked,setIncludeUntracked]=useState(false);
  const [comparison,setComparison]=useState<{ref:string;value:GitPreview;fetchedAt?:number;pull:boolean}>();
  const [conflict,setConflict]=useState<{path:string;value:GitPreview}>();
  const [conflictDrafts,setConflictDrafts]=useState(new Map<string,ConflictDraft>());
  const dialog=useRef<HTMLDialogElement>(null),opener=useRef<HTMLElement|null>(null),backButton=useRef<HTMLButtonElement>(null),reviewOpener=useRef<HTMLElement|null>(null);
  const request=useRef(0),latest=useRef(controls);
  const titleId=useId();
  latest.current=controls;
  const active=Boolean(mode);
  const ready=!waiting&&!busy;
  const progress=state.progress;
  const upstreamFetchedAt=state.upstreamFetchedAt??state.fetchedAt;
  const locked=Boolean(progress||state.conflicts.length||state.restrictedConflicts);
  const writable=state.writable&&ready;
  const ref=state.refs.find(item=>item.ref===selected);
  const current=`refs/heads/${state.branch}`;
  const target=ref?.name??selected.slice(0,12),branch=state.branch||state.head.slice(0,12);
  const upstreamChanged=mode==='sync'&&Boolean(comparison&&comparison.ref!==state.upstreamRef);
  const disabledReason=locked?l('请先完成当前 Git 操作。','Finish the current Git operation first.'):undefined;

  useEffect(()=>{
    if(!active||!dialog.current)return;
    const node=dialog.current,returnTo=opener.current;
    node.showModal();
    return ()=>{node.close();if(returnTo?.isConnected)returnTo.focus();};
  },[active]);
  useEffect(()=>{
    if(review){backButton.current?.focus();return;}
    if(reviewOpener.current?.isConnected)reviewOpener.current.focus();
    reviewOpener.current=null;
  },[review]);
  useEffect(()=>{
    ++request.current;
    setMode(undefined);setComparison(undefined);setConflict(undefined);setConflictDrafts(new Map());setReview(undefined);setWaiting(false);
  },[state.identity,controls.repository]);

  function close(){
    ++request.current;
    setMode(undefined);setReview(undefined);setWaiting(false);setError('');setNotice('');
  }

  async function load<T>(task:()=>Promise<T>,done:(result:T)=>void){
    const id=++request.current;
    setWaiting(true);setError('');setNotice('');
    try{
      const result=await task();
      if(id===request.current)done(result);
    }catch(cause){
      if(id===request.current)setError(cause instanceof Error?cause.message:String(cause));
    }finally{if(id===request.current)setWaiting(false);}
  }

  function ask(command:GitCommand){
    reviewOpener.current=document.activeElement instanceof HTMLElement?document.activeElement:null;
    void load(()=>latest.current.preview(command),value=>setReview({command,value}));
  }

  function confirm(){
    if(!review?.value.token)return;
    const {command,value}=review;
    void load(()=>latest.current.execute(command,value.token!),result=>{
      setReview(undefined);setComparison(undefined);
      if(result.status==='paused'){
        setMode('progress');setConflict(undefined);
        setNotice(result.message??l('Git 已暂停。','Git is paused.'));
        return;
      }
      if(result.status==='partial'){
        setNotice(result.message??l('操作部分完成，请核对 Git 状态。','Part of the operation completed. Review Git state.'));
        setConflict(undefined);
        return;
      }
      if(command.action==='resolve'){
        const path=command.paths?.[0];
        if(path)setConflictDrafts(drafts=>{const next=new Map(drafts);next.delete(path);return next;});
        setConflict(undefined);return;
      }
      close();
    });
  }

  function compare(ref:string,pull=false){
    const current=latest.current;
    void load(()=>current.preview({action:'compare',ref}),value=>setComparison({ref,value,pull,fetchedAt:upstreamFetchedAt}));
  }

  function open(which:Dialog,button:HTMLElement){
    opener.current=button;
    setMode(which);setReview(undefined);setError('');setNotice('');setForm(undefined);
    setComparison(undefined);setConflict(undefined);setQuery('');setSelected(state.branch?current:'');
    if(which==='sync'&&state.upstreamRef&&ready)compare(state.upstreamRef);
  }

  function fetchUpstream(pull:boolean){
    if(!state.upstreamRemote||!state.upstreamRef)return;
    const {identity,upstreamRef,upstreamRemote}=state;
    setComparison(undefined);
    void load(async()=>{
      const result=await latest.current.run({action:'fetch',remote:upstreamRemote});
      if(result.remotes?.find(item=>item.name===upstreamRemote)?.status!=='updated'){
        throw new Error(l('目标远端获取失败，请重试后再拉取。','Fetch failed for the upstream remote. Retry it before pulling.'));
      }
      const current=latest.current;
      if(current.state.identity!==identity||current.state.upstreamRef!==upstreamRef||current.state.upstreamRemote!==upstreamRemote){
        throw new Error(l('上游已变化，请重新选择。','The upstream changed. Select it again.'));
      }
      const value=await current.preview({action:'compare',ref:upstreamRef});
      const fresh=latest.current.state;
      return {ref:upstreamRef,value,pull,fetchedAt:fresh.upstreamFetchedAt??Date.now()};
    },setComparison);
  }

  const commitGroups=(value:GitPreview)=>{
    const groups=[{heading:l('上游或目标独有','Incoming'),commits:value.incoming},{heading:l('当前分支独有','Outgoing'),commits:value.outgoing}];
    return <div className="git-branch-two-columns">{groups.map(({heading,commits})=><section key={heading}>
      <h4>{heading} · {commits?.length??0}</h4>
      {commits?.length?<ul className="git-branch-list">{commits.map(commit=><li key={commit.id}><code title={commit.id}>{commit.id.slice(0,10)}</code> {commit.subject}</li>)}</ul>:<p>{l('没有独有提交','No unique commits')}</p>}
    </section>)}</div>;
  };

  const previewContents=(value:GitPreview)=><>
    {(value.incoming||value.outgoing)&&commitGroups(value)}
    {Boolean(value.files?.length)&&<details open><summary>{l('受影响的可见文件','Affected visible files')} · {value.files?.length}</summary>
      <ul className="git-branch-list">{value.files?.map(path=><li key={path}><code>{path}</code></li>)}</ul>
    </details>}
    {value.diff&&<details><summary>{l('差异','Diff')}</summary><pre>{value.diff}</pre></details>}
  </>;

  function branchBrowser(){
    const results=state.refs.filter(item=>item.ref.toLowerCase().includes(query.trim().toLowerCase()));
    const remote=ref?.ref.startsWith('refs/remotes/'),local=ref?.ref.startsWith('refs/heads/');
    const isCurrent=ref?.ref===current,actionable=writable&&!locked;
    const canIntegrate=Boolean(ref&&state.branch&&ref.oid!==state.head);
    return <>
      <div className="git-branch-two-columns git-branch-picker">
        <section>
          <label>{l('搜索本地、远端和标签','Search local branches, remotes and tags')}
            <input type="search" value={query} onChange={event=>setQuery(event.target.value)} placeholder={l('名称或完整提交 ID','Name or full commit ID')}/>
          </label>
          <label className="git-branch-picker-list">{l('引用','References')}
            <select size={Math.min(8,Math.max(3,results.length))} value={selected} onChange={event=>{setSelected(event.target.value);setComparison(undefined);setForm(undefined);}}>
              {results.map(item=><option key={item.ref} value={item.ref}>
                {item.ref.replace(/^refs\//,'')}{item.ref===current?l(' · 当前检出',' · Current checkout'):item.occupied?l(' · 已占用',' · In a worktree'):''}
              </option>)}
            </select>
          </label>
          {commitId.test(query.trim())&&<button type="button" onClick={()=>{setSelected(query.trim());setComparison(undefined);setForm(undefined);}}>{l('选择此提交','Select this commit')}</button>}
        </section>
        <section>
          <h4><code>{ref?.ref||selected||branch||l('首个提交之前','Before the first commit')}</code></h4>
          {ref?.occupied&&!isCurrent&&<p>{l('该分支已在其他工作树检出。','This branch is checked out in another worktree.')}</p>}
          {disabledReason&&<p>{disabledReason}</p>}
          <div className="git-branch-actions">
            {ref&&!remote&&!isCurrent&&<button type="button" disabled={!actionable||ref.occupied} onClick={()=>ask({action:'switch',ref:selected})}>{label('switch')}</button>}
            {selected&&<button type="button" disabled={!ready||!state.head} onClick={()=>compare(selected)}>{label('compare')}</button>}
            <button type="button" disabled={!actionable||!state.head} onClick={()=>{
              setForm('create');setName(remote?selected.replace(/^refs\/remotes\//,'').split('/').slice(1).join('/'):'');
            }}>{remote?l('新建跟踪分支','New tracking branch'):l('新建分支','New branch')}</button>
          </div>
          {canIntegrate&&<div className="git-branch-actions">
            <button type="button" disabled={!actionable} onClick={()=>ask({action:'merge',ref:selected})}>{l(`将 ${target} 合并到 ${branch}`,`Merge ${target} into ${branch}`)}</button>
            <button type="button" disabled={!actionable} onClick={()=>ask({action:'squashMerge',ref:selected})}>{label('squashMerge')}</button>
            <button type="button" disabled={!actionable} onClick={()=>ask({action:'rebase',ref:selected})}>{l(`将 ${branch} 变基到 ${target}`,`Rebase ${branch} onto ${target}`)}</button>
          </div>}
          {local&&<details><summary>{l('本地分支管理','Manage local branch')}</summary><div className="git-branch-actions">
            <button type="button" disabled={!actionable||ref?.protected||(ref?.occupied&&!isCurrent)} onClick={()=>{setForm('rename');setName(ref?.name??'');}}>{label('rename')}</button>
            <button type="button" className="git-branch-danger" disabled={!actionable||isCurrent||ref?.occupied||ref?.protected} onClick={()=>ask({action:'delete',ref:selected})}>{label('delete')}</button>
          </div></details>}
          {form&&<form onSubmit={event=>{event.preventDefault();ask({action:form,name,...(selected?{ref:selected}:{}),...(form==='create'&&remote?{track:true}:{})});}}>
            <label>{l('分支名称','Branch name')}<input required maxLength={255} value={name} onChange={event=>setName(event.target.value)}/></label>
            <div className="git-branch-actions"><button type="submit" disabled={!actionable||!name} className="git-branch-primary">{label(form)}</button>
              <button type="button" onClick={()=>setForm(undefined)}>{l('取消','Cancel')}</button></div>
          </form>}
        </section>
      </div>
      <div className="git-branch-actions">
        <button type="button" onClick={()=>{setComparison(undefined);setMode('stashes');}}>{l('储藏','Stashes')} · {state.stashes.length}</button>
      </div>
    </>;
  }

  const pendingCount=state.conflicts.length+state.restrictedConflicts;
  const progressKind=progress?.squash?label('squashMerge'):progress?.kind==='rebase'?label('rebase'):progress?.kind==='merge'?label('merge'):
    progress?.kind==='stash'?l('恢复储藏','Apply stash'):l('冲突','Conflicts');
  const headings={branches:l('分支','Branches'),sync:l('与上游比较','Compare with upstream'),stashes:l('储藏','Stashes'),progress:progressKind};
  const heading=mode?headings[mode]:'';
  const reviewAction=review?.command.action;
  function reviewTitle({command,value}:Review){
    if(!zh)return value.title;
    const ref=state.refs.find(item=>item.ref===command.ref)?.name??command.ref;
    switch(command.action){
      case 'merge':return command.ffOnly?'将 '+branch+' 快进到 '+ref:'将 '+ref+' 合并到 '+branch;
      case 'squashMerge':return '将 '+ref+' 压缩合并到 '+branch;
      case 'rebase':return '将 '+branch+' 变基到 '+ref;
      case 'create':return '创建并切换到 '+command.name;
      case 'rename':return '将 '+ref+' 重命名为 '+command.name;
      case 'delete':return '删除本地分支 '+ref;
      case 'switch':return '切换到 '+ref;
      case 'resolve':return command.paths?.[0];
      case 'continue':case 'abort':case 'skip':return progressKind;
      case 'stash':return '储藏所列的可见改动';
      default:return undefined;
    }
  }
  const reviewLabel=review?.command.ffOnly?l('仅快进','Fast-forward only'):reviewAction?label(reviewAction):'';
  return <>
    <div className="git-branch-toolbar" aria-label={l('分支操作','Branch actions')}>
      <button type="button" title={branch} aria-haspopup="dialog" className="git-branch-current" onClick={event=>open('branches',event.currentTarget)}>
        <span aria-hidden="true">⑂</span> <span>{branch||l('尚无提交','Unborn HEAD')}</span>
      </button>
      {state.branch&&<button type="button" aria-haspopup="dialog" title={state.upstream??l('没有上游','No upstream')} aria-label={headings.sync} onClick={event=>open('sync',event.currentTarget)}>
        {state.upstream?`↓${state.behind??'–'} ↑${state.ahead??'–'}`:l('上游','Upstream')}
      </button>}
      {locked&&<button type="button" className="git-branch-waiting" aria-haspopup="dialog" onClick={event=>open('progress',event.currentTarget)}>{progressKind}{pendingCount?` · ${pendingCount}`:''}</button>}
    </div>
    {mode&&createPortal(<dialog className="git-branch-dialog" ref={dialog} aria-labelledby={titleId} onCancel={event=>{event.preventDefault();close();}}>
      <header><div><h3 id={titleId}>{review?reviewLabel:heading}</h3><p>{controls.repository||l('主仓库','Main repository')} · {branch||l('未创建提交','No commits yet')}</p></div>
        <button type="button" onClick={close}>{l('关闭','Close')}</button></header>
      {waiting&&<p role="status">{l('正在读取 Git 状态…','Reading Git state…')}</p>}
      {error&&<p className="git-branch-error" role="alert">{error}</p>}
      {notice&&<p role="status">{notice}</p>}
      <div className="git-branch-content" hidden={Boolean(review)}>
        {mode==='branches'&&branchBrowser()}
        {mode==='sync'&&<>
          {state.upstream?<p><code>{state.upstreamRef??state.upstream}</code> · {upstreamFetchedAt?new Date(upstreamFetchedAt).toLocaleString(locale):l('远端状态未确认','Remote state unconfirmed')}</p>:
            <p>{l('当前分支没有上游。可在推送预览中设置。','This branch has no upstream. Set one in the push preview.')}</p>}
          <div className="git-branch-actions">
            <button type="button" disabled={!writable||!state.upstreamRemote} onClick={()=>fetchUpstream(false)}>{l('获取上游并比较','Fetch upstream and compare')}</button>
            <button type="button" className="git-branch-primary" disabled={!writable||!state.upstreamRemote||locked} onClick={()=>fetchUpstream(true)}>{l('拉取…','Pull…')}</button>
          </div>
          {disabledReason&&<p>{disabledReason}</p>}
        </>}
        {(mode==='branches'||mode==='sync')&&comparison&&<section className="git-branch-comparison">
          <h4>{comparison.value.title}</h4>
          {mode==='sync'&&comparison.fetchedAt&&<p>{l('比较使用的获取时间','Fetched for this comparison')} · {new Date(comparison.fetchedAt).toLocaleString(locale)}</p>}
          {upstreamChanged&&<p className="git-branch-error">{l('上游已变化，请重新获取。','The upstream changed. Fetch it again.')}</p>}
          {comparison.value.detail&&<p>{comparison.value.detail}</p>}
          {previewContents(comparison.value)}
          {comparison.pull&&!upstreamChanged&&(comparison.value.incoming?.length? <div className="git-branch-actions">
            {comparison.value.outgoing?.length?<>
              <button type="button" disabled={!writable||locked} onClick={()=>ask({action:'merge',ref:comparison.ref})}>{l('审查合并','Review merge')}</button>
              <button type="button" disabled={!writable||locked} onClick={()=>ask({action:'rebase',ref:comparison.ref})}>{l('审查变基','Review rebase')}</button>
            </>:<button type="button" className="git-branch-primary" disabled={!writable||locked} onClick={()=>ask({action:'merge',ref:comparison.ref,ffOnly:true})}>{l('审查快进','Review fast-forward')}</button>}
          </div>:<p>{l('上游没有待拉取的提交。','There are no incoming commits to pull.')}</p>)}
        </section>}
        {mode==='stashes'&&<>
          <button type="button" onClick={()=>setMode('branches')}>{l('返回分支','Back to branches')}</button>
          {disabledReason&&<p>{disabledReason}</p>}
          <form onSubmit={event=>{event.preventDefault();ask({action:'stash',includeUntracked,...(stashMessage?{message:stashMessage}:{})});}}>
            <label>{l('储藏说明','Stash message')}<input value={stashMessage} maxLength={12000} onChange={event=>setStashMessage(event.target.value)}/></label>
            <label className="git-branch-checkbox"><input type="checkbox" checked={includeUntracked} onChange={event=>setIncludeUntracked(event.target.checked)}/>{l('包含可见未跟踪文件','Include visible untracked files')}</label>
            <button type="submit" disabled={!writable||locked||!state.head}>{l('审查储藏范围','Review stash scope')}</button>
          </form>
          {state.stashes.length?<ul className="git-branch-stashes">{state.stashes.map(stash=><li key={stash.oid}>
            <span>{stash.subject} <code title={stash.oid}>{stash.oid.slice(0,10)}</code></span>
            <div className="git-branch-actions">{(['apply','pop','dropStash'] as const).map(action=><button type="button" key={action} className={action==='dropStash'?'git-branch-danger':undefined} disabled={!writable||locked} onClick={()=>ask({action,ref:stash.oid})}>{label(action)}</button>)}</div>
          </li>)}</ul>:<p>{l('没有已保存的储藏。','No saved stashes.')}</p>}
        </>}
        {mode==='progress'&&<>
          {progress&&<p>
            {progress.owned?progressKind:l('外部 Git 操作','External Git operation')}{progress.step&&progress.total?` · ${progress.step} / ${progress.total}`:''}
            {progress.target&&` · ${progress.target}`}{progress.current&&` · ${progress.current.slice(0,12)}`}{progress.subject&&` · ${progress.subject}`}
          </p>}
          {progress?.kind==='stash'&&<p>{l('储藏仍保留。处理冲突后可在储藏列表核对。','The stash remains saved. Check it in the stash list after resolving conflicts.')}</p>}
          {progress?.empty&&<p>{l('当前重放为空。可以跳过此提交。','The current replay is empty. You can skip this commit.')}</p>}
          {state.restrictedConflicts>0&&<p className="git-branch-error">{l(`另有 ${state.restrictedConflicts} 项受限冲突，请在本机处理。`,`${state.restrictedConflicts} restricted conflicts require the local Git client.`)}</p>}
          {state.conflicts.length>0&&<ul className="git-branch-list">{state.conflicts.map(path=><li key={path}>
            <button type="button" disabled={!ready} onClick={()=>void load(()=>latest.current.preview({action:'resolve',paths:[path]}),value=>setConflict({path,value}))}>{path}</button>
          </li>)}</ul>}
          {conflict&&<GitBranchConflict key={`${conflict.path}:${conflict.value.sourceVersion??''}`} path={conflict.path} preview={conflict.value} rebase={progress?.kind==='rebase'} busy={!writable} review={ask}
            retained={conflictDrafts.get(conflict.path)} keepDraft={value=>setConflictDrafts(drafts=>new Map(drafts).set(conflict.path,value))} addToChat={controls.addToChat}/>}
          {progress?.owned&&(progress.kind==='merge'||progress.kind==='rebase')&&<div className="git-branch-actions">
            <button type="button" className="git-branch-primary" disabled={!writable||Boolean(pendingCount)||progress.empty} onClick={()=>ask({action:'continue'})}>{label('continue')}</button>
            {progress.kind==='rebase'&&progress.current&&<button type="button" className="git-branch-danger" disabled={!writable} onClick={()=>ask({action:'skip'})}>{label('skip')}</button>}
            <button type="button" className="git-branch-danger" disabled={!writable} onClick={()=>ask({action:'abort'})}>{label('abort')}</button>
          </div>}
          <button type="button" onClick={()=>{setConflict(undefined);setMode('stashes');}}>{l('查看储藏','View stashes')}</button>
        </>}
      </div>
      {review&&<div className="git-branch-content">
        {reviewTitle(review)&&<p>{reviewTitle(review)}</p>}
        {review.value.detail&&<p>{review.value.detail}</p>}
        {review.command.action==='abort'&&<p>{l('中止会丢弃本次冲突解决工作。','Aborting discards the resolutions made during this operation.')}</p>}
        {review.command.action==='skip'&&<p>{l('跳过会丢弃当前提交及其冲突解决结果。','Skipping discards this commit and its conflict resolutions.')}</p>}
        {review.command.action==='dropStash'&&<p>{l('该储藏将从本地列表移除。','This stash will be removed from the local list.')}</p>}
        {review.command.action==='resolve'&&<section>
          <h4>{review.command.side==='delete'?l('删除此文件','Delete this file'):review.command.side==='ours'?l('使用当前侧版本','Use the current side'):review.command.side==='theirs'?l('使用传入侧版本','Use the incoming side'):l('将保存的文件内容','File content to save')}</h4>
          {review.value.result!==undefined?<pre>{review.value.result}</pre>:review.command.side!=='delete'&&<p>{l('将暂存所选版本。该版本无法内联显示。','The selected version will be staged. Its content cannot be shown inline.')}</p>}
        </section>}
        {previewContents(review.value)}
        <div className="git-branch-actions git-branch-confirm">
          <button type="button" ref={backButton} onClick={()=>{setReview(undefined);setError('');}}>{l('返回','Back')}</button>
          <button type="button" className={destructive.has(review.command.action)||review.command.side==='delete'?'git-branch-danger':'git-branch-primary'} disabled={!writable||!review.value.token} onClick={confirm}>{reviewLabel}</button>
        </div>
      </div>}
    </dialog>,document.body)}
  </>;
}
