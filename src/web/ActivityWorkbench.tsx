import {memo,useCallback,useEffect,useLayoutEffect,useMemo,useRef,useState,type ReactNode} from 'react';
import {ChevronRight,CircleCheck,CircleDot,CircleHelp,CirclePause,CircleX,Clock3,Hourglass,LayoutGrid,ListChecks,ChartGantt,PencilLine,Play,Plus,RefreshCw,RefreshCcw} from 'lucide-react';
import {awaitsUser,isFinished,type ActivityEvent,type ActivityRow,type ActivityState,type ActivitySummary,type AgentDescriptor} from '../harness.ts';
import {setNotificationQuery} from '../codex/notificationTarget.ts';
import {useLocale} from './i18n/LocaleProvider.tsx';
import {openWorkbenchTask,requestLeave} from './navigation.ts';
import {PaneSeparator,PaneToolbar,usePanes} from './PaneLayout.tsx';
import {useActivity} from './useActivity.ts';
import {useActivityHistory} from './useActivityHistory.ts';
import {ActivityChart} from './ActivityChart.tsx';
import {GitPanel} from './GitPanel.tsx';
import type {Workspace} from './ProjectPicker.tsx';
import {WorkbenchDialog} from './WorkbenchDialog.tsx';
import {readScopes,WorkbenchScope} from './WorkbenchScope.tsx';
import {boardItems,projectKey,rangeStart,states,tasksInRange,type BoardItem,type Filter,type Range} from './workbenchModel.ts';
import './activity.css';

type Props={projects:Workspace[];agents:AgentDescriptor[]|null;workRoot?:string|null;dialog:ReactNode;activePath?:string;
  viewKey?:string;nativeUsage:boolean;onNewHref:(value:string)=>void};
type View='cards'|'timeline';
type Level='projects'|'tasks';
type Translator=ReturnType<typeof useLocale>['t'];
const icons={running:Play,queued:Clock3,approval:Hourglass,input:PencilLine,review:ListChecks,unknown:CircleHelp,
  completed:CircleCheck,failed:CircleX,cancelled:CirclePause};
const viewKey='codex-web:activity-view:v1',levelKey='codex-web:activity-level:v1';
const clock=(at:number,seconds=true)=>new Date(at).toTimeString().slice(0,seconds?8:5);
const stamp=(at:number)=>new Date(at).toLocaleString();
function preference(key:string){
  try{return localStorage.getItem(key);}catch{return null;}
}
function remember(key:string,next:string){
  try{localStorage.setItem(key,next);}catch{/* Storage is optional. */}
}
const rangeLabels={'15m':'fifteen','60m':'hour','240m':'fourHours','1d':'range1','1440m':'lastDay','3d':'range3','7d':'range7','30d':'range30'} as const satisfies Record<Range,string>;
function timeText(ms:number,en:boolean){
  const seconds=Math.max(0,Math.floor(ms/1000));
  if(seconds<60)return seconds+(en?'s':' 秒');
  if(seconds<3600)return Math.floor(seconds/60)+(en?'m':' 分钟');
  if(seconds>=86_400)return Math.floor(seconds/86_400)+(en?'d':' 天');
  return Math.floor(seconds/3600)+(en?'h ':' 小时 ')+Math.floor(seconds%3600/60)+(en?'m':' 分钟');
}
function ago(time:number,now:number,en:boolean,t:Translator){
  return now-time<5000?t('activity.just'):timeText(now-time,en)+(en?' ago':'前');
}

function hrefFor(row:ActivityRow){
  const path=row.conversationId?'/conversations/'+encodeURIComponent(row.conversationId):
    row.threadId?'/sessions/'+encodeURIComponent(row.threadId):'/agent-conversations/'+encodeURIComponent(row.editorId!);
  const url=new URL(path,location.origin);
  if(row.requestId&&(row.state==='approval'||row.state==='input')&&(row.turnId||row.roundId&&row.conversationId)){
    setNotificationQuery(url,{conversationId:row.conversationId,threadId:row.threadId,turnId:row.turnId,
      roundId:row.roundId,requestId:row.requestId,kind:row.state});
  }
  return url.pathname+url.search;
}

function eventText(item:ActivityEvent|undefined,t:Translator){
  if(!item)return '';
  const text=t(`activity.event.${item.kind}`);
  return item.label?text+' · '+item.label:text;
}

type ItemProps={row:ActivityRow;members?:ActivityRow[];title:string;meta:string;now:number;minutes:number;
  timeline:boolean;summary?:ActivitySummary;source?:boolean;open:(row:ActivityRow)=>void};
