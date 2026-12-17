import {join} from 'node:path';
import type {FastifyInstance,FastifyRequest} from 'fastify';
import {EditorConversations,editorError,type EditorAcpOwner,type ReserveAcpModelProbe} from '../orchestration/editor-conversations.ts';
import type {Projects} from '../projects.ts';
import type {AgentCatalogOptions,EditorAgent} from '../shared/agents.ts';
import type {AgentUsageReading} from '../shared/agent-usage.ts';
import {eventHeartbeatMs} from './event-stream.ts';
import {agyAttachmentIds,prepareAgyAttachments} from './agy-attachments.ts';
import type {UploadService} from './uploads.ts';
import type {Maintenance} from './maintenance.ts';

export const catalogModelField={type:'string',minLength:1,maxLength:256,pattern:'^[^\\u0000-\\u001f\\u007f]+$'};
export const agentCatalogFields={model:catalogModelField,mode:{type:'string',enum:['discovery','session']},
  refresh:{type:'integer',minimum:0,maximum:Number.MAX_SAFE_INTEGER}};

// Query strings arrive as text. Leave malformed inputs to the existing integer schema.
export async function parseCatalogRefresh(req:FastifyRequest){
  const query=req.query as {refresh?:unknown};
  if(typeof query.refresh==='string'&&/^(?:0|[1-9][0-9]{0,15})$/.test(query.refresh)){
    query.refresh=Number(query.refresh);
  }
}

