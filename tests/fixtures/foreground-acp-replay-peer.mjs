import {appendFileSync,existsSync,readFileSync} from 'node:fs';
import {createInterface} from 'node:readline';

const [journal,mode='full']=process.argv.slice(2);
const sessionId='synthetic-antigravity-session';
const configOptions=[{id:'model',type:'select',category:'model',name:'Model',currentValue:'fixture-model',
  options:[{value:'fixture-model',name:'Fixture Model'}]}];
const send=body=>process.stdout.write(JSON.stringify({jsonrpc:'2.0',...body})+'\n');
const chunk=(role,text,messageId,scope=sessionId)=>send({method:'session/update',params:{sessionId:scope,
  update:{sessionUpdate:role==='user'?'user_message_chunk':'agent_message_chunk',...(messageId&&{messageId}),content:{type:'text',text}}}});
for await (const line of createInterface({input:process.stdin})){
  const {id,method,params}=JSON.parse(line);
  appendFileSync(journal,JSON.stringify({method,params,workingDirectory:process.cwd()})+'\n');
  let result;
  if(method==='initialize')result={protocolVersion:1,agentCapabilities:mode==='limited'?{}:{loadSession:true,sessionCapabilities:{close:{}}}};
  else if(method==='session/new'||method==='session/load'){
    if(method==='session/load'&&existsSync(journal+'.native-update')){
      const text=readFileSync(journal+'.native-update','utf8');
      const previous=readFileSync(journal,'utf8').trim().split('\n').map(line=>JSON.parse(line)).filter(row=>row.method==='session/prompt');
      for(const [index,entry] of previous.entries()){
        const prompt=entry.params.prompt[0].text,split=Math.floor(prompt.length/2);
        chunk('user',prompt.slice(0,split),'known-'+index);
        chunk('user',prompt.slice(split),'known-'+index);
        chunk('assistant','你好，来自 Paper Kite。','known-reply-'+index);
      }
      chunk('user',text,'external');
      chunk('assistant','acknowledged external constraint','external-reply');
      chunk('user','Foreign session body that must never affect the coverage.','foreign','not-'+sessionId);
      appendFileSync(journal,JSON.stringify({method:'fixture/external-history-replayed',text})+'\n');
    }
    if(method==='session/load'&&mode==='overflow')chunk('user','x'.repeat(70*1024),'oversize');
    result={sessionId:method==='session/load'&&mode==='wrong-binding'?'unrelated-native-session':sessionId,
      ...(mode==='limited'?{}:{configOptions})};
  }else if(method==='session/close')result={};
  else if(method==='session/prompt'){
    send({method:'session/update',params:{sessionId,update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'你好，来自 Paper Kite。'}}}});
    result={stopReason:'end_turn'};
  }
  if(result){
    send({id,result});
    if(method==='session/load')chunk('user','After response, outside replay.','late');
  }
  else if(id!==undefined)send({id,error:{code:-32601,message:'Unsupported fixture method'}});
}