const Item=memo(function Item({row,members,title,meta,now,minutes,timeline,summary,source,open}:ItemProps){
  const {t,locale}=useLocale(),en=locale==='en',Icon=icons[row.state];
  const at=members?members.reduce((latest,r)=>Math.max(latest,r.updatedAt),0):row.updatedAt;
  const elapsed=timeText((isFinished(row.state)?row.updatedAt:Math.max(row.updatedAt,now))-row.startedAt,en);
  const state=t(members&&awaitsUser(row.state)?'activity.waiting':`activity.${row.state}`);
  const request=members&&awaitsUser(row.state)?[t(`activity.${row.state}`),row.title].filter(Boolean).join(' · '):'';
  const info=members?[t('activity.count',members.length),request].filter(Boolean).join(' · '):meta;
  const subagents=!members&&row.runningSubagents?.length?t('activity.children',row.runningSubagents.length):'';
  const finished=isFinished(row.state);
  const lastEvent=finished?t(`activity.event.${row.state}`):eventText(row.events.at(-1),t);
  const progress=summary?.text||(members&&!request?[row.title,lastEvent].filter(Boolean).join(' · '):lastEvent);
  const time=<time title={stamp(at)}>{ago(at,now,en,t)}</time>;
  const summaryState=summary?.status==='failed'?t('activity.summaryError'):summary?.status==='pending'?t('activity.summaryWorking'):'';
  const note=members?[summaryState,summary?.text?'AI · '+stamp(summary.updatedAt):''].filter(Boolean).join(' · '):source?t('activity.source'):'';
  const identity=[info,subagents].filter(Boolean).join(' · ');
  const action={onClick:()=>open(row),'data-state':row.state,'data-key':members?projectKey(row):row.id};
  if(timeline)return <button type="button" className="activity-lane" {...action}>
    <span className="activity-lane-title">
      <Icon size={18} aria-hidden/><span><strong title={title}>{title}</strong>
      <span className="wb-meta" title={identity}><span>{info}</span>{subagents&&<span>{subagents}</span>}</span></span>
      <span className="activity-chip">{state}</span>
    </span>
    <ActivityChart row={row} members={members} now={now} minutes={minutes}/>
    <span className="activity-latest"><span><strong className={members?'wb-summary':''} title={progress}>{progress}</strong>
      {time}{note&&<small>{note}</small>}</span>
      <ChevronRight size={18} aria-hidden/></span>
  </button>;
  return <article className="activity-card" data-state={row.state}>
    <header><span className="activity-status"><Icon size={17} aria-hidden/>{state}</span>
      {subagents&&<span className="activity-tag">{subagents}</span>}{time}</header>
    <div className="activity-identity">
      <h2><button type="button" title={title} {...action}>{title}</button></h2>
      <p title={info}>{info}</p>
    </div>
    {members?<p className="wb-summary" title={progress}>{progress}</p>:<ol className="activity-progress">
      {finished?<li title={stamp(row.updatedAt)+' · '+lastEvent}><Icon size={16} aria-hidden/><span>{lastEvent}</span></li>:
      row.events.slice(-2).map((item,i,items)=>{
        const Marker=i===items.length-1?CircleDot:CircleCheck;
        const text=eventText(item,t);
        return <li key={i} title={stamp(item.at)+' · '+text}><Marker size={16} aria-hidden/><span>{text}</span></li>;
      })}
    </ol>}
    <footer><span>{members?note:[row.queued?t('activity.queuedNext'):t('activity.elapsed')+' '+elapsed,note].filter(Boolean).join(' · ')}</span>
      <ChevronRight size={17} aria-hidden/></footer>
  </article>;
});

