import {useState} from 'react';
import type {GitCommand,GitPreview} from '../server/git/contracts.ts';
import {useLocale} from './i18n/LocaleProvider.tsx';

type ConflictBlock={start:number;end:number;ours:string;theirs:string;base?:string};
export type ConflictDraft={version?:string;active:number;checked:Record<number,string>;choice?:string;draft?:string;text:string};

function conflictBlocks(text:string){
  const lines=text.match(/[^\n]*\n|[^\n]+$/g)??[];
  const blocks:ConflictBlock[]=[];
  for(let i=0;i<lines.length;i++){
    const start=/^(<{1,})(?: |\r?\n|$)/.exec(lines[i]);
    if(!start)continue;
    const size=start[1].length;
    let end=i+1,base=-1,separator=-1;
    for(;end<lines.length;end++){
      const line=lines[end];
      if(line.startsWith('<'.repeat(size)+' '))break;
      if(line.startsWith('|'.repeat(size)+' '))base=end;
      if(line.trimEnd()==='='.repeat(size))separator=end;
      if(line.startsWith('>'.repeat(size)+' ')||line.trimEnd()==='>'.repeat(size))break;
    }
    if(separator<0||end===lines.length||!lines[end].startsWith('>'.repeat(size)))continue;
    blocks.push({start:i,end,ours:lines.slice(i+1,base<0?separator:base).join(''),
      theirs:lines.slice(separator+1,end).join(''),base:base<0?undefined:lines.slice(base+1,separator).join('')});
    i=end;
  }
  return {lines,blocks};
}

