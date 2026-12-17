import codexBlossom from './assets/codex-blossom.svg?no-inline';

export function SessionAgentIcon({id,label,hint}:{id?:string;label:string;hint?:string}){
  return <span className="session-agent-icon" role={hint?'img':undefined} aria-label={hint} title={hint} aria-hidden={hint?undefined:true}>
    {id==='codex'?<img src={codexBlossom} width={16} height={16} alt=""/>
      :id==='antigravity'?<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M2 15c4 0 4.5-11 8-11s4 11 8 11"/>
      </svg>
      :[...label][0]?.toUpperCase()}
  </span>;
}
