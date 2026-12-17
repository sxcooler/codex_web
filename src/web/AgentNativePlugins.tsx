import {useEffect,useState} from 'react';
import {api} from './api.ts';
import {useLocale} from './i18n/LocaleProvider.tsx';
import type {AgentDescriptor} from '../harness.ts';

type NativePlugin={name:string;version?:string;enabled?:boolean};

export function AgentNativePlugins({agent}:{agent?:AgentDescriptor}={}){
  const {t,text}=useLocale();
  const [open,setOpen]=useState(false),[revision,reload]=useState(0);
  const [plugins,setPlugins]=useState<NativePlugin[]>(),[failed,setFailed]=useState<unknown>();
  useEffect(()=>{
    if(!open)return;
    const controller=new AbortController();
    setFailed(undefined);
    void api('/agents/'+encodeURIComponent(agent?.id??'antigravity')+'/plugins',undefined,AbortSignal.any([controller.signal,AbortSignal.timeout(12_000)])).then(value=>{
      if(value.kind!=='adapter_native'||!Array.isArray(value.plugins)||!value.plugins.every((item:NativePlugin)=>typeof item?.name==='string'))throw new Error('Invalid native plugin catalog');
      if(!controller.signal.aborted)setPlugins(value.plugins);
    }).catch(error=>{if(!controller.signal.aborted)setFailed(error);});
    return ()=>controller.abort();
  },[agent?.id,open,revision]);
  return <details className="agent-native-plugins settings-card" onToggle={event=>setOpen(event.currentTarget.open)}>
    <summary>{agent&&agent.id!=='antigravity'?t('agents.plugins.providerTitle',agent.label):t('agents.plugins.title')}</summary>
    <div className="agent-native-plugins-body">
      <p className="muted small">{t(agent&&agent.id!=='antigravity'?'agents.plugins.providerScope':'agents.plugins.scope')}</p>
      {failed?<div className="notice error" role="alert">{t('agents.plugins.failed')}{failed instanceof Error?<p>{text(failed)}</p>:null}</div>:!plugins?<p className="muted small" role="status">{t('extensions.loading')}</p>:null}
      {plugins?.length?<ul>{plugins.map((plugin,index)=><li key={`${plugin.name}:${index}`}>
        <strong>{plugin.name}</strong>{plugin.version?<code>{plugin.version}</code>:null}
        <span className="muted small">{t(plugin.enabled===true?'extensions.enabled':plugin.enabled===false?'extensions.disabled':'extensions.unknown')}</span>
      </li>)}</ul>:plugins&&!failed?<p className="muted" role="status">{t('agents.plugins.empty')}</p>:null}
      {plugins||failed?<button type="button" onClick={()=>reload(value=>value+1)}>{t('common.refresh')}</button>:null}
    </div>
  </details>;
}
