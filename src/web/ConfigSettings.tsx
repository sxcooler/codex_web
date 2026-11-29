import {useLocale} from './i18n/LocaleProvider.tsx';
import {msg} from './i18n/messages.ts';
import type {UiText} from './i18n/types.ts';
import {useEffect,useLayoutEffect,useRef,useState} from 'react';
import {api,type Json} from './api.ts';
import {whenViewerAvailable} from './viewer.ts';
import {useModelCatalog} from './modelCatalog.ts';
import type {SettingsSnapshot,SettingsValues} from '../codex/settings.ts';
import type {DraftProps,SettingsProject} from './Settings.tsx';

const configKeys=['model','model_reasoning_effort','approval_policy','approvals_reviewer','sandbox_mode','workspaceNetworkAccess','web_search'] as const;
const memoryKeys=['memoriesEnabled','generateMemories','useMemories','allowExternalMemory'] as const;
const allKeys=[...configKeys,'service_tier',...memoryKeys] as const;
const choices={approval_policy:['on-request','never'],approvals_reviewer:['user','auto_review'],sandbox_mode:['read-only','workspace-write','danger-full-access'],web_search:['disabled','cached','live']};
export function ConfigSettings({projects,onDirtyChange,onLeave,actions,mode='config'}:DraftProps&{projects:SettingsProject[];mode?:'config'|'speed'|'memory'}){
 const {t,text}=useLocale();
 const labels:Record<typeof allKeys[number],string>={model:t("settings.field.model"),model_reasoning_effort:t("settings.field.effort"),approval_policy:t("settings.field.approval"),approvals_reviewer:t("settings.field.reviewer"),sandbox_mode:t("settings.field.sandbox"),workspaceNetworkAccess:t("settings.field.network"),web_search:t("settings.field.search"),service_tier:t("settings.field.speed"),memoriesEnabled:t("settings.field.memoriesEnabled"),generateMemories:t("settings.field.generateMemories"),useMemories:t("settings.field.useMemories"),allowExternalMemory:t("settings.field.externalMemory")};
 const display=(value:unknown)=>value===null||value===undefined?t("settings.unset"):typeof value==='boolean'?(value?t("settings.allowed"):t("settings.off")):String(value);
 const keys=mode==='memory'?memoryKeys:mode==='speed'?['service_tier'] as const:configKeys;
 const [project,setProject]=useState(''),[snapshot,setSnapshot]=useState<SettingsSnapshot|null>(null),[draft,setDraft]=useState<Partial<SettingsValues>>({}),[permissions,setPermissions]=useState<Json|null>(null);
 const {value:modelCatalog,notice:modelIssue}=useModelCatalog(mode!=='memory'),models=modelCatalog?.data??[];
 const [error,setError]=useState<UiText>(''),[notice,setNotice]=useState<UiText>(''),[busy,setBusy]=useState(false),[blocked,setBlocked]=useState<'conflict'|'unknown'|null>(null),errorBox=useRef<HTMLDivElement>(null),saving=useRef(false);
 const dirty=Object.keys(draft).length>0;
 useEffect(()=>{if(!notice||typeof notice!=='object'||!('key'in notice)||notice.key!=='settings.config.saved')return;const saved=notice,timer=setTimeout(()=>setNotice(current=>current===saved?'':current),5000);return()=>clearTimeout(timer);},[notice]);
 useLayoutEffect(()=>{onDirtyChange(dirty);return()=>onDirtyChange(false);},[dirty,onDirtyChange]);
 useEffect(()=>{if(error)errorBox.current?.focus();},[error]);
 const query=project?'?projectId='+encodeURIComponent(project):'';
 const read=async(preserve=false,signal?:AbortSignal)=>{
  setBusy(true);setError('');
  try{const [configuration,permission]=await Promise.allSettled([api('/codex/settings'+query,undefined,signal),api('/permission-modes'+query,undefined,signal)]);if(signal?.aborted)return;
   if(configuration.status==='fulfilled'){setSnapshot(configuration.value);if(!preserve)setDraft({});setBlocked(null);if(preserve)setNotice(msg('settings.config.rereadNotice'));}
   if(permission.status==='fulfilled')setPermissions(permission.value);else setPermissions(null);
   const configError=configuration.status==='rejected'?configuration.reason:'',permissionError=permission.status==='rejected'?msg('settings.config.permissionsFailed',permission.reason):'';
   setError(configError||permissionError?msg('settings.config.readFailures',configError,'',permissionError):'');
  }finally{if(!signal?.aborted)setBusy(false);}
 };
 useEffect(()=>{setSnapshot(null);setDraft({});setNotice('');setBlocked(null);const controller=new AbortController();const unwatch=whenViewerAvailable(()=>void read(false,controller.signal));return()=>{unwatch();controller.abort();};},[project]);
 const current=(key:keyof SettingsValues)=>draft[key]??snapshot?.fields[key]?.userValue??null;
 const resolved=(key:keyof SettingsValues)=>current(key)??snapshot?.fields[key]?.effectiveValue??snapshot?.fields[key]?.defaultValue??null;
 const selectedModel=current('model'),effort=current('model_reasoning_effort');
 const model=models.find(m=>m.model===selectedModel),menuModel=model??models.find(m=>m.model===snapshot?.fields.model.effectiveValue);
 const efforts:string[]=(menuModel?.supportedReasoningEfforts??[]).map((e:Json)=>e.reasoningEffort);
 const modelChanged='model'in draft||'model_reasoning_effort'in draft;
 const effective=(key:'model'|'model_reasoning_effort')=>{const field=snapshot?.fields[key];return key in draft&&(!field?.origin||['user','system','packagedDefaults'].includes(field.origin.type))?draft[key]:field?.effectiveValue;};
 const effectiveModel=models.find(m=>m.model===effective('model'));
 const effectiveEffort=effective('model_reasoning_effort')??effectiveModel?.defaultReasoningEffort;
 const pairIssue=selectedModel===null?t("settings.config.missingModel"):effort===null?t("settings.config.missingEffort"):!model?.supportedReasoningEfforts?.some((e:Json)=>e.reasoningEffort===effort)||!effectiveModel?.supportedReasoningEfforts?.some((e:Json)=>e.reasoningEffort===effectiveEffort)?t("settings.config.incompatible"):'';
 const invalidPair=mode==='config'&&modelChanged&&!!pairIssue;
 const writableDraft=Object.keys(draft).every(name=>{const key=name as keyof SettingsValues,field=snapshot?.fields[key];return field?.writable||(key==='workspaceNetworkAccess'&&draft.sandbox_mode==='workspace-write'&&field?.reason==='网络选项仅能在 workspace-write 沙箱下编辑。');});
 const tierModel=model??(snapshot?.fields.model.userValue===null&&snapshot?.fields.model.effectiveValue===null?models.find(m=>m.isDefault):undefined);
 const tierEffective=effectiveModel??(snapshot?.fields.model.effectiveValue===null?models.find(m=>m.isDefault):undefined);
 const tiers=[{value:'default',label:t("settings.tier.standard"),description:t("settings.tier.standardHelp")},...(tierModel?.serviceTiers??[]).filter((tier:Json)=>tier.id!=='default'&&tierEffective?.serviceTiers?.some((other:Json)=>other.id===tier.id)).map((tier:Json)=>({value:tier.id,label:tier.id==='priority'||tier.name==='Fast'?t("settings.tier.fast"):tier.name??tier.id,description:tier.description??''}))];
 const tierIssue=mode==='speed'&&(!tierModel||!tierEffective)?t("settings.tier.missing"):mode==='speed'&&'service_tier'in draft&&!tiers.some(tier=>tier.value===draft.service_tier)?t("settings.tier.unsupported"):'';
 const canSave=!!snapshot?.writable&&!!snapshot.userVersion&&dirty&&!busy&&!blocked&&!invalidPair&&!tierIssue&&writableDraft;
 const edit=(key:keyof SettingsValues,value:string|boolean)=>{setNotice('');setDraft(old=>{const next={...old,[key]:value};if(key==='sandbox_mode'&&value!=='workspace-write')delete next.workspaceNetworkAccess;if(value===snapshot?.fields[key]?.userValue)delete next[key];return next;});};
 const save=async()=>{
  if(!canSave||saving.current)return false;saving.current=true;setBusy(true);setError('');setNotice('');
  try{const result=await api('/codex/settings',{...(project?{projectId:project}:{}),expectedVersion:snapshot!.userVersion,values:draft});setSnapshot(result.snapshot);setDraft({});setNotice(msg("settings.config.saved"));return true;}
  catch(e:any){setError(e);if(e.status===409)setBlocked('conflict');else if(e.status===504||!e.status)setBlocked('unknown');return false;}
  finally{saving.current=false;setBusy(false);}
 };
  const discard=()=>{setDraft({});setNotice('');onDirtyChange(false);};
  actions.current={save,discard};
 const permissionReadonly=!permissions||['approval_policy','approvals_reviewer','sandbox_mode'].some(key=>!snapshot?.fields[key as keyof SettingsValues]?.writable);
 const sandbox=current('sandbox_mode')??snapshot?.fields.sandbox_mode.effectiveValue;
 const permissionEdited=['approval_policy','approvals_reviewer','sandbox_mode','workspaceNetworkAccess'].some(key=>key in draft);
 const preset=!permissionEdited?permissions?.current??'custom':sandbox==='danger-full-access'&&current('approval_policy')==='never'&&current('approvals_reviewer')==='user'?'full-access':sandbox==='workspace-write'&&current('workspaceNetworkAccess')===false&&current('approval_policy')==='on-request'?(current('approvals_reviewer')==='user'?'ask':current('approvals_reviewer')==='auto_review'?'auto-review':'custom'):'custom';
 const presetChange=(id:string)=>{if(id==='custom')return;setNotice('');const values:Partial<SettingsValues>=id==='full-access'?{approval_policy:'never',approvals_reviewer:'user',sandbox_mode:'danger-full-access'}:{approval_policy:'on-request',approvals_reviewer:id==='auto-review'?'auto_review':'user',sandbox_mode:'workspace-write',workspaceNetworkAccess:false};setDraft(old=>{const next={...old,...values};if(id==='full-access')delete next.workspaceNetworkAccess;for(const key of configKeys)if(next[key]===snapshot?.fields[key]?.userValue)delete next[key];return next;});};
 const translations:Record<string,string>={untrusted:t("settings.enum.untrusted"),'on-failure':t("settings.enum.onFailure"),'on-request':t("settings.enum.onRequest"),never:t("settings.enum.never"),user:t("settings.enum.user"),auto_review:t("settings.enum.autoReview"),'read-only':t("settings.readonly"),'workspace-write':t("settings.enum.workspaceWrite"),'danger-full-access':t("settings.enum.fullAccess"),disabled:t("settings.off"),cached:t("settings.enum.cached"),live:t("settings.enum.live"),none:t("settings.enum.none"),minimal:t("settings.enum.minimal"),low:t("settings.enum.low"),medium:t("settings.enum.medium"),high:t("settings.enum.high"),xhigh:t("settings.enum.xhigh")};
 const help:Record<typeof allKeys[number],string>={model:t("settings.help.model"),model_reasoning_effort:t("settings.help.effort"),approval_policy:t("settings.help.approval"),approvals_reviewer:t("settings.help.reviewer"),sandbox_mode:t("settings.help.sandbox"),workspaceNetworkAccess:t("settings.help.network"),web_search:t("settings.help.search"),service_tier:t("settings.help.speed"),memoriesEnabled:t("settings.help.memoriesEnabled"),generateMemories:t("settings.help.generateMemories"),useMemories:t("settings.help.useMemories"),allowExternalMemory:t("settings.help.externalMemory")};
 const fieldWritable=(key:typeof allKeys[number])=>!!snapshot?.fields[key]?.writable||(key==='workspaceNetworkAccess'&&sandbox==='workspace-write'&&draft.sandbox_mode==='workspace-write'&&snapshot?.fields[key]?.reason==='网络选项仅能在 workspace-write 沙箱下编辑。');
 const fieldEditable=(key:typeof allKeys[number])=>fieldWritable(key)&&!(['approval_policy','approvals_reviewer','sandbox_mode','workspaceNetworkAccess'].includes(key)&&permissionReadonly)&&!(key==='workspaceNetworkAccess'&&sandbox!=='workspace-write')&&!(key==='service_tier'&&!!tierIssue)&&!(memoryKeys.includes(key as typeof memoryKeys[number])&&resolved(key)===null);
 const renderField=(key:typeof allKeys[number])=>{
  const field=snapshot!.fields[key];if(!field)return <div key={key} className="settings-row"><div><h4>{labels[key]}</h4><p>{t("settings.field.unavailable")}</p></div></div>;
  const network=key==='workspaceNetworkAccess',boolean=network||memoryKeys.includes(key as typeof memoryKeys[number]);
  const writable=fieldWritable(key),disabled=busy||!fieldEditable(key)||key==='model_reasoning_effort'&&!efforts.length;
  const value=memoryKeys.includes(key as typeof memoryKeys[number])||key==='service_tier'?resolved(key):current(key),shown=value===null?'':String(value);
  const options=key==='model'?models.map(m=>({value:m.model,label:m.displayName??m.model})):key==='model_reasoning_effort'?efforts.map(value=>({value,label:translations[value]??value})):key==='service_tier'?tiers:network?[{value:'false',label:t("settings.off")},{value:'true',label:t("settings.allowed")}]:(choices[key as keyof typeof choices]??[]).map(value=>({value,label:translations[value]??value}));
  const overridden=field.origin&&!['user','system','packagedDefaults'].includes(field.origin.type),isDefault=field.userValue===null&&field.effectiveValue===null&&typeof field.defaultValue==='boolean';
  return <div key={key} className="settings-row settings-field" data-setting={key}><div className="settings-row-copy"><label htmlFor={'setting-'+key}>{labels[key]}</label><p>{key==='service_tier'?tiers.find(t=>t.value===value)?.description||help[key]:help[key]}</p>{isDefault?<p className="settings-field-status">{t('settings.config.defaultStatus',field.defaultValue===true)}</p>:null}{boolean&&value===null?<p className="settings-field-status">{t("settings.unset")}</p>:null}{overridden?<p className="settings-field-status">{t('settings.config.override',field.origin!.type==='project',display(field.effectiveValue))}</p>:null}{!writable?<p className="settings-field-status">{field.reason==='网络选项仅能在 workspace-write 沙箱下编辑。'?t('settings.network.workspaceOnly'):field.reason??t("settings.readonly")}</p>:null}{network&&sandbox!=='workspace-write'?<p className="settings-field-status">{sandbox==='danger-full-access'?t("settings.network.fullAccessHelp"):t("settings.network.inactive")}</p>:null}</div>
   {boolean&&mode==='memory'?<input id={'setting-'+key} type="checkbox" role="switch" checked={value===true} disabled={disabled||value===null} onChange={event=>edit(key,event.target.checked)}/>:<select id={'setting-'+key} disabled={disabled} value={shown} onChange={event=>edit(key,network?event.target.value==='true':event.target.value)}><option value="" disabled>{t("settings.unset")}</option>{shown&&!options.some(o=>o.value===shown)?<option value={shown} disabled>{t('settings.config.unverified',shown)}</option>:null}{options.map(option=><option key={option.value} value={option.value}>{option.label}</option>)}</select>}
  </div>;
 };
 const presetRow=<div className="settings-row"><div><label htmlFor="setting-permission-preset">{t("settings.preset.label")}</label><p>{t("settings.preset.help")}</p></div><select id="setting-permission-preset" value={preset} disabled={busy||permissionReadonly} onChange={event=>presetChange(event.target.value)}><option value="custom">{t("settings.preset.custom")}</option>{[['ask',t("settings.preset.ask")],['auto-review',t("settings.preset.autoReview")],['full-access',t("settings.preset.fullAccess")]].map(([id,label])=><option key={id} value={id} disabled={!permissions?.modes?.find((mode:Json)=>mode.id===id)?.available}>{label}</option>)}</select></div>;
 return <div className="settings-editor">
  {mode==='config'?<div className="settings-context"><label htmlFor="settings-project">{t("settings.config.project")}</label><select id="settings-project" value={project} disabled={busy} onChange={event=>{const value=event.target.value;onLeave(()=>setProject(value));}}><option value="">{t("settings.config.host")}</option>{projects.map(p=><option key={p.id} value={p.id}>{p.name}</option>)}</select><p>{t("settings.config.projectHelp")}</p></div>:null}
  {error?<div ref={errorBox} tabIndex={-1} role="alert" className="notice error">{text(error)}</div>:null}{notice?<p role="status" className="settings-feedback">{text(notice)}</p>:null}
  {mode!=='memory'&&modelIssue?<p role="status" className="notice error">{text(modelIssue)}</p>:null}
  {snapshot?<>{snapshot.supported===false?<p className="notice">{t("settings.config.unsupported")}</p>:null}<form onSubmit={event=>{event.preventDefault();void save();}}>
   {mode==='config'?<><div className="settings-group"><h3>{t("settings.model.title")}</h3><div className="settings-card">{renderField('model')}{renderField('model_reasoning_effort')}</div></div><div className="settings-group"><h3>{t("settings.permissions.title")}</h3><div className="settings-card">{presetRow}{renderField('sandbox_mode')}{renderField('workspaceNetworkAccess')}{renderField('web_search')}<details className="settings-details" open={preset==='custom'}><summary>{t("settings.approval.advanced")}</summary>{renderField('approval_policy')}{renderField('approvals_reviewer')}</details></div></div></>:mode==='speed'?<div className="settings-group"><h3>{t("settings.speed.title")}</h3><div className="settings-card">{renderField('service_tier')}</div><p className="muted small">{t("settings.speed.help")}</p></div>:<div className="settings-group"><h3>{t("settings.memory.title")}</h3><p className="muted small">{t("settings.memory.help")}</p><div className="settings-card">{renderField('memoriesEnabled')}{renderField('allowExternalMemory')}<details className="settings-details"><summary>{t("settings.memory.advanced")}</summary>{renderField('generateMemories')}{renderField('useMemories')}</details></div><p className="muted small">{t("settings.memory.deleteHelp")}</p></div>}
   {invalidPair?<p role="alert" className="notice error">{pairIssue}</p>:null}{tierIssue?<p className="notice">{tierIssue}</p>:null}
   {dirty?<div className="settings-changes"><h3>{t("settings.config.compare")}</h3>{keys.filter(key=>key in draft).map(key=><p key={key}>{labels[key]}：{display(snapshot.fields[key]?.userValue)} → {display(draft[key])}</p>)}</div>:null}
   {dirty||(snapshot.writable&&snapshot.userVersion&&keys.some(fieldEditable))?<div className="settings-save"><span>{dirty?t('settings.config.changed',Object.keys(draft).length):t("settings.unchanged")}</span><div className="actions"><button type="button" disabled={busy||!dirty} onClick={discard}>{t("settings.discard")}</button><button className="primary" disabled={!canSave} aria-busy={busy}>{saving.current?t("settings.saving"):t("settings.config.save")}</button></div></div>:null}
  </form><details className="settings-details settings-config-details"><summary>{t("settings.config.details")}</summary><p className="muted small">{t("settings.config.detailsHelp")}</p><p className="path">{t('settings.config.userFile',snapshot.userFile??t("settings.undetermined"))}</p>{keys.map(key=>{const field=snapshot.fields[key];return field?<div key={key}><h4>{labels[key]}</h4><dl><dt>{t("settings.config.userValue")}</dt><dd>{display(field.userValue)}</dd><dt>{t("settings.config.effectiveValue")}</dt><dd>{display(field.effectiveValue)}</dd>{field.defaultValue!==undefined?<><dt>{t("settings.config.defaultValue")}</dt><dd>{display(field.defaultValue)}</dd></>:null}<dt>{t("settings.config.origin")}</dt><dd>{field.origin?[field.origin.type,field.origin.file,field.origin.profile].filter(Boolean).join(' · '):t("settings.unknown")}</dd></dl></div>:null;})}</details></>:busy?<p role="status">{t("settings.config.loading")}</p>:null}
  <button className="settings-reread" disabled={busy} onClick={()=>void read(dirty)}>{blocked==='unknown'?t("settings.verifyRead"):blocked==='conflict'?t("settings.compareRead"):busy?t("settings.loading"):t("settings.config.reread")}</button>
 </div>;
}
