import {createHash} from 'node:crypto';
import type {AcpReplayFingerprint,AcpReplayGap,AcpReplayObservation,AcpReplayRole} from '../shared/acp-replay.ts';

export const acpReplayEvidenceLimit=128;
const replayGapLimit=64;
export function acpFingerprint(role:AcpReplayRole,text:string):AcpReplayFingerprint{
  return {role,bytes:Buffer.byteLength(text),digest:createHash('sha256').update(text).digest('hex')};
}
const identity=({role,bytes,digest}:AcpReplayFingerprint)=>role+':'+bytes+':'+digest;
export function rememberAcpReplay(old:AcpReplayFingerprint[]|undefined,...entries:AcpReplayFingerprint[]){
  const byDigest=new Map((old??[]).map(entry=>[identity(entry),entry]));
  for(const entry of entries){
    const key=identity(entry);
    byDigest.delete(key);
    byDigest.set(key,entry);
  }
  return [...byDigest.values()].slice(-acpReplayEvidenceLimit);
}

export function mergeAcpReplayGap(old:AcpReplayGap|undefined,added:AcpReplayGap|undefined):AcpReplayGap|undefined{
  if(!added)return old;
  const unique=new Map([...(old?.fragments??[]),...added.fragments].map(entry=>[identity(entry),entry]));
  const limited=old?.limited||added.limited||unique.size>replayGapLimit;
  if(!unique.size&&!limited)return;
  return {fragments:[...unique.values()].slice(0,replayGapLimit),...(limited&&{limited:true})};
}

export function reconcileAcpReplayGap(gap:AcpReplayGap|undefined,known:readonly AcpReplayFingerprint[]):AcpReplayGap|undefined{
  if(!gap)return;
  const verified=new Set(known.map(identity));
  const fragments=gap.fragments.filter(fragment=>!verified.has(identity(fragment)));
  if(fragments.length||gap.limited)return {fragments,...(gap.limited&&{limited:true})};
}

export function observeAcpReplay(observation:AcpReplayObservation,known:AcpReplayFingerprint[]):AcpReplayGap|undefined{
  const fingerprints=new Set(known.map(identity));
  const sizes=new Map<AcpReplayRole,Set<number>>([['user',new Set()],['assistant',new Set()]]);
  for(const entry of known)sizes.get(entry.role)!.add(entry.bytes);
  const fragments:AcpReplayFingerprint[]=[];
  const chunks=observation.chunks;
  for(let start=0;start<chunks.length;){
    const first=chunks[start];
    if(first.messageId){
      let end=start+1;
      while(end<chunks.length&&chunks[end].role===first.role&&chunks[end].messageId===first.messageId)end++;
      const entry=acpFingerprint(first.role,chunks.slice(start,end).map(chunk=>chunk.text).join(''));
      if(!fingerprints.has(identity(entry)))fragments.push(entry);
      start=end;
      continue;
    }
    // Legacy ACP frames may omit an ID. Match only complete chunks of one role, never substrings.
    let text='',matched=0;
    for(let end=start;end<chunks.length&&chunks[end].role===first.role&&!chunks[end].messageId;end++){
      text+=chunks[end].text;
      if(sizes.get(first.role)!.has(Buffer.byteLength(text))&&fingerprints.has(identity(acpFingerprint(first.role,text)))){
        matched=end+1;break;
      }
    }
    if(matched){start=matched;continue;}
    fragments.push(acpFingerprint(first.role,first.text));
    start++;
  }
  return mergeAcpReplayGap(undefined,{fragments,limited:observation.limited});
}
