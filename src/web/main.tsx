import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { createRoot } from 'react-dom/client';
import './style.css';
import {SessionAgentIcon} from './AgentIcon.tsx';
import {LocaleProvider,useLocale} from './i18n/LocaleProvider.tsx';
import {LanguageSelect} from './i18n/LanguageSelect.tsx';
import {initialLocaleState} from './i18n/locale.ts';
import {msg,type UiText} from './i18n/text.ts';
import { holdUnconfirmedAttachments, projectCreationNotStarted, submissionId, submissionUnknown, type Submission } from './submission.ts';
import { api, authenticationVersion, invalidateAuthentication, setCsrfToken, type ReadMode } from './api.ts';
import {observeViewer,viewerAvailable,whenViewerAvailable} from './viewer.ts';
import { PaneLayout, PaneSeparator, PaneToolbar, usePanes } from './PaneLayout.tsx';
import { TurnOptions, type TurnSettings } from './TurnOptions.tsx';
import {clearModelCatalog,useDemandModelCatalog} from './modelCatalog.ts';
import { followsLastTask, loadLocalTaskPermission, rememberTaskPermission } from './turnSettings.ts';
import {isLastTaskSettings} from '../codex/last-task-settings.ts';
import { Attachments, acpAttachmentErrors, type Attachment } from './Attachments.tsx';
import { Session } from './SessionView.tsx';
import { GitPanel } from './GitPanel.tsx';
import type {AgentDescriptor,DirectorySource,DirectorySourceState} from '../harness.ts';
import {AgentConversation} from './AgentConversation.tsx';
import {AgentHistory} from './AntigravityHistory.tsx';
import {ConversationUsageButton} from './ConversationUsage.tsx';
import {nativeAccountUsageAvailable} from './accountUsage.ts';
import {AgentTurnPicker,acpAttachmentTypes,agentCatalogPath,agentModelSelection,editorPickerPermission,legacyAcp,modelDiscovery,readAgentModel,readAgentPreference,rememberAgent,rememberAgentModel,useAdditionalModelCatalogs,useAgentCatalogs,type AgentModelChoice} from './AgentOptions.tsx';
import { HarnessWorkbench } from './HarnessWorkbench.tsx';
import {readScopes,RootChoices} from './WorkbenchScope.tsx';
import {ActivityWorkbench} from './ActivityWorkbench.tsx';
import { allHarnessProjects,HarnessProjectProvider,harnessRoute } from './harnessProject.tsx';
import {ConversationAttentionProvider} from './ConversationAttention.tsx';
import { DetachedFileDrafts, WorkspaceFileDrafts } from './WorkspaceFileActions.tsx';
import { drafts } from './drafts.ts';
import { adoptSessionWrite,releaseOnLeave,markSessionWrite,clearSessionWrite } from './handoff.ts';
import { Settings } from './Settings.tsx';
import { navigate,requestLeave,dialogPath,openWorkbenchTask,pageUrl,replacePage } from './navigation.ts';
import {shouldSubmit,readSessionSort,sessionSortKey,readSessionGrouping,writeSessionGrouping,sessionGroupingKey,readCollapsedProjects,writeCollapsedProjects,projectCollapseKey} from './preferences.ts';
import {forwardSharedState,sharedStateEvent,type SharedStateChange} from './sharedState.ts';
import {ProjectPicker,emptyCatalog,matchesWorkspaceRoot,projectRootKey,type ProjectCatalog} from './ProjectPicker.tsx';
import {sessionGroups} from './sessionGroups.ts';
import {notificationTarget,notificationFromRoute,consumedNotificationRoute,notificationQueryFields,routeThreadId,setNotificationQuery,type NotificationTarget} from '../codex/notificationTarget.ts';
import {canonicalConversationId,conversationBinding,conversationKey,conversationTransport,legacyDestination,nativeDraftKey,preferredConversationUrl,restrictedConversation,sameSource,type ConversationBinding,type ConversationDestination,type RestrictedConversation} from './conversationIdentity.ts';
import {RestrictedTranscript} from './ConversationRounds.tsx';
import {ConversationScope} from './conversationScope.ts';
import {ConversationMenu} from './ConversationMenu.tsx';
import {SessionGroup,SessionSidebar} from './SessionSidebar.tsx';
import type {ManagementCommand} from '../harness.ts';

type Project = {id:string;name:string;path:string};
type AgentPickerContext={items:AgentDescriptor[]|null;checking:boolean;id:string;selected?:AgentDescriptor;onChange:(id:string)=>void;reload:()=>void};
type Json = Record<string, any>;
type SessionRecovery='foreground'|'stream-ready'|'shared-update'|'manual';
const prioritizeSessionRecovery=(pending:SessionRecovery,next:SessionRecovery)=>
  pending==='stream-ready'||pending==='foreground'&&next==='shared-update'?pending:next;
const directorySources=['native','editor'] as const satisfies readonly DirectorySource[];
type DirectorySources=Partial<Record<DirectorySource,DirectorySourceState>>;
const sessionSource=(row:Json):DirectorySource=>row.source==='editor'?'editor':'native';
const sessionKey=(row:Json)=>sessionSource(row)+':'+row.id;
const sessionFavorite=(row:Json)=>!!(row.management?.favorite??row.metadata?.favorite);
const titleOf=(thread:Json,fallback:string)=>String(thread.name||thread.metadata?.web_title||thread.preview||fallback).replace(/\s+/g,' ').slice(0,80);
const pretty=(value:unknown)=>typeof value==='string'?value:JSON.stringify(value,null,2);
function ErrorBox({error}:{error:UiText}) { const {text}=useLocale();return error?<div role="alert" className="notice error">{text(error)}</div>:null; }
function AppNotice({message,label,error=false,onClose}:{message:UiText;label:string;error?:boolean;onClose:()=>void}){
  const {t,text}=useLocale();
  const previousFocus=useRef(document.activeElement as HTMLElement|null),box=useRef<HTMLDivElement>(null);
  return <div ref={box} role={error?'alert':'status'} className={'notice app-notification'+(error?' error':'')}><div className="app-notification-text" tabIndex={0}>{text(message)}</div><button type="button" aria-label={label} onClick={()=>{
    if(box.current?.contains(document.activeElement)){
      const target=previousFocus.current;
      (target?.isConnected&&target!==document.body&&target.getClientRects().length&&!target.closest('.app-notifications,[inert]')&&!target.matches(':disabled')?target:document.querySelector<HTMLElement>('.workspace-content'))?.focus({preventScroll:true});
    }
    onClose();
  }}>{t('common.close')}</button></div>;
}
function Brand(){return <div className="brand"><img src="/icon.svg" alt=""/><span>Codex Web</span></div>;}

async function withNotificationWorker(send:(worker:ServiceWorker)=>void){
  try {
    const worker=(await navigator.serviceWorker?.getRegistration?.())?.active;
    if(typeof worker?.postMessage==='function')send(worker);
  }catch{/* Service Worker support varies by browser. */}
}

// Directory refreshes can arrive from a different conversation while the user types.
const NativeConversationPage=memo(Session);
const AgentConversationPage=memo(AgentConversation);

