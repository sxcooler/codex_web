const maxPromptBytes=128*1024;
const maxDraftLength=12_000;

type Selection={agent:string;model:string};

export type GitTextProvider={
  textOnly:true;
  supports(selection:Selection):boolean;
  complete(request:Selection&{prompt:string;signal:AbortSignal}):Promise<{model:string;text:string}>;
};

const validModel=(value:unknown):value is string=>
  typeof value==='string'&&value.length>0&&value.length<=256&&value.trim()===value&&!/[\x00-\x1f\x7f]/.test(value);

const unusable=()=>Object.assign(new Error('The selected model could not generate a commit draft.'),{statusCode:503,code:'GIT_AI_UNAVAILABLE'});

export function gitTextCapability(provider:GitTextProvider|undefined,agent:string,model:unknown,authorize:()=>Promise<void>,signal:AbortSignal){
  if(provider?.textOnly!==true||!validModel(model))return;
  try{if(provider.supports({agent,model})!==true)return;}
  catch{return;}
  return {agent,model,generate:async(prompt:string)=>{
    if(typeof prompt!=='string'||!prompt.trim()||Buffer.byteLength(prompt)>maxPromptBytes)throw unusable();
    await authorize();
    const deadline=AbortSignal.any([signal,AbortSignal.timeout(30_000)]);
    let response:{model:string;text:string};
    try{
      deadline.throwIfAborted();
      response=await provider.complete({agent,model,prompt,signal:deadline});
      deadline.throwIfAborted();
    }catch{throw unusable();}
    if(response?.model!==model||typeof response.text!=='string'||!response.text.trim()||response.text.length>maxDraftLength||response.text.includes('\0'))throw unusable();
    await authorize();
    return response.text.trim();
  }};
}
