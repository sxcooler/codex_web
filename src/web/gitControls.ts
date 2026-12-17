import type { GitState,GitCommand,GitPreview,GitResult } from '../server/git/contracts.ts';

export type GitControls={
  state:GitState; compact?:boolean; busy:boolean; repository:string; model?:string;
  preview:(command:GitCommand)=>Promise<GitPreview>;
  execute:(command:GitCommand,token:string)=>Promise<GitResult>;
  run:(command:GitCommand)=>Promise<GitResult>;
  refresh:()=>void; addToChat?:(value:string)=>void;
};

import {useCallback,useEffect,useLayoutEffect,useRef,useState,useSyncExternalStore} from 'react';
import {api,authenticationVersion} from './api.ts';
import {useLocale} from './i18n/LocaleProvider.tsx';
import {sharedStateEvent,gitServerMode,observeGitServer,type SharedStateChange} from './sharedState.ts';

type Scope={
  gitBase:string;repository:string;workspaceId?:string;webConversation?:string;active:boolean;archived?:boolean;
  tick:number;model?:string|null;onAddToChat?:(value:string)=>void;changed:()=>void;
};
type Snapshot={key:string;state:GitState};
type Pending={operationId:string;identity:string};
const pendingKey=(scope:string,identity:string)=>'codex.git.receipt.'+scope+'.'+identity;
const writerErrors=new Set(['GIT_WORKSPACE_WRITER_UNCONFIRMED','RUNTIME_THREAD_CONFLICT','CONVERSATION_ARCHIVE_UNVERIFIED']);
function pending(scope:string,identity:string):Pending|undefined {
  try{
    const value=JSON.parse(sessionStorage.getItem(pendingKey(scope,identity))||'null');
    if(typeof value?.operationId==='string'&&value.identity===identity)return value;
  }catch{ /* Storage may be unavailable. In-memory verification still runs. */ }
}
function track(scope:string,item:Pending,complete=false){
  try{
    if(!complete)sessionStorage.setItem(pendingKey(scope,item.identity),JSON.stringify(item));
    else if(pending(scope,item.identity)?.operationId===item.operationId)sessionStorage.removeItem(pendingKey(scope,item.identity));
  }catch{ /* No persistent draft or credentials are required. */ }
}
export function useGitControls(scope:Scope){
  const {locale,t}=useLocale(),zh=locale==='zh-CN',writerMessage=t('panels.git.writerUnconfirmed');
  const {gitBase,repository,workspaceId,webConversation,active,archived,tick,model,onAddToChat}=scope;
  const server=useSyncExternalStore(observeGitServer,gitServerMode,()=>'pending');
  const enabled=!!(active&&workspaceId&&webConversation&&!archived&&server==='operations');
  const auth=authenticationVersion();
  const key=JSON.stringify([auth,gitBase,workspaceId,webConversation,repository,archived,server]);
  const current=useRef(key),generation=useRef(0),running=useRef(''),latest=useRef<Snapshot|undefined>(undefined);
  const [snapshot,setSnapshot]=useState<Snapshot>(),[working,setWorking]=useState(false);
  const [error,setError]=useState(''),[notice,setNotice]=useState('');
  const selectedModel=useRef(model);
  const changed=useRef(scope.changed);
  useLayoutEffect(()=>{changed.current=scope.changed;selectedModel.current=model;});
  const relevant=useCallback(()=>current.current===key&&auth===authenticationVersion(),[key,auth]);
  const send=useCallback(async(data:object,timeout=45_000)=>{
    if(!relevant())throw new Error(zh?'会话已切换。':'The conversation changed.');
    try{
      return await api(gitBase+'/operations',{workspaceId,repository,model,...data},AbortSignal.timeout(timeout),'foreground',webConversation);
    }catch(error:any){
      if(writerErrors.has(error.data?.code)){
        error.message=writerMessage;
        const previous=latest.current;
        if(relevant()&&previous?.key===key){
          latest.current={key,state:{...previous.state,writable:false,writerUnconfirmed:true,ai:undefined}};
          setSnapshot(latest.current);
        }
      }
      throw error;
    }
  },[gitBase,workspaceId,repository,model,webConversation,relevant,key,writerMessage,zh]);

  const receipt=useCallback(async(item:Pending):Promise<GitResult>=>{
    for(let attempt=0;attempt<12;attempt++){
      const result:GitResult=await send({mode:'result',operationId:item.operationId,identity:item.identity},12_000);
      if(result.status!=='queued'&&result.status!=='running'){
        track(key,item,true);
        return result;
      }
      await new Promise(resolve=>setTimeout(resolve,Math.min(500*(attempt+1),3000)));
    }
    return {status:'running'};
  },[key,send]);
  const reload=useCallback(async()=>{
    if(!enabled||!relevant())return;
    const sequence=++generation.current;
    try{
      // A replacement repository at the same path has its own pending operations.
      let state:GitState=await send({mode:'state'});
      if(!relevant()||sequence!==generation.current)return;
      const interrupted=!running.current&&pending(key,state.identity);
      if(interrupted){
        let result:GitResult;
        try{result=await receipt(interrupted);}
        catch(e:any){
          if(e.status!==404)throw e;
          track(key,interrupted,true);
          result={status:'unknown'};
        }
        if(!relevant()||sequence!==generation.current)return;
        if(result.status==='success')setNotice(zh?'上次 Git 操作已完成。':'The previous Git operation completed.');
        else setNotice(result.message??(zh?'上次 Git 操作需要核对，请先检查仓库。':'Check the repository before repeating the previous operation.'));
        changed.current();
        state=await send({mode:'state'});
      }
      if(!relevant()||sequence!==generation.current)return;
      latest.current={key,state};
      setSnapshot(latest.current);
      setError(previous=>previous===writerMessage?'':previous);
    }catch(e:any){
      if(!relevant()||sequence!==generation.current)return;
      if(e.status===401||e.status===403||e.status===404||e.status===409&&e.data?.code!=='PROJECT_ERROR'){latest.current=undefined;setSnapshot(undefined);}
      setError(e.message);
    }
  },[enabled,key,relevant,send,receipt,writerMessage,zh]);
  useLayoutEffect(()=>{
    current.current=key;setWorking(false);running.current='';
    setNotice('');setError('');setSnapshot(undefined);latest.current=undefined;
    return ()=>{current.current='';generation.current++;};
  },[key]);
  useEffect(()=>{if(!running.current)void reload();},[reload,tick]);
  useEffect(()=>{
    if(!enabled)return;
    const invalidate=()=>{
      if(!running.current&&relevant()){changed.current();void reload();}
    };
    const listen=(e:Event)=>{
      const {kind,value}=(e as CustomEvent<SharedStateChange>).detail;
      if(kind==='git-resync'||kind==='shared-state-reset'||kind==='git-invalidated'&&
        value?.workspaceId===workspaceId&&value?.repository===repository)invalidate();
    };
    const visible=()=>{if(document.visibilityState==='visible')invalidate();};
    window.addEventListener(sharedStateEvent,listen);
    document.addEventListener('visibilitychange',visible);
    return ()=>{window.removeEventListener(sharedStateEvent,listen);document.removeEventListener('visibilitychange',visible);};
  },[enabled,workspaceId,repository,reload,relevant]);

  const refresh=()=>{setError('');setNotice('');changed.current();void reload();};
  const inputs=(command:GitCommand,readOnly=false)=>{
    const data=latest.current;
    if(!enabled||!relevant()||data?.key!==key)throw Error(zh?'请重新读取仓库。':'Refresh the repository.');
    if(!readOnly&&data.state.writerUnconfirmed)throw Error(writerMessage);
    return {command,identity:data.state.identity,version:data.state.version};
  };
  const preview=async(command:GitCommand):Promise<GitPreview>=>{
    const readOnly=command.action==='compare'||command.action==='resolve'&&command.side===undefined;
    const result=await send({...inputs(command,readOnly),mode:'preview'},75_000);
    if(!relevant())throw Error(zh?'仓库已切换。':'Repository changed.');
    return result;
  };
  const execute=async(command:GitCommand,token:string):Promise<GitResult>=>{
    if(running.current)throw Error(zh?'正在完成 Git 操作。':'A Git operation is in progress.');
    const query=inputs(command),operationId=crypto.randomUUID();
    if(pending(key,query.identity))throw Error(zh?'请先刷新并核对上次操作的结果。':'Refresh to check the previous operation first.');
    const item={operationId,identity:query.identity};
    if(command.action!=='generate')track(key,item);
    running.current=operationId;setWorking(true);setError('');setNotice('');
    try{
      let result:GitResult;
      try{
        result=await send({...query,mode:'execute',operationId,token},180_000);
      }catch(e:any){
        if(!relevant()||command.action==='generate')throw e;
        // Permission or snapshot checks can fail after Git has already returned.
        // Even on a 409, query the original receipt instead of replaying the write.
        try{result=await receipt(item);}
        catch(lookup:any){
          if(lookup.status===404)track(key,item,true);
          throw e;
        }
        if(result.status==='failed')throw e;
      }
      if(!['unknown','queued','running'].includes(result.status??''))track(key,item,true);
      if(!relevant())throw Error(zh?'请在原仓库核对结果。':'Check the result in the original repository.');
      if(['unknown','failed','queued','running'].includes(result.status??'')){
        throw Error(result.message||(zh?'结果尚未确认。请刷新并核对仓库，避免重复执行。':'Result unconfirmed. Refresh and verify before retrying.'));
      }
      if(command.action==='generate'&&selectedModel.current!==model)throw Error(zh?'模型已切换，请重新生成。':'Model changed. Generate a new suggestion.');
      if(command.action==='generate'&&!result.message)throw Error(zh?'未收到生成的草稿。':'No suggestion was received.');
      if(command.action!=='generate'&&result.message)setNotice(result.message);
      return result;
    }catch(e:any){
      if(relevant())setError(e.message);
      throw e;
    }finally{
      if(relevant()){
        changed.current();
        await reload();
        if(relevant()&&running.current===operationId){running.current='';setWorking(false);}
      }
    }
  };
  const run=async(command:GitCommand)=>{
    try{
      const plan=await preview(command);
      return await execute(command,plan.token!);
    }catch(e:any){if(relevant())setError(e.message);throw e;}
  };
  const state=snapshot?.key===key?snapshot.state:undefined;
  const controls:GitControls|undefined=enabled&&state?{state,repository,busy:working,refresh,preview,execute,run,addToChat:onAddToChat,model:model??undefined}:undefined;
  return {controls,server,enabled,refresh,error,notice,dismiss:()=>{setError('');setNotice('');}};
}
