import type {Runtime} from '../../src/codex/runtime.ts';

// Unit tests supply native replies themselves. Give their in-memory peer the same lifetime as those replies.
export function connectTestPeer(runtime:Runtime){
  const exited=Promise.withResolvers<void>();
  const peer={whenExited:()=>exited.promise,close:async()=>{exited.resolve();}};
  Object.assign(runtime,{server:peer});
  return peer;
}
