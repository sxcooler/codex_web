import {useEffect} from 'react';
import type {AgentCatalog,AgentDescriptor,AgentOperation} from '../harness.ts';
import {agyPermissionModes,isAgyPermissionMode,providerSelection} from '../harness.ts';
import {api,type Json} from './api.ts';
import {whenViewerAvailable} from './viewer.ts';
import {useCatalogReads,type useDemandModelCatalog} from './modelCatalog.ts';
import {useLocale} from './i18n/LocaleProvider.tsx';
import type {Translator} from './i18n/messages.ts';
import {NextTurnPicker,type AdditionalModels,type ModelEffortLookup,type PickerScreen,type PickerModel,type PickerPermission} from './NextTurnPicker.tsx';
import {permissionModeLabel} from './RoundSettings.tsx';
import './AgentViews.css';

export type AgentModelChoice={model?:string;effort?:string};
const agentPreference='codex-web.agent';
const modelPreference=(id:string)=>agentPreference+'.model.'+id;
const fullAcpAttachments=['image','text'] as const;

// Older Web servers omitted operation evidence for the built-in ACP adapter.
export const legacyAcp=(agentId: string | undefined, agent?: AgentDescriptor)=>!agent?.operations&&agentId==='antigravity';

export function acpAttachmentTypes(evidence:AgentOperation|undefined, legacy:boolean):Readonly<NonNullable<AgentOperation['types']>>|undefined{
  if(evidence?.types?.length&&(evidence.state==='supported'||evidence.state==='unknown'))return evidence.types;
  if(legacy&&!evidence)return fullAcpAttachments;
}

export function readAgentPreference(){
  try{return localStorage.getItem(agentPreference)??'';}catch{return '';}
}

export function rememberAgent(id:string){
  try{localStorage.setItem(agentPreference,id);}catch{}
}

export function readAgentModel(id:string):AgentModelChoice{
  try{
    const stored=JSON.parse(localStorage.getItem(modelPreference(id))??'null');
    return {model:typeof stored?.model==='string'?stored.model:undefined,effort:typeof stored?.effort==='string'?stored.effort:undefined};
  }catch{return {};}
}

export function rememberAgentModel(id:string,choice:AgentModelChoice){
  try{localStorage.setItem(modelPreference(id),JSON.stringify(choice));}catch{}
}

const catalogQuery=(path:string,query:string)=>path+(path.includes('?')?'&':'?')+query;

export const modelDiscovery=(agentId?:string,agent?:AgentDescriptor)=>
  agent?.operations?.models?.discovery===true||legacyAcp(agentId,agent);
const allowedModelDiscovery=(agent:AgentDescriptor)=>!agent.configured&&(agent.view==='native'||modelDiscovery(agent.id,agent));
const modelsUnavailable=(agent:AgentDescriptor)=>['unsupported','unavailable'].includes(agent.operations?.models?.state??'');

export function useAgentCatalogs(scope:string){
  const {results,load,invalidate}=useCatalogReads<AgentCatalog>(scope);
  return (path?:string,read=api,discovery=false)=>{
    const key=path&&JSON.stringify([path,discovery]);
    const request=(action:'open'|'refresh'|'verify')=>{
      if(!path||!key)return;
      const url=discovery?catalogQuery(path,action==='verify'?'mode=session':
        'mode=discovery'+(action==='refresh'?'&refresh='+Date.now():'')):path;
      load(key,async signal=>{
        const value=await read(url,undefined,signal,discovery&&action!=='verify'?'passive':'foreground');
        return !value?.deferred&&Array.isArray(value?.models)?value as AgentCatalog:undefined;
      },action!=='open',action==='verify');
    };
    return {...(key?results.get(key):undefined),open:()=>request('open'),retry:()=>request('refresh'),
      invalidate:()=>{if(key)invalidate(key);},verify:discovery&&path?()=>request('verify'):undefined,
      effortCatalog:path?{path,read,scope}:undefined};
  };
}

export function useAgentModels(agentId:string|undefined,projectId?:string,
  conversation?:{path:string;read:typeof api},scope='',discovery=legacyAcp(agentId),readOnView=true){
  const path=agentId?conversation?.path??agentCatalogPath(agentId,projectId):undefined;
  const read=conversation?.read??api;
  const models=useAgentCatalogs(scope)(path,read,discovery);
  useEffect(()=>readOnView&&path?whenViewerAvailable(models.open):undefined,[readOnView,path,scope,read,discovery]);
  return models;
}