export function ActivityWorkbench({projects,agents,workRoot,activePath,dialog,viewKey:dialogKey,nativeUsage,onNewHref}:Props){
  const {feed,refresh,now}=useActivity();
  const {t}=useLocale(),panes=usePanes();
  const [view,setView]=useState<View>(()=>preference(viewKey)==='timeline'?'timeline':'cards');
  const [level,setLevel]=useState<Level>(()=>preference(levelKey)==='projects'?'projects':'tasks');
  const [project,setProject]=useState('');
  const [filter,setFilter]=useState<Filter>('all');
  const [range,setRange]=useState<Range>(()=>level==='projects'?'7d':'60m');
  const [folder,setFolder]=useState('');
  const [scopeVersion,bumpScopes]=useState(0);
  const scroll=useRef<HTMLDivElement>(null);
  const saved=useRef<{project:string;range:Range;filter:Filter;top:number;focus?:string}>(undefined);
  const restore=useRef(false);
  const byProject=level==='projects',timeline=view==='timeline';
  const scopes=useMemo(()=>workRoot?readScopes(workRoot):[],[scopeVersion,workRoot]);
  const workspace=scopes.find(item=>item.id===project);
  const names=useMemo(()=>new Map(projects.map(p=>[p.id,p.name])),[projects]);
  const labels=useMemo(()=>new Map(agents?.map(a=>[a.id,a.label])),[agents]);
  const scope=useMemo(()=>workspace?workspace.roots.filter(id=>names.has(id)):project?[project]:[],[workspace,names,project]);
  const roots=projects.filter(p=>!project||scope.includes(p.id));
  const selected=roots.find(p=>p.id===folder)??(roots.length===1?roots[0]:undefined);
  const newHref='/new'+(workspace?'?workspace='+encodeURIComponent(workspace.id):project&&names.has(project)?'?project='+encodeURIComponent(project):'');
  useLayoutEffect(()=>onNewHref(newHref),[newHref,onNewHref]);
  const scopedDay=!!project&&!workspace&&range.endsWith('d')&&scope.length===1;
  const history=useActivityHistory(range,byProject||scopedDay,feed.summaryRevision,feed.visibilityRevision);
  const start=rangeStart(range,now),minutes=Math.max(1,(now-start)/60_000);
  const tasks=useMemo(()=>tasksInRange(feed.rows,history.data.rows,start),[feed.rows,history.data.rows,start]);
  const {items,counts}=useMemo(()=>boardItems(tasks,byProject,project&&scope.length===0?['missing']:scope,filter),[tasks,byProject,scope,project,filter]);
  const active=activePath&&tasks.find(row=>hrefFor(row).split('?')[0]===activePath.split('?')[0]);
  const connected=feed.status==='online';
  const {coverageSince,limitedByStartOnly}=history.data;
  const historyGap=history.data.limited&&(!limitedByStartOnly||!coverageSince||start<coverageSince);
  const cachedNative=(feed.nativeOffline||history.data.nativeStale)&&tasks.some(row=>row.threadId||row.agent==='codex');
  const cachedHistory=history.failed&&history.data.rows.length>0;
  const syncLabel=feed.status==='loading'?t('common.refreshing'):!connected?t('activity.unknown'):
    cachedNative||cachedHistory?t('activity.cached'):t('activity.sync')+' '+clock(feed.at!);
  const incomplete=!connected||feed.limited||feed.nativeOffline||history.data.nativeStale||history.failed||historyGap;
  // Filter counts describe the list on screen, including its last confirmed snapshot.
  const canCount=counts.all>0||feed.at&&!history.loading&&!incomplete;
  const enter=useCallback((next:Level,id?:string)=>{
    if(next===level)return;
    requestLeave(()=>{
      if(next==='tasks'){
        saved.current={project,range,filter,top:scroll.current?.scrollTop??0,focus:id};
        if(id){setProject(id);setFolder('');setFilter('all');}
      }else{
        const prior=saved.current;
        if(prior){setProject(prior.project);setRange(prior.range);setFilter(prior.filter);restore.current=true;}
        else {setRange('7d');setFilter('all');}
      }
      setLevel(next);remember(levelKey,next);
      if(scroll.current)scroll.current.scrollTop=0;
    });
  },[level,project,range,filter]);
  const open=useCallback((row:ActivityRow)=>{
    if(byProject)enter('tasks',projectKey(row));
    else openWorkbenchTask(hrefFor(row));
  },[enter,byProject]);
  useLayoutEffect(()=>{
    if(!restore.current||history.loading||!scroll.current)return;
    restore.current=false;
    const prior=saved.current;
    scroll.current.scrollTop=prior?.top??0;
    if(prior?.focus)scroll.current.querySelector<HTMLElement>('[data-key="'+CSS.escape(prior.focus)+'"]')?.focus({preventScroll:true});
    saved.current=undefined;
  },[byProject,history.loading]);
  const changeProject=(id:string)=>{setProject(id);setFolder('');setFilter('all');if(!byProject)saved.current=undefined;};
  useEffect(()=>{
    panes.setRightAvailable(!!workRoot);
    return ()=>panes.setRightAvailable(false);
  },[workRoot,panes.setRightAvailable]);
  function render({row,key,members}:BoardItem){
    const name=row.projectId?names.get(row.projectId)??t('activity.missing'):t('activity.none');
    const agent=labels.get(row.agent)??(['codex','antigravity','local'].includes(row.agent)?t(`harness.adapter.${row.agent as 'codex'|'antigravity'|'local'}`):row.agent);
    const title=members?name:row.title||t('activity.unnamed')+' · '+row.id.slice(-6);
    const meta=[name,row.branch,agent].filter(Boolean).join(' · ');
    const summary=history.data.summaries[projectKey(row)];
    const source=!members&&summary?.sources?.some(s=>s.conversationId&&s.conversationId===row.conversationId||s.threadId&&s.threadId===row.threadId||s.editorId&&s.editorId===row.editorId);
    return <Item key={key} row={row} title={title} members={members} meta={meta} summary={members?summary:undefined} source={source}
      open={open} now={now} timeline={timeline} minutes={minutes}/>;
  }
  const rootPicker=roots.length===1?<div className="wb-path" title={selected?.path}>{selected?.name}</div>:
    <select className="wb-root" aria-label={t('activity.root')} value={selected?.id??''} onChange={event=>{
      const id=event.target.value;requestLeave(()=>setFolder(id));
    }}>
      <option value="">{t('activity.chooseRoot')}</option>
      {roots.map(root=><option value={root.id} key={root.id}>{root.name} · {root.path}</option>)}
    </select>;
  const dir=selected?'/projects/'+encodeURIComponent(selected.id):'';
  const summaryTarget=scopedDay?project:undefined;
  const selectedSummary=summaryTarget&&!byProject?history.data.summaries[summaryTarget]:undefined;
  const control=<div className="activity-views" role="group" aria-label={t('activity.views')}>
    {(['cards','timeline'] as const).map(value=>{
      const Icon=value==='cards'?LayoutGrid:ChartGantt;
      return <button key={value} type="button" aria-label={t(`activity.${value}`)} title={t(`activity.${value}`)}
        aria-pressed={view===value} onClick={()=>{setView(value);remember(viewKey,value);}}><Icon size={17} aria-hidden/><span>{t(`activity.${value}`)}</span></button>;
    })}
  </div>;
  const label=(i:number)=>{
    const at=now-(6-i)*minutes*10_000;
    if(minutes<=1440)return clock(at,false);
    const date=new Date(at);
    return date.getMonth()+1+'/'+date.getDate()+(minutes===4320?' '+clock(at,false):'');
  };
  return <>
    <PaneToolbar showUsage={false}>
      <div className="activity-tabs"><span className="activity-brand"><img src="/icon.svg" alt=""/>Codex Web</span>
        <h1>{t('activity.home')}</h1>
      </div>
      <div className="activity-sync" data-online={connected&&!cachedNative&&!history.failed}>
        <span role="status">{syncLabel}</span>
        <button type="button" className="quiet" onClick={()=>{refresh();history.refresh();}} disabled={feed.status==='loading'} title={t('activity.refresh')} aria-label={t('activity.refresh')}><RefreshCw size={17} aria-hidden/></button>
      </div>
      <button type="button" className="primary wb-new" onClick={()=>openWorkbenchTask(newHref)}><Plus size={16} aria-hidden/>{t('activity.start')}</button>
    </PaneToolbar>
    <div className="workspace-content wb-center" tabIndex={-1}>
      <div className={'session-layout'+(panes.rightVisible?' with-git':'')}>
        <div className="activity-scroll" ref={scroll} tabIndex={-1} inert={panes.mobile&&panes.drawer!==null}>
          <main className="activity-board" aria-busy={feed.status==='loading'||history.loading}>
            <header className="activity-heading">
              <div className="wb-level" role="group" aria-label={t('activity.level')}>
                {(['projects','tasks'] as const).map(next=><button key={next} type="button" aria-pressed={level===next}
                  onClick={()=>enter(next)}>{t(`activity.${next}`)}</button>)}
              </div>
              <div className="wb-scope">
                <WorkbenchScope projects={projects} root={workRoot??''} scopes={scopes} value={project} onChange={changeProject} onSaved={()=>bumpScopes(n=>n+1)}/>
              </div>
              <select value={range} aria-label={t('activity.range')} onChange={e=>setRange(e.target.value as Range)}>
                {(Object.keys(rangeLabels) as Range[]).filter(key=>!byProject||key.endsWith('d')).map(key=><option value={key} key={key}>{t(`activity.${rangeLabels[key]}`)}</option>)}
              </select>
              {control}
            </header>
            <div className="activity-controls">
              <div className="activity-filters" role="group" aria-label={t('activity.state')}>
                {states.filter(value=>counts[value]||value===filter||['all','waiting','running','recent'].includes(value)).map(value=>
                  <button type="button" key={value} aria-pressed={filter===value} onClick={()=>setFilter(value)}>
                    {t(`activity.${value}`)} <span>{counts[value]||canCount?counts[value]:'–'}</span></button>
                )}
              </div>
              {summaryTarget&&counts.all>0&&<button type="button" className="quiet wb-summary-refresh"
                disabled={history.data.nativeStale||history.data.summaries[summaryTarget]?.status==='pending'||!!history.job&&!history.job.failed}
                onClick={()=>void history.regenerate(summaryTarget)}><RefreshCcw size={15} aria-hidden/>{t('activity.regenerate')}</button>}
            </div>
            {feed.status==='offline'?<p className="notice error" role="alert">{t(feed.at?'activity.offline':'activity.unavailable')}</p>:
              feed.nativeOffline&&!cachedNative?<p className="activity-warning" role="status">{t('activity.noNative')}</p>:
              feed.limited&&!historyGap?<p className="activity-warning" role="status">{t('activity.limited')}</p>:null}
            {selectedSummary?.text&&<details className="wb-evidence" key={summaryTarget}>
              <summary>{t('activity.summary')} · AI · {stamp(selectedSummary.updatedAt)}</summary>
              {(selectedSummary.claims??[{text:selectedSummary.text,sources:selectedSummary.sources}]).map((claim,i)=><div key={i}>
                <p>{claim.text}</p>
                {claim.sources.map((source,j)=>{
                  const task=tasks.find(item=>projectKey(item)===summaryTarget&&(source.conversationId?item.conversationId===source.conversationId:
                    source.threadId?item.threadId===source.threadId:source.editorId&&source.editorId===item.editorId));
                  if(!task)return null;
                  return <button key={j} type="button" className="quiet" onClick={()=>open(task)}>
                    {[source.branch,task.title||t('activity.unnamed'),stamp(source.at)].filter(Boolean).join(' · ')}
                  </button>;
                })}
              </div>)}
            </details>}
            {selectedSummary?.status==='pending'&&<p className="muted small" role="status">{t('activity.summaryWorking')}</p>}
            {(selectedSummary?.status==='failed'||history.job?.failed&&history.job.id===summaryTarget)&&<p className="notice error" role="alert">{t('activity.summaryError')}</p>}
            {history.loading||history.failed||historyGap?<p className="activity-warning" role="status">
              {t(history.loading?'activity.fetching':cachedHistory?'activity.historyCached':history.failed?'activity.historyFailed':feed.limited?'activity.partialAndLimited':'activity.partial')}
              {coverageSince&&start<coverageSince?' '+t('activity.since',stamp(coverageSince)):''}
            </p>:null}
            {workspace&&!roots.length&&<p role="status" className="activity-warning">{t('activity.noScope')}</p>}
            {!items.length&&(history.loading||!feed.at)?feed.status==='loading'&&<p className="muted" role="status">{t('activity.loading')}</p>:
              !items.length?<div className="activity-empty">
                <h2>{t(counts.all?'activity.filtered':incomplete?'activity.unconfirmedEmpty':byProject?'activity.projectEmpty':project||filter!=='all'?'activity.filtered':'activity.empty')}</h2>
                {project||filter!=='all'?<button type="button" onClick={()=>requestLeave(()=>changeProject(''))}>{t('activity.clear')}</button>:<p>{t('activity.emptyHint')}</p>}
              </div>:timeline?<div className={'activity-timeline'+(byProject?' wb-projects':'')}>
                <div className="activity-axis" aria-hidden="true"><span>{t(byProject?'activity.projects':'activity.session')}</span>
                  <div>{Array.from({length:7},(_,i)=><span key={i}>{label(i)}</span>)}</div>
                  <span>{t(byProject?'activity.summary':'activity.current')}</span></div>
                {items.map(render)}
              </div>:<div className="activity-cards">{items.map(render)}</div>}
            <p className="activity-caption">{t(cachedNative&&!history.failed?'activity.nativeCached':'activity.observedRange')}</p>
          </main>
        </div>
        <PaneSeparator side="right"/>
        {workRoot&&!activePath&&panes.rightVisible&&(selected||!project||project==='unassigned'?
          <GitPanel key={dir+workRoot} id="" projectId={'workbench:'+dir+workRoot} workspaceId={selected?.id} projectRoot={selected?.path??workRoot}
            filesOnly={!selected} fileBase={dir+'/files'} gitBase={dir+'/git'} tick={0} visible rootPicker={project==='unassigned'?undefined:rootPicker}/>:
          <aside className="git-panel" id="right-sidebar">{rootPicker}</aside>)}
      </div>
    </div>
    {activePath&&<WorkbenchDialog viewKey={dialogKey} nativeUsage={nativeUsage} creating={activePath.startsWith('/new')} agents={active?active.runningSubagents:undefined}>
      {dialog}
    </WorkbenchDialog>}
  </>;
}
