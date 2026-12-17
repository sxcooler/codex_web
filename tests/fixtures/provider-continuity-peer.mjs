import {appendFileSync,readFileSync} from 'node:fs';
import {createInterface} from 'node:readline';

const [journal,fixture]=process.argv.slice(2),nativeId='provider-continuity-acp';
const mode=readFileSync(fixture,'utf8').trim();
const models=mode==='old'?['synthetic-old']:mode==='no-effort'?['synthetic-without-effort']:['synthetic-new'];
const efforts=mode==='old'?['high','low']:mode==='effort'?['medium']:mode==='no-effort'?[]:['low','medium'];
let model=models[0],effort=efforts[0];
const catalog=()=>[
  {id:'model',type:'select',category:'model',name:'Model',currentValue:model,options:models.map(value=>({value,name:value}))},
  ...(!efforts.length?[]:[{id:'thinking',type:'select',category:'thought_level',name:'Thinking',currentValue:effort,options:efforts.map(value=>({value,name:value}))}]),
];
const write=message=>process.stdout.write(JSON.stringify({jsonrpc:'2.0',...message})+'\n');
for await(const line of createInterface({input:process.stdin})){
  const {method,id,params}=JSON.parse(line);
  if(id===undefined)continue;
  const reply=result=>write({id,result});
  const reject=()=>write({id,error:{code:-32602,message:'Synthetic ACP rejected the setting.'}});
  if(method==='initialize'){
    reply({protocolVersion:1,agentCapabilities:{sessionCapabilities:{resume:{},close:{}}}});
  }else if(method==='session/new'||method==='session/resume'){
    if(method==='session/resume'&&params.sessionId!==nativeId){reject();continue;}
    appendFileSync(journal,JSON.stringify({method,mode,sessionId:nativeId})+'\n');
    reply({sessionId:nativeId,configOptions:catalog()});
  }else if(method==='session/set_config_option'){
    if(params.configId==='model'&&models.includes(params.value))model=params.value;
    else if(params.configId==='thinking'&&efforts.includes(params.value))effort=params.value;
    else {reject();continue;}
    reply({configOptions:catalog()});
  }else if(method==='session/prompt'){
    appendFileSync(journal,JSON.stringify({method,mode,sessionId:params.sessionId,model,effort,text:params.prompt[0].text})+'\n');
    write({method:'session/update',params:{sessionId:nativeId,update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'Provider receipt '+model+' '+effort}}}});
    reply({stopReason:'end_turn'});
  }else if(method==='session/close')reply({});
  else reject();
}