export const agentModelSelection=providerSelection;

export function agentCatalogPath(agentId:string,projectId?:string){
  return '/agents/'+encodeURIComponent(agentId)+'/models'+(projectId?'?projectId='+encodeURIComponent(projectId):'');
}

function nativeModeLabel(t:Translator,catalog:AgentCatalog|undefined){
  const mode=catalog?.nativePermissions?.session?.modeId??catalog?.sessionDetails?.mode?.selected;
  if(mode)return catalog?.sessionDetails?.mode?.available.find(item=>item.id===mode)?.label??mode;
  return t('round.unverified');
}

export function editorPickerPermission(t:Translator,catalog?:AgentCatalog,agentId?:string,mode?:string,select?:PickerPermission['select']):PickerPermission{
  if(select){
    const selected=isAgyPermissionMode(mode)?mode:'auto';
    const descriptions={ask:'agents.permissions.askHint','accept-edits':'agents.permissions.editHint',
      auto:'agents.permissions.autoHint','full-access':'agents.permissions.fullHint'} as const;
    return {selected,select,label:permissionModeLabel(t,selected),fullAccessWarning:t('agents.permissions.fullHint'),
      options:agyPermissionModes.map(id=>({id,label:permissionModeLabel(t,id),description:t(descriptions[id]),available:true}))};
  }
  const selected=catalog?.defaultPermissionMode??(legacyAcp(agentId)?'native':'prompt');
  const native=selected==='native';
  const evidence=catalog?.nativePermissions;
  const label=native?t(evidence?.session?.autoConfirmed?'agents.permissions.auto':'agents.permissions.inherit'):t('round.perItem');
  const sharedPreset=evidence?.project.preset??evidence?.app.preset;
  const note=native?sharedPreset==='auto'&&!evidence?.session?.autoConfirmed
    ?t('agents.permissions.appAuto',nativeModeLabel(t,catalog))
    :t('agents.permissions.cliMode',nativeModeLabel(t,catalog)):undefined;
  return {label,selected,note,options:[{id:selected,label,description:t('round.scopeUnknown'),available:true}]};
}

function listedModels(catalog:AgentCatalog,agentId:string,agentLabel:string,t:Translator,effortCatalog?:ModelEffortLookup):PickerModel[]{
  const entries:PickerModel[]=catalog.models.map(model=>{
    const current=model.id===catalog.defaultModel;
    const effortLookup=(catalog.operations?catalog.operations.models?.discovery:legacyAcp(agentId))&&!current&&model.efforts===undefined&&effortCatalog
      ? {...effortCatalog,manual:true,path:catalogQuery(effortCatalog.path,'mode=session&model='+encodeURIComponent(model.id))}
      : undefined;
    return {...model,agentId,agentLabel,effortLookup,defaultEffort:current?catalog.defaultEffort:undefined};
  });
  for(const candidate of catalog.discovery?.candidates??[]){
    entries.push({agentId,id:candidate.id,agentLabel,disabled:true,label:t(
      candidate.availability==='cli-only'?'agents.cliOnlyModel':'agents.unverifiedModel',candidate.label)});
  }
  return entries;
}

