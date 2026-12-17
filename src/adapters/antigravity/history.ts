import {fileURLToPath} from 'node:url';
import {isAbsolute,normalize} from 'node:path';
import manifest from '../../../package.json' with {type:'json'};
import {pathKey} from '../../projects.ts';
import type {NativeHistory,NativeHistoryMessage} from '../../shared/agents.ts';
import {Acp} from './acp.ts';
import {launchNative,stopChild} from './interactive.ts';

const validId=(value:unknown):value is string=>typeof value==='string'&&!!value.trim()&&value.length<=512&&!/[\x00-\x1f\x7f]/.test(value);
function sameDirectory(path:unknown,cwd:string){
  if(typeof path!=='string')return false;
  try{
    const dir=path.startsWith('file:')?fileURLToPath(path):process.platform==='win32'?path.replace(/^\/(?=[a-z]:\/)/i,''):path;
    return isAbsolute(dir)&&pathKey(normalize(dir))===pathKey(normalize(cwd));
  }catch{return false;}
}

export function antigravityHistory(proxyFile?:string,launch=launchNative):NativeHistory{
  async function connected<T>(cwd:string,run:(acp:Acp,caps:any)=>Promise<T>){
    const child=await launch(cwd,proxyFile),closed=new Promise<true>(resolve=>child.once('close',()=>resolve(true)));
    const acp=new Acp(child),timer=setTimeout(()=>acp.end(new Error('Reading Antigravity history timed out.')),30_000).unref();
    try{
      const init=await acp.request('initialize',{protocolVersion:1,clientCapabilities:{},clientInfo:{name:'codex-web',title:'Codex Web',version:manifest.version}});
      if(init?.protocolVersion!==1)throw new Error('Antigravity history negotiation failed.');
      return await run(acp,init.agentCapabilities);
    }finally{
      clearTimeout(timer);
      // Disconnect this reader. A session/close on the source can cancel its other client's work.
      acp.end(new Error('History reader closed.'));
      await stopChild(child,closed,true);
    }
  }
  return {
    list:(cwd,cursor)=>connected(cwd,async(acp,caps)=>{
      if(!caps?.sessionCapabilities?.list)throw new Error('Antigravity does not offer session history.');
      const result=await acp.request('session/list',{cwd,...(cursor&&{cursor})});
      if(!Array.isArray(result?.sessions)||result.sessions.length>10000)throw new Error('Invalid Antigravity session catalog.');
      const ids=new Set<string>();
      const sessions=result.sessions.flatMap((row:any)=>{
        if(!sameDirectory(row?.cwd,cwd)||!validId(row.sessionId)||ids.has(row.sessionId))return [];
        ids.add(row.sessionId);
        return [{sessionId:row.sessionId,title:typeof row.title==='string'?row.title.slice(0,256):undefined,
          updatedAt:typeof row.updatedAt==='string'&&Number.isFinite(Date.parse(row.updatedAt))?row.updatedAt:undefined}];
      });
      return {sessions,canFork:!!caps.sessionCapabilities.fork,...(validId(result.nextCursor)&&{nextCursor:result.nextCursor})};
    }),
    read:(cwd,{sessionId,fork,beforeRead,beforeFork})=>connected(cwd,async(acp,caps)=>{
      if(!caps?.loadSession||fork&&!caps.sessionCapabilities?.fork)throw new Error('Antigravity does not support this history action.');
      let current=sessionId,previousMessageId:unknown,bytes=0,overflow=false;
      const messages:NativeHistoryMessage[]=[];
      acp.onMessage=({method,params,id})=>{
        if(id!==undefined){
          if(method==='session/request_permission'||method==='elicitation/create'){
            acp.end(new Error('This session is waiting for input in its original client.'));
          }else acp.send({id,error:{code:-32601,message:'History reader has no client tools.'}});
          return;
        }
        if(method!=='session/update'||params?.sessionId!==current||overflow)return;
        const u=params.update,role=u?.sessionUpdate==='user_message_chunk'?'user':u?.sessionUpdate==='agent_message_chunk'?'assistant':undefined;
        if(!role||u.content?.type!=='text'||typeof u.content.text!=='string')return;
        const text=u.content.text,last=messages.at(-1);
        bytes+=Buffer.byteLength(text);
        if(bytes>1024*1024||messages.length>=2000){overflow=true;return;}
        if(last?.role===role&&previousMessageId===u.messageId)last.text+=text;
        else messages.push({role,text});
        previousMessageId=u.messageId;
      };
      const load=async()=>{
        beforeRead(current);
        const result=await acp.request('session/load',{sessionId:current,cwd,mcpServers:[]});
        if(!result||result.sessionId!==undefined&&result.sessionId!==current||overflow)throw new Error('Antigravity did not provide a complete text history.');
      };
      await load();
      if(fork){
        beforeRead(current);
        const branch=await acp.request('session/fork',{sessionId:current,cwd,mcpServers:[]},beforeFork);
        if(!validId(branch?.sessionId)||branch.sessionId===current)throw new Error('Antigravity did not confirm a new branch.');
        current=branch.sessionId;messages.length=0;bytes=0;previousMessageId=undefined;
        await load();
      }
      return {sessionId:current,messages};
    }),
  };
}
