import type {MessageKey} from './i18n/messages.ts';
import {useLocale} from './i18n/LocaleProvider.tsx';
import {msg,type UiText} from './i18n/text.ts';
import {useEffect,useRef,useState} from 'react';
import {api,type Json} from './api.ts';
import {whenViewerAvailable} from './viewer.ts';
import {followsLastTask} from './turnSettings.ts';
import {useLastTaskSettings} from './lastTaskSettings.ts';
import {readModelCatalog,useModelCatalog} from './modelCatalog.ts';
export type TurnSettings={model?:string;effort?:string;permissionMode?:string};
const labelKeys:Record<string,MessageKey>={ask:'session.permission.ask','auto-review':'session.permission.auto','full-access':'session.permission.full',custom:'session.permission.custom'};
const descriptionKeys:Record<string,MessageKey>={ask:'session.permission.askDescription','auto-review':'session.permission.autoDescription','full-access':'session.permission.fullDescription',custom:'session.permission.customDescription'};
const noModels:Json[]=[];
export function TurnOptions({refreshKey=0,value,onChange,projectId,permissions,effectiveModel,effectiveEffort,disabled=false,hidden=false,onCatalog,onError}:{refreshKey?:number;value:TurnSettings;onChange:(next:TurnSettings)=>void;projectId?:string;permissions?:Json;effectiveModel?:string|null;effectiveEffort?:string|null;disabled?:boolean;hidden?:boolean;onCatalog?:(catalog:Json)=>void;onError?:(error:UiText)=>void}){
  const {t,text}=useLocale();
  const [refreshing,setRefreshing]=useState(false),[modelNotice,setModelNotice]=useState<UiText>('');
  useEffect(()=>{if(!modelNotice)return;const timer=setTimeout(()=>setModelNotice(''),5000);return()=>clearTimeout(timer);},[modelNotice]);
  const {value:modelCatalog,notice:modelIssue}=useModelCatalog(),models=modelCatalog?.data??noModels;
  const {lastUsed,unavailable:lastUnavailable}=useLastTaskSettings();
  const [catalog,setCatalog]=useState<Json>({}),[error,setError]=useState<UiText>(''),[open,setOpen]=useState(false),button=useRef<HTMLButtonElement>(null),menu=useRef<HTMLDivElement>(null);
  const initialized=useRef(false),previousProject=useRef(projectId);
  useEffect(()=>{if(hidden)setOpen(false);},[hidden]);
  useEffect(()=>{onError?.(error?msg('session.options.failed',error):'');},[error,onError]);
  useEffect(()=>{let disposed=false;const unwatch=whenViewerAvailable(()=>{const mode=initialized.current&&previousProject.current===projectId?'passive':'foreground';initialized.current=true;previousProject.current=projectId;void api('/permission-modes'+(projectId?'?projectId='+encodeURIComponent(projectId):''),undefined,undefined,mode).then(result=>{if(!disposed&&!result.deferred){setCatalog(result);onCatalog?.(result);setError('');}}).catch(e=>{if(!disposed)setError(e);});});return()=>{disposed=true;unwatch();};},[projectId,refreshKey]);
  useEffect(()=>{if(!open)return;const close=(event:PointerEvent)=>{if(!menu.current?.contains(event.target as Node)&&!button.current?.contains(event.target as Node))setOpen(false);};document.addEventListener('pointerdown',close);menu.current?.querySelector<HTMLButtonElement>('[role=menuitemradio]:not(:disabled)')?.focus();return()=>document.removeEventListener('pointerdown',close);},[open]);
  const effective=permissions?(permissions.sandbox?.type==='dangerFullAccess'&&permissions.approvalPolicy==='never'?'full-access':permissions.sandbox?.type==='workspaceWrite'&&permissions.approvalPolicy==='on-request'?(permissions.approvalsReviewer==='auto_review'?'auto-review':permissions.approvalsReviewer==='user'?'ask':'custom'):'custom'):typeof catalog.current==='string'?catalog.current:catalog.defaultMode??'custom';
  const unverified=effectiveModel!==undefined&&!permissions&&!value.permissionMode;
  const inherited=!value.permissionMode&&!permissions&&!(catalog.modes??[]).some((m:Json)=>m.id===effective&&m.available);
  const home=effectiveModel===undefined,current=home?catalog.model??models.find(m=>m.isDefault)?.model:effectiveModel;
  const selected=value.permissionMode??(unverified?undefined:effective);
  const following=home&&followsLastTask(value);
  const previous=following?lastUsed:null;
  const chosenModel=value.model??previous?.model??current??'';
  const model=models.find(m=>(m.model??m.id)===chosenModel);
  const efforts=(model?.supportedReasoningEfforts??[]).map((effort:any)=>typeof effort==='string'?effort:effort.reasoningEffort??effort.effort);
  const inheritModel=home&&Object.hasOwn(value,'model')&&!value.model;
  const inheritEffort=home&&Object.hasOwn(value,'effort')&&!value.effort;
  const displayModel=inheritModel?'':chosenModel;
  const expectedModel=home?previous?.model:effectiveModel;
  const missingModel=expectedModel && expectedModel===displayModel && !model && modelCatalog?.source?.readAt ? expectedModel : null;
  const modelInstance=modelCatalog?.instance;
  useEffect(()=>{
    if(!missingModel)return;
    return whenViewerAvailable(()=>{
      // A cold native read can return a complete-looking fallback catalog after a timeout.
      void readModelCatalog(true,'passive').catch(()=>{});
    });
  },[missingModel,modelInstance]);
  const catalogNotice=modelIssue || (missingModel?msg('session.models.missingSelection',missingModel):'');
  const sameModelEffort=home?catalog.effort:effectiveEffort;
  const defaultEffort=(chosenModel===current?sameModelEffort:undefined)??model?.defaultReasoningEffort;
  const displayEffort=inheritEffort?'':value.effort??(previous?previous.effort:defaultEffort)??'';
  const modelOptions=models.map(entry=>{
    const id=entry.model??entry.id,name=entry.displayName??id;
    return {id,label:id===lastUsed?.model?t('session.options.last',name):name};
  });
  for(const id of [home?lastUsed?.model:null,displayModel]){
    if(id&&!modelOptions.some(option=>option.id===id))
      modelOptions.push({id,label:id===effectiveModel?t('session.options.fromSession',id):id===lastUsed?.model?t('session.options.last',id):t('session.options.unchecked',id)});
  }
  const rememberedEffort=lastUsed&&lastUsed.model===chosenModel?lastUsed.effort:null;
  const effortOptions=new Set<string>(efforts);
  if(rememberedEffort)effortOptions.add(rememberedEffort);
  if(displayEffort)effortOptions.add(displayEffort);
  const permissionLabel=unverified?t('session.permission.unverified'):inherited&&!value.permissionMode?t('session.permission.inherited'):(labelKeys[selected??'']?t(labelKeys[selected??'']):t('session.permission.missing'));
  const modes:Array<Json>=catalog.modes??[];
  const refreshModels=async()=>{if(refreshing)return;setRefreshing(true);setModelNotice('');try{const result=await readModelCatalog(true);if(result&&!result.error&&!result.stale)setModelNotice(msg('session.models.refreshed'));}catch(e:any){setModelNotice(msg('session.models.failed',e));}finally{setRefreshing(false);}};
  return <div className="turn-options" data-shows-last-used={displayModel===lastUsed?.model||undefined}><label>{t('session.model')}
    <select aria-label={t('session.model')} aria-busy={refreshing} value={displayModel} onChange={e=>{
      if(e.target.selectedOptions[0]?.dataset.action==='refresh'){e.target.value=displayModel;void refreshModels();return;}
      if(disabled)return;
      const next=e.target.value,entry=models.find(m=>(m.model??m.id)===next);
      const nextEffort=entry?entry.defaultReasoningEffort:next===lastUsed?.model?lastUsed.effort:undefined;
      onChange({...value,model:next||undefined,effort:nextEffort??undefined});
    }}>
      <option value="">{t('session.options.inherit',home?t('session.options.inheritConfig'):t('session.options.inheritSession'))}</option>
      {modelOptions.map(({id,label})=><option key={id} value={id} disabled={disabled}>{label}</option>)}
      <optgroup label={t('session.options.catalog')}><option value="__refresh_models__" data-action="refresh" disabled={refreshing}>{refreshing?t('session.options.refreshing'):t('session.options.refreshModels')}</option></optgroup>
    </select></label>
    {!catalogNotice&&modelNotice?<span className="model-notice" role="status">{text(modelNotice)}</span>:null}
    <label>{t('session.effort')}<select aria-label={t('session.effort')} value={displayEffort} disabled={disabled||!effortOptions.size} onChange={e=>onChange({...value,...(following&&chosenModel?{model:chosenModel}:{}),effort:e.target.value||undefined})}>
      <option value="">{t('session.options.inherit',home?t('session.options.inheritConfig'):t('session.options.inheritSession'))}</option>
      {[...effortOptions].map(id=><option key={id} value={id}>{id===rememberedEffort?t('session.options.last',id):efforts.includes(id)?id:t('session.options.unchecked',id)}</option>)}
    </select></label>
    <div className="permission-picker"><button ref={button} type="button" aria-label={t('session.permission.label',permissionLabel)} title={unverified?t('session.permission.unverifiedHint'):undefined} aria-haspopup="menu" aria-expanded={open} disabled={disabled} onClick={()=>setOpen(!open)}>{permissionLabel} ▾</button>{open?<div ref={menu} role="menu" aria-label={t('session.permission.method')} className="permission-menu" onKeyDown={event=>{if(event.key==='Escape'){setOpen(false);button.current?.focus();}if(['ArrowDown','ArrowUp','Home','End'].includes(event.key)){event.preventDefault();const items=[...event.currentTarget.querySelectorAll<HTMLButtonElement>('[role=menuitemradio]:not(:disabled)')],index=items.indexOf(document.activeElement as HTMLButtonElement);items[event.key==='Home'?0:event.key==='End'?items.length-1:(index+(event.key==='ArrowDown'?1:-1)+items.length)%items.length]?.focus();}}}><div className="permission-heading">{t('session.permission.question')}<a href="https://learn.chatgpt.com/docs/agent-approvals-security" target="_blank" rel="noreferrer">{t('session.permission.learn')}</a></div>{Object.entries(labelKeys).map(([id,label])=>{const capability=modes.find(m=>m.id===id),available=capability?.available??capability?.enabled??false;return <button type="button" role="menuitemradio" aria-checked={selected===id} key={id} disabled={!available} title={capability?.reason??''} onClick={()=>{onChange({...value,permissionMode:id});setOpen(false);button.current?.focus();}}><span>{t(label)}{selected===id?' ✓':''}</span><small>{capability?.reason??t(descriptionKeys[id])}</small></button>;})}</div>:null}</div>
    {(value.model||value.effort||value.permissionMode)?<span className="muted small">{home?t('session.options.newTask'):t('session.options.nextMessage')}</span>:null}{lastUnavailable?<span className="option-error" role="status">{t('session.options.lastUnavailable')}</span>:null}{catalogNotice?<span className="option-error" role="status">{text(catalogNotice)}</span>:null}{error?<span className="option-error" role="status">{text(msg('session.options.failed',error))}</span>:null}</div>;
}
