import {useEffect,useState} from 'react';
import type {AdapterId} from '../harness.ts';
import {api} from './api.ts';
import {HarnessTime} from './HarnessEvidence.tsx';
import {useLocale} from './i18n/LocaleProvider.tsx';

const adapters=['codex','antigravity','local'] as const;
const admissionKeys={
  binary_unavailable:'harness.coverage.binary',
  native_checks_at_dispatch:'harness.coverage.native',
  managed_identity_required:'harness.coverage.managed',
  policy_unavailable:'harness.coverage.policy',
  sandbox_checked_at_dispatch:'harness.coverage.sandbox',
} as const;
type Probe={id:Exclude<AdapterId,'human'>;checkedAt:string;version:string|null;admission:keyof typeof admissionKeys};
type Dispatch={adapter:Probe['id'];backgroundLimit:number;active:number;reason?:'foreground'|'quota'|'uncertain'|'occupied';retryAt?:number};

export function HarnessCoverage(){
  const {t}=useLocale(),[coverage,setCoverage]=useState<{adapters:Probe[];dispatch:Dispatch[]}>(),[failed,setFailed]=useState(false);
  const [revision,reload]=useState(0);
  useEffect(()=>{
    const controller=new AbortController();
    async function read(){
      try{
        const value=await api('/harness/v1/adapters',undefined,AbortSignal.any([controller.signal,AbortSignal.timeout(10_000)]));
        if(!Array.isArray(value.adapters))throw new Error('Invalid adapter status');
        if(!controller.signal.aborted){setCoverage({adapters:value.adapters,dispatch:Array.isArray(value.dispatch)?value.dispatch:[]});setFailed(false);}
      }catch{if(!controller.signal.aborted)setFailed(true);}
    }
    void read();
    const timer=window.setInterval(()=>{if(!document.hidden)void read();},60_000);
    return()=>{controller.abort();window.clearInterval(timer);};
  },[revision]);
  return <section className="harness-coverage" aria-labelledby="harness-coverage">
    <div className="harness-section-heading"><h3 id="harness-coverage">{t('harness.coverage')}</h3><button type="button" className="quiet" onClick={()=>reload(value=>value+1)}>{t('harness.coverage.refresh')}</button></div>
    {failed?<p className="notice error" role="alert">{t('harness.coverage.failed')}</p>:null}
    <ul>{adapters.map(id=>{
      const row=coverage?.adapters.find(item=>item.id===id),key=row&&admissionKeys[row.admission];
      const slot=coverage?.dispatch.find(item=>item.adapter===id);
      return <li key={id}><strong>{t(`harness.adapter.${id}`)}{row?.version?` · ${row.version}`:''}</strong>
        <span className="muted small">{key?t(key):t('harness.coverage.unknown')}</span>
        {slot?<span className="muted small">{t('harness.coverage.slots',slot.active,slot.backgroundLimit)}{slot.reason?` · ${t(`harness.coverage.${slot.reason}`)}`:''}</span>:null}
        {slot?.retryAt&&Number.isFinite(slot.retryAt)?<span className="muted small">{t('harness.coverage.retryAt')} <HarnessTime value={new Date(slot.retryAt).toISOString()}/></span>:null}
        {row?.checkedAt?<span className="muted small">{t('harness.coverage.checked')} <HarnessTime value={row.checkedAt}/></span>:null}
      </li>;
    })}</ul>
  </section>;
}