// Opening another provider's directory is informational until the user chooses a row and effort.
export function useAdditionalModelCatalogs({
  agents,agentId,catalogs,catalogPath,choose,reload,native,
}:{
  agents:AgentDescriptor[]|null;
  agentId?:string;
  catalogs:ReturnType<typeof useAgentCatalogs>;
  catalogPath:(agentId:string)=>string|undefined;
  choose:AdditionalModels['choose'];
  reload:()=>void;
  native?:ReturnType<typeof useDemandModelCatalog>;
}):AdditionalModels{
  const {t}=useLocale();
  const entries:PickerModel[]=[],actions:AdditionalModels['actions']=[],openers:(()=>void)[]=[];
  for(const agent of agents??[]){
    if(agent.id===agentId)continue;
    const path=catalogPath(agent.id);
    if(!agent.available||!path)continue;
    if(modelsUnavailable(agent)){
      entries.push({agentId:agent.id,label:t('round.nativeDefaultModel',agent.label)});
      continue;
    }
    const discovery=modelDiscovery(agent.id,agent);
    const state=catalogs(path,api,discovery);
    const nativeState=agent.view==='native'?native:undefined;
    if(allowedModelDiscovery(agent))openers.push(nativeState?.open??state.open);
    if(nativeState?.value){
      entries.push(...nativeState.value.data.filter(model=>!model.hidden).map(model=>{
        const id=model.model??model.id;
        return {id,agentId:agent.id,agentLabel:agent.label,label:model.displayName??id,defaultEffort:model.defaultReasoningEffort,
          efforts:(model.supportedReasoningEfforts??[]).map((item:Json|string)=>typeof item==='string'?item:item.reasoningEffort??item.effort).filter(Boolean)};
      }));
    }else if(state.catalog)entries.push(...listedModels(state.catalog,agent.id,agent.label,t,state.effortCatalog));
    if(discovery&&!state.catalog?.models.length)entries.push({agentId:agent.id,label:t('round.nativeDefaultModel',agent.label)});
    if(nativeState?.loading||state.loading)actions.push({id:'loading-'+agent.id,disabled:true,run:()=>{},label:state.verifying?
      t('agents.verifyingSession'):t('round.loadingAgentModels',agent.label)});
    else if(discovery&&state.verify){
      if(!state.catalog||state.error||state.catalog.discovery?.failure)
        actions.push({id:agent.id,run:state.retry,label:t('round.retryAgentModels',agent.label)});
      if(state.error||state.catalog?.discovery?.failure||state.catalog?.discovery?.candidates.length)
        actions.push({id:'verify-'+agent.id,run:state.verify,label:t('agents.verifySession')});
    }
    else if(!state.catalog&&!nativeState?.value&&!discovery)actions.push({id:agent.id,run:nativeState?.retry??state.retry,
      label:t(state.error?'round.retryAgentModels':'round.loadAgentModels',agent.label)});
    if(state.catalog&&!state.catalog.models.length&&!discovery)entries.push({agentId:agent.id,label:t('round.nativeDefaultModel',agent.label)});
  }
  if(agents&&!agents.some(agent=>agent.id===agentId&&agent.available)){
    actions.push({id:'refresh-agents',label:t('common.refresh'),run:reload});
  }
  return {entries,actions,choose,open:()=>{for(const open of openers)open();}};
}

