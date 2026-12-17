import {useId,useLayoutEffect,useRef,useState,type MouseEvent,type ReactNode,type RefObject} from 'react';
import {Plus,Settings} from 'lucide-react';
import {useLocale} from './i18n/LocaleProvider.tsx';
import {HarnessSidebarLink} from './harnessProject.tsx';
import {usePanes} from './PaneLayout.tsx';
import {navigate,openWorkbenchTask} from './navigation.ts';
import {type readSessionGrouping} from './preferences.ts';
import './sessionSidebar.css';

type Grouping=ReturnType<typeof readSessionGrouping>;
type SidebarProps={
  archived:boolean; onScope:(archived:boolean)=>void;
  grouping:Grouping; onGrouping:(grouping:Grouping)=>void;
  includeHidden:boolean; onIncludeHidden:(include:boolean)=>void;
  search:string; onSearch:(value:string)=>void; onClearSearch:()=>void;
  searchInput:RefObject<HTMLInputElement|null>; searchButton:RefObject<HTMLButtonElement|null>;
  loading:boolean; searchPending:boolean; onRefresh:()=>void;
  newTaskHref?:string; attentionHref:string; attentionActive:boolean; onLogout:()=>void;
  children:ReactNode;
};

const iconPaths={
  chevron:'m6 9 6 6 6-6',
  search:'M21 21l-4.35-4.35M19 11a8 8 0 1 1-16 0 8 8 0 0 1 16 0Z',
  filter:'M3 5h10m4 0h4M3 12h4m4 0h10M3 19h10m4 0h4M17 5a2 2 0 1 0-4 0 2 2 0 0 0 4 0Zm-6 7a2 2 0 1 0-4 0 2 2 0 0 0 4 0Zm6 7a2 2 0 1 0-4 0 2 2 0 0 0 4 0Z',
  refresh:'M20 5v5h-5m5 0a8 8 0 1 0 0 5',
  close:'m6 6 12 12M18 6 6 18',
};

function Icon({name}:{name:keyof typeof iconPaths}){
  return <svg className="sidebar-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={iconPaths[name]}/></svg>;
}

function sidebarLink(event:MouseEvent<HTMLAnchorElement>,beforeNavigate?:()=>void){
  if(event.defaultPrevented||event.button||event.metaKey||event.ctrlKey||event.shiftKey||event.altKey)return;
  event.preventDefault();
  beforeNavigate?.();
  navigate(event.currentTarget.getAttribute('href')!);
}