function App() {
  const {t,text}=useLocale();
  const [activitySupported,setActivitySupported]=useState(false);
  const [authenticated,setAuthenticated]=useState<boolean|null>(null),[error,setError]=useState<UiText>(''),[notice,setNotice]=useState<UiText>('');
  const [loginExpired,setLoginExpired]=useState(false);
  const [route,setRoute]=useState(pageUrl().pathname+pageUrl().search),[projects,setProjects]=useState<Project[]>([]),[sessions,setSessions]=useState<Json[]>([]),[cursor,setCursor]=useState<string|null>(null);
  const [lastHarnessProject,setLastHarnessProject]=useState('');
  const [routePath,routeQuery]=route.split('?');
  const canonicalId=canonicalConversationId(routePath),routeSequence=useRef(0);
  const [identitySupported,setIdentitySupported]=useState(false);
  const supported=useRef(identitySupported);supported.current=identitySupported;
  const [resolved,setResolved]=useState<{path:string;authentication:number;binding?:ConversationBinding;restricted?:RestrictedConversation;error?:UiText}>();
  const [identityRetry,retryIdentity]=useState(0);
  const activeConversation=useRef<ConversationDestination|undefined>(undefined);
  const creatingNative=useRef<{id:string;proof:string}|undefined>(undefined);
  const legacy=legacyDestination(routePath),resolution=resolved?.path===routePath&&resolved.authentication===authenticationVersion()?resolved:undefined,bound=resolution?.binding;
  const restricted=resolution?.restricted;
  const retained=legacy&&sameSource(legacy,activeConversation.current)?activeConversation.current:undefined;
  const identityPath=canonicalId?'/conversations/'+encodeURIComponent(canonicalId):identitySupported&&legacy&&!retained?.conversationId?'/conversation-aliases/'+legacy.source+'/'+encodeURIComponent(legacy.sourceId):undefined;
  const identityPending=!!identityPath&&!bound&&!restricted;
  const destination=bound??(identityPending?undefined:retained??legacy);
  const previous=activeConversation.current;
  const holdPrevious=identityPending&&!!previous&&(legacy?sameSource(previous,legacy):!previous.conversationId||previous.conversationId===canonicalId);
  const displayed=holdPrevious?previous:destination;
  const displayedKey=displayed&&conversationKey(displayed);
  const threadId=displayed?.source==='native'?displayed.sourceId:undefined;
  const standardConversationId=displayed?.source==='editor'?displayed.sourceId:undefined;
  const proof=displayed?.conversationId;
  const confirmed=useRef<{path:string;threadId?:string;conversationId:string;authentication:number}|undefined>(undefined);
  const needsIdentity=useRef(identityPending);needsIdentity.current=identityPending;
  const resolvingIdentity=useRef(identityPending);resolvingIdentity.current=identityPending&&!resolution?.error;
  const currentNative=useCallback(()=>{
    const path=pageUrl().pathname,verified=confirmed.current;
    if(verified?.path===path&&verified.authentication===authenticationVersion())return verified.threadId?{threadId:verified.threadId,conversationId:verified.conversationId}:undefined;
    const threadId=routeThreadId(path),active=activeConversation.current;
    if(!threadId)return;
    if(active?.source==='native'&&active.sourceId===threadId&&active.conversationId)return {threadId,conversationId:active.conversationId};
    return needsIdentity.current?undefined:{threadId};
  },[]);
  const currentNativeId=useCallback(()=>currentNative()?.threadId,[currentNative]);
  const currentNoticeIdentity=useCallback(()=>{
    const verified=confirmed.current;
    if(verified?.path===pageUrl().pathname&&verified.authentication===authenticationVersion()){
      return {threadId:verified.threadId,conversationId:verified.conversationId};
    }
    return currentNative();
  },[currentNative]);
  const workspaceOnlyRoute=useCallback(()=>{
    const path=pageUrl().pathname;
    return legacyDestination(path)?.source==='editor'||!!canonicalConversationId(path)&&!currentNativeId();
  },[currentNativeId]);
  const [agentItems,setAgentItems]=useState<AgentDescriptor[]|null>(null),[preferredAgent,setPreferredAgent]=useState(readAgentPreference);
  const [agentRegistryChecking,setAgentRegistryChecking]=useState(true);
  const [agentRegistryRevision,reloadAgentRegistry]=useState(0);
  const activeAgentId=preferredAgent || agentItems?.find(agent=>agent.available&&agent.view==='native')?.id || agentItems?.find(agent=>agent.available)?.id || '';
  const nativeAgent=agentItems?.find(agent=>agent.view==='native');
  const nativeAvailable=agentItems?!!nativeAgent?.available:!agentRegistryChecking;
  const nativeSettingsAvailable=nativeAvailable&&(!nativeAgent?.operations||nativeAgent.operations.nativeSettings?.state==='supported');
  const nativeUsageAvailable=agentItems?.some(nativeAccountUsageAvailable)??false;
  const reloadAgents=useCallback(()=>reloadAgentRegistry(value=>value+1),[]);
  const agentPicker:AgentPickerContext={items:agentItems,checking:agentRegistryChecking,id:activeAgentId,selected:agentItems?.find(agent=>agent.id===activeAgentId),onChange:id=>{
    rememberAgent(id);setPreferredAgent(id);
    if(agentItems?.find(agent=>agent.id===id)?.view==='native')void loadCatalog();
  },reload:reloadAgents};
  useEffect(()=>{
    if(!authenticated){setAgentItems(null);setAgentRegistryChecking(true);return;}
    let controller:AbortController|undefined;
    const read=()=>{
      controller?.abort();const request=controller=new AbortController();
      void api('/agents',undefined,AbortSignal.any([request.signal,AbortSignal.timeout(30_000)])).then(value=>{
        if(!request.signal.aborted&&!value.deferred)setAgentItems(Array.isArray(value.agents)?value.agents:null);
      }).catch(error=>{if(!request.signal.aborted&&error?.status!==404)setAgentItems([]);})
        .finally(()=>{if(!request.signal.aborted)setAgentRegistryChecking(false);});
    };
    const unsubscribe=observeViewer(read,()=>controller?.abort());
    const foreground=()=>{if(viewerAvailable())read();};
    window.addEventListener('focus',foreground);
    return ()=>{window.removeEventListener('focus',foreground);unsubscribe();controller?.abort();};
  },[authenticated,agentRegistryRevision]);
  const [newTaskHref,setNewTaskHref]=useState('/new');
  const overlay=dialogPath();
  const onActivity=routePath==='/workbench'||activitySupported&&!!(overlay||routePath==='/harness'||routePath==='/'&&!new URLSearchParams(routeQuery).has('project'));
  const onWorkbench=!activitySupported&&routePath==='/harness',harnessQuery=new URLSearchParams(onWorkbench?routeQuery:undefined);
  const selectedHarnessProject=harnessQuery.get('project')??(lastHarnessProject===allHarnessProjects?allHarnessProjects:projects.find(project=>project.id===lastHarnessProject)?.id??projects[0]?.id??allHarnessProjects);
  const [catalog,setCatalog]=useState<ProjectCatalog>(emptyCatalog);
  const [projectsError,setProjectsError]=useState<UiText>('');
  const [notification,setNotification]=useState<(NotificationTarget&{token:number})|null>(()=>{const target=notificationFromRoute(pageUrl().pathname+pageUrl().search);return target?{...target,token:0}:null;});
  const showRestricted=useCallback((entry:RestrictedConversation)=>{
    if(entry.conversationId!==proof||pageUrl().pathname!==routePath)return;
    const path='/conversations/'+entry.conversationId;
    if(path!==routePath){replacePage(path);setRoute(path);++routeSequence.current;}
    confirmed.current=undefined;setNotification(null);setResolved({path,authentication:authenticationVersion(),restricted:entry});
  },[proof,routePath]);
  const scope=useMemo(()=>({...conversationTransport(threadId?{source:'native',sourceId:threadId,conversationId:proof}:standardConversationId?{source:'editor',sourceId:standardConversationId,conversationId:proof}:undefined),onRestricted:proof?showRestricted:undefined}),[threadId,standardConversationId,proof,authenticated,showRestricted]);
  const notificationToken=useRef(0);
  const pendingAlias=useRef<{from:string;target:ConversationDestination}|undefined>(undefined);
  const setRouteNotification=useCallback((path:string,threadId?:string,conversationId?:string)=>{
    const target=notificationFromRoute(path,threadId,conversationId);
    setNotification(target?{...target,token:++notificationToken.current}:null);
  },[]);
  const [workRoot,setWorkRoot]=useState<string|null>(null),[projectsRefreshing,setProjectsRefreshing]=useState(false);
  const [desktopProjectlessRoot,setDesktopProjectlessRoot]=useState<string|null>(null);
  const [search,setSearch]=useState(''),[searchTerm,setSearchTerm]=useState(''),[sessionGrouping,setSessionGrouping]=useState(readSessionGrouping),sessionsIdentity=useRef<string|null>(null);
  const searchInput=useRef<HTMLInputElement>(null),searchButton=useRef<HTMLButtonElement>(null),managementAttempts=useRef(new Map<string,ManagementCommand>());
  const [collapsedProjects,setCollapsedProjects]=useState(readCollapsedProjects),[shownCounts,setShownCounts]=useState(()=>new Map<string,number>());
  const searchPending=search.trim()!==searchTerm;
  const [sessionsPending,setSessionsPending]=useState(false),[sessionsLoading,setSessionsLoading]=useState(false),[sessionsError,setSessionsError]=useState<UiText>(''),sessionsRequest=useRef(0),sessionsController=useRef<AbortController|null>(null),sessionPages=useRef<{cursor?:string;result:Json}[]>([]),sessionsRefreshPending=useRef(false);
  const sessionPageDepth=useRef(1);
  const [sourceStatuses,setSourceStatuses]=useState<DirectorySources>({});
  const sessionsRecovery=useRef<SessionRecovery>('shared-update'),sessionsActiveRecovery=useRef<SessionRecovery|null>(null),sessionsWakeTimer=useRef<ReturnType<typeof setTimeout>|undefined>(undefined);
  const [sessionSort,setSessionSort]=useState(readSessionSort),[forksPending,setForksPending]=useState(false),[forkReadsFailed,setForkReadsFailed]=useState(false);
  const [releaseStates,setReleaseStates]=useState<Record<string,Json>>({}),[archived,setArchived]=useState(false),[includeHidden,setIncludeHidden]=useState(false),routeRef=useRef(route);
  const updateRoute=useCallback(()=>{
    routeRef.current=pageUrl().pathname+pageUrl().search;
    setRoute(routeRef.current);
  },[]);
  const carryAliasNotification=useCallback((target:ConversationDestination|undefined)=>{
    const alias=pendingAlias.current;pendingAlias.current=undefined;
    if(!target||!alias||!sameSource(alias.target,target)||
      alias.target.conversationId&&alias.target.conversationId!==target.conversationId)return;
    const next=new URL(pageUrl().href),from=new URL(alias.from,location.origin);
    if(!next.searchParams.has('notification')&&notificationFromRoute(from.href,target.source==='native'?target.sourceId:undefined,target.conversationId)){
      for(const key of notificationQueryFields)if(from.searchParams.has(key))next.searchParams.set(key,from.searchParams.get(key)!);
      replacePage(next.pathname+next.search+next.hash);
      updateRoute();
    }
  },[updateRoute]);
  const bootstrap=useCallback(async()=>{try{const data=await api('/auth/session');setCsrfToken(data.csrfToken);drafts.setRoundScope(data.authenticated?data.roundDraftScope:undefined);setIdentitySupported(data.conversationIdentity===true);setActivitySupported(data.activityWorkbench===true);setAuthenticated(data.authenticated);setLoginExpired(!!data.expired);setError('');}catch(e:any){setError(e);}},[]);
  const releaseLeft=useCallback(async(id:string,force=false,conversationId?:string)=>{
    const key=nativeDraftKey(id,conversationId),login=authenticationVersion();
    try{const result=await releaseOnLeave(id,force,conversationId);if(result.status&&login===authenticationVersion())setReleaseStates(old=>({...old,[key]:result}));}
    catch(e:any){if(login===authenticationVersion())setReleaseStates(old=>({...old,[key]:{error:e}}));}
  },[]);
  useLayoutEffect(()=>{
    if(!authenticated){activeConversation.current=undefined;creatingNative.current=undefined;return;}
    const creation=creatingNative.current;
    if(creation&&destination?.conversationId===creation.proof)creatingNative.current=undefined;
    if(holdPrevious)return;
    const previous=activeConversation.current;
    activeConversation.current=destination;
    if(previous?.source==='native'&&(!sameSource(previous,destination)||previous.conversationId&&previous.conversationId!==destination?.conversationId)){
      void releaseLeft(previous.sourceId,false,previous.conversationId);
    }
  },[authenticated,destination,holdPrevious,releaseLeft]);
  useEffect(()=>{
    if(!authenticated||!identityPath||bound||restricted)return;
    const login=authenticationVersion(),sequence=routeSequence.current;
    let settled=false,controller:AbortController|undefined;
    const current=(request:AbortController)=>!request.signal.aborted&&login===authenticationVersion()&&sequence===routeSequence.current&&pageUrl().pathname===routePath;
    return observeViewer(()=>{
      if(settled)return;
      const request=controller=new AbortController();
      void api(identityPath,undefined,AbortSignal.any([request.signal,AbortSignal.timeout(30_000)])).then(value=>{
        if(!current(request))return;
        const binding=conversationBinding(value,routePath);
        const partial=restrictedConversation(value,routePath);
        if(!binding&&partial){
          confirmed.current=undefined;setNotification(null);setResolved({path:routePath,authentication:login,restricted:partial});
          settled=true;return;
        }
        if(!binding)throw Object.assign(new Error('Invalid conversation identity'),{i18n:msg('app.conversationUnverified')});
        const previous=activeConversation.current;
        if(previous&&!previous.conversationId&&sameSource(previous,binding)){
          const draft=drafts.get(conversationKey(previous)),key=conversationKey(binding);
          if(draft&&!drafts.has(key))drafts.set(key,{...draft,initialSnapshot:undefined});
          if(binding.source==='native')adoptSessionWrite(binding.sourceId,binding.conversationId);
        }
        const nativeId=binding.source==='native'?binding.sourceId:undefined;
        const redirect=binding.aliasUrl===routePath&&binding.conversationUrl!==routePath;
        const confirmedPath=redirect?binding.conversationUrl:routePath;
        if(redirect){replacePage(confirmedPath+pageUrl().search+pageUrl().hash);updateRoute();}
        confirmed.current={path:confirmedPath,threadId:nativeId,conversationId:binding.conversationId,authentication:login};
        carryAliasNotification(binding);
        if(!sameSource(previous,binding)||previous?.conversationId!==binding.conversationId||notificationFromRoute(pageUrl().href,nativeId))setRouteNotification(pageUrl().href,nativeId,binding.conversationId);
        setIdentitySupported(true);setResolved({path:confirmedPath,authentication:login,binding});
        settled=true;
        void withNotificationWorker(worker=>worker.postMessage({type:'codex-notification-ready',conversationIdentity:true,threadId:nativeId,conversationId:binding.conversationId}));
      }).catch(error=>{
        if(!current(request))return;
        settled=true;setResolved({path:routePath,authentication:login,error});
      });
    },()=>controller?.abort());
  },[authenticated,identityPath,identityRetry,routePath,setRouteNotification,carryAliasNotification,updateRoute]);
  const cancelList=()=>{++sessionsRequest.current;sessionsController.current?.abort();sessionsController.current=null;clearTimeout(sessionsWakeTimer.current);sessionsWakeTimer.current=undefined;sessionPages.current=[];sessionPageDepth.current=1;sessionsIdentity.current=null;sessionsRefreshPending.current=false;setSessions([]);setSourceStatuses({});setCursor(null);setSessionsError('');setSessionsPending(false);setSessionsLoading(false);setForksPending(false);setForkReadsFailed(false);};
  useEffect(()=>{const timer=setTimeout(()=>setSearchTerm(search.trim()),300);return()=>clearTimeout(timer);},[search]);
  useEffect(()=>setShownCounts(new Map()),[searchTerm,archived,includeHidden]);
  const loadSessions=useCallback(async(nextCursor?:string,passive=false,fresh=false,recovery:SessionRecovery='shared-update')=>{
    if(searchPending)return;
    if(!viewerAvailable()||passive&&sessionsController.current){
      if(recovery==='foreground'&&sessionsActiveRecovery.current==='foreground')return;
      sessionsRefreshPending.current=true;
      sessionsRecovery.current=prioritizeSessionRecovery(sessionsRecovery.current,recovery);
      return;
    }
    clearTimeout(sessionsWakeTimer.current);sessionsWakeTimer.current=undefined;sessionsRefreshPending.current=false;sessionsRecovery.current='shared-update';sessionsActiveRecovery.current=recovery;
    const query=new URLSearchParams({directory:'true',sortKey:sessionSort});if(includeHidden)query.set('includeHidden','true');if(archived)query.set('archived','true');if(searchTerm)query.set('searchTerm',searchTerm);
    const identity=query.toString();if(sessionsIdentity.current!==identity){sessionsIdentity.current=identity;sessionPages.current=[];sessionPageDepth.current=1;setSessions([]);setSourceStatuses({});setSessionsError('');setSessionsPending(false);setCursor(null);setForksPending(false);setForkReadsFailed(false);}
    const refreshDepth=!nextCursor&&(passive||fresh)?sessionPageDepth.current:1;
    const request=++sessionsRequest.current;sessionsController.current?.abort();const controller=new AbortController();sessionsController.current=controller;setSessionsLoading(true);
    try {
      const signal=AbortSignal.any([controller.signal,AbortSignal.timeout(40_000)]);
      const mode=recovery!=='shared-update'||!workspaceOnlyRoute()&&!passive?'foreground':'passive';
      const readPage=async(cursor?:string)=>{const pageQuery=new URLSearchParams(query);pageQuery.set('recovery',recovery);if(cursor)pageQuery.set('cursor',cursor);if(fresh&&!cursor)pageQuery.set('refresh','true');return {cursor,result:await api('/sessions?'+pageQuery,undefined,signal,mode)};};
      let pages,resetPages=false;
      try{
        pages=[await readPage(nextCursor)];
        // Each cursor belongs to the refreshed window, so replay from its own first page.
        while(pages.length<refreshDepth){
          const last=pages.at(-1)!.result;
          if(!last.nextCursor||!last.sources&&(last.deferred||last.pending))break;
          pages.push(await readPage(last.nextCursor));
        }
      }catch(e:any){if(e.data?.code!=='SESSION_CURSOR_INVALID')throw e;pages=[await readPage()];resetPages=true;}
      if(request!==sessionsRequest.current)return;
      if(pages.some(({result})=>result.deferred&&!result.sources)){return;}
      if(pages.some(({result})=>result.pending&&!result.sources)){setSessionsPending(true);setSessionsError(msg('app.pendingSync'));return;}
      setSessionsPending(false);
      const append=!!nextCursor&&!resetPages;
      const access=pages[0]!.result.directoryAccess;
      const preserve=access===undefined||typeof access==='string'&&access===sessionPages.current[0]?.result.directoryAccess;
      const nextPages=append?[...sessionPages.current,...pages]:pages,rows=new Map<string,Json>();
      for(const page of nextPages)for(const item of page.result.data)if(!rows.has(sessionKey(item)))rows.set(sessionKey(item),item);
      const statuses:DirectorySources={};
      for(const {result} of pages)for(const source of directorySources){
        const status=result.sources?.[source] as DirectorySourceState|undefined;
        if(status&&(!statuses[source]||status!=='ready'))statuses[source]=status;
      }
      sessionPages.current=nextPages;
      const partial=directorySources.some(source=>statuses[source]&&statuses[source]!=='ready');
      // A temporarily shorter directory must recover the user's previously loaded pages.
      sessionPageDepth.current=partial||append?Math.max(sessionPageDepth.current,nextPages.length):nextPages.length;
      const failedPage=nextPages.find(({result})=>result.error||result.stale&&!result.sources);
      setSessionsError(failedPage?msg('app.syncFailed',failedPage.result.error?.message||msg('app.sharedPending')):'');
      setReleaseStates(old=>({...old,...Object.fromEntries([...rows.values()].filter(item=>sessionSource(item)==='native'&&item.release).map(item=>[nativeDraftKey(item.id,canonicalConversationId(preferredConversationUrl(item,''))),{...item.release,status:item.release.handoffReady?'released':item.release.requested?'pending':'skipped'}]))}));
      setSessions(previous=>{
        const retained=new Map(rows);
        for(const item of previous){
          const source=sessionSource(item),status=statuses[source],key=sessionKey(item);
          if(!retained.has(key)&&(append||preserve&&(status&&status!=='ready'||managementAttempts.current.has(item.conversationId))))retained.set(key,item);
        }
        return [...retained.values()];
      });
      setSourceStatuses(statuses);setCursor(nextPages.at(-1)!.result.nextCursor);
      setForksPending(nextPages.some(page=>!!page.result.forksPending));setForkReadsFailed(nextPages.some(page=>!!page.result.forkReadsFailed));
    }catch(e:any){if(request===sessionsRequest.current&&!controller.signal.aborted){
      if(e.status===401||e.status===403){sessionPages.current=[];sessionPageDepth.current=1;setSessions([]);setCursor(null);}
      setSessionsPending(false);setSessionsError(msg('app.syncFailed',e));
    }}
    finally{if(request===sessionsRequest.current){sessionsController.current=null;sessionsActiveRecovery.current=null;setSessionsLoading(false);if(sessionsRefreshPending.current){sessionsRefreshPending.current=false;void latestLoadSessions.current(undefined,true,false,sessionsRecovery.current);}}}
  },[includeHidden,archived,sessionSort,searchTerm,searchPending,workspaceOnlyRoute]);
  const latestLoadSessions=useRef(loadSessions);latestLoadSessions.current=loadSessions;
  const refreshSessions=useCallback(()=>latestLoadSessions.current(undefined,true),[]);
  const updateSessionRows=(update:(item:Json)=>Json[])=>{
    sessionPages.current=sessionPages.current.map(page=>({...page,result:{...page.result,data:page.result.data.flatMap(update)}}));
    setSessions(old=>old.flatMap(update));
  };
  const reloadManagedDirectory=()=>{
    if(sessionsController.current){
      ++sessionsRequest.current;sessionsController.current.abort();sessionsController.current=null;setSessionsLoading(false);
    }
    void refreshSessions();
  };
  const toggleProject=(key:string)=>{const next=new Set(collapsedProjects);if(next.has(key))next.delete(key);else next.add(key);setCollapsedProjects(next);if(!writeCollapsedProjects(next))setError(msg('app.collapseUnsaved'));};
  const moreProject=(key:string,available:number)=>{if(sessionsLoading||searchPending)return;const next=Math.min(available,shownCounts.get(key)??3)+3;setShownCounts(old=>new Map(old).set(key,next));if(available<next&&cursor)void loadSessions(cursor);};
  const lessProject=(key:string)=>setShownCounts(old=>{const next=new Map(old);next.delete(key);return next;});
  useEffect(()=>{const changed=()=>setCollapsedProjects(readCollapsedProjects());const storage=(event:StorageEvent)=>{if(event.key===projectCollapseKey||event.key===null)changed();};window.addEventListener('project-collapse-changed',changed);window.addEventListener('storage',storage);return()=>{window.removeEventListener('project-collapse-changed',changed);window.removeEventListener('storage',storage);};},[]);
  useEffect(()=>{const changed=()=>setSessionGrouping(readSessionGrouping());const storage=(event:StorageEvent)=>{if(event.key===sessionGroupingKey||event.key===null)changed();};window.addEventListener('session-grouping-changed',changed);window.addEventListener('storage',storage);return()=>{window.removeEventListener('session-grouping-changed',changed);window.removeEventListener('storage',storage);};},[]);
  useEffect(()=>{const changed=()=>{const value=readSessionSort();if(value===sessionSort)return;cancelList();setSessionSort(value);};const storage=(event:StorageEvent)=>{if(event.key===sessionSortKey||event.key===null)changed();};window.addEventListener('session-sort-changed',changed);window.addEventListener('storage',storage);return()=>{window.removeEventListener('session-sort-changed',changed);window.removeEventListener('storage',storage);};},[sessionSort]);
  const catalogRequest=useRef(0),catalogController=useRef<AbortController|null>(null),catalogPending=useRef(false),projectsAuthenticated=useRef(false);
  const projectRetries=useRef<AbortController|null>(null);
  const scan=useRef<{controller:AbortController;deadline:number;phase:'scan'|'read'}|null>(null);
  const [catalogVerified,setCatalogVerified]=useState(false),[verifiedWorkRoot,setVerifiedWorkRoot]=useState<string|null>(null),[projectsReread,setProjectsReread]=useState(false),[projectsRefreshError,setProjectsRefreshError]=useState<UiText>('');
  projectsAuthenticated.current=!!authenticated;
  const cancelCatalog=useCallback(()=>{++catalogRequest.current;catalogController.current?.abort();catalogController.current=null;catalogPending.current=false;setCatalogVerified(false);setVerifiedWorkRoot(null);},[]);
  const loadCatalog=useCallback(async(readMode:ReadMode='foreground',deadline=Date.now()+30_000,reconcile=true,workspaceOnly=false)=>{
    if(!projectsAuthenticated.current)return;
    workspaceOnly ||= workspaceOnlyRoute();
    if(!viewerAvailable()){catalogPending.current=true;return;}
    if(scan.current?.phase==='scan'||readMode==='passive'&&catalogController.current){catalogPending.current=true;return;}
    cancelCatalog();const request=catalogRequest.current,controller=new AbortController();catalogController.current=controller;
    const signal=AbortSignal.any([controller.signal,AbortSignal.timeout(Math.max(0,deadline-Date.now()))]);
    const current=()=>request===catalogRequest.current&&projectsAuthenticated.current&&!controller.signal.aborted;
    try{
      const readWorkspaces=api('/projects',undefined,signal,readMode).then(value=>{
        if(!value.deferred&&(!Array.isArray(value.projects)||!value.projects.every((project:any)=>project&&typeof project.id==='string'&&typeof project.name==='string'&&typeof project.path==='string')))throw Object.assign(new Error('Invalid workspace list'),{i18n:msg('app.catalogInvalid')});
        if(current()&&!value.deferred){
          const root=typeof value.workRoot==='string'?value.workRoot:null;
          setProjects(value.projects);setWorkRoot(root);setDesktopProjectlessRoot(typeof value.desktopProjectlessRoot==='string'?value.desktopProjectlessRoot:null);setProjectsError('');
          if(!signal.aborted&&!value.stale&&root?.trim())setVerifiedWorkRoot(root);
        }
        return value;
      }).catch(error=>{if(current())setProjectsError(error);throw error;});
      const [native,local]=await Promise.allSettled([
        workspaceOnly?undefined:api('/project-catalog',undefined,signal,readMode).then(value=>{if(!value.deferred&&(!Array.isArray(value.projects)||!value.projects.every((project:any)=>project&&typeof project.id==='string'&&typeof project.name==='string'&&Array.isArray(project.roots)&&project.roots.every((root:any)=>root&&typeof root.path==='string'&&(root.workspaceId===null||typeof root.workspaceId==='string')&&typeof root.available==='boolean'))||!Array.isArray(value.workspaces)||!value.workspaces.every((workspace:any)=>workspace&&typeof workspace.workspaceId==='string'&&typeof workspace.status==='string')))throw Object.assign(new Error('Invalid project catalog'),{i18n:msg('app.catalogInvalid')});return value;}),
        readWorkspaces,
      ]);
      if(!current()||workspaceOnly)return;
      if(native.status==='rejected')setCatalog(old=>({...old,state:'unavailable',error:native.reason}));
      else if(!native.value.deferred)setCatalog(native.value);
      const sourcesComplete=native.status==='fulfilled'&&local.status==='fulfilled'&&native.value.state==='ready'&&!native.value.stale&&!native.value.deferred&&!local.value.stale&&!local.value.deferred;
      const rootsMatch=sourcesComplete&&native.value.projects.every((project:any)=>project.roots.every((root:any)=>!root.available||local.value.projects.some((workspace:Project)=>matchesWorkspaceRoot(root,workspace))));
      const complete=sourcesComplete&&rootsMatch;
      if(sourcesComplete&&!rootsMatch&&reconcile)catalogPending.current=true;
      setCatalogVerified(sourcesComplete);setProjectsReread(!complete);
      if(complete){setProjectsRefreshError('');scan.current=null;}
      else setProjectsRefreshError(old=>old||msg('app.catalogUnconfirmed'));
    }finally{
      if(catalogController.current!==controller)return;
      catalogController.current=null;
      if(catalogPending.current){catalogPending.current=false;if(Date.now()<deadline)void loadCatalog('passive',deadline,false);else{scan.current=null;setProjectsReread(true);setProjectsRefreshError(msg('app.catalogUnconfirmed'));}}
      else if(scan.current?.phase==='read')scan.current=null;
    }
  },[cancelCatalog,workspaceOnlyRoute]);
  const retryProject=async(id:string)=>{
    cancelCatalog();const request=catalogRequest.current,authentication=projectRetries.current??=new AbortController();
    try{await api('/project-catalog/'+encodeURIComponent(id)+'/retry',{},AbortSignal.any([authentication.signal,AbortSignal.timeout(30_000)]));}
    catch(e:any){if(request===catalogRequest.current&&projectsAuthenticated.current&&!authentication.signal.aborted)setError(e);}
    finally{if(request===catalogRequest.current&&!authentication.signal.aborted)await loadCatalog();}
  };
  useEffect(()=>{if(!authenticated)return;let timer:ReturnType<typeof setTimeout>|undefined;
    const cancel=()=>{clearTimeout(timer);timer=undefined;cancelCatalog();if(scan.current){const pending=scan.current;scan.current=null;pending.controller.abort();setProjectsRefreshing(false);setProjectsReread(true);setProjectsRefreshError(msg(pending.phase==='scan'?'app.catalogScanUnknown':'app.catalogUnconfirmed'));}};
    const unwatch=observeViewer(initial=>{
      if(initial)void loadCatalog();
      else if(catalogPending.current&&!catalogController.current){
        const pendingScan=scan.current;
        void loadCatalog(pendingScan?.phase==='read'?'foreground':'passive',pendingScan?.deadline);
      }
    });
    const changed=(event:Event)=>{
      if((event as CustomEvent<SharedStateChange>).detail.kind!=='project-catalog-invalidated')return;
      ++catalogRequest.current;setCatalogVerified(false);setVerifiedWorkRoot(null);
      if(!viewerAvailable()||catalogController.current||scan.current?.phase==='scan'){catalogPending.current=true;return;}
      if(!timer)timer=setTimeout(()=>{timer=undefined;void loadCatalog('passive');},100);
    };
    window.addEventListener(sharedStateEvent,changed);
    return()=>{projectRetries.current?.abort();projectRetries.current=null;unwatch();cancel();window.removeEventListener(sharedStateEvent,changed);};
  },[authenticated,loadCatalog,cancelCatalog]);
  useEffect(()=>{
    if(authenticated&&bound?.source==='native'){
      if(!catalogVerified)void loadCatalog();
      if(canonicalId)void latestLoadSessions.current(undefined,false,false,'foreground');
    }
  },[authenticated,bound?.conversationId,canonicalId,loadCatalog]);
  const refreshProjects=async()=>{
    if(scan.current?.phase==='scan')return;
    if(!nativeAvailable||agentPicker.selected?.view==='standard'){
      setProjectsRefreshing(true);
      try{await loadCatalog('foreground',Date.now()+30_000,false,true);}
      finally{setProjectsRefreshing(false);}
      return;
    }
    cancelCatalog();
    if(projectsReread||scan.current?.phase==='read'){await loadCatalog('foreground',scan.current?.deadline??Date.now()+30_000);return;}
    const controller=new AbortController(),deadline=Date.now()+30_000,signal=AbortSignal.any([controller.signal,AbortSignal.timeout(30_000)]),operation={controller,deadline,phase:'scan' as 'scan'|'read'};
    scan.current=operation;setProjectsRefreshing(true);setProjectsRefreshError('');
    try{await api('/projects/refresh',{},signal);if(scan.current!==operation)return;operation.phase='read';setProjectsRefreshing(false);await loadCatalog('foreground',deadline);}
    catch(e:any){if(scan.current!==operation)return;scan.current=null;setProjectsRefreshing(false);setProjectsReread(true);setProjectsRefreshError(msg('app.catalogScanUnknown'));}
  };
  const load=useCallback(async()=>{await Promise.all([loadCatalog(),refreshSessions()]);},[loadCatalog,refreshSessions]);
  useEffect(()=>{
    void bootstrap();
    const change=()=>{
      const path=pageUrl().pathname,previous=activeConversation.current;
      const old=legacyDestination(path),same=old&&sameSource(previous,old);
      if(path!==routeRef.current.split('?')[0]){
        const creation=creatingNative.current;
        if(creation&&canonicalConversationId(path)!==creation.proof&&routeThreadId(path)!==creation.id){
          creatingNative.current=undefined;void releaseLeft(creation.id,false,creation.proof);
        }
        ++routeSequence.current;confirmed.current=undefined;setResolved(undefined);
        needsIdentity.current=resolvingIdentity.current=!!canonicalConversationId(path)||!!old&&supported.current&&!(same&&previous?.conversationId);
        if(previous&&!pendingAlias.current)pendingAlias.current={from:routeRef.current,target:previous};
      }
      updateRoute();
      if(!needsIdentity.current){
        const target=same?previous:old;
        carryAliasNotification(target);
        const identity=currentNoticeIdentity();
        if(notificationFromRoute(pageUrl().href,identity?.threadId,identity?.conversationId)||!sameSource(previous,target))setRouteNotification(pageUrl().href,identity?.threadId,identity?.conversationId);
      }
      setNotice('');
    };
    const lost=()=>{
      invalidateAuthentication();++routeSequence.current;confirmed.current=undefined;pendingAlias.current=undefined;setResolved(undefined);setReleaseStates({});
      projectsAuthenticated.current=false;projectRetries.current?.abort();cancelCatalog();scan.current?.controller.abort();scan.current=null;drafts.clear();setLoginExpired(true);setAuthenticated(false);
    };
    window.addEventListener('popstate',change);window.addEventListener('auth-lost',lost);
    return()=>{window.removeEventListener('popstate',change);window.removeEventListener('auth-lost',lost);};
  },[bootstrap,cancelCatalog,carryAliasNotification,currentNoticeIdentity,releaseLeft,setRouteNotification,updateRoute]);
  useEffect(()=>{
    const serviceWorker=navigator.serviceWorker;
    if(typeof serviceWorker?.addEventListener!=='function'||typeof serviceWorker.removeEventListener!=='function')return;
    const receive=(event:MessageEvent)=>{
      const source=event.source as ServiceWorker|null;let trusted=false;try{const url=new URL(source?.scriptURL??'');trusted=url.origin===location.origin&&url.pathname==='/sw.js';}catch{}
      if(!trusted)return;
      if(event.data?.type==='codex-notification-route'||event.data?.type==='codex-notification-view'){
        const viewing=event.data.type==='codex-notification-route'||authenticated&&document.visibilityState==='visible'&&document.hasFocus();
        if(event.data.type==='codex-notification-route'&&authenticated&&resolvingIdentity.current&&confirmed.current?.path!==pageUrl().pathname)return;
        const identity=authenticated||!supported.current?currentNoticeIdentity():undefined;
        event.ports[0]?.postMessage({type:event.data.type,...identity,viewing});event.ports[0]?.close();return;
      }
      if(event.data?.type!=='codex-notification-target')return;
      const target=notificationTarget(event.data.target),identity=currentNoticeIdentity();
      if(!target||!identity||(target.conversationId?(!authenticated||target.conversationId!==identity.conversationId):supported.current||target.threadId!==identity.threadId))return;
      const url=new URL(pageUrl().href);setNotificationQuery(url,target);
      replacePage(url.pathname+url.search+url.hash);updateRoute();
      setNotification({...target,token:++notificationToken.current});
      event.ports[0]?.postMessage({type:'codex-notification-accepted',target});event.ports[0]?.close();
    };
    serviceWorker.addEventListener('message',receive);
    try{serviceWorker.startMessages?.();}catch{/* The listener can still receive messages once the browser starts delivery. */}
    let disposed=false;
    void withNotificationWorker(worker=>{if(!disposed)worker.postMessage({type:'codex-notification-ready',conversationIdentity:supported.current});});
    return()=>{disposed=true;serviceWorker.removeEventListener('message',receive);};
  },[authenticated,currentNoticeIdentity,updateRoute]);
  const consumeNotification=useCallback((target:NotificationTarget&{token:number})=>{
    if(target.token!==notificationToken.current)return;
    const identity=currentNoticeIdentity();if(!identity)return;
    const next=consumedNotificationRoute(pageUrl().pathname+pageUrl().search+pageUrl().hash,target,identity.threadId,identity.conversationId);if(next===null)return;
    // Keep the target object so URL consumption does not cancel its highlight timer.
    replacePage(next);updateRoute();
  },[currentNoticeIdentity,updateRoute]);
  const activeNotification=notification&&(notification.conversationId?notification.conversationId===proof:notification.threadId===threadId)?notification:undefined;
  const onNativeReleased=useCallback(()=>{
    if(!threadId)return;
    clearSessionWrite(threadId,proof);
    const native=currentNative();
    if(native?.threadId===threadId&&native.conversationId===proof){navigate('/',true);setNotice(msg('app.released'));}
  },[threadId,proof,currentNative]);
  useEffect(()=>{
    if(!authenticated)return;
    let timer:number|undefined,lastRenewed=0;
    const renew=()=>{timer=undefined;lastRenewed=Date.now();void api('/auth/renew',{}).catch(()=>{});};
    // Coalesce activity to one request per minute, including the final interaction; polling and SSE never renew.
    const activity=(event:Event)=>{if(!event.isTrusted||document.visibilityState!=='visible'||timer!==undefined)return;const delay=Math.max(0,60_000-(Date.now()-lastRenewed));if(delay)timer=window.setTimeout(renew,delay);else renew();};
    const events=['pointerdown','pointermove','keydown','input','wheel','touchmove'];
    for(const event of events)window.addEventListener(event,activity,{passive:true,capture:true});
    return()=>{clearTimeout(timer);for(const event of events)window.removeEventListener(event,activity,true);};
  },[authenticated]);
  useEffect(()=>{if(authenticated)return;managementAttempts.current.clear();clearModelCatalog();setProjects([]);setCatalog(emptyCatalog);setProjectsError('');setProjectsRefreshError('');setProjectsReread(false);setProjectsRefreshing(false);setCatalogVerified(false);setWorkRoot(null);setDesktopProjectlessRoot(null);},[authenticated]);
  useEffect(()=>{setCursor(null);if(authenticated)return whenViewerAvailable(()=>void loadSessions(undefined,true,false,'foreground'));if(authenticated===false)drafts.clear();cancelList();},[authenticated,loadSessions]);
  useEffect(()=>{
    if(!authenticated)return;
    const schedule=(recovery:SessionRecovery)=>{
      sessionsRecovery.current=prioritizeSessionRecovery(sessionsRecovery.current,recovery);
      if(!viewerAvailable()){sessionsRefreshPending.current=true;return;}
      if(sessionsWakeTimer.current!==undefined)return;
      sessionsWakeTimer.current=setTimeout(()=>{sessionsWakeTimer.current=undefined;void latestLoadSessions.current(undefined,true,false,sessionsRecovery.current);},100);
    };
    const unwatch=observeViewer(()=>{
      if(sessionsRefreshPending.current&&!sessionsController.current)schedule(sessionsRecovery.current);
    });
    const change=(event:Event)=>{
      const {kind,value}=(event as CustomEvent<SharedStateChange>).detail;
      if(kind==='shared-state-reset'){
        sessionsController.current?.abort();
        schedule('stream-ready');
      }
      else if(kind==='sessions'&&Number.isSafeInteger(value?.revision))schedule('shared-update');
    };
    window.addEventListener(sharedStateEvent,change);
    return()=>{unwatch();clearTimeout(sessionsWakeTimer.current);sessionsWakeTimer.current=undefined;window.removeEventListener(sharedStateEvent,change);};
  },[authenticated]);
  useEffect(()=>{
    if(!authenticated||threadId||onActivity)return;
    let source:EventSource|undefined,detach:(()=>void)|undefined;
    const close=()=>{detach?.();detach=undefined;source?.close();source=undefined;};
    const connect=()=>{close();source=new EventSource('/api/state/events');detach=forwardSharedState(source,connect);};
    return observeViewer(connect,close);
  },[authenticated,threadId,onActivity]);
  const projectsReady=catalogVerified&&!projectsError;
  const harnessProjectsReady=!!verifiedWorkRoot&&!projectsError;
  useEffect(()=>{
    if(!authenticated)setLastHarnessProject('');
    else if(onWorkbench&&harnessProjectsReady&&(selectedHarnessProject===allHarnessProjects||projects.some(project=>project.id===selectedHarnessProject)))setLastHarnessProject(selectedHarnessProject);
  },[authenticated,onWorkbench,harnessProjectsReady,projects,selectedHarnessProject]);
  const groups=useMemo(()=>{
    const sessionTime=(row:Json)=>Number((sessionSort==='created_at'?row.createdAt:row.recencyAt??row.createdAt)??Number.MIN_SAFE_INTEGER);
    const ordered=[...sessions].sort((a,b)=>Number(sessionFavorite(b))-Number(sessionFavorite(a))||sessionTime(b)-sessionTime(a)||(sessionKey(a)<sessionKey(b)?-1:Number(sessionKey(a)>sessionKey(b))));
    return sessionGrouping==='flat'?[{key:'flat',name:'',path:'',items:ordered}]:sessionGroups(ordered,projects,workRoot,desktopProjectlessRoot,catalog);
  },[sessions,sessionSort,sessionGrouping,projects,workRoot,desktopProjectlessRoot,catalog]);
  if(authenticated===null)return <main className="login"><Brand/><p>{t('app.connecting')}</p><ErrorBox error={error}/>{error?<button onClick={()=>void bootstrap()}>{t('app.reconnect')}</button>:null}</main>;
  if(!authenticated)return <Login expired={loginExpired} onLogin={()=>void bootstrap()}/>;
  const sourceMessages=directorySources.flatMap(source=>{
    const status=sourceStatuses[source];
    if(!status||status==='ready')return [];
    const name=t(source==='native'?'app.directoryNative':'app.directoryEditor');
    return [{source,message:t(status==='pending'?'app.directoryPending':status==='stale'?'app.directoryStale':'app.directoryUnavailable',name)}];
  });
  const renderedIdentity=sessionsIdentity.current;
  const renderRow=(row:Json)=>{
    const source=sessionSource(row),native=source==='native';
    const href=preferredConversationUrl(row,row.conversationUrl??(native?'/sessions/':'/agent-conversations/')+encodeURIComponent(row.id));
    const rowProof=canonicalConversationId(href),key=nativeDraftKey(row.id,rowProof),release=releaseStates[key],management=rowProof?row.management:undefined;
    const selected=sameSource(destination,{source,sourceId:row.id})&&(!destination?.conversationId||!rowProof||destination.conversationId===rowProof),title=titleOf(row,t('app.unnamed'));
    const agentId=row.agentId||(native?'codex':undefined);
    const label=row.agentLabel||(agentId==='codex'?'Codex':agentId==='antigravity'?'Antigravity':agentId);
    const agentHint=label?t('app.lastAgentUsed',label):undefined;
    const hidden=!!(management?.hidden??row.metadata?.hidden),favorite=sessionFavorite(row);
    const rowTitle=(favorite?'★ ':'')+title+(hidden?t('app.hiddenSuffix'):'');
    const content=<><span className="session-link-title">{rowTitle}</span>{agentHint&&<SessionAgentIcon id={agentId} label={label} hint={agentHint}/>}</>;
    return <div className="recent-row" key={rowProof??sessionKey(row)}>
      {archived?<span className="session-link disabled" title={title}>{content}</span>:<a href={href} title={title} aria-label={rowTitle} aria-description={agentHint} className={'session-link'+(selected?' selected':'')} aria-current={selected?'page':undefined} onClick={event=>{if(event.defaultPrevented||event.button||event.metaKey||event.ctrlKey||event.shiftKey||event.altKey)return;event.preventDefault();if(onActivity)openWorkbenchTask(href);else navigate(href);}}>{content}</a>}
      {native||management?<ConversationMenu id={row.id} title={title} native={native} webName={!native&&agentId==='antigravity'} conversationId={rowProof} management={management}
        archived={archived} favorite={favorite} hidden={hidden} legacyPreferenceRecovery={row.legacyPreferenceRecovery} attempts={managementAttempts.current} onChanged={update=>{
          const matches=(item:Json)=>rowProof?item.conversationId===rowProof:sessionKey(item)===sessionKey(row)&&!item.conversationId;
          const {management:next,field,value,focused,error,recovered}=update;
          const listed=sessionPages.current.flatMap(page=>page.result.data).find(matches);
          const newer=next&&listed?.management?.version>next.version;
          const sameView=renderedIdentity===sessionsIdentity.current;
          if(!newer){
            const removes=next?next.archived!==archived||!archived&&!includeHidden&&next.hidden
              :field==='archived'||field==='hidden'&&value&&!includeHidden;
            if(sameView&&removes&&focused)(searchInput.current?.getClientRects().length?searchInput.current:searchButton.current)?.focus({preventScroll:true});
            if(sameView&&removes&&error)setError(error);
            if(sameView&&(next||field))updateSessionRows(item=>{
              if(!matches(item))return [item];
              if(removes)return [];
              if(next)return [{...item,management:next,...(recovered?{legacyPreferenceRecovery:undefined}:{})}];
              return [{...item,metadata:{...item.metadata,[field!]:value}}];
            });
            if(native&&field==='archived'){
              drafts.delete(key);
              if(value){
                clearSessionWrite(row.id,rowProof);
                const active=activeConversation.current;
                if(currentNativeId()===row.id&&(!active?.conversationId||!rowProof||active.conversationId===rowProof)){
                  drafts.delete(nativeDraftKey(row.id,active?.conversationId));clearSessionWrite(row.id,active?.conversationId);navigate('/',true);
                }
              }
            }
            if(sameView&&field==='archived'&&!value){cancelList();setArchived(false);return;}
          }
          if(next||field)reloadManagedDirectory();else void load();
        }}/>:null}
      {native&&release?.error?<button className="release-warning" title={text(release.error)} onClick={()=>void releaseLeft(row.id,true,rowProof)}>{t('app.releaseRetry')}</button>:native&&release?.status==='pending'?<span className="small muted">{t('app.releaseWaiting')}</span>:null}
    </div>;
  };
  const harnessScope=onWorkbench?selectedHarnessProject:lastHarnessProject;
  const activeHarnessProject=!onActivity&&harnessProjectsReady&&projects.some(project=>project.id===harnessScope)?harnessScope:'';
  const attentionProject=activeHarnessProject||(!onWorkbench&&!lastHarnessProject?projects[0]?.id:undefined);
  const attentionEnabled=!onActivity&&harnessProjectsReady&&(!onWorkbench||selectedHarnessProject===allHarnessProjects||!!attentionProject);
  const page=<div className="workspace">
      {onWorkbench?<PaneToolbar showUsage={nativeUsageAvailable}/>:
        identityPending||restricted||!threadId&&!standardConversationId&&routePath==='/settings'?<PaneToolbar showUsage={!identityPending&&!restricted&&nativeUsageAvailable}/>:null}
      {identityPending?<div className="workspace-content" tabIndex={-1}><div className="home">
        {resolution?.error?<div className="notice error"><div role="alert">{text(resolution.error)}</div><button type="button" onClick={()=>{setResolved(undefined);retryIdentity(value=>value+1);}}>{t('common.retry')}</button></div>:<p role="status" className="muted">{t('app.reading')}</p>}
      </div></div>:null}
      <ConversationScope.Provider value={scope}>
        {!identityPending&&!restricted&&!threadId&&!standardConversationId&&!onWorkbench&&routePath!=='/settings'?
          <Home agentPicker={agentPicker} catalog={catalog} projectsReady={projectsReady} verifiedWorkRoot={verifiedWorkRoot} onRetryProject={retryProject} key={route} projects={projects} onRefreshProjects={refreshProjects} projectsRefreshing={projectsRefreshing} projectsReread={projectsReread} projectsRefreshError={projectsRefreshError} onChanged={async()=>{if(agentPicker.selected?.view==='standard')await Promise.all([refreshSessions(),loadCatalog('foreground',Date.now()+30_000,false,true)]);else await load();}} onLeaveThread={releaseLeft} onNativeCreated={(id,proof)=>{creatingNative.current={id,proof};}} onNotice={setNotice}/>
          :<div className="workspace-content" tabIndex={-1} hidden={identityPending} inert={identityPending}>
          {threadId?<NativeConversationPage hideWorkflow={activitySupported} catalog={catalog} projects={projects} workRoot={workRoot} desktopProjectlessRoot={desktopProjectlessRoot} key={displayedKey} id={threadId} agents={agentItems} reloadAgents={reloadAgents} managed={bound?.managed===true} notification={activeNotification} onNotificationHandled={consumeNotification} onChanged={refreshSessions} onReleased={onNativeReleased}/>
          :standardConversationId?<AgentConversationPage key={displayedKey} id={standardConversationId} agents={agentItems} reloadAgents={reloadAgents} managed={bound?.managed===true} projects={projects} verifiedWorkRoot={verifiedWorkRoot} onChanged={refreshSessions} notification={activeNotification} onNotificationHandled={consumeNotification}/>
          :restricted?<RestrictedTranscript key={restricted.conversationId} identity={restricted} agents={agentItems} onRetry={()=>{setResolved(undefined);retryIdentity(value=>value+1);}}/>
          :identityPending?null
          :onWorkbench?<HarnessWorkbench projects={projects} projectId={selectedHarnessProject} taskId={harnessQuery.get('task')??''} projectsReady={harnessProjectsReady} agents={agentItems}/>
          :routePath==='/settings'?<Settings route={route} projects={projects} agents={agentPicker.items} agentsChecking={agentRegistryChecking} nativeSettings={nativeSettingsAvailable} nativeUsage={nativeUsageAvailable} onChanged={()=>setAuthenticated(false)}/>:null}
        </div>}
      </ConversationScope.Provider>
    </div>;
  return <WorkspaceFileDrafts key={authenticationVersion()}><HarnessProjectProvider projectId={activeHarnessProject}><ConversationAttentionProvider projectId={attentionProject} enabled={attentionEnabled}><PaneLayout key={onActivity?'board':'page'} area={onActivity?'board':undefined} inert={onActivity&&!!overlay} className="shell" viewKey={onActivity?'':displayedKey??''} nativeUsage={!onActivity&&nativeUsageAvailable}>
    <SessionSidebar archived={archived} onScope={value=>{cancelList();setArchived(value);}}
      grouping={sessionGrouping} onGrouping={value=>{setSessionGrouping(value);if(!writeSessionGrouping(value))setError(msg('app.groupingUnsaved'));}}
      includeHidden={includeHidden} onIncludeHidden={value=>{cancelList();setIncludeHidden(value);}}
      search={search} searchInput={searchInput} searchButton={searchButton}
      onSearch={value=>{if(value.trim()!==search.trim())cancelList();setSearch(value);}}
      onClearSearch={()=>{if(search.trim())cancelList();setSearch('');setSearchTerm('');}}
      loading={sessionsLoading} searchPending={searchPending} onRefresh={()=>void loadSessions(undefined,false,true,'manual')}
      newTaskHref={activitySupported?onActivity?newTaskHref:'/new':undefined}
      attentionHref={activitySupported?'/workbench':harnessRoute(harnessScope===allHarnessProjects?allHarnessProjects:activeHarnessProject)}
      attentionActive={onActivity||!activitySupported&&onWorkbench}
      onLogout={()=>requestLeave(async()=>{try{await api('/auth/logout',{});setAuthenticated(false);}catch(e:any){setError(e);}})}>
      <nav className="recent" aria-label={t(archived?'app.archived':'app.recent')} aria-busy={sessionsLoading||sessionsPending||searchPending}>
        {catalog.sessionSync?.failed?<p className="small muted" role="status">{t('app.syncIncomplete')}</p>:catalog.sessionSync?.pending?<p className="small muted" role="status">{t('app.syncPending')}</p>:null}
        {archived?<p className="small muted">{t('app.restoreHint')}</p>:null}
        {sourceMessages.map(({source,message})=><p key={source} className="muted small directory-source-status" role="status">{message}</p>)}
        {sessions.length?groups.map(group=><SessionGroup key={group.key} name={group.key===''?t('app.noProject'):group.name} path={group.path} collapsed={collapsedProjects.has(group.key)} onToggle={()=>toggleProject(group.key)} onMore={()=>moreProject(group.key,group.items.length)} onLess={()=>lessProject(group.key)} canLess={group.items.length>3&&(shownCounts.get(group.key)??3)>3} canMore={group.items.length>(shownCounts.get(group.key)??3)||!!cursor} loading={sessionsLoading||searchPending}>{group.items.slice(0,group.name?(shownCounts.get(group.key)??3):group.items.length).map(renderRow)}</SessionGroup>):
          (sessionsPending||searchPending||sessionsLoading||sessionsError||cursor||!sourceMessages.length?<p className="muted">{sessionsPending?t('app.listPending'):searchPending||sessionsLoading?(search.trim()?t('app.searching'):t('app.reading')):sessionsError?t('app.listFailed'):cursor?t('app.emptyPage'):searchTerm?t('app.noMatch'):t('app.noSessions')}</p>:null)}
        {forksPending?<p className="small muted">{t('app.forksPending')}</p>:null}{forkReadsFailed?<p className="small muted">{t('app.forksFailed')}</p>:null}{cursor?<button disabled={sessionsLoading||searchPending} onClick={()=>void loadSessions(cursor)}>{t('app.loadMore')}</button>:null}
      </nav>
    </SessionSidebar>
    <PaneSeparator side="left"/>
    {onActivity?<div className="workspace">
      <ActivityWorkbench projects={projects} agents={agentItems} workRoot={verifiedWorkRoot} onNewHref={setNewTaskHref}
        activePath={overlay} viewKey={displayedKey} nativeUsage={nativeUsageAvailable} dialog={overlay?page:null}/>
    </div>:page}
    <div className="app-notifications" aria-label={t('app.notices')}><ErrorBox error={projectsError}/>{error?<AppNotice message={error} label={t('app.closeError')} error onClose={()=>setError('')}/>:null}{sessionsError?<AppNotice message={sessionsError} label={t('app.closeSync')} error={!sessionsPending} onClose={()=>setSessionsError('')}/>:null}{notice?<AppNotice message={notice} label={t('app.closeSuccess')} onClose={()=>setNotice('')}/>:null}<DetachedFileDrafts/></div>
  </PaneLayout></ConversationAttentionProvider></HarnessProjectProvider></WorkspaceFileDrafts>;
}