export function AgentTurnPicker({
  agentId,agentLabel,state,value,current,permission,additional,onChange,onOpen,disabled,hidden,controls,
}:{
  agentId:string;
  agentLabel:string;
  state:Pick<ReturnType<typeof useAgentModels>,'catalog'|'error'|'retry'|'effortCatalog'|'open'>&
    Partial<Pick<ReturnType<typeof useAgentModels>,'loading'|'verifying'|'verify'>>;
  value:AgentModelChoice;
  current?:AgentModelChoice;
  controls?:AgentCatalog;
  permission:PickerPermission;
  additional?:AdditionalModels;
  onChange:(value:AgentModelChoice)=>void;
  onOpen?:(screen:PickerScreen)=>void;
  disabled?:boolean;
  hidden?:boolean;
}){
  const {t}=useLocale(),{catalog,error,retry,effortCatalog,verify,loading,verifying}=state;
  const resolved=agentModelSelection(catalog,value,current);
  const entries=catalog?listedModels(catalog,agentId,agentLabel,t,effortCatalog):[];
  const cliCurrent=!current?.model&&!value.model&&value.effort===undefined?catalog?.discovery?.current:undefined;
  const cliLabel=catalog?.models.find(item=>item.id===cliCurrent?.model)?.label;
  const defaultLabel=t(current?.model&&(!catalog||catalog.models.some(item=>item.id===current.model))?
    'round.currentAgentModel':'round.nativeDefaultModel',agentLabel);
  const defaultOption={agentId,label:defaultLabel};
  // Explicit inheritance remains usable when an old model has disappeared.
  if(catalog&&(!current?.model||!resolved.missingModel||!!catalog.defaultModel))entries.push(defaultOption);
  const recorded=current?.model===resolved.model?controls?.models.find(item=>item.id===resolved.model):undefined;
  const currentLookup=resolved.model&&effortCatalog&&verify?{
    ...effortCatalog,manual:true,path:catalogQuery(effortCatalog.path,'mode=session&model='+encodeURIComponent(resolved.model)),
  }:undefined;
  const selected=entries.find(item=>item.id===resolved.model&&!item.disabled)??{
    agentId,id:resolved.model,label:recorded?.label??resolved.model??defaultLabel,efforts:recorded?.efforts,
    effortLookup:recorded?.efforts===undefined?currentLookup:undefined,
  };
  const choose=(item:PickerModel,effort?:string)=>{
    if(item.agentId!==agentId){additional?.choose(item,effort);return;}
    const baseline=current?.model&&entries.some(option=>option.id===current.model&&!option.disabled);
    const nextModel=item.id??(current?.model&&!baseline?catalog?.defaultModel:undefined);
    // An explicit replacement can use a native default even when the provider lists no reasoning choices.
    const useDefault=!!(current?.effort&&nextModel&&(nextModel!==current.model||resolved.missingEffort)&&effort===undefined);
    onChange({model:nextModel,effort:useDefault?'':effort===''&&!current?.model?undefined:effort});
  };
  const failure=catalog?.discovery?.failure;
  const nativeCatalog=controls?.nativePermissions?.session||controls?.sessionDetails?.mode?.selected?controls:
    catalog?.sessionDetails||catalog?.nativePermissions?catalog:controls;
  const permissionHelp=nativeCatalog&&(nativeCatalog.nativePermissions||nativeCatalog.sessionDetails?.mode?.selected||nativeCatalog.sessionDetails?.commands?.length)
    ?<NativeSessionDetails catalog={nativeCatalog} nextTurn={permission.label}/>:undefined;
  const missing=resolved.missingModel||resolved.missingEffort;
  const actions:AdditionalModels['actions']=[...additional?.actions??[]];
  if(loading)actions.push({id:'loading-current',label:t(verifying?'agents.verifyingSession':'agents.modelsPending'),disabled:true,run:()=>{}});
  if(!loading&&effortCatalog&&(!catalog||error||failure||verify))actions.push({id:'refresh-current',label:verify?t('agents.refreshModels'):t('common.refresh'),run:retry});
  if(!loading&&verify&&(error||failure||missing||catalog?.discovery?.candidates.length))
    actions.push({id:'verify-current',label:t('agents.verifySession'),run:verify});
  return <>
    <NextTurnPicker model={cliLabel?{...selected,label:t('agents.cliCurrentModel',cliLabel)}:selected}
      effort={resolved.effort??cliCurrent?.effort??(selected.efforts?.length===1?selected.efforts[0]:undefined)}
      entries={[...entries,...additional?.entries??[]]} actions={actions}
      permission={permission} permissionHelp={permissionHelp} choose={choose} onOpen={screen=>{
        onOpen?.(screen);
        if(screen==='models'){state.open();additional?.open?.();}
      }} disabled={disabled} hidden={hidden}/>
    {!hidden&&!loading&&(error||failure||missing)?
      <span className="agent-option-notice small" role="status">{failure?t(
        failure==='not-installed'?'agents.modelsNotInstalled':failure==='unsupported-version'?'agents.modelsVersion':
          failure==='not-signed-in'?'agents.modelsLogin':'agents.modelsFailed'):
        resolved.missingModel?t(catalog?.discovery?.source==='cli'?'agents.modelUnverified':'agents.modelMissing',resolved.model!):
          resolved.missingEffort?t('agents.effortMissing',resolved.missingEffortValue!):t('agents.modelsFailed')}</span>:null}
  </>;
}

function NativeSessionDetails({catalog,nextTurn}:{catalog:AgentCatalog;nextTurn:string}){
  const {t}=useLocale();
  const details=catalog.sessionDetails,evidence=catalog.nativePermissions;
  const current=details?.mode?.available.find(mode=>mode.id===details.mode?.selected);
  return <div className="next-turn-help-content">
    <dl><dt>{t('agents.permissions.session')}</dt><dd>{nativeModeLabel(t,catalog)}
      {evidence?.session?.source==='cli-settings'?<div className="muted small">{t('agents.permissions.cliApplied')}</div>:null}</dd>
      <dt>{t('agents.permissions.nextTurn')}</dt><dd>{nextTurn}</dd></dl>
    <p className="muted small">{t('agents.nativeSessionModeLocked')}</p>
    {evidence?<details><summary>{t('agents.permissions.sources')}</summary><ul>{(['app','cli','project'] as const).map(source=>{
      const row=evidence[source];
      return <li key={source}><strong>{t('agents.permissions.source',source)}</strong>{' · '}
        {row.preset?t('agents.permissions.preset',row.preset):t('agents.permissions.state',row.state)}
        {row.categories.length?<div className="muted small">{t('agents.permissions.categories',row.categories.join(', '))}</div>:null}
      </li>;
    })}{evidence.app.categories.length||evidence.project.categories.length?<li>{t('agents.permissions.desktopRules')}</li>:null}
      <li>{t('agents.permissions.approvals')}</li></ul></details>:null}
    {details?.mode?.available.length?<details><summary>{t('agents.permissions.modes')}</summary>
      <ul>{details?.mode?.available.map(mode=><li key={mode.id}>
        <strong>{mode.label}</strong>{mode.id===current?.id?' · '+t('agents.current'):''}
        {mode.description?<div className="muted small">{mode.description}</div>:null}
      </li>)}</ul></details>:null}
    {details?.commands?.length?<details><summary>{t('agents.nativeCommands')}</summary><p className="muted small">{t('agents.nativeCommandsHelp')}</p>
      <ul>{details.commands.map(command=><li key={command.name}><code>/{command.name}</code>
        {command.description?<div className="muted small">{command.description}</div>:null}
      </li>)}</ul></details>:null}
  </div>;
}