export function SessionSidebar({archived,onScope,grouping,onGrouping,includeHidden,onIncludeHidden,search,onSearch,onClearSearch,searchInput,searchButton,loading,searchPending,onRefresh,newTaskHref,attentionHref,attentionActive,onLogout,children}:SidebarProps){
  const {t}=useLocale(),{leftVisible}=usePanes();
  const controls=useId(),searchId=controls+'-search',filterId=controls+'-filter',settingsId=controls+'-settings';
  const [searchOpen,setSearchOpen]=useState(false),[filterOpen,setFilterOpen]=useState(false),[settingsOpen,setSettingsOpen]=useState(false);
  const filter=useRef<HTMLDivElement>(null),settings=useRef<HTMLDivElement>(null);
  const filterButton=useRef<HTMLButtonElement>(null),settingsButton=useRef<HTMLButtonElement>(null);
  const scopeLabel=t(archived?'app.archived':'app.recent');
  const filtering=grouping!=='project'||!archived&&includeHidden;

  useLayoutEffect(()=>{
    if(!leftVisible){filter.current?.hidePopover();settings.current?.hidePopover();}
  },[leftVisible]);
  useLayoutEffect(()=>{
    if(searchOpen)searchInput.current?.focus({preventScroll:true});
  },[searchOpen,searchInput]);

  const closeSearch=()=>{
    setSearchOpen(false);
    searchButton.current?.focus({preventScroll:true});
  };
  const closeSettings=()=>{
    settings.current?.hidePopover();
    settingsButton.current?.focus({preventScroll:true});
  };
  return <aside className="sidebar" id="left-sidebar" aria-label={t('app.sidebar')} onKeyDown={event=>{
    if(event.key!=='Escape'||event.defaultPrevented)return;
    if(settings.current?.matches(':popover-open'))closeSettings();
    else if(filter.current?.matches(':popover-open')){
      filter.current.hidePopover();
      filterButton.current?.focus({preventScroll:true});
    }else if(searchOpen&&(event.target===searchButton.current||event.target instanceof Element&&event.target.closest('.session-search')))closeSearch();
    else return;
    event.preventDefault();
  }}>
    <header className="sidebar-header">
      <img className="sidebar-logo" src="/icon.svg" alt=""/>
      <label className="sidebar-scope" title={scopeLabel}>
        <span className="sidebar-scope-label" aria-hidden="true">{scopeLabel}</span>
        <span className="sidebar-scope-short" aria-hidden="true">{archived?scopeLabel:t('app.recentShort')}</span>
        <Icon name="chevron"/>
        <select aria-label={t('app.scope')} value={archived?'archived':'recent'} onChange={event=>onScope(event.target.value==='archived')}>
          <option value="recent">{t('app.recent')}</option>
          <option value="archived">{t('app.archived')}</option>
        </select>
      </label>
      <button type="button" ref={searchButton} className="sidebar-icon-button" aria-label={t('app.search')} title={t('app.search')} aria-expanded={searchOpen} aria-controls={searchId}
        aria-description={search.trim()?t('app.searchActive',search.trim()):undefined} data-active={!!search.trim()} onClick={()=>{
          if(searchOpen)closeSearch();else setSearchOpen(true);
        }}><Icon name="search"/></button>
      <button type="button" ref={filterButton} className="sidebar-icon-button" aria-label={t('app.filters')} title={t('app.filters')} aria-controls={filterId} aria-expanded={filterOpen} data-active={filtering} popoverTarget={filterId}><Icon name="filter"/></button>
      <div ref={filter} id={filterId} className="sidebar-popover sidebar-filter" popover="auto" role="group" aria-label={t('app.filters')} onToggle={event=>{
        const open=event.newState==='open';setFilterOpen(open);
        if(open)event.currentTarget.querySelector('select')?.focus({preventScroll:true});
      }}>
        <label>{t('app.grouping')}<select value={grouping} onChange={event=>onGrouping(event.target.value as Grouping)}>
          <option value="project">{t('app.byProject')}</option>
          <option value="flat">{t('app.flat')}</option>
        </select></label>
        {!archived?<label className="sidebar-hidden-option"><input type="checkbox" checked={includeHidden} onChange={event=>onIncludeHidden(event.target.checked)}/>{t('app.showHidden')}</label>:null}
      </div>
      <button type="button" className="sidebar-icon-button" aria-label={t('app.refreshSessions')} title={t(loading?'common.refreshing':'app.refreshSessions')} disabled={loading||searchPending} onClick={onRefresh}><Icon name="refresh"/></button>
    </header>
    <div className="session-search" id={searchId} hidden={!searchOpen}>
      <input ref={searchInput} type="search" aria-label={t('app.search')} placeholder={t('app.search')} maxLength={200} value={search} onChange={event=>onSearch(event.target.value)}/>
      {search?<button type="button" className="sidebar-icon-button" aria-label={t('app.clearSearch')} title={t('app.clearSearch')} onClick={()=>{onClearSearch();searchInput.current?.focus({preventScroll:true});}}><Icon name="close"/></button>:null}
    </div>
    {children}
    <footer className="side-footer">
      <a className="primary new-task" data-drawer-initial-focus href={newTaskHref??'/'} title={t('app.newTask')} onClick={event=>{
        if(attentionActive&&newTaskHref){
          if(event.button||event.ctrlKey||event.metaKey||event.altKey||event.shiftKey)return;
          event.preventDefault();openWorkbenchTask(newTaskHref);
        }else sidebarLink(event);
      }}>
        <Plus className="sidebar-icon" aria-hidden/><span className="footer-label">{t('app.newTask')}</span>
      </a>
      <HarnessSidebarLink href={attentionHref} active={attentionActive}/>
      <button type="button" ref={settingsButton} className="sidebar-icon-button sidebar-settings-button" aria-label={t('app.settingsMenu')} title={t('app.settingsMenu')} aria-controls={settingsId} aria-expanded={settingsOpen} popoverTarget={settingsId}>
        <Settings className="sidebar-icon" strokeWidth={1.7} aria-hidden/>
      </button>
      <div ref={settings} id={settingsId} className="sidebar-popover sidebar-settings" popover="auto" role="group" aria-label={t('app.settingsMenu')} onToggle={event=>{
        const open=event.newState==='open';setSettingsOpen(open);
        if(open)event.currentTarget.querySelector('a')?.focus({preventScroll:true});
      }}>
        <a href="/settings" onClick={event=>sidebarLink(event,closeSettings)}>{t('app.settings')}</a>
        <button type="button" onClick={()=>{closeSettings();onLogout();}}>{t('app.logout')}</button>
      </div>
    </footer>
  </aside>;
}

export function SessionGroup({name,path,collapsed,onToggle,onMore,onLess,canMore,canLess,loading,children}:{name:string;path:string;collapsed:boolean;onToggle:()=>void;onMore:()=>void;onLess:()=>void;canMore:boolean;canLess:boolean;loading:boolean;children:ReactNode}){
  const {t}=useLocale(),id=useId();
  const toggle=useRef<HTMLButtonElement>(null),less=useRef<HTMLButtonElement>(null),restoreMoreFocus=useRef(false);
  useLayoutEffect(()=>{
    if(canMore)return;
    if(restoreMoreFocus.current&&document.activeElement===document.body)(less.current??toggle.current)?.focus({preventScroll:true});
    restoreMoreFocus.current=false;
  },[canMore]);
  if(!name)return <section className="session-group">{children}</section>;
  return <section className="session-group project-session-group">
    <div className="project-session-header">
      <h3 title={path||name}><button type="button" ref={toggle} className="project-session-toggle" aria-expanded={!collapsed} aria-controls={id} title={path||name} onClick={onToggle}><span>{name}</span></button></h3>
      {!collapsed&&canMore?<button type="button" className="project-more" aria-disabled={loading} onClick={event=>{
        if(loading)return;
        restoreMoreFocus.current=document.activeElement===event.currentTarget;
        onMore();
      }}>{t('app.more')}</button>:null}
      {!collapsed&&canLess?<button type="button" ref={less} className="project-more" onClick={()=>{toggle.current?.focus({preventScroll:true});onLess();}}>{t('app.collapse')}</button>:null}
    </div>
    <div id={id} className="project-sessions" hidden={collapsed}>{children}</div>
  </section>;
}