function Login({onLogin,expired}:{onLogin:()=>void;expired:boolean}) {
  const {t}=useLocale();
  const [password,setPassword]=useState(''),[busy,setBusy]=useState(false),[error,setError]=useState<UiText>('');
  const submit=async(e:FormEvent)=>{e.preventDefault();setBusy(true);setError('');try{await api('/auth/login',{password});setPassword('');onLogin();}catch(e:any){setError(e);}finally{setBusy(false);}};
  return <main className="login"><Brand/><h1>{t('app.login.heading')}</h1><p className="muted">{t('app.login.description')}</p>{expired?<p role="status" className="notice">{t('app.login.expired')}</p>:null}<form onSubmit={submit}><label>{t('app.login.password')}<input type="password" autoComplete="current-password" required minLength={12} maxLength={256} value={password} onChange={e=>setPassword(e.target.value)}/></label><ErrorBox error={error}/><button className="primary" disabled={busy}>{busy?t('app.login.busy'):t('app.login.submit')}</button></form><p className="muted small">{t('app.login.network')}</p><LanguageSelect/></main>;
}

function ProjectDirectoryHint({description,reserveHeight}:{description?:string;reserveHeight:boolean}) {
  const hint=useRef<HTMLParagraphElement>(null);
  useLayoutEffect(()=>{
    const element=hint.current;
    if(!element||!description)return;
    const measure=()=>element.style.setProperty('--directory-hint-height',element.getBoundingClientRect().height+'px');
    measure();
    const observer=new ResizeObserver(measure);
    observer.observe(element);
    return ()=>observer.disconnect();
  },[description]);
  return <p ref={hint} className="muted small" style={!description&&reserveHeight?{minBlockSize:'var(--directory-hint-height, 0px)'}:undefined}>{description}</p>;
}

