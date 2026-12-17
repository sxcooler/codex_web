import { fail,type GitContext } from './context.ts';

// Fetch never creates or overwrites local tags. Inspect advertised tips separately, including
// peeled annotated tags. If a tip isn't locally traversable, sharing remains unconfirmed.
export async function publishedTips(c:GitContext,remote:string){
  const [advertised,tracking]=await Promise.all([
    c.git(['ls-remote','--symref','--',remote,'HEAD','refs/heads/*','refs/tags/*'],{timeout:30_000}),
    c.git(['for-each-ref','--format=%(objectname)%09%(refname)%09%(symref)','refs/remotes/'+remote+'/']),
  ]);
  const seen=new Map<string,string>(),targets=new Map<string,string>();
  let defaultBranch='';
  for(const entry of advertised.split(/\r?\n/).filter(Boolean)){
    const [id,ref]=entry.split('\t');
    if(ref==='HEAD'){
      if(id.startsWith('ref: refs/heads/'))defaultBranch=id.slice('ref: refs/heads/'.length);
      continue;
    }
    if(!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(id)||!/^refs\/(?:heads|tags)\//.test(ref))fail('Remote advertisement could not be verified.');
    if(ref.startsWith('refs/heads/'))targets.set('refs/remotes/'+remote+'/'+ref.slice(11),id);
    const key=ref.replace(/\^\{\}$/,'');
    if(!seen.has(key)||key!==ref)seen.set(key,id);
  }
  for(const entry of tracking.split(/\r?\n/).filter(Boolean)){
    const [id,ref,symbolic]=entry.split('\t');
    if(symbolic)continue;
    if(targets.get(ref)!==id)fail('Remote changed during fetch. Fetch again.');
    targets.delete(ref);
  }
  if(targets.size)fail('Remote tracking refs are incomplete.');
  const tips=[...new Set(seen.values())];
  if(tips.length){
    const types=await c.git(['cat-file','--batch-check=%(objecttype)'],{input:tips.join('\n')+'\n'});
    const rows=types.trimEnd().split(/\r?\n/);
    if(rows.length!==tips.length||rows.some(type=>!['commit','blob','tree'].includes(type)))fail('Remote history is incomplete.');
    return {defaultBranch,tips:tips.filter((_,i)=>rows[i]==='commit')};
  }
  return {defaultBranch,tips};
}
