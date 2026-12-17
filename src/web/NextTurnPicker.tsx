import {useEffect,useId,useLayoutEffect,useRef,useState,type KeyboardEvent,type ReactNode} from 'react';
import {api,authenticationVersion} from './api.ts';
import {useLocale} from './i18n/LocaleProvider.tsx';
import './NextTurnPicker.css';

export type ModelEffortLookup = {path:string;read:typeof api;manual?:boolean;scope?:string};
export type PickerModel = {
  agentId:string;
  id?:string;
  label:string;
  agentLabel?:string;
  efforts?:readonly string[];
  defaultEffort?:string;
  effortLookup?:ModelEffortLookup;
  disabled?:boolean;
};
export type ModelCatalogAction = {id:string;label:string;disabled?:boolean;run:()=>void};
export type AdditionalModels = {entries:PickerModel[];actions:ModelCatalogAction[];choose:(model:PickerModel,effort?:string)=>void;open?:()=>void};
export type PickerPermission = {
  label:string;
  selected?:string;
  note?:string;
  fullAccessWarning?:string;
  options:{id:string;label:string;description?:string;available:boolean}[];
  select?:(id:string)=>void;
};
export type PickerScreen = 'models'|'effort'|'permission'|'full-access';
type PickerView = PickerScreen|'permission-help';
type EffortResult = {until:number;reported?:{efforts:string[];defaultEffort?:string}};
const keyOf=(model:PickerModel)=>JSON.stringify([model.agentId,model.id]);
const hasSubmenu=(model:PickerModel)=>!model.disabled&&((model.efforts?.length??0)>1||!!model.effortLookup);
const selectable='[role=menuitemradio]:not(:disabled),[role=menuitem]:not(:disabled)';
const narrowQuery='(max-width:680px), (pointer:coarse)';

function PickerChevron({className}:{className?:string}){
  return <svg className={className} width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">
    <path d="m3 4.5 3 3 3-3" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/>
  </svg>;
}

