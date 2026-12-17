import type {OwnedAcpSession} from './agents.ts';
import {conversationTurnError} from './conversation-turn-driver.ts';

export async function openOwnedAcpSession(
  open:(beforeBind:(id:string)=>void)=>Promise<OwnedAcpSession>,
  verify:(id:string)=>void,
){
  const unavailable=()=>conversationTurnError(409,'CONVERSATION_BINDING_CONFLICT','The ACP connection did not verify its native session ownership.');
  let verified:string|undefined;
  const session=await open(id=>{
    if(verified!==undefined)throw unavailable();
    verify(id);
    verified=id;
  });
  if(verified===undefined||verified!==session.nativeSessionId){
    await session.disconnect().catch(()=>{});
    throw unavailable();
  }
  return session;
}