export function AgentModelOptions({state,value,current,onChange,disabled=false}:{state:ReturnType<typeof useAgentModels>;value:AgentModelChoice;current?:AgentModelChoice;onChange:(choice:AgentModelChoice)=>void;disabled?:boolean}){
  const {t}=useLocale();
  const {catalog,error,retry,verify,loading}=state;
  const {model,entry,missingModel,missingEffort,missingEffortValue}=agentModelSelection(catalog,value,current);
  const efforts=entry?.efforts??[];
  const keepModel=current?.model&&catalog?.models.some(model=>model.id===current.model);
  const baselineId=keepModel?current?.model:catalog?.defaultModel;
  const defaultLabel=catalog?.models.find(model=>model.id===baselineId)?.label??baselineId;
  const inheritEffort=current?.model===model&&value.effort===undefined&&!missingEffort?current?.effort:undefined;
  const modelLabel=keepModel?t('agents.current'):t('agents.default');
  const chosenModel=value.model??(missingModel?model??'':'');
  const chosenEffort=value.effort??missingEffortValue??'';
  return <div className="turn-options agent-model-options">
    <label>{t('session.model')}<select aria-label={t('session.model')} value={chosenModel} disabled={disabled||!catalog||(!catalog.models.length&&!missingModel)}
      onChange={event=>onChange({model:event.target.value||(current?.model&&!keepModel?catalog?.defaultModel:undefined)})}>
      <option value="">{defaultLabel?`${modelLabel} · ${defaultLabel}`:modelLabel}</option>
      {chosenModel&&(missingModel||!catalog)?<option value={chosenModel} disabled>{chosenModel}</option>:null}
      {catalog?.models.map(model=><option key={model.id} value={model.id}>{model.label}</option>)}
    </select></label>
    {efforts.length||value.effort!==undefined||inheritEffort||missingEffort?<label>{t('session.effort')}<select aria-label={t('session.effort')} value={chosenEffort}
      disabled={disabled||!catalog||(!efforts.length&&!value.effort&&!missingEffort)}
      onChange={event=>onChange({...value,effort:event.target.value||(current?.model?'':undefined)})}>
      <option value="">{inheritEffort?`${t('agents.current')} · ${inheritEffort}`:t(current?.model?'agents.modelDefaultEffort':'agents.default')}</option>
      {chosenEffort&&!efforts.includes(chosenEffort)?<option value={chosenEffort} disabled>{chosenEffort}</option>:null}
      {efforts.map(effort=><option key={effort} value={effort}>{effort}</option>)}
    </select></label>:null}
    {error||missingModel||catalog?.discovery?.failure?<div className="agent-option-notice small" role="status">
      {missingModel?t(catalog?.discovery?.source==='cli'?'agents.modelUnverified':'agents.modelMissing',chosenModel):t('agents.modelsFailed')}
      <button type="button" className="quiet" disabled={loading} onClick={retry}>{t('common.refresh')}</button>
      {verify?<button type="button" className="quiet" disabled={loading} onClick={verify}>{t('agents.verifySession')}</button>:null}
    </div>:!catalog?<span className="muted small" role="status">{t('agents.modelsPending')}</span>:missingEffort?<span className="agent-option-notice small" role="status">{t('agents.effortMissing',missingEffortValue!)}</span>:null}
  </div>;
}