export function NextTurnPicker({
  model,effort,entries,actions=[],permission,permissionHelp,choose,onOpen,disabled=false,hidden=false,
}:{
  model:PickerModel;
  effort?:string;
  entries:PickerModel[];
  actions?:ModelCatalogAction[];
  permission:PickerPermission;
  permissionHelp?:ReactNode;
  choose:(model:PickerModel,effort?:string)=>void;
  onOpen?:(screen:PickerScreen)=>void;
  disabled?:boolean;
  hidden?:boolean;
}){
  const {t}=useLocale();
  const id=useId(),panel=useRef<HTMLDialogElement>(null);
  const opener=useRef<HTMLButtonElement>(null);
  const parentMenu=useRef<HTMLDivElement>(null),effortMenu=useRef<HTMLDivElement>(null);
  const modelScroll=useRef(0);
  const catalogAction=useRef<string>(undefined);
  const returnRow=useRef<PickerModel>(undefined);
  const effortRequest=useRef<AbortController>(undefined);
  const [effortResults,setEffortResults]=useState(new Map<string,EffortResult>());
  const [effortPending,setEffortPending]=useState(false);
  const [effortVerification,verifyEffort]=useState<string>();
  const [view,setView]=useState<PickerView>(),[child,setChild]=useState<PickerModel>();
  const [narrow,setNarrow]=useState(()=>matchMedia(narrowQuery).matches);
  const [direct,setDirect]=useState(false);
  const childModel=child&&(direct?model:entries.find(item=>keyOf(item)===keyOf(child)));
  const childKey=childModel&&keyOf(childModel);
  const showChild=!!childModel&&(view==='effort'||view==='models'&&!narrow);
  const chosen=keyOf(model);
  const chosenEffort=effort||t('round.effortNotReported');
  const canChooseEffort=hasSubmenu(model);
  const lookup=showChild&&!disabled&&!hidden?childModel?.effortLookup:undefined;
  const lookupPath=lookup?.path,readEfforts=lookup?.read,lookupModel=childModel?.id;
  const login=authenticationVersion(),lookupKey=lookupPath&&JSON.stringify([login,lookupPath,lookup?.scope]);
  const savedEfforts=lookupKey?effortResults.get(lookupKey):undefined;
  const result=savedEfforts&&savedEfforts.until>Date.now()?savedEfforts:undefined;
  const levels=lookup?result?.reported?.efforts:childModel?.efforts;
  const fixedEffort=levels?.length===1?levels[0]:undefined;
  const defaultEffort=lookup?result?.reported?.defaultEffort:childModel?.defaultEffort;
  const hoverDelay=view==='models'?160:0;

  useEffect(()=>()=>effortRequest.current?.abort(),[]);
  useEffect(()=>{
    if(!lookupKey||!lookupPath||!lookupModel||!readEfforts||result||effortPending||
      lookup?.manual&&effortVerification!==lookupKey)return;
    // Browsing past rows should not start a native probe for each row.
    const timer=setTimeout(()=>{
      const request=new AbortController();
      effortRequest.current=request;
      verifyEffort(undefined);
      setEffortPending(true);
      const save=(reported?:EffortResult['reported'])=>{
        if(request.signal.aborted||login!==authenticationVersion())return;
        setEffortResults(previous=>{
          const next=new Map(previous);
          if(next.size>=64)next.delete(next.keys().next().value!);
          next.set(lookupKey,{until:Date.now()+60_000,reported});
          return next;
        });
      };
      const signal=AbortSignal.any([request.signal,AbortSignal.timeout(30_000)]);
      void readEfforts(lookupPath,undefined,signal).then(value=>{
        const models:unknown=value?.models;
        const reported=Array.isArray(models)&&models.find(candidate=>candidate?.id===lookupModel);
        if(value.defaultModel!==lookupModel||!reported)throw new Error('The provider did not confirm the requested model.');
        const efforts:unknown=reported.efforts;
        if(efforts!==undefined&&(!Array.isArray(efforts)||efforts.some(level=>typeof level!=='string'||!level)))
          throw new Error('Invalid reasoning levels.');
        save({efforts:efforts??[],defaultEffort:typeof value.defaultEffort==='string'?value.defaultEffort:undefined});
      }).catch(()=>save()).finally(()=>{
        if(request.signal.aborted)return;
        effortRequest.current=undefined;
        setEffortPending(false);
      });
    },hoverDelay);
    return ()=>clearTimeout(timer);
  },[lookupKey,lookupPath,lookupModel,readEfforts,result,effortPending,hoverDelay,lookup?.manual,effortVerification,login]);

  useLayoutEffect(()=>{
    const menu=effortMenu.current;
    if(!lookup?.manual||!result||!menu||document.activeElement!==menu)return;
    menu.querySelector<HTMLElement>(result.reported?'[data-effort]:not(:disabled)':'[data-effort-retry]')?.focus({preventScroll:true});
  },[lookup?.manual,result]);

  const open=(screen:PickerView,button:HTMLButtonElement)=>{
    opener.current=button;
    setDirect(screen==='effort');
    setChild(screen==='effort'?model:undefined);
    modelScroll.current=0;
    catalogAction.current=undefined;
    returnRow.current=undefined;
    setView(screen);
    if(screen!=='permission-help')onOpen?.(screen);
  };
  const close=()=>{
    const button=opener.current,form=button?.form;
    setView(undefined);
    panel.current?.close();
    const restoredFocus=document.activeElement;
    requestAnimationFrame(()=>{
      if(document.activeElement!==restoredFocus&&document.activeElement!==document.body)return;
      const destination=button?.isConnected&&!button.disabled?button:form?.querySelector<HTMLElement>('[data-next-turn-trigger="model"]');
      destination?.focus({preventScroll:true});
    });
  };
  const browse=(item?:PickerModel)=>{
    if(!narrow)setChild(current=>current===item?current:item);
  };
  const focus=(menu:HTMLElement|null|undefined)=>{
    const checked=menu?.querySelector<HTMLElement>('[aria-checked="true"]:not(:disabled)');
    (checked??menu?.querySelector<HTMLElement>(selectable)??menu)?.focus({preventScroll:true});
  };
  const focusModelRow=(item?:PickerModel)=>{
    const row=item&&[...parentMenu.current?.querySelectorAll<HTMLButtonElement>('[data-agent][data-model]:not(:disabled)')??[]]
      .find(button=>button.dataset.agent===item.agentId&&button.dataset.model===(item.id??''));
    if(row)row.focus({preventScroll:true});
    else focus(parentMenu.current);
  };
  useLayoutEffect(()=>{
    const dialog=panel.current,anchor=opener.current;
    if(child&&!childModel&&!direct){
      setChild(undefined);
      if(view==='effort'){setView('models');return;}
    }
    if(!dialog||!view||!anchor||hidden||(view==='permission-help'?!permissionHelp:disabled)){
      dialog?.close();
      if(view)setView(undefined);
      return;
    }
    const media=matchMedia(narrowQuery);
    const position=()=>{
      const rect=anchor.getBoundingClientRect(),viewport=window.visualViewport;
      const top=viewport?.offsetTop??0,left=viewport?.offsetLeft??0;
      const bottom=top+(viewport?.height??innerHeight),right=left+(viewport?.width??innerWidth);
      const minTop=Math.max(top,0)+8,above=rect.top-minTop,below=bottom-rect.bottom-8;
      const belowAnchor=above<Math.min(160,below);
      const width=view==='permission-help'?390:view==='permission'||view==='full-access'?326:view==='models'?306:194;
      const parentLeft=Math.max(left+8,Math.min(rect.left,right-8-width));
      const modelLeft=Math.max(left+8,Math.min(rect.left,right-8-306));
      const roomRight=right-8-modelLeft-306,roomLeft=modelLeft-left-8;
      const leftward=roomRight<198&&roomLeft>=198;
      dialog.dataset.side=leftward?'left':'right';
      dialog.dataset.vertical=belowAnchor?'below':'above';
      dialog.style.setProperty('--picker-left',parentLeft+'px');
      dialog.style.setProperty('--picker-y',(belowAnchor?rect.bottom+6:rect.top-6)+'px');
      dialog.style.setProperty('--picker-height',Math.max(75,belowAnchor?below:above)+'px');
      dialog.style.setProperty('--picker-bottom',Math.max(0,innerHeight-bottom)+'px');
      dialog.style.setProperty('--picker-viewport',(viewport?.height??innerHeight)+'px');
      const single=media.matches||roomRight<198&&roomLeft<198;
      setNarrow(single);
      const parent=parentMenu.current,childPanel=effortMenu.current;
      if(single||!parent||!childPanel)return;
      const row=parent.querySelector('[aria-expanded="true"]');
      if(!row){setChild(undefined);return;}
      const bounds=parent.getBoundingClientRect(),item=row.getBoundingClientRect();
      if(item.bottom<=bounds.top||item.top>=bounds.bottom){setChild(undefined);return;}
      const y=Math.max(minTop,Math.min(item.top,bottom-8-childPanel.getBoundingClientRect().height));
      dialog.style.setProperty('--picker-child-top',y-bounds.top+'px');
    };
    if(!dialog.open)dialog.showModal();
    position();
    const observer=new ResizeObserver(position);
    if(parentMenu.current){
      observer.observe(parentMenu.current);
      const row=parentMenu.current.querySelector('[aria-expanded="true"]');
      if(row)observer.observe(row);
    }
    if(effortMenu.current)observer.observe(effortMenu.current);
    document.addEventListener('scroll',position,true);
    window.addEventListener('resize',position);
    media.addEventListener('change',position);
    window.visualViewport?.addEventListener('resize',position);
    window.visualViewport?.addEventListener('scroll',position);
    return ()=>{
      observer.disconnect();
      document.removeEventListener('scroll',position,true);
      window.removeEventListener('resize',position);
      media.removeEventListener('change',position);
      window.visualViewport?.removeEventListener('resize',position);
      window.visualViewport?.removeEventListener('scroll',position);
    };
  },[view,hidden,disabled,showChild,childKey,entries,!!permissionHelp]);
  useLayoutEffect(()=>{
    if(view==='models'){
      const menu=parentMenu.current;
      if(menu)menu.scrollTop=modelScroll.current;
      focusModelRow(returnRow.current);
      returnRow.current=undefined;
    }else if(view==='effort')focus(effortMenu.current);
    else if(view==='full-access')panel.current?.querySelector<HTMLElement>('[data-cancel-access]')?.focus({preventScroll:true});
    else if(view==='permission')focus(panel.current?.querySelector('[role=menu]'));
    else if(view==='permission-help')panel.current?.querySelector<HTMLElement>('[data-close-permission-help]')?.focus({preventScroll:true});
  },[view]);
  useLayoutEffect(()=>{
    const action=catalogAction.current;
    if(view!=='models'||!action)return;
    if(parentMenu.current?.contains(document.activeElement)&&document.activeElement?.getAttribute('data-catalog')!==action)return;
    const row=[...parentMenu.current?.querySelectorAll<HTMLElement>('[data-agent]')??[]].find(item=>item.dataset.agent===action);
    if(row){catalogAction.current=undefined;row.focus({preventScroll:true});}
  },[entries,view]);
  const returnToModels=()=>{
    if(direct){close();return;}
    setChild(undefined);
    if(view==='models')focusModelRow(childModel);
    else{
      returnRow.current=childModel;
      setView('models');
    }
  };
  const pick=(item:PickerModel,value?:string)=>{
    if(item.disabled)return;
    choose(item,value);
    close();
  };
  const openEfforts=(item:PickerModel)=>{
    if(!hasSubmenu(item)){pick(item,item.efforts?.[0]);return;}
    if(parentMenu.current)modelScroll.current=parentMenu.current.scrollTop;
    setChild(item);
    if(narrow)setView('effort');
    else requestAnimationFrame(()=>{
      if(parentMenu.current?.contains(document.activeElement))focus(effortMenu.current);
    });
  };
  const keys=(event:KeyboardEvent<HTMLDialogElement>)=>{
    const item=event.target as HTMLElement,menu=item.closest<HTMLElement>('[role=menu]');
    if(event.key==='Escape'){
      event.preventDefault();
      if(view==='permission-help')event.stopPropagation();
      if(view==='full-access')setView('permission');
      else if(showChild&&!direct)returnToModels();
      else close();
      return;
    }
    if(event.key==='ArrowLeft'&&menu===effortMenu.current){
      event.preventDefault();
      returnToModels();
    }else if(event.key==='ArrowRight'&&menu===parentMenu.current&&item.hasAttribute('aria-haspopup')){
      event.preventDefault();
      item.click();
    }else if(menu&&['ArrowDown','ArrowUp','Home','End'].includes(event.key)){
      event.preventDefault();
      const items=[...menu.querySelectorAll<HTMLElement>(selectable)],index=items.indexOf(item);
      const next=event.key==='Home'?0:event.key==='End'?items.length-1:index<0?0:(index+(event.key==='ArrowDown'?1:-1)+items.length)%items.length;
      items[next]?.focus({preventScroll:true});
      items[next]?.scrollIntoView({block:'nearest',inline:'nearest'});
    }
  };
  const selectPermission=(value:string)=>{
    permission.select?.(value);
    close();
  };
  const helpLabel=t('agents.permissions.viewHelp');
  return <div className="next-turn-picker" hidden={hidden}>
    <div className="next-turn-model">
      <button type="button" data-next-turn-trigger="model" aria-label={t('round.chooseModel',model.label)} title={model.label}
        aria-haspopup="dialog" aria-controls={id} aria-expanded={view==='models'||view==='effort'&&!direct} disabled={disabled}
        onClick={event=>open('models',event.currentTarget)}><span>{model.label}</span>{!canChooseEffort&&<PickerChevron className="next-turn-model-chevron"/>}</button>
      <span className="next-turn-divider" aria-hidden="true">·</span>
      <button type="button" data-next-turn-trigger="effort" aria-label={t('round.chooseEffort',chosenEffort)}
        aria-haspopup={canChooseEffort?'dialog':undefined} aria-controls={id} aria-expanded={view==='effort'&&direct}
        disabled={disabled||!canChooseEffort} onClick={event=>open('effort',event.currentTarget)}><span>{chosenEffort}</span>{canChooseEffort&&<PickerChevron/>}</button>
    </div>
    <div className="next-turn-permission-controls"><button className="next-turn-permission" type="button" data-next-turn-trigger="permission" aria-label={t('session.permission.label',permission.label)}
      aria-haspopup="dialog" aria-controls={id} aria-expanded={view==='permission'||view==='full-access'} disabled={disabled}
      onClick={event=>open('permission',event.currentTarget)}><span>{permission.label}</span><PickerChevron/></button>
    {permissionHelp?<button className="next-turn-permission-help quiet" type="button" aria-label={helpLabel} title={helpLabel}
      aria-haspopup="dialog" aria-controls={id} aria-expanded={view==='permission-help'}
      onClick={event=>open('permission-help',event.currentTarget)}><span aria-hidden="true">?</span></button>:null}</div>
    <dialog ref={panel} id={id} className="next-turn-dialog" data-view={view} data-narrow={narrow}
      aria-label={view==='permission-help'?helpLabel:t(view==='permission'||view==='full-access'?'round.permission':view==='effort'?'session.effort':'session.model')}
      onKeyDown={keys} onCancel={event=>{
        event.preventDefault();
        if(view==='effort'&&!direct)returnToModels();else if(view==='full-access')setView('permission');else close();
      }}
      onClick={event=>{if(event.target===event.currentTarget)close();}}>
      {view&&<div className="next-turn-surfaces">
        {view==='models'?<div ref={parentMenu} tabIndex={-1} className="next-turn-menu next-turn-models" role="menu" aria-label={t('session.model')}>
          <div className="next-turn-menu-title">{t('session.model')}</div>
          {entries.map(item=>{
            const key=keyOf(item),expanded=hasSubmenu(item),checked=key===chosen;
            const duplicate=entries.some(other=>other.agentId!==item.agentId&&other.label===item.label);
            return <button key={key} type="button" role="menuitemradio" aria-checked={checked} disabled={item.disabled}
              aria-haspopup={expanded?'menu':undefined} aria-expanded={expanded?!!childModel&&keyOf(childModel)===key:undefined}
              data-agent={item.agentId} data-model={item.id??''}
              onPointerEnter={event=>{if(event.pointerType==='mouse'&&!narrow){event.currentTarget.focus({preventScroll:true});browse(expanded?item:undefined);}}}
              onPointerMove={event=>{if(event.pointerType==='mouse')browse(expanded?item:undefined);}}
              onClick={()=>openEfforts(item)}><span>{item.label}{duplicate&&item.agentLabel?' · '+item.agentLabel:''}</span><small aria-hidden="true">{checked?'✓ ':''}{expanded?'›':''}</small></button>;
          })}
          {actions.map(action=><button type="button" role="menuitem" disabled={action.disabled} key={action.id}
            data-catalog={action.id} onPointerEnter={()=>browse()} onClick={()=>{catalogAction.current=action.id;action.run();}}>{action.label}</button>)}
          {!entries.length&&!actions.length?<p className="muted">{t('agents.modelsPending')}</p>:null}
        </div>:null}
        {showChild&&childModel?<div ref={effortMenu} tabIndex={-1} className="next-turn-menu next-turn-efforts" role="menu" aria-label={t('session.effort')}>
          {narrow&&!direct?<button type="button" className="next-turn-back" role="menuitem" onClick={returnToModels}>‹ {t('round.backToModels')}</button>:null}
          <div className="next-turn-menu-title">{t('session.effort')}</div>
          {narrow?<p className="muted">{childModel.label}</p>:null}
          {lookup&&!result?(lookup.manual&&!effortPending&&effortVerification!==lookupKey?
            <button type="button" role="menuitem" onClick={()=>{effortMenu.current?.focus({preventScroll:true});verifyEffort(lookupKey);}}>{t('agents.verifySession')}</button>:
            <p className="muted" role="status">{t('round.loadingEfforts')}</p>):null}
          {lookup&&result&&!result.reported?<>
            <p className="muted" role="status">{t('round.effortsFailed')}</p>
            <button type="button" role="menuitem" data-effort-retry onClick={()=>{
              effortMenu.current?.focus({preventScroll:true});
              setEffortResults(previous=>{
                const next=new Map(previous);if(lookupKey)next.delete(lookupKey);return next;
              });
              verifyEffort(lookupKey);
            }}>{t('common.retry')}</button>
          </>:null}
          {lookup&&result?.reported&&levels?.length===0?<p className="muted" role="status">{t('round.effortNotReported')}</p>:null}
          {!fixedEffort&&levels?.map(value=>{
            const checked=keyOf(childModel)===chosen?effort===value:defaultEffort===value;
            return <button key={value} type="button" role="menuitemradio" aria-checked={checked} data-effort={value}
              onClick={()=>pick(childModel,value)}><span>{value}</span>{checked?<small aria-hidden="true">✓</small>:null}</button>;
          })}
          <button type="button" role="menuitemradio" data-effort={fixedEffort??''} aria-checked={(fixedEffort?effort===fixedEffort:!effort)&&keyOf(childModel)===chosen}
            onClick={()=>pick(childModel,fixedEffort??'')}>{fixedEffort??t('agents.modelDefaultEffort')}</button>
        </div>:null}
        {view==='permission'?<div tabIndex={-1} className="next-turn-menu next-turn-permissions" role="menu" aria-label={t('round.permission')}>
          <div className="next-turn-menu-title">{t('round.permission')}</div>
          {permission.options.map(option=><button key={option.id} type="button" role="menuitemradio" data-permission={option.id}
            disabled={!option.available} aria-checked={permission.selected===option.id}
            onClick={()=>option.id==='full-access'&&permission.selected!==option.id?setView('full-access'):selectPermission(option.id)}>
            <span>{option.label}{option.description?<small>{option.description}</small>:null}</span>
            {permission.selected===option.id?<small aria-hidden="true">✓</small>:null}
          </button>)}
          {permission.note?<p className="muted">{permission.note}</p>:null}
        </div>:null}
        {view==='full-access'?<div className="next-turn-menu next-turn-permissions">
          <div className="next-turn-menu-title">{t('session.permission.full')}</div>
          <p>{permission.fullAccessWarning??t('session.permission.fullDescription')}</p>
          <div className="next-turn-confirm"><button type="button" data-cancel-access onClick={()=>setView('permission')}>{t('common.cancel')}</button>
            <button type="button" className="danger" onClick={()=>selectPermission('full-access')}>{t('round.confirmFullAccess')}</button></div>
        </div>:null}
        {view==='permission-help'?<div className="next-turn-menu next-turn-help-panel">
          <header><h3>{t('agents.permissions.help')}</h3><button type="button" className="quiet" data-close-permission-help
            aria-label={t('panels.preview.close')} onClick={close}>×</button></header>
          {permissionHelp}
        </div>:null}
      </div>}
    </dialog>
  </div>;
}
