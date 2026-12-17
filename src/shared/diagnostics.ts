export type DiagnosticEvent=Record<string,unknown>;
export const diagnosticId=(value:unknown)=>typeof value==='string'&&/^[a-f0-9-]{36}$/i.test(value)?value:undefined;
export const diagnosticCode=(value:unknown)=>typeof value==='number'&&Number.isSafeInteger(value)?value:typeof value==='string'&&/^[A-Z0-9_]{1,64}$/.test(value)?value:undefined;

export type ConversationReadBranch='timeline'|'controls'|'driver'|'catalog';
export type ConversationReadPhase='attempt'|'lock'|'target'|'reconcile'|'writer'|'etag'|'projection'
  |'native-exit'|'driver-read'|'catalog-read'|'recheck-lock'|'recheck-target';
export type ConversationReadTiming={
  branch:(branch:ConversationReadBranch)=>void;
  start:(phase:ConversationReadPhase)=>(outcome:'ok'|'failed',error?:unknown)=>void;
};

export function measureConversationRead<T>(timing:ConversationReadTiming|undefined,phase:ConversationReadPhase,operation:()=>T):T{
  if(!timing)return operation();
  const finish=timing.start(phase);
  try{
    const result=operation();
    if(result instanceof Promise)void result.then(()=>finish('ok'),error=>finish('failed',error));
    else finish('ok');
    return result;
  }catch(error){finish('failed',error);throw error;}
}