function Home({agentPicker,catalog,projectsReady,verifiedWorkRoot,onRetryProject,projects,onRefreshProjects,projectsRefreshing,projectsReread,projectsRefreshError,onChanged,onLeaveThread,onNativeCreated,onNotice}:{agentPicker:AgentPickerContext;catalog:ProjectCatalog;projectsReady:boolean;verifiedWorkRoot:string|null;onRetryProject:(id:string)=>void;projects:Project[];onRefreshProjects:()=>Promise<void>;projectsRefreshing:boolean;projectsReread:boolean;projectsRefreshError:UiText;onChanged:()=>Promise<void>;onLeaveThread:(id:string,force?:boolean,conversationId?:string)=>Promise<void>;onNativeCreated:(id:string,proof:string)=>void;onNotice:(notice:UiText)=>void}) {
  const panes=usePanes(),{t,text}=useLocale();
  const saved=useRef(drafts.get('new:'+pageUrl().search));
  const [draftAgent,setDraftAgent]=useState(saved.current?.creation?.agentId);
  const agentId=draftAgent??agentPicker.id,agent=agentPicker.items?.find(agent=>agent.id===agentId);
  const standard=agent?.view==='standard',native=agent?.view==='native'&&agent.available||!agentPicker.checking&&!agentPicker.items&&!agentId;
  const needsNativeReread=native&&projectsReread;
  const [agentModelOverrides,setAgentModelOverrides]=useState(new Map<string,AgentModelChoice>());
  const [agyMode,setAgyMode]=useState('auto');
  const agentChoice=agentModelOverrides.get(agentId)??readAgentModel(agentId);
  const settingsEdited=useRef(!!Object.keys(saved.current?.settings??{}).length);
  const [mode,setMode]=useState(saved.current?.creation?.mode??'existing'),[projectId,setProjectId]=useState(()=>saved.current?.creation?.projectId??new URLSearchParams(pageUrl().search).get('project')??''),[name,setName]=useState(saved.current?.creation?.name??''),[folder,setFolder]=useState(saved.current?.creation?.folder??''),[repo,setRepo]=useState(saved.current?.creation?.repo??''),[prompt,setPrompt]=useState(()=>drafts.get('new:'+pageUrl().search)?.text??'');
  const [nativeSelection,setNativeSelection]=useState(saved.current?.creation?.nativeSelection??''),[selectedWorkspace,setSelectedWorkspace]=useState(saved.current?.creation?.selectedWorkspace??'');
  const matchedProject=catalog.workspaces.find(row=>row.workspaceId===projectId&&row.status==='synced')?.nativeProjectId;
  const selectedMatch=catalog.workspaces.find(row=>'workspace:'+row.workspaceId===nativeSelection&&row.status==='synced')?.nativeProjectId;
  const selection=selectedMatch?'native:'+selectedMatch:nativeSelection||(matchedProject?'native:'+matchedProject:projectId?'workspace:'+projectId:'');
  const selectedNative=catalog.projects.find(p=>'native:'+p.id===selection),workspaceId=nativeSelection?selectedWorkspace:projectId;
  const selectedProject=projects.find(project=>project.id===workspaceId);
  const requestedScope=pageUrl().searchParams.get('workspace');
  const namedScope=useMemo(()=>verifiedWorkRoot&&requestedScope?readScopes(verifiedWorkRoot).find(item=>item.id===requestedScope):undefined,[verifiedWorkRoot,requestedScope]);
  const available=useMemo(()=>projects.filter(item=>!requestedScope||namedScope?.roots.includes(item.id)),[projects,requestedScope,namedScope]);
  const [references,setReferences]=useState<string[]>(()=>Array.isArray(saved.current?.creation?.references)?saved.current.creation.references:[]);
  const referenceChoices=available.filter(item=>item.id!==workspaceId);
  const selectedReferences=mode==='existing'&&selectedProject?referenceChoices.filter(item=>references.includes(item.id)):[];
  // This is user-visible context only. Never extend the runner's filesystem grants.
  const taskPrompt=selectedReferences.length?[prompt,t('activity.referencePrompt'),...selectedReferences.map(p=>JSON.stringify(p.path))].join('\n'):prompt;
  const validPrimary=!requestedScope||available.some(p=>p.id===workspaceId);
  const matchingNativeRoot=selectedNative?.roots.some(root=>matchesWorkspaceRoot(root,selectedProject));
  const workspaceSelection=!!selectedProject&&selection==='workspace:'+selectedProject.id;
  const [reviewAgentOptions,setReviewAgentOptions]=useState(false);
  const modelsUnavailable=!!agent?.operations&&['unsupported','unavailable'].includes(agent.operations.models?.state);
  const needsAgentOptions=agent?.configured&&!reviewAgentOptions&&!modelsUnavailable;
  const modelProject=mode==='existing'?workspaceId:undefined;
  const modelScope=JSON.stringify([modelProject,modelProject?selectedProject?.path:undefined,verifiedWorkRoot]);
  const selectionReady=!native?!!verifiedWorkRoot&&(!workspaceId||!!selectedProject):!selection?!!verifiedWorkRoot:projectsReady&&(selectedNative?matchingNativeRoot:workspaceSelection&&catalog.workspaces.some(p=>p.workspaceId===workspaceId&&['syncing','synced'].includes(p.status)));
  const modelContextReady=!agentPicker.checking&&!!verifiedWorkRoot&&(mode!=='existing'||selectionReady&&validPrimary);
  const agentCatalogs=useAgentCatalogs(modelScope),codexModels=useDemandModelCatalog(modelScope,modelContextReady);
  const agentModels=agentCatalogs(modelContextReady&&standard&&agent.available&&!modelsUnavailable?agentCatalogPath(agent.id,modelProject):undefined,api,modelDiscovery(agent?.id,agent));
  const nativeModels=agentModelSelection(agentModels.catalog,agentChoice);
  const fileProject=!native?(verifiedWorkRoot?selectedProject:undefined):projectsReady&&catalog.state==='ready'&&(workspaceSelection||matchingNativeRoot)?selectedProject:undefined;
  const hasProjectSelection=!!(native?selection:workspaceId);
  const usesProjectFiles=mode==='existing'&&hasProjectSelection;
  const fileContext=usesProjectFiles
    ? fileProject&&{id:'files-project:'+fileProject.id+':'+projectRootKey(fileProject.path),root:fileProject.path,base:'/projects/'+encodeURIComponent(fileProject.id)+'/files'}
    : verifiedWorkRoot&&{id:'files-root:'+verifiedWorkRoot,root:verifiedWorkRoot,base:'/files'};
  const canReadFiles=!!fileContext;
  const selectedRootDisagrees=usesProjectFiles&&!matchingNativeRoot&&selectedNative?.roots.some(root=>root.available&&root.workspaceId===workspaceId);
  const scopeSettled=!native?!!verifiedWorkRoot:projectsReady&&!selectedRootDisagrees;
  const [hadFilePanel,setHadFilePanel]=useState(false);
  // Only the slot survives revalidation. File operations require the current fileContext.
  const panelAvailable=canReadFiles||(hadFilePanel&&!scopeSettled);
  useLayoutEffect(()=>{
    if(canReadFiles||scopeSettled)setHadFilePanel(canReadFiles);
  },[canReadFiles,scopeSettled]);
  useEffect(()=>{
    panes.setRightAvailable(panelAvailable);
    return ()=>panes.setRightAvailable(false);
  },[panelAvailable,panes.setRightAvailable]);
  const draftKey=useRef('new:'+pageUrl().search),[settings,setSettings]=useState<TurnSettings>(()=>settingsEdited.current?saved.current!.settings:loadLocalTaskPermission()),[attachments,setAttachments]=useState<Attachment[]>(()=>drafts.get(draftKey.current)?.attachments??[]);
  const creation={mode,...(references.length?{references}:{}),projectId,nativeSelection,selectedWorkspace,name,folder,repo,agentId:draftAgent??(prompt||attachments.length?agentId||undefined:undefined)};
  const retainCreation=standard||!agent&&saved.current?.retainCreation===true;
  useEffect(()=>{if(creation.agentId&&draftAgent===undefined)setDraftAgent(creation.agentId);},[creation.agentId,draftAgent]);
  useEffect(()=>{drafts.set(draftKey.current,{...drafts.get(draftKey.current),text:prompt,settings:settingsEdited.current?settings:{},attachments,creation,retainCreation});},[prompt,settings,attachments,mode,references,projectId,nativeSelection,selectedWorkspace,name,folder,repo,creation.agentId,retainCreation]);
  const [busy,setBusy]=useState(false),[error,setError]=useState<UiText>(''),[partial,setPartial]=useState<Json|null>(null);
  const [nativeSelectionBlocked,setNativeSelectionBlocked]=useState(false);
  const defaultsRead=useRef<{projectId?:string;version:Promise<string|null>}>(null);
  const readDefaultsVersion=useCallback((read:Promise<Json>)=>{
    defaultsRead.current={projectId:modelProject,version:read.then(
      value=>!value.deferred&&typeof value.userVersion==='string'&&value.userVersion?value.userVersion:null,()=>null)};
  },[modelProject]);
  const intent=useRef<Submission['current']>(drafts.get(draftKey.current)?.intent??null),mounted=useRef(true),submitting=useRef(false),createdPartial=useRef<{id:string;path:string;proof?:string}|undefined>(undefined);
  const [uncertain,setUncertain]=useState(drafts.get(draftKey.current)?.uncertain??false);
  const pendingAttachments=!busy&&!!intent.current&&(intent.current.hasAttachments??(uncertain&&attachments.length>0));
  const attachmentEvidence=agentModels.catalog?.operations?.attachments??agent?.operations?.attachments;
  const attachmentTypes=standard&&agent.available?acpAttachmentTypes(attachmentEvidence,legacyAcp(agent.id,agent)):undefined;
  // Native task creation accepts uploads independently of the conversation driver.
  const canAddAttachments=native||!!attachmentTypes;
  const attachmentsAllowed=!attachments.length||native||!!attachmentTypes&&!acpAttachmentErrors(attachments,attachmentTypes).size;
  const projectOnly=mode!=='existing'&&!!agentPicker.items&&!agentPicker.items.some(item=>item.available);
  const canStartTask=(!!agent?.available||native&&agent?.available!==false)&&(standard?modelsUnavailable||!needsAgentOptions&&nativeModels.ready:!nativeSelectionBlocked)&&
    (mode!=='existing'||selectionReady&&validPrimary)&&taskPrompt.length<=12000&&attachmentsAllowed&&attachments.every(a=>a.status==='ready')&&(!!prompt.trim()||attachments.length>0);
  const canSubmit=!busy&&!uncertain&&!partial?.project&&(projectOnly?!!verifiedWorkRoot&&!!name.trim()&&!!folder.trim()&&(mode!=='clone'||!!repo.trim()):canStartTask);
  const taskSettings=standard?{agentId:agent.id,...(agent.permissionModes?.includes(agyMode)&&{permissionMode:agyMode}),...(!modelsUnavailable&&{model:nativeModels.model,effort:nativeModels.effort})}:{...(followsLastTask(settings)?{...settings,useLastTaskSettings:true}:settings),...(agent?{agentId:agent.id}:{})};
  const draftIntent={mode,projectId,nativeProjectId:selectedNative?.id,nativeSelection,selectedWorkspace,name,folder,repo,prompt:taskPrompt,...taskSettings,attachmentIds:attachments.map(a=>a.uploadId)};
  useEffect(()=>{const cached=drafts.get(draftKey.current);if(cached)drafts.set(draftKey.current,{...cached,uncertain,intent:intent.current});},[uncertain]);
  useEffect(()=>()=>{mounted.current=false;const partial=createdPartial.current;if(partial&&pageUrl().pathname!==partial.path&&routeThreadId(pageUrl().pathname)!==partial.id)void onLeaveThread(partial.id,false,partial.proof).then(onChanged);},[]);
  const checkOriginal=async()=>{
    const original=intent.current,request=original?.nativeCreation;
    if(!request||submitting.current)return;
    const login=authenticationVersion();
    submitting.current=true;setBusy(true);setError('');
    try{
      const response=await api(request.path,{...request.body,recoverCreation:true});
      if(login!==authenticationVersion())return;
      const result=request.path==='/sessions'?response:response.session;
      if(!result?.recoveredCreation||typeof result.threadId!=='string')throw msg('app.home.uncertain');
      const cached=drafts.get(draftKey.current);
      if(cached?.intent?.id===original.id){
        const sent=new Set<string>(request.body.attachmentIds??[]);
        const originalText=request.body.prompt??request.body.initialPrompt??'';
        const remaining=cached.attachments.filter(file=>!file.uploadId||!sent.has(file.uploadId));
        const unchanged=(!original.signature||JSON.stringify(draftIntent)===original.signature)&&cached.text===prompt&&taskPrompt===originalText;
        drafts.set(draftKey.current,{...cached,text:unchanged?'':cached.text,attachments:remaining,intent:null,uncertain:false});
      }
      intent.current=null;
      void onChanged();
      if(mounted.current)navigate(preferredConversationUrl(result,'/sessions/'+result.threadId));
    }catch(e:any){
      if(login!==authenticationVersion()||!mounted.current)return;
      const code=e.data?.code;
      setError(code==='RUNTIME_LEGACY_CREATION_FOUND'?msg('app.home.legacyAttemptFound'):
        code==='RUNTIME_RESULT_UNKNOWN'?msg('app.home.receiptUnknown'):e);
      if(e.data?.partial||e.data?.project)setPartial((old:Json|null)=>({...old,...e.data}));
    }finally{submitting.current=false;if(mounted.current)setBusy(false);}
  };
  const submit=async()=>{
    if(submitting.current||!canSubmit)return;let submittedId:string|undefined;
    const expectedVersion=defaultsRead.current?.projectId===modelProject?defaultsRead.current?.version:undefined,login=authenticationVersion();
    submitting.current=true;setBusy(true);setError('');setPartial(null);
    try {
      if(projectOnly){
        const target={projectOnly:true,name,folderName:folder,...(mode==='clone'?{repoUrl:repo}:{})};
        const clientRequestId=submissionId(intent,target),cached=drafts.get(draftKey.current);
        if(cached)drafts.set(draftKey.current,{...cached,intent:intent.current});
        const {project}=await api(mode==='clone'?'/projects/clone':'/projects',{...target,clientRequestId});
        if(login!==authenticationVersion())return;
        if(typeof project?.id!=='string'||typeof project?.path!=='string')throw msg('app.catalogInvalid');
        intent.current=null;
        const current=drafts.get(draftKey.current);
        const next={...creation,mode:'existing',projectId:project.id,nativeSelection:'workspace:'+project.id,selectedWorkspace:project.id,name:'',folder:'',repo:''};
        if(current?.intent?.id===clientRequestId)drafts.set(draftKey.current,{...current,creation:next,intent:null});
        await onChanged();
        if(mounted.current){setMode(next.mode);setProjectId(next.projectId);setNativeSelection(next.nativeSelection);setSelectedWorkspace(next.selectedWorkspace);setName('');setFolder('');setRepo('');onNotice(msg('app.home.localCreated',project.name));}
        return;
      }
      const previousRequestId=intent.current?.nativeCreation?intent.current.id:undefined;
      const clientRequestId=submissionId(intent,draftIntent);
      const creationRecovery=standard?{}:{recoverCreation:clientRequestId===previousRequestId};
      intent.current!.hasAttachments=attachments.length>0;
      submittedId=clientRequestId;
      const path=mode==='existing'?'/sessions':mode==='clone'?'/projects/clone':'/projects';
      const target=mode==='existing'
        ?{...(workspaceId?{projectId:workspaceId}:{}),...(!standard?(selectedNative?{nativeProjectId:selectedNative.id}:!selection?{nativeProjectId:null}:{}):{}),...(taskPrompt.trim()?{prompt:taskPrompt}:{})}
        :{name,folderName:folder,...(prompt.trim()?{initialPrompt:prompt}:{}),...(mode==='clone'?{repoUrl:repo}:{})};
      const body={...target,clientRequestId,...taskSettings,...creationRecovery,attachmentIds:attachments.map(a=>a.uploadId)};
      if(!standard)intent.current!.nativeCreation={path,body};
      const pending={...drafts.get(draftKey.current),text:prompt,settings:settingsEdited.current?settings:{},attachments,
        creation,intent:intent.current,uncertain:true};
      if(standard)drafts.set(draftKey.current,pending);
      else drafts.freezeNativeCreation(draftKey.current,pending);
      const response=await api(path,body);
      const result=mode==='existing'?response:response.session,createdProjectId=mode==='existing'?modelProject:response.project.id;
      if(login!==authenticationVersion())return;
      intent.current=null;const latest=drafts.get(draftKey.current);if(latest?.intent?.id===clientRequestId&&latest.text===prompt&&JSON.stringify(latest.settings)===JSON.stringify(settingsEdited.current?settings:{})&&JSON.stringify(latest.creation)===JSON.stringify(creation)&&JSON.stringify(latest.attachments.map(a=>a.uploadId))===JSON.stringify(attachments.map(a=>a.uploadId)))drafts.delete(draftKey.current);
      if(standard){
        const href=preferredConversationUrl(result,result.conversationUrl);
        if(attachmentTypes&&attachments.length&&result.attachmentDelivery&&result.attachmentDelivery!=='received'){
          const key=conversationKey({source:'editor',sourceId:result.threadId,conversationId:canonicalConversationId(href)});
          const uncertain=result.attachmentDelivery==='pending',signature=JSON.stringify({text:prompt,attachmentIds:body.attachmentIds,model:nativeModels.model,effort:nativeModels.effort,...(agent.permissionModes&&{permissionMode:agyMode})});
          drafts.set(key,{text:prompt,settings:{},attachments,uncertain,intent:uncertain?{id:clientRequestId,signature,hasAttachments:true}:null});
        }
        void onChanged();if(mounted.current)navigate(href);
        return;
      }
      const href=preferredConversationUrl(result,'/sessions/'+result.threadId),proof=canonicalConversationId(href);
      if(result.recoveredCreation){
        void onChanged();
        if(mounted.current)navigate(href);
        return;
      }
      markSessionWrite(result.threadId,proof);
      if(result.status!=='idle')drafts.set(nativeDraftKey(result.threadId,proof),{initialSnapshot:result.initialSnapshot,text:'',settings:{},attachments:[],outgoing:[{id:clientRequestId,text:prompt,settings,attachments,status:'accepted',position:{}}]});
      rememberTaskPermission(settings.permissionMode);
      const receipt=isLastTaskSettings(result.lastTaskSettings)?result.lastTaskSettings:null;
      const used=receipt?.lastUsed;
      void onChanged();
      if(mounted.current){if(proof)onNativeCreated(result.threadId,proof);navigate(href);}
      else if(pageUrl().pathname!==href&&routeThreadId(pageUrl().pathname)!==result.threadId)void onLeaveThread(result.threadId,false,proof).then(onChanged);
      const noticeForTask=(notice:UiText)=>{
        if(login===authenticationVersion()&&pageUrl().pathname===href)onNotice(notice);
      };
      if(!receipt||!used)noticeForTask(msg('app.lastTaskSaveUnconfirmed'));
      else if(!used.effort)noticeForTask(msg('app.defaultsUnconfirmed'));
      else void (async()=>{
        // Use the configuration read started for this form, even after navigation.
        const version=await expectedVersion;
        if(login!==authenticationVersion())return;
        if(!version){noticeForTask(msg('app.defaultsNoVersion'));return;}
        try{
          const saved=await api('/model-defaults',{...used,expectedVersion:version,lastTaskRevision:receipt.revision,...(createdProjectId?{projectId:createdProjectId}:{})});
          if(saved.effectiveModel!==saved.model||saved.effectiveEffort!==saved.effort)noticeForTask(msg('app.defaultsOverride'));
        }catch(e:any){if(e.data?.code!=='SETTINGS_LAST_TASK_SUPERSEDED')noticeForTask(msg('app.defaultsFailed',e));}
      })();
    }catch(e:any){
      if(login!==authenticationVersion())return;
      if(projectOnly){if(mounted.current)setError(e);return;}
      const receipt=e.data?.partial,id=receipt?.threadId,legacyFound=e.data?.code==='RUNTIME_LEGACY_CREATION_FOUND';
      const unknown=legacyFound||submissionUnknown(e);
      const href=id?preferredConversationUrl(receipt,'/sessions/'+id):'',proof=canonicalConversationId(href),key=nativeDraftKey(id,proof);
      if(id&&!standard&&!receipt.recoveredCreation){
        markSessionWrite(id,proof);
        if(submittedId){
          const saved=drafts.get(key)??{text:'',settings:{},attachments:[]},outgoing=saved.outgoing??[];
          if(!outgoing.some(message=>message.id===submittedId)){
            drafts.set(key,{...saved,uncertain:!!saved.uncertain||unknown,outgoing:[...outgoing,{id:submittedId,text:prompt,settings,attachments,position:{},status:unknown?'unknown':'failed',error:e}]});
            window.dispatchEvent(new CustomEvent('outgoing-changed',{detail:key}));
          }
        }
        if(mounted.current){
          const previous=createdPartial.current;
          if(previous&&previous.path!==href)void onLeaveThread(previous.id,false,previous.proof).then(onChanged);
          createdPartial.current={id,path:href,proof};
        }
      }
      const retryProject=projectCreationNotStarted(e);
      if(retryProject&&intent.current)intent.current={id:intent.current.id,signature:intent.current.signature};
      else if(!unknown)intent.current=null;
      const cached=drafts.get(draftKey.current);
      if(cached&&cached.intent?.id===submittedId)drafts.set(draftKey.current,{...cached,intent:intent.current,uncertain:unknown,attachments:unknown?holdUnconfirmedAttachments(cached.attachments,attachments):cached.attachments});
      if(mounted.current){if(unknown&&attachments.length)setAttachments(files=>holdUnconfirmedAttachments(files,attachments));setError(legacyFound?msg('app.home.legacyAttemptFound'):retryProject?msg('app.home.projectSyncRetry'):e);setPartial(retryProject?null:e.data??null);setUncertain(unknown);}
      else if(id&&!standard&&!receipt.recoveredCreation&&pageUrl().pathname!==href&&routeThreadId(pageUrl().pathname)!==id)void onLeaveThread(id,false,proof).then(onChanged);
      void onChanged();
    }finally{submitting.current=false;if(mounted.current)setBusy(false);}
  };
  const updateAgentModel=(id:string,choice:AgentModelChoice)=>{
    rememberAgentModel(id,choice);
    setAgentModelOverrides(old=>new Map(old).set(id,choice));
  };
  const updateNativeSettings=(next:TurnSettings)=>{settingsEdited.current=true;setSettings(next);};
  const chooseAgent=(id:string)=>{setDraftAgent(id);agentPicker.onChange(id);};
  const additional=useAdditionalModelCatalogs({agents:agentPicker.items,agentId:agent?.id??(native?'codex':undefined),catalogs:agentCatalogs,native:codexModels,
    catalogPath:id=>modelContextReady?agentCatalogPath(id,modelProject):undefined,reload:agentPicker.reload,
    choose:(item,effort)=>{
      setReviewAgentOptions(true);
      chooseAgent(item.agentId);
      const choice={model:item.id,effort:effort||undefined};
      if(item.agentId==='codex')updateNativeSettings({...settings,...choice});
      else updateAgentModel(item.agentId,choice);
    }});
  const modelDirectoryInitialized=useRef<string|undefined>(undefined);
  useEffect(()=>{
    const directory=requestedScope?modelScope:'initial';
    if(!modelContextReady||modelDirectoryInitialized.current===directory)return;
    return whenViewerAvailable(()=>{
      if(modelDirectoryInitialized.current===directory)return;
      modelDirectoryInitialized.current=directory;
      if(native)codexModels.open();
      if(standard&&!agent.configured&&modelDiscovery(agent.id,agent))agentModels.open();
      additional.open?.();
    });
  },[modelContextReady,native,standard,agent,needsAgentOptions,agentPicker.items,modelScope,requestedScope]);
  const reviewOptions=()=>setReviewAgentOptions(true);
  const modelOptions=standard&&agent.available&&!modelsUnavailable?<AgentTurnPicker agentId={agent.id} agentLabel={agent.label} state={agentModels} value={agentChoice}
    permission={editorPickerPermission(t,agentModels.catalog,agent.id,agyMode,agent.permissionModes?setAgyMode:undefined)} additional={additional} onOpen={reviewOptions}
    onChange={choice=>updateAgentModel(agent.id,choice)} disabled={busy||uncertain}/>
    :native&&agent?.available!==false?<TurnOptions value={settings} onChange={updateNativeSettings} additional={additional} onOpen={reviewOptions} modelState={codexModels}
      onSelectionBlocked={setNativeSelectionBlocked}
      onCatalogRead={readDefaultsVersion}
      projectId={modelProject} disabled={busy||uncertain}/>:null;
  const usageTarget={agentId:agent?.id??'codex',label:agent?.label??'Codex',phase:'next' as const,
    model:standard?nativeModels.model??agentModels.catalog?.discovery?.current?.model:settings.model,
    usage:agentModels.catalog?.operations?.usage??agent?.operations?.usage,available:agent?.available};
  const showAgentPicker=!!agentPicker.items&&(!agent?.available||modelsUnavailable&&agentPicker.items.filter(item=>item.available).length>1);
  const showHistory=!!agent?.available&&(agent.operations?.history?.state==='supported'||legacyAcp(agent.id,agent));
  const inDialog=!!dialogPath();
  const formScroll=useRef<HTMLDivElement>(null);
  useLayoutEffect(()=>{
    const area=formScroll.current;
    if(area&&(error||uncertain||partial))area.scrollTop=area.scrollHeight;
  },[error,uncertain,partial]);
  const description=<p className="muted">{t(projectOnly?'app.home.localProjectDescription':'app.home.description')}</p>;
  const fields=<>
    <div className="tabs" role="group" aria-label={t('app.home.type')}>{[['existing',t('app.home.existing')],['new',t('app.home.new')],['clone',t('app.home.clone')]].map(([value,label])=><button type="button" key={value} aria-pressed={mode===value} className={mode===value?'active':''} onClick={()=>{if(value!==mode)requestLeave(()=>{setMode(value);setPartial(null);setError('');});}} disabled={busy}>{label}</button>)}</div>
    {mode==='existing'?<><div className="project-picker">{requestedScope?<div className="native-project-picker">
      <label>{t('activity.mainRoot')}<select value={workspaceId} disabled={busy||!verifiedWorkRoot} required onChange={e=>{
        const id=e.target.value;requestLeave(()=>{setNativeSelection(id?'workspace:'+id:'');setSelectedWorkspace(id);setProjectId(id);});
      }}>
        <option value="">{t('activity.mainRoot')}</option>
        {available.map(item=><option value={item.id} key={item.id}>{item.name} · {item.path}</option>)}
      </select></label>
    </div>:!native?<div className="native-project-picker"><label>{t('panels.project.label')}<select aria-label={t('panels.project.label')} disabled={busy||!verifiedWorkRoot} value={workspaceId} onChange={event=>{
      const id=event.target.value;requestLeave(()=>{setNativeSelection(id?'workspace:'+id:'');setSelectedWorkspace(id);setProjectId(id);});
    }}><option value="">{t('panels.project.none')}</option>{workspaceId&&!selectedProject?<option value={workspaceId} disabled>{t('panels.project.pending')}</option>:null}{projects.map(project=><option value={project.id} key={project.id}>{project.name}</option>)}</select></label></div>:<ProjectPicker projects={projects} catalog={catalog} projectsReady={projectsReady} value={selection} workspaceId={workspaceId} disabled={busy} onRetry={onRetryProject} onChange={(value,root)=>requestLeave(()=>{setNativeSelection(value);setSelectedWorkspace(root);setProjectId(root);})}/>} <button type="button" className="quiet" aria-label={t(needsNativeReread?'app.home.reread':'app.home.refresh')} disabled={projectsRefreshing} onClick={()=>void onRefreshProjects()}>{projectsRefreshing?t('common.refreshing'):t(needsNativeReread?'app.home.reread':'common.refresh')}</button></div><ProjectDirectoryHint description={hasProjectSelection?fileProject?.path:t('app.home.noProject')} reserveHeight={panelAvailable}/>
    {requestedScope&&!available.length&&verifiedWorkRoot&&<p role="alert">{t('activity.noScope')}</p>}
    {selectedProject&&referenceChoices.length>0&&<details className="wb-references">
      <summary>{t('activity.references')}{selectedReferences.length?' · '+selectedReferences.length:''}</summary>
      <p className="muted small">{t('activity.readOnly')}</p>
      <RootChoices projects={referenceChoices} selected={references} onChange={setReferences}/>
    </details>}
    {taskPrompt.length>12000&&<p role="alert">{t('activity.tooLong')}</p>}
    {native&&projectsRefreshError?<p role="status" className="muted small">{text(projectsRefreshError)}</p>:null}</>:<><div className="form-row"><label>{t('app.home.displayName')}<input required maxLength={120} placeholder="Example Review Tool" value={name} onChange={e=>setName(e.target.value)}/></label><label>{t('app.home.folder')}<input required maxLength={80} placeholder="example-review-tool" value={folder} onChange={e=>setFolder(e.target.value)}/></label></div>{mode==='clone'?<label>{t('app.home.repository')}<input type="text" required maxLength={2048} placeholder="https://github.com/owner/repo.git" value={repo} onChange={e=>setRepo(e.target.value)}/><span className="muted small">{t('app.home.credentials')}</span></label>:<p className="muted small">{t('app.home.initialize')}</p>}</>}
    {!projectOnly?<><label>{t('app.home.task')}<textarea data-attachment-composer aria-label={t('app.home.task')} rows={7} maxLength={12000} enterKeyHint={panes.mobileInput?'enter':'send'} placeholder={t('app.home.placeholder')} value={prompt} onChange={e=>setPrompt(e.target.value)} onKeyDown={e=>{if(shouldSubmit(e.nativeEvent,{mobile:panes.mobileInput})){e.preventDefault();if(canSubmit)e.currentTarget.form?.requestSubmit();}}}/></label>
    {canAddAttachments||attachments.length?<Attachments items={attachments} attachmentTypes={attachmentTypes} canAdd={canAddAttachments} onChange={next=>{setAttachments(next);const cached=drafts.get(draftKey.current);if(cached)drafts.set(draftKey.current,{...cached,attachments:next});}} disabled={busy}/>:null}
    {!canAddAttachments&&attachments.length?<p className="muted small" role="status">{t('agents.attachments')}</p>:null}
    {showAgentPicker?<div className="agent-reselect"><label>{t('agents.select')}<select value={agent?.available?agent.id:agentId||''} disabled={uncertain} onChange={event=>chooseAgent(event.target.value)}>
      <option value="" disabled>{t('agents.stub')}</option>{agentId&&!agent?<option value={agentId} disabled>{agentId}</option>:null}
      {agentPicker.items?.map(item=><option key={item.id} value={item.id} disabled={!item.available}>{item.label}</option>)}
    </select></label><button type="button" className="quiet" onClick={agentPicker.reload}>{t('common.refresh')}</button></div>:null}
    <div className="home-turn-options">{modelOptions}
      {showAgentPicker&&!agent?.available?<p className="agent-option-notice small" role="status">{agent?.reason??(agentId?t('agents.savedMissing',agentId):t('agents.noneAvailable'))}</p>:null}
      {standard&&agent.available&&modelsUnavailable?<p className="agent-option-notice small" role="status">{agent.operations?.models?.reason??t('agents.catalogUnavailable')}</p>:null}
    </div>
    {showHistory&&agent&&mode==='existing'&&selectionReady?
      <AgentHistory key={agent.id+modelScope} agent={agent} projectId={modelProject||undefined} disabled={busy||uncertain}/>:null}
    {needsAgentOptions&&prompt.trim()?<p className="muted small">{t('agents.foreground.openOptions')}</p>:null}</>:null}
    <ErrorBox error={error}/>{partial?.partial?.threadId?<button type="button" onClick={()=>navigate(preferredConversationUrl(partial.partial,partial.partial.conversationUrl??'/sessions/'+partial.partial.threadId))}>{t('app.home.openCreated')}</button>:null}{partial?.project?<div className="notice">{t('app.home.projectCreated')}{partial.project.path}<button type="button" onClick={()=>onRetryProject(partial.project.id)}>{t('app.home.retrySync')}</button><button type="button" onClick={()=>requestLeave(()=>{setMode('existing');setProjectId(partial.project.id);setNativeSelection('workspace:'+partial.project.id);setSelectedWorkspace(partial.project.id);setPartial(null);setError(msg('app.checkCreated'));})}>{t('app.home.useCreated')}</button></div>:partial?.partial?<pre>{pretty(partial.partial)}</pre>:null}
    {uncertain||pendingAttachments?<div className="notice">{t(pendingAttachments?'session.attachment.unconfirmedDelivery':'app.home.uncertain')}
      {intent.current?.nativeCreation?<button type="button" disabled={busy} onClick={()=>void checkOriginal()}>{t('app.home.checkOriginal')}</button>:null}
      {uncertain?<button type="button" onClick={event=>{setUncertain(false);event.currentTarget.form?.querySelector('textarea')?.focus({preventScroll:true});}}>{t(pendingAttachments?'session.outgoing.checked':'app.home.checked')}</button>:null}</div>:null}
  </>;
  return <><PaneToolbar heading={inDialog?t('app.home.heading'):undefined} showUsage={false} usage={(agent?.available||native&&agent?.available!==false)&&<ConversationUsageButton target={usageTarget}/>}/>
    <div className="workspace-content" tabIndex={-1}><div className={`session-layout new-task-layout ${panelAvailable&&panes.rightVisible?'with-git':''}`}><main className="home" inert={panes.mobile&&panes.drawer!==null}>
    {!inDialog&&<div className="page-heading"><h1>{t('app.home.heading')}</h1>{description}</div>}
    <form className="home-form" onSubmit={e=>{e.preventDefault();if(canSubmit)requestLeave(()=>void submit());}}><fieldset className="creation-fields" disabled={busy}>
    {inDialog?<div ref={formScroll} className="creation-scroll">{projectOnly&&description}{fields}</div>:fields}
    <button className="primary" disabled={!canSubmit}>{busy?t('app.home.creating'):t(projectOnly?(mode==='clone'?'app.home.cloneProject':'app.home.createProject'):'app.home.start')}</button>
  </fieldset></form></main>
    {panelAvailable&&<PaneSeparator side="right"/>}
    {fileContext?<GitPanel key={fileContext.id} id="" projectId={fileContext.id} workspaceId={usesProjectFiles?fileProject?.id:undefined} projectRoot={fileContext.root} fileBase={fileContext.base} filesOnly tick={0} visible={panes.rightVisible}/>
      :panelAvailable&&panes.rightVisible?<aside id="right-sidebar" className="home-files-placeholder muted" aria-label={t('panels.tab.files')}>{t('panels.tab.files')}</aside>:null}
  </div></div></>;
}

const initialLocale=initialLocaleState();
document.documentElement.lang=initialLocale.locale;document.documentElement.dir='ltr';
createRoot(document.getElementById('root')!).render(<LocaleProvider initial={initialLocale}><App/></LocaleProvider>);
if(import.meta.env.PROD)window.addEventListener('load',async()=>{
  try{await navigator.serviceWorker?.register?.('/sw.js');}catch{/* Registration is optional. */}
});