export function registerEditorConversations(app:FastifyInstance, options:{projects:Projects; dataDir:string; agents:EditorAgent[];
  authenticated:(request:FastifyRequest)=>boolean;owner:(request:FastifyRequest)=>string;uploads?:UploadService;uploadOwner?:(req:FastifyRequest)=>string;acpOwner?:EditorAcpOwner;reserveAcpModelProbe?:ReserveAcpModelProbe;maintenance?:Maintenance}){
  const chats=new EditorConversations(join(options.dataDir,'agent-conversations.sqlite'),options.projects,options.agents,join(options.dataDir,'metadata.sqlite'),options.acpOwner,options.reserveAcpModelProbe,options.maintenance);
  const base='/api/agent-conversations',id=(req:FastifyRequest)=>(req.params as {id:string}).id;
  const short={type:'string',minLength:1,maxLength:256},key={...short,minLength:8,maxLength:128,pattern:'^[a-zA-Z0-9_-]+$'};
  const revision={type:'integer',minimum:0,maximum:Number.MAX_SAFE_INTEGER};
  const object=(properties:Record<string,unknown>,required:string[]=[])=>({type:'object',additionalProperties:false,properties,required});
  const checks=new Set<()=>void>(),streams=new Set<()=>void>();
  const latest=(req:FastifyRequest)=>req.headers['x-codex-timeline-window']==='latest'?true:undefined;
  app.get('/api/agents',async()=>({agents:await chats.registry.list()}));
  app.get('/api/agents/:id/models',{preValidation:parseCatalogRefresh,schema:{querystring:object({projectId:{type:'string',pattern:'^[a-f0-9]{24}$'},...agentCatalogFields})}},async req=>{
    const opts=req.query as AgentCatalogOptions&{projectId?:string};
    if(!options.authenticated(req))throw editorError(401,'Authentication required');
    const result=await chats.catalog(id(req),opts.projectId,opts,options.owner(req));
    if(!options.authenticated(req))throw editorError(401,'Authentication required');
    return result;
  });
  app.get('/api/agents/:id/usage',{exposeHeadRoute:false,schema:{querystring:object({model:{...short,pattern:'^[^\\u0000-\\u001f\\u007f]+$'},fresh:{type:'string',enum:['true']}})}},async req=>{
    if(!options.authenticated(req))throw editorError(401,'Authentication required');
    const agent=chats.agent(id(req)),{model,fresh}=req.query as {model?:string;fresh?:'true'};
    const passive=req.headers['x-codex-read-mode']==='passive';
    const authorizedContext=options.owner(req);
    let reading:AgentUsageReading;
    try{reading=await agent.usage?.(model,{passive,authorizedContext,...(fresh?{freshAfter:performance.now()}:{})})??{status:'unavailable',reason:'unsupported'};}
    catch{reading={status:'unavailable',reason:'read-failed'};}
    if(!options.authenticated(req))throw editorError(401,'Authentication required');
    if(passive&&reading.scope==='read')reading={status:'unavailable',source:reading.source,reason:'requires-detail'};
    if(reading.scope==='view'&&!agent.passiveUsage)
      reading={status:'unavailable',reason:'identity-unverified'};
    return {...reading,agentId:agent.id,model};
  });
  app.get('/api/agents/:id/plugins',async req=>{
    const agent=chats.agent(id(req));
    if(!agent.plugins)throw editorError(404,'This agent does not expose a native plugin catalog here.');
    try{return {kind:'adapter_native',plugins:await agent.plugins()};}
    catch{throw editorError(503,'The native plugin catalog could not be read.');}
  });
  const historyScope={projectId:short,cursor:{...short,maxLength:512}};
  app.get('/api/agents/:id/history',{schema:{querystring:object(historyScope)}},async req=>{
    const {projectId,cursor}=req.query as {projectId?:string;cursor?:string};
    const page=await chats.nativeHistoryPage(projectId,cursor,id(req));
    if(!options.authenticated(req))throw editorError(401,'Authentication required');
    return page;
  });
  app.post('/api/agents/:id/history/open',{schema:{body:object({...historyScope,sessionId:{...short,maxLength:512},fork:{type:'boolean'},clientRequestId:key},['sessionId','fork','clientRequestId'])}},async req=>
    chats.openNativeHistory(req.body as Parameters<typeof chats.openNativeHistory>[0],()=>options.authenticated(req),id(req)));
  app.get(base,async()=>({conversations:chats.list()}));
  app.get(base+'/:id',{schema:{querystring:object({window:{type:'string',enum:['latest']},before:{...short,maxLength:100},receipt:key,roundId:short})}},async req=>{
    const query=req.query as {window?:'latest';before?:string;receipt?:string;roundId?:string};
    if(!query.window&&!query.before&&!query.receipt&&!query.roundId)return chats.snapshot(id(req));
    if(query.roundId&&query.before)throw editorError(400,'Choose one history position');
    const page=await chats.history(id(req),query.before,query.receipt,query.roundId);
    if(!options.authenticated(req))throw editorError(401,'Authentication required');
    return page;
  });
  app.get(base+'/:id/models',{preValidation:parseCatalogRefresh,schema:{querystring:{type:'object',properties:agentCatalogFields}}},async req=>{
    const opts=req.query as AgentCatalogOptions;
    if(!options.authenticated(req))throw editorError(401,'Authentication required');
    const result=await chats.conversationCatalog(id(req),opts,options.owner(req));
    if(!options.authenticated(req))throw editorError(401,'Authentication required');
    return result;
  });
  app.post(base+'/:id/messages',{schema:{body:object({text:{...short,minLength:0,maxLength:12_000},clientRequestId:key,expectedVersion:revision,model:short,permissionMode:short,effort:{...short,minLength:0},attachmentIds:agyAttachmentIds},['text','clientRequestId'])}},async req=>{
    const input=req.body as Parameters<typeof chats.message>[1];
    const prepare=input.attachmentIds?.length&&options.uploadOwner?prepareAgyAttachments(options.uploads,options.uploadOwner(req),()=>options.authenticated(req)):undefined;
    return chats.message(id(req),input,undefined,latest(req),prepare);
  });
  app.post(base+'/:id/name',{schema:{body:object({name:{...short,maxLength:200}},['name'])}},req=>{
    const authorize=()=>options.authenticated(req);
    if(!authorize())throw editorError(401,'Authentication required');
    return chats.renameAlias(id(req),(req.body as {name:string}).name,authorize);
  });
  for(const kind of ['cancel','permissions'] as const){
    const extra=kind==='permissions'?{requestId:short,optionId:short,answer:{type:'object'}}:{};
    const fields={clientRequestId:key,turnId:short,...extra};
    app.post(base+'/:id/'+kind,{schema:{body:object({...fields,expectedVersion:revision},kind==='permissions'?['clientRequestId','turnId','requestId']:['clientRequestId','turnId'])}},async req=>chats.action(id(req),kind,req.body as Parameters<typeof chats.action>[2],latest(req)));
  }
  app.get(base+'/:id/events',async(req,reply)=>{
    const chat=id(req);
    chats.conversationAgentId(chat);
    reply.hijack();
    reply.raw.writeHead(200,{'content-type':'text/event-stream','cache-control':'no-store','x-accel-buffering':'no'});
    const close=()=>{
      clearInterval(heartbeat);chats.changes.off(chat,deliver);checks.delete(check);streams.delete(close);reply.raw.end();
    };
    const check=()=>{if(!options.authenticated(req))close();};
    const send=(data:string)=>{if(!options.authenticated(req)||!reply.raw.write(data))close();};
    const deliver=()=>send('event: change\ndata: {}\n\n');
    const heartbeat=setInterval(()=>send(': heartbeat\n\n'),eventHeartbeatMs);heartbeat.unref();
    chats.changes.on(chat,deliver);checks.add(check);streams.add(close);reply.raw.once('close',close);
    deliver();
  });
  app.addHook('preClose',async()=>{for(const close of streams)close();await chats.close();});
  return {chats,closeInvalid:()=>{for(const check of checks)check();}};
}
