import {appendFileSync} from 'node:fs';
import {createInterface} from 'node:readline';

const [journal,mode='full']=process.argv.slice(2);
const sessionId='synthetic-antigravity-session';
const configOptions=[{id:'model',type:'select',category:'model',name:'Model',currentValue:'fixture-model',
  options:[{value:'fixture-model',name:'Fixture Model'}]}];
const send=body=>process.stdout.write(JSON.stringify({jsonrpc:'2.0',...body})+'\n');
let awaitingApproval;
for await (const line of createInterface({input:process.stdin})){
  const {id,method,params,result:answer}=JSON.parse(line);
  appendFileSync(journal,JSON.stringify({method,params,workingDirectory:process.cwd()})+'\n');
  if(id==='synthetic-approval'&&answer&&awaitingApproval!==undefined){
    send({id:awaitingApproval,result:{stopReason:'end_turn'}});awaitingApproval=undefined;continue;
  }
  let result;
  if(method==='initialize')result={protocolVersion:1,agentCapabilities:mode==='limited'?{}:{loadSession:true,sessionCapabilities:{close:{}},
    ...(mode==='attachments'&&{promptCapabilities:{image:true,embeddedContext:true}})}};
  else if(method==='session/new'||method==='session/load'){
    result={sessionId,...(mode==='limited'?{}:{configOptions})};
  }else if(method==='session/close')result={};
  else if(method==='session/cancel'&&awaitingApproval!==undefined){
    send({id:awaitingApproval,result:{stopReason:'cancelled'}});awaitingApproval=undefined;continue;
  }else if(method==='session/prompt'){
    if(params.prompt.some(item=>item.text?.includes('Request a synthetic approval.'))){
      awaitingApproval=id;
      send({id:'synthetic-approval',method:'session/request_permission',params:{sessionId,toolCall:{title:'Private fixture operation'},
        options:[{kind:'allow_once',name:'Allow once',optionId:'once'}]}});
      continue;
    }
    send({method:'session/update',params:{sessionId,update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'你好，来自 Paper Kite。'}}}});
    result={stopReason:'end_turn'};
  }
  if(result)send({id,result});
  else if(id!==undefined)send({id,error:{code:-32601,message:'Unsupported fixture method'}});
}
