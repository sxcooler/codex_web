import type {MessageKey} from './i18n/messages.ts';
import {useLocale} from './i18n/LocaleProvider.tsx';
import {msg,type UiText} from './i18n/text.ts';
import {useEffect,useRef,useState} from 'react';
import {api,type Json} from './api.ts';
import {whenViewerAvailable} from './viewer.ts';
import {followsLastTask} from './turnSettings.ts';
import {useLastTaskSettings} from './lastTaskSettings.ts';
import {useDemandModelCatalog} from './modelCatalog.ts';
import {NextTurnPicker,type AdditionalModels,type PickerModel,type PickerScreen} from './NextTurnPicker.tsx';
export type TurnSettings={model?:string;effort?:string;permissionMode?:string};
const labelKeys:Record<string,MessageKey>={ask:'session.permission.ask','auto-review':'session.permission.auto','full-access':'session.permission.full',custom:'session.permission.custom'};
const descriptionKeys:Record<string,MessageKey>={ask:'session.permission.askDescription','auto-review':'session.permission.autoDescription','full-access':'session.permission.fullDescription',custom:'session.permission.customDescription'};
const noModels:Json[]=[];
export function TurnOptions({refreshKey=0,value,onChange,projectId,permissions,effectiveModel,effectiveEffort,disabled=false,hidden=false,onCatalogRead,onError,additional,onOpen,onSelectionBlocked,modelState,modelScope}:{refreshKey?:number;value:TurnSettings;onChange:(next:TurnSettings)=>void;projectId?:string;permissions?:Json;effectiveModel?:string|null;effectiveEffort?:string|null;disabled?:boolean;hidden?:boolean;onCatalogRead?:(read:Promise<Json>)=>void;onError?:(error:UiText)=>void;additional?:AdditionalModels;onOpen?:(screen:PickerScreen)=>void;onSelectionBlocked?:(blocked:boolean)=>void;modelState?:ReturnType<typeof useDemandModelCatalog>;modelScope?:string}){
  const {t,text}=useLocale();
  const ownModels=useDemandModelCatalog(modelScope??projectId??'');
  const {value:modelCatalog,notice:modelIssue,loading:refreshing,retry:refreshModels,open:openModels,refreshed}=modelState??ownModels;
  const models=modelCatalog?.data??noModels;
  const {lastUsed,unavailable:lastUnavailable}=useLastTaskSettings();
  const [catalog,setCatalog]=useState<Json>({}),[error,setError]=useState<UiText>('');
  const initialized=useRef(false),previousProject=useRef(projectId);
  useEffect(()=>{onError?.(error?msg('session.options.failed',error):'');},[error,onError]);
  useEffect(()=>{
    let disposed=false;
    const unwatch=whenViewerAvailable(()=>{
      const mode=initialized.current&&previousProject.current===projectId?'passive':'foreground';
      initialized.current=true;previousProject.current=projectId;
      const read=api('/permission-modes'+(projectId?'?projectId='+encodeURIComponent(projectId):''),undefined,undefined,mode);
      onCatalogRead?.(read);
      void read.then(result=>{if(!disposed&&!result.deferred){setCatalog(result);setError('');}}).catch(e=>{if(!disposed)setError(e);});
    });
    return()=>{disposed=true;unwatch();};
  },[projectId,refreshKey,onCatalogRead]);
  const effective=permissions?(permissions.sandbox?.type==='dangerFullAccess'&&permissions.approvalPolicy==='never'?'full-access':permissions.sandbox?.type==='workspaceWrite'&&permissions.approvalPolicy==='on-request'?(permissions.approvalsReviewer==='auto_review'?'auto-review':permissions.approvalsReviewer==='user'?'ask':'custom'):'custom'):typeof catalog.current==='string'?catalog.current:catalog.defaultMode??'custom';
  const unverified=effectiveModel!==undefined&&!permissions&&!value.permissionMode;
  const inherited=!value.permissionMode&&!permissions&&!(catalog.modes??[]).some((m:Json)=>m.id===effective&&m.available);
  const home=effectiveModel===undefined,current=home?catalog.model??models.find(m=>m.isDefault)?.model:effectiveModel;
  const selected=value.permissionMode??(unverified?undefined:effective);
  const following=home&&followsLastTask(value);
  const previous=following?lastUsed:null;
  const chosenModel=value.model??previous?.model??current??'';
  const model=models.find(m=>(m.model??m.id)===chosenModel);
  const inheritModel=home&&Object.hasOwn(value,'model')&&!value.model;
  const inheritEffort=home&&Object.hasOwn(value,'effort')&&!value.effort;
  const displayModel=inheritModel?'':chosenModel;
  const expectedModel=value.model??(home?previous?.model:effectiveModel);
  const missingModel=expectedModel && expectedModel===displayModel && !model && modelCatalog?.source?.readAt ? expectedModel : null;
  const catalogNotice=modelIssue || (missingModel?msg(value.model?'session.models.reselect':'session.models.missingSelection',missingModel):'');
  const sameModelEffort=home?catalog.effort:effectiveEffort;
  const defaultEffort=(chosenModel===current?sameModelEffort:undefined)??model?.defaultReasoningEffort;
  const displayEffort=inheritEffort?'':value.effort??(previous?previous.effort:defaultEffort)??'';

  const permissionLabel=unverified?t('session.permission.unverified'):inherited&&!value.permissionMode?t('session.permission.inherited'):(labelKeys[selected??'']?t(labelKeys[selected??'']):t('session.permission.missing'));
  const modes:Array<Json>=catalog.modes??[];
  const inheritedModel:PickerModel={agentId:'codex',label:t('session.options.inherit',home?t('session.options.inheritConfig'):t('session.options.inheritSession'))};
  const options:PickerModel[]=models.map(option=>{
    const id=option.model??option.id;
    return {agentId:'codex',agentLabel:'Codex',id,label:option.displayName??id,defaultEffort:option.defaultReasoningEffort,
      efforts:(option.supportedReasoningEfforts??[]).map((item:Json|string)=>typeof item==='string'?item:item.reasoningEffort??item.effort).filter(Boolean)};
  });
  const currentModel:PickerModel=options.find(option=>option.id===chosenModel)??(chosenModel?{agentId:'codex',id:chosenModel,label:chosenModel}:inheritedModel);
  const invalidEffort=!!(value.effort&&model&&currentModel.efforts?.length&&!currentModel.efforts.includes(value.effort));
  const selectionBlocked=invalidEffort||!!(value.model&&missingModel);
  useEffect(()=>{onSelectionBlocked?.(selectionBlocked);},[onSelectionBlocked,selectionBlocked]);
  return <div className="codex-turn-options" hidden={hidden} data-shows-last-used={!!displayModel&&displayModel===lastUsed?.model||undefined}>
    <NextTurnPicker model={currentModel} effort={displayEffort||defaultEffort||undefined}
      entries={[...options,inheritedModel,...additional?.entries??[]]}
      actions={[...additional?.actions??[],{id:'refresh',label:t(refreshing?'session.options.refreshing':'session.options.refreshModels'),disabled:refreshing,run:refreshModels}]}
      permission={{label:permissionLabel,selected,note:unverified?t('session.permission.unverifiedHint'):undefined,
        options:Object.entries(labelKeys).map(([id,label])=>{
          const capability=modes.find(mode=>mode.id===id);
          return {id,label:t(label),available:capability?.available??capability?.enabled??false,description:capability?.reason??t(descriptionKeys[id])};
        }),select:permissionMode=>onChange({...value,permissionMode})}}
      choose={(item,effort)=>{
        if(item.agentId!=='codex'){additional?.choose(item,effort);return;}
        onChange({...value,model:item.id,effort:effort||undefined});
      }} onOpen={screen=>{
        onOpen?.(screen);
        if(screen==='models'){openModels();additional?.open?.();}
      }} disabled={disabled} hidden={hidden}/>
    {!catalogNotice&&refreshed?<span className="model-notice" role="status">{t('session.models.refreshed')}</span>:null}
    {lastUnavailable?<span className="option-error" role="status">{t('session.options.lastUnavailable')}</span>:null}
    {catalogNotice?<span className="option-error" role="status">{text(catalogNotice)}</span>:null}
    {invalidEffort?<span className="option-error" role="status">{t('agents.effortMissing',value.effort!)}</span>:null}
    {error?<span className="option-error" role="status">{text(msg('session.options.failed',error))}</span>:null}
  </div>;
}
