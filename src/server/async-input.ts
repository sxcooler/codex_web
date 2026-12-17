import {requireNative} from '../adapters/codex/registration.ts';
import type {DatabaseSync} from 'node:sqlite';
import type {Runtime} from '../codex/runtime.ts';

const invalid=(message:string,statusCode=409)=>Object.assign(new Error(message),{statusCode,code:'RUNTIME_INPUT_ANSWER'});
type StoredAnswer={turn_id:string;item_id:string;request_id:string;signature:string};
const answerText=(questions:{title:string}[],answers:string[])=>'关于你的提问：\n'+questions.map((q,i)=>`${i+1}. ${q.title}\n回答：${answers[i]}`).join('\n\n');
function answerEvidence(turns:any[]){
  const items=new Map<string,any>(),replies=new Map<string,Set<string|null>>();
  for(const turn of turns)for(const item of turn.items??[]){
    items.set(JSON.stringify([turn.id,item.id]),item);
    if(item.type!=='userMessage'||typeof item.clientId!=='string')continue;
    const observed=replies.get(item.clientId)??new Set<string|null>();
    const content=item.content;
    observed.add(content?.length===1&&content[0]?.type==='text'&&typeof content[0].text==='string'?content[0].text:null);
    replies.set(item.clientId,observed);
  }
  const itemFor=(row:StoredAnswer)=>items.get(JSON.stringify([row.turn_id,row.item_id]));
  function confirmed(row:StoredAnswer,question=itemFor(row)){
    const seen=replies.get(row.request_id);
    if(seen?.size!==1||question?.type!=='agentMessage'||question.delivery!=='async'||
      !Array.isArray(question.questions)||!question.questions.length||question.questions.some((q:any)=>typeof q?.title!=='string'))return false;
    try{
      const answers=JSON.parse(row.signature);
      return Array.isArray(answers)&&answers.length===question.questions.length&&answers.every(a=>typeof a==='string')&&seen.has(answerText(question.questions,answers));
    }catch{return false;}
  }
  return {itemFor,confirmed,hasReply:(id:string)=>replies.has(id)};
}
export class AsyncInputs {
  private active=new Set<string>();
  private db:DatabaseSync;
  private runtime?:Runtime;
  constructor(db:DatabaseSync,runtime:Runtime|undefined){
    this.db=db;this.runtime=runtime;
    db.exec(`CREATE TABLE IF NOT EXISTS input_answers(thread_id TEXT NOT NULL,turn_id TEXT NOT NULL,item_id TEXT NOT NULL,request_id TEXT NOT NULL,signature TEXT NOT NULL,status TEXT NOT NULL,PRIMARY KEY(thread_id,turn_id,item_id));`);
  }
  states(threadId:string):Record<string,{status:string}>{
    const rows=this.db.prepare('SELECT turn_id,item_id,status FROM input_answers WHERE thread_id=?').all(threadId) as any[];
    return Object.fromEntries(rows.map(row=>[row.turn_id+':'+row.item_id,{status:row.status}]));
  }
  scopedStates(threadId:string,dataKey:string|undefined,turns:any[]):Record<string,{status:string}>{
    const legacy=this.db.prepare('SELECT turn_id,item_id,request_id,signature FROM input_answers WHERE thread_id=?').all(threadId) as StoredAnswer[];
    const states:Record<string,{status:string}>={};
    const history=legacy.length?answerEvidence(turns):undefined;
    for(const row of legacy){
      const key=row.turn_id+':'+row.item_id;
      if(history?.itemFor(row))states[key]={status:history.confirmed(row)?'accepted':'unknown'};
    }
    return dataKey?{...states,...this.states(dataKey)}:states;
  }
  reconcile(threadId:string,snapshot:any){
    const rows=this.db.prepare("SELECT turn_id,item_id,request_id,signature FROM input_answers WHERE thread_id=? AND status='unknown'").all(threadId) as StoredAnswer[];
    if(!rows.length)return;
    const history=answerEvidence(snapshot.thread.turns??[]);
    for(const row of rows)if(history.confirmed(row))this.db.prepare("UPDATE input_answers SET status='accepted' WHERE thread_id=? AND turn_id=? AND item_id=?").run(threadId,row.turn_id,row.item_id);
  }
  private async confirmAnswer(threadId:string,row:StoredAnswer){
    const snapshot=await requireNative(this.runtime).snapshot(threadId,{window:true}),history=answerEvidence(snapshot.thread.turns??[]);
    if(!history.hasReply(row.request_id))return false;
    const question=history.itemFor(row)??await requireNative(this.runtime).question(threadId,row.turn_id,row.item_id);
    return history.confirmed(row,question);
  }
  async answer(threadId:string,turnId:string,itemId:string,input:{answers:string[];clientRequestId:string;expectedTurnId?:string},dataKey=threadId){
    const key=JSON.stringify([threadId,turnId,itemId]),signature=JSON.stringify(input.answers);
    const old=this.db.prepare('SELECT * FROM input_answers WHERE thread_id=? AND turn_id=? AND item_id=?').get(dataKey,turnId,itemId) as any;
    if(old){
      if(old.status==='accepted'&&old.signature===signature)return {status:'accepted'};
      if(old.status==='unknown'&&!this.active.has(key)){
        if(await this.confirmAnswer(threadId,old)){
          this.db.prepare("UPDATE input_answers SET status='accepted' WHERE thread_id=? AND turn_id=? AND item_id=?").run(dataKey,turnId,itemId);
          if(old.signature===signature)return {status:'accepted'};
        }
      }
      throw invalid('这个提问已经提交或结果待核实，请检查历史；不会自动重发。');
    }
    if(this.active.has(key))throw invalid('这个提问已经在提交。');
    this.active.add(key);
    try{
      if(dataKey!==threadId){
        const previous=this.db.prepare('SELECT * FROM input_answers WHERE thread_id=? AND turn_id=? AND item_id=?').get(threadId,turnId,itemId) as StoredAnswer|undefined;
        if(previous){
          if(previous.signature===signature&&await this.confirmAnswer(threadId,previous))return {status:'accepted'};
          throw invalid('旧回答记录的来源尚待核实，请检查原生历史；不会自动重发。');
        }
      }
      const item=await requireNative(this.runtime).question(threadId,turnId,itemId);
      if(!Array.isArray(input.answers)||input.answers.length!==item.questions.length||input.answers.some(a=>typeof a!=='string'||!a.trim()||a.length>12000))throw invalid('每个问题都需要有效回答。',400);
      const text=answerText(item.questions,input.answers);
      if(text.length>12000)throw invalid('回答内容过长。',400);
      this.db.prepare("INSERT INTO input_answers VALUES(?,?,?,?,?,'unknown')").run(dataKey,turnId,itemId,input.clientRequestId,signature);
      try{
        const result=await requireNative(this.runtime).send(threadId,{text,clientRequestId:input.clientRequestId,...(input.expectedTurnId?{expectedTurnId:input.expectedTurnId}:{})});
        this.db.prepare("UPDATE input_answers SET status='accepted' WHERE thread_id=? AND turn_id=? AND item_id=?").run(dataKey,turnId,itemId);
        return {...result,status:'accepted'};
      }catch(error:any){
        if(error.statusCode>=400&&error.statusCode<500)this.db.prepare('DELETE FROM input_answers WHERE thread_id=? AND turn_id=? AND item_id=?').run(dataKey,turnId,itemId);
        throw error;
      }
    }finally{this.active.delete(key);}
  }
}
