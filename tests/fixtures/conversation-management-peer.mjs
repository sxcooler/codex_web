import {appendFileSync,existsSync,mkdirSync,readFileSync,renameSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {createInterface} from 'node:readline';

const home=process.cwd(),store=join(home,'management-fixture.json'),mode=process.argv[2];
const threads=existsSync(store)?JSON.parse(readFileSync(store,'utf8')):{};
const reads=new Map();
let account='legacy-owner';
const save=()=>writeFileSync(store,JSON.stringify(threads));
const rollout=(id,archived)=>join(home,archived?'archived_sessions':'sessions',id+'.jsonl');
mkdirSync(join(home,'sessions'),{recursive:true});
mkdirSync(join(home,'archived_sessions'),{recursive:true});
const thread=(id,{time,active,archived,cwd=home,projectId=null,name=id})=>({id,sessionId:id,forkedFromId:null,parentThreadId:null,preview:'',ephemeral:false,
  createdAt:time,updatedAt:time,recencyAt:time,projectId,modelProvider:'openai',model:'fixture',name,cwd,source:'appServer',
  path:rollout(id,archived),status:active?{type:'active',activeFlags:[]}:{type:'idle'},turns:[],cliVersion:'fixture',gitInfo:null});

createInterface({input:process.stdin}).on('line',line=>{
  const {id,method,params}=JSON.parse(line);
  if(id===undefined)return;
  const reply=result=>process.stdout.write(JSON.stringify({id,result})+'\n');
  const reject=(code,message)=>process.stdout.write(JSON.stringify({id,error:{code,message}})+'\n');
  if(method==='initialize')return reply({userAgent:'codex-cli/management-fixture',codexHome:home,platformFamily:'windows',platformOs:'windows'});
  if(method==='account/read')return reply({account:{type:'chatgpt'},userId:account,
    workspaceRouting:{chatgptAccountId:'management-workspace',backendOrigin:'https://example.test'}});
  if(method==='fixture/management-account'){
    account=params.account;
    process.stdout.write(JSON.stringify({method:'account/updated',params:{authMode:'chatgpt',planType:'free'}})+'\n');
    return reply({});
  }
  if(method==='project/list')return reply({data:[],nextCursor:null});
  if(method==='config/read')return reply({config:{model:'fixture',approval_policy:'on-request',approvals_reviewer:'user',sandbox_mode:'read-only'},origins:{},layers:[]});
  if(method==='configRequirements/read')return reply({requirements:null});
  if(method==='fixture/management-thread'){
    const {threadId,time,active,rejectArchive,failArchivePreflight,failArchiveAfterMove,cwd,projectId,name,owner=account}=params;
    threads[threadId]={time,active,rejectArchive,failArchivePreflight,failArchiveAfterMove,cwd,projectId,name,owner,archived:false};save();
    writeFileSync(rollout(threadId,false),JSON.stringify({type:'session_meta',payload:{id:threadId,account_scoped:!!owner,
      creator_user_id:owner,creator_account_id:owner?'management-workspace':null}})+'\n');
    return reply({});
  }
  if(method==='thread/list'){
    const ignoresFilters=mode==='management-old-list';
    const all=Object.entries(threads).filter(([key,r])=>!!r.archived===!!params.archived&&(r.name??key).includes(params.searchTerm??'')
      &&(ignoresFilters||!params.currentAccountOnly||!r.owner||r.owner===account)&&(ignoresFilters||!params.includedThreadIds||params.includedThreadIds.includes(key))).sort((a,b)=>b[1].time-a[1].time);
    const offset=Number(params.cursor??0),page=all.slice(offset,offset+(params.limit??12));
    return reply({data:page.map(([key,value])=>thread(key,value)),nextCursor:offset+page.length<all.length?String(offset+page.length):null});
  }
  if(method==='thread/turns/list')return reply({data:[],nextCursor:null});
  if(method==='thread/loaded/list')return reply({data:[],nextCursor:null});
  if(method==='thread/unsubscribe')return reply({status:'unsubscribed'});
  const state=threads[params?.threadId];
  if(!state)return reject(-32000,'thread not found');
  const threadId=params.threadId;
  if(method==='thread/read'){
    const count=(reads.get(threadId)??0)+1;reads.set(threadId,count);
    return reply({thread:state.failArchivePreflight&&count===3?null:thread(threadId,state)});
  }
  if(method==='thread/resume')return reply({thread:thread(threadId,state),cwd:home,model:'fixture',modelProvider:'openai',reasoningEffort:null,
    approvalPolicy:params.approvalPolicy??'on-request',approvalsReviewer:'user',sandbox:{type:'readOnly',networkAccess:false},instructionSources:[]});
  if(method==='thread/archive'||method==='thread/unarchive'){
    const archived=method==='thread/archive';
    if(state.active)return reject(-32000,'active writer');
    if(state.rejectArchive)return reject(-32000,'archive denied by native fixture');
    if(archived)appendFileSync(join(home,'management-archive-receipts'),threadId+'\n');
    if(archived&&mode==='management-no-move')return process.exit(9);
    if(state.archived!==archived){renameSync(rollout(threadId,state.archived),rollout(threadId,archived));state.archived=archived;save();}
    if(archived&&state.failArchiveAfterMove)return reject(-32603,'internal archive indexing error');
    if(archived&&mode==='management-receipt-loss')return process.exit(9);
    return reply(archived?{}:{thread:thread(threadId,state)});
  }
  reject(-32601,'fixture method unsupported');
});