export function GitBranchConflict({path,preview,rebase,busy,review,retained,keepDraft,addToChat}:{
  path:string;preview:GitPreview;rebase:boolean;busy:boolean;review:(command:GitCommand)=>void;addToChat?:(value:string)=>void;
  retained?:ConflictDraft;keepDraft:(value:ConflictDraft)=>void;
}){
  const {locale}=useLocale();
  const zh=locale==='zh-CN';
  const l=(a:string,b:string)=>zh?a:b;
  const same=retained&&retained.version===preview.sourceVersion?retained:undefined;
  const [previous]=useState(retained&&!same?retained:undefined);
  const [active,setActive]=useState(same?.active??0),[checked,setChecked]=useState<Record<number,string>>(same?.checked??{});
  const [choice,setChoice]=useState(same?.choice),[draft,setDraft]=useState(same?.draft);
  const {lines,blocks}=conflictBlocks(preview.result??'');
  const block=blocks[active];
  const ours=l(rebase?'新基底及已重放的提交':'当前侧',rebase?'New base and replayed commits':'Current side');
  const theirs=l(rebase?'正在重放的提交':'传入侧',rebase?'Commit being replayed':'Incoming side');
  const assembled=(choices=checked)=>{
    const pieces=[...lines];
    for(let index=blocks.length-1;index>=0;index--){
      const part=blocks[index],value=choices[index];
      if(value!==undefined)pieces.splice(part.start,part.end-part.start+1,value);
    }
    return pieces.join('');
  };
  const preserve=(change:Partial<ConflictDraft>)=>{
    const next={version:preview.sourceVersion,active,checked,choice,draft,text:'',...change};
    const pending=next.choice===undefined?next.checked:{...next.checked,[next.active]:next.choice};
    keepDraft({...next,text:next.draft??assembled(pending)});
  };
  const selectSide=(side:GitCommand['side'])=>review({action:'resolve',paths:[path],side,sourceVersion:preview.sourceVersion});
  const choose=(value:string)=>{setChoice(value);preserve({choice:value});};
  const move=(next:number)=>{setActive(next);setChoice(checked[next]);if(same)preserve({active:next,choice:checked[next]});};
  const saveBlock=()=>{
    if(choice===undefined)return;
    const updated={...checked,[active]:choice};
    const next=Math.min(active+1,blocks.length-1),pending=updated[next];
    setChecked(updated);
    setDraft(undefined);
    setActive(next);setChoice(pending);
    preserve({checked:updated,active:next,choice:pending,draft:undefined});
  };
  const editorReady=!preview.binary && (draft!==undefined||!block||Object.keys(checked).length===blocks.length);
  const source=(label:string,value:string|undefined,exists=true)=><section className="git-branch-conflict-source">
    <h4>{label}</h4><pre>{value??(exists?l('此版本无法内联显示','This version cannot be shown inline'):l('此侧没有文件','This side has no file'))}</pre>
  </section>;
  return <div className="git-branch-conflict">
    {previous&&<details open><summary>{l('文件已变化，已保留上次草稿','The file changed. Previous draft preserved')}</summary>
      <pre>{previous.text}</pre>
      {!preview.binary&&<button type="button" onClick={()=>{setDraft(previous.text);preserve({draft:previous.text});}}>{l('载入为当前结果草稿','Load as the current result draft')}</button>}
    </details>}
    {block&&!preview.binary&&<div className="git-branch-actions">
      <button type="button" disabled={!active} onClick={()=>move(active-1)}>{l('上一处','Previous conflict')}</button>
      <span aria-live="polite">{active+1} / {blocks.length}</span>
      <button type="button" disabled={active+1===blocks.length} onClick={()=>move(active+1)}>{l('下一处','Next conflict')}</button>
    </div>}
    <div className="git-branch-two-columns">
      {source(ours,block?.ours??preview.ours,preview.oursExists)}
      {source(theirs,block?.theirs??preview.theirs,preview.theirsExists)}
    </div>
    {(block?.base!==undefined||preview.base!==undefined)&&<details><summary>{l('共同基线','Common base')}</summary><pre>{block?.base??preview.base}</pre></details>}
    {block&&!preview.binary&&<>
      <div className="git-branch-actions">
        <button type="button" onClick={()=>choose(block.ours)}>{l('本块使用当前侧','Use current block')}</button>
        <button type="button" onClick={()=>choose(block.theirs)}>{l('本块使用传入侧','Use incoming block')}</button>
        <button type="button" onClick={()=>choose(block.ours+block.theirs)}>{l('依次保留本块双方','Keep both blocks in order')}</button>
      </div>
      <label>{l('本块结果','Block result')}
        <textarea rows={5} value={choice??''} onChange={event=>choose(event.target.value)} spellCheck={false}/>
      </label>
      <div className="git-branch-actions"><button type="button" disabled={choice===undefined} onClick={saveBlock}>{l('确认本块并继续','Confirm block and continue')}</button></div>
    </>}
    {editorReady&&<label>{l('文件结果','File result')}
      <textarea rows={9} value={draft??assembled()} onChange={event=>{const value=event.target.value;setDraft(value);preserve({draft:value});}} spellCheck={false}/>
    </label>}
    <div className="git-branch-actions">
      {editorReady&&<button type="button" className="git-branch-primary" disabled={busy} onClick={()=>review({action:'resolve',paths:[path],side:'manual',content:draft??assembled(),sourceVersion:preview.sourceVersion})}>{l('审查保存并暂存','Review save and stage')}</button>}
      {preview.oursExists&&<button type="button" disabled={busy} onClick={()=>selectSide('ours')}>{l('整份文件使用当前侧','Use entire current file')}</button>}
      {preview.theirsExists&&<button type="button" disabled={busy} onClick={()=>selectSide('theirs')}>{l('整份文件使用传入侧','Use entire incoming file')}</button>}
      {(!preview.oursExists||!preview.theirsExists)&&<button type="button" className="git-branch-danger" disabled={busy} onClick={()=>selectSide('delete')}>{l('删除此文件','Delete this file')}</button>}
      {addToChat&&<button type="button" onClick={()=>addToChat(l(`请辅助解决 Git 冲突 ${path}。`,`Help resolve the Git conflict in ${path}.`))}>{l('添加到会话','Add to conversation')}</button>}
    </div>
  </div>;
}
