import { join, resolve, isAbsolute } from 'node:path';
import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import type { Runtime } from '../codex/runtime.ts';
import {turnNotStartedErrors} from '../codex/runtime-errors.ts';
import type { Projects } from '../projects.ts';
import { FILE_SAVE_BODY_LIMIT, pathKey } from '../projects.ts';
import { MetadataStore } from './metadata.ts';
import {ProjectCatalog} from './project-catalog.ts';
import {homedir} from 'node:os';
import { AccountUsage } from './account-usage.ts';
import {SharedClientState,sharedStateUnavailable,type SessionQuery} from './shared-client-state.ts';
import {AsyncInputs} from './async-input.ts';
import { parseTestReport } from './test-reports.ts';
import type { UploadService } from './uploads.ts';
import {renderNativeImage} from './native-images.ts';
import {settingsError} from '../codex/settings.ts';
import type {DiagnosticEvent} from './diagnostics.ts';
import {registerRichPreviewRoutes} from './rich-preview.ts';
import {eventHeartbeatMs} from './event-stream.ts';

const text = { type: 'string', minLength: 1, maxLength: 12_000 };
const short = { type: 'string', minLength: 1, maxLength: 120 };
const requestId = { type: 'string', minLength: 8, maxLength: 128, pattern: '^[a-zA-Z0-9_-]+$' };
const body = (properties: Record<string, unknown>, required: string[] = Object.keys(properties)) => ({
  body: { type: 'object', additionalProperties: false, properties, required },
});
const params = (request: FastifyRequest) => request.params as { threadId: string; requestId: string; turnId: string; itemId: string };
function readSignal(reply: FastifyReply): AbortSignal {
  const controller = new AbortController();
  reply.raw.once('close', () => { if (!reply.raw.writableEnded) controller.abort(); });
  return controller.signal;
}

export function registerApi(app: FastifyInstance, options: {
  dataDir: string; runtime: Runtime; projects: Projects; authenticated: (request: FastifyRequest) => () => boolean;
  uploads?: UploadService; uploadOwner?: (request:FastifyRequest)=>string;
  diagnostic?: (event:DiagnosticEvent)=>void;
}) {
  const { runtime, projects } = options;
  const empty = { type: 'object', additionalProperties: false, properties: {} };
  app.addHook('onRoute', route => {
    if (!route.url.startsWith('/api/projects') && !route.url.startsWith('/api/project-catalog') && !route.url.startsWith('/api/sessions')) return;
    const fields: Record<string, unknown> = {};
    if(route.url.includes(':workspaceId'))fields.workspaceId={type:'string',pattern:'^[a-f0-9]{24}$'};
    if (route.url.includes(':threadId')) fields.threadId = { ...short, pattern: '^[a-zA-Z0-9-]+$' };
    if (route.url.includes(':requestId')) fields.requestId = { ...short, maxLength: 256, pattern: '^[a-zA-Z0-9:_-]+$' };
    for (const name of ['turnId', 'itemId']) if (route.url.includes(':' + name)) fields[name] = { ...short, maxLength: 256, pattern: '^[a-zA-Z0-9:_-]+$' };
    if(route.url.includes(':imageId'))fields.imageId={type:'string',pattern:'^[a-f0-9]{64}$'};
    route.schema = { querystring: empty, ...route.schema,
      ...(Object.keys(fields).length ? { params: { ...empty, required: Object.keys(fields), properties: fields } } : {}),
      ...(/\/(release|refresh|release-on-leave|cancel-release)$/.test(route.url) ? { body: empty } : {}),
    };
  });
  const metadata = new MetadataStore(join(options.dataDir, 'metadata.sqlite'));
  const accountUsage=new AccountUsage(runtime,metadata.db);
  const inputs=new AsyncInputs(metadata.db,runtime);
  app.post('/api/sessions/:threadId/turns/:turnId/items/:itemId/answer',{schema:body({answers:{type:'array',minItems:1,maxItems:20,items:text},clientRequestId:requestId,expectedTurnId:short},['answers','clientRequestId'])},async request=>{const p=params(request);return inputs.answer(p.threadId,p.turnId,p.itemId,request.body as any);});
  app.get('/api/account/usage',{schema:{querystring:{type:'object',additionalProperties:false,properties:{refresh:{type:'string',enum:['true']}}}}},async request=>shared.readUsage((request.query as any).refresh==='true',request.headers['x-codex-read-mode']==='passive'));
  app.post('/api/account/usage/reset',{schema:{...body({accountId:{type:'string',pattern:'^[a-f0-9]{64}$'},creditId:{type:'string',minLength:1,maxLength:512},idempotencyKey:{type:'string',format:'uuid'}}),querystring:empty}},async request=>accountUsage.reset(request.body as any));
  const readMeta = (threadId: string) => { try { return metadata.get(threadId); } catch { return null; } };
  const saveMeta = (threadId: string, projectPath: string | null, title: string | null) => {
    try {
      const previous=readMeta(threadId),saved=metadata.save(threadId, projectPath, title);
      const sameProject=previous&&(previous.project_path===null?null:pathKey(previous.project_path))===(saved.project_path===null?null:pathKey(saved.project_path));
      if(!sameProject||previous!.web_title!==saved.web_title)shared.invalidateSessions();return undefined;
    }
    catch { return 'Web metadata could not be saved; native thread history remains available.'; }
  };
  const connections = new Set<{ valid: () => boolean; close: () => void }>();
  const shared=new SharedClientState(runtime,accountUsage,loadSessions,options.diagnostic);
  const catalog=new ProjectCatalog(runtime,projects,metadata,()=>shared.invalidateProjectCatalog());
  shared.setViewerListener(count=>{catalog.setViewers(count);runtime.setViewerCount(count);});
  const catalogChanged=()=>catalog.invalidate();
  runtime.on('projectCatalogChanged',catalogChanged);
  app.addHook('onReady',async()=>{catalog.start();});
  app.get('/api/project-catalog',async request=>catalog.read(request.headers['x-codex-read-mode']==='passive'));
  app.post('/api/project-catalog/:workspaceId/retry',{schema:body({},[])},async request=>catalog.retry((request.params as any).workspaceId));
  const saveFork=(thread:any)=>{const change=metadata.registerFork(thread);if(change==='hard')shared.invalidateSessions('metadata');else if(change==='soft')shared.refreshSessions('fork');};
  const closeInvalid = () => { for (const connection of connections) if (!connection.valid()) connection.close(); };
  const expiry = setInterval(closeInvalid, 10_000); expiry.unref();
  app.addHook('preClose', async () => {runtime.off('projectCatalogChanged',catalogChanged);await catalog.close();for (const connection of [...connections]) connection.close();shared.close();accountUsage.close(); });
  app.addHook('onClose', async () => {
    clearInterval(expiry); for (const connection of [...connections]) connection.close();
    shared.close();accountUsage.close();try{await runtime.close();}finally{metadata.close();}
  });

  async function projectForCwd(cwd: unknown) {
    return typeof cwd === 'string' && isAbsolute(cwd) && (process.platform === 'win32' || !cwd.startsWith('//'))
      ? (await projects.list()).find(p => pathKey(resolve(p.path)) === pathKey(resolve(cwd))) ?? null : null;
  }

  async function associated(threadId: string, signal?: AbortSignal,restartHistory=false) {
    const snapshot = await runtime.snapshot(threadId, { window: true, signal,restartHistory });
    inputs.reconcile(threadId,snapshot);
    const project = await projectForCwd(snapshot.thread.cwd);
    const warning = saveMeta(threadId, readMeta(threadId)?.project_path ?? project?.path ?? null, null);
    try{saveFork(snapshot.thread);}catch{}
    return decorateSnapshot(snapshot,project,warning);
  }
  function decorateSnapshot(snapshot:any,project:any,warning?:string){return {...snapshot,project,metadata:readMeta(snapshot.thread.id),inputAnswers:inputs.states(snapshot.thread.id),warning};}

  const turnFields={model:short,effort:short,permissionMode:{type:'string',enum:['ask','auto-review','full-access','custom']},attachmentIds:{type:'array',maxItems:5,uniqueItems:true,items:{type:'string',pattern:'^[a-f0-9-]{36}$'}}};
  const newTaskFields={...turnFields,useLastTaskSettings:{type:'boolean'}};
  const readLastTaskSettings=()=>{
    try{return metadata.lastTaskSettings();}
    catch{throw sharedStateUnavailable();}
  };
  app.get('/api/last-task-settings',{schema:{querystring:empty}},async()=>readLastTaskSettings());
  async function attachments(input:any,request:FastifyRequest,threadId:string|null){
    if(!input.attachmentIds?.length)return [];
    if(!options.uploads||!options.uploadOwner)throw Object.assign(new Error('Attachments unavailable'),{statusCode:503});
    const claimed=await options.uploads.claim(options.uploadOwner(request),threadId,input.clientRequestId,input.attachmentIds);
    return claimed.inputs.map(item=>item.type==='text'?{...item,text_elements:[] as []}:item);
  }
  async function settleFailedAttachments(input:any,request:FastifyRequest,error:any){
    const safe=['RUNTIME_INVALID_INPUT','RUNTIME_THREAD_BUSY','RUNTIME_THREAD_CONFLICT','RUNTIME_STEER_CONFLICT','RUNTIME_NOT_FOUND','RUNTIME_PERMISSION_UNAVAILABLE'];
    if(!input.attachmentIds?.length)return;
    if(turnNotStartedErrors.has(error.code)||(error.statusCode<500&&!error.partial?.threadId&&safe.includes(error.code))){
      await options.uploads!.rollbackClaim(options.uploadOwner!(request),input.clientRequestId);
    }else if(error.partial?.threadId){
      await options.uploads!.bindClaim(options.uploadOwner!(request),input.clientRequestId,error.partial.threadId,{confirmed:false});
    }
  }
  function* nativeUserMessages(turns:unknown){
    if(!Array.isArray(turns))return;
    for(const turn of turns){
      if(!Array.isArray(turn?.items))continue;
      for(const item of turn.items){
        if(item?.type==='userMessage'&&typeof item.id==='string'&&typeof item.clientId==='string'&&Array.isArray(item.content)){
          yield {clientId:item.clientId,content:item.content};
        }
      }
    }
  }
  function attachmentPreviews(request:FastifyRequest,threadId:string,turns:unknown){
    if(!options.uploads||!options.uploadOwner)return [];
    const owner=options.uploadOwner(request);
    options.uploads.confirmClaims(owner,threadId,nativeUserMessages(turns));
    return options.uploads.listForThread(owner,threadId).map(item=>({...item,url:'/api/uploads/'+item.uploadId}));
  }
  async function createSession(input: any,request:FastifyRequest) {
    const project = input.projectId ? await projects.resolve(input.projectId) : null;
    const nativeProjectId=await catalog.resolve(project?.id,input.nativeProjectId);
    const nativeInput=await attachments(input,request,null);
    let result:any;
    try{
      result=await runtime.create({ cwd: project?.path ?? projects.root, nativeProjectId,clientRequestId: input.clientRequestId, prompt: input.prompt, model: input.model,effort:input.effort,permissionMode:input.permissionMode,...(nativeInput.length?{nativeInput}:{}) }, {
        ...(input.useLastTaskSettings?{read:()=>readLastTaskSettings().lastUsed}:{}),
        record:pair=>{
          let snapshot;
          try{snapshot=metadata.saveLastTaskSettings(pair);}
          catch{
            try{options.diagnostic?.({event:'last_task_settings_write_failed',requestId:request.id});}catch{/* An accepted turn remains successful. */}
            return;
          }
          shared.publishLastTaskSettings(snapshot);
          return snapshot;
        },
      });
    }
    catch(error:any){if(error.partial?.threadId)shared.invalidateSessions();await settleFailedAttachments(input,request,error);throw error;}
    if(nativeInput.length)await options.uploads!.bindClaim(options.uploadOwner!(request),input.clientRequestId,result.threadId);
    const warning = saveMeta(result.threadId, project?.path ?? null, null);
    return { ...result, warning,...(result.initialSnapshot?{initialSnapshot:decorateSnapshot(result.initialSnapshot,project,warning)}:{}) };
  }

  const desktopProjectlessRoot=process.platform==='win32'?join(homedir(),'Documents','Codex'):null;
  app.get('/api/projects', async () => ({ projects: await projects.list(), workRoot:projects.root,desktopProjectlessRoot }));
  app.post('/api/model-defaults', { schema: body({ model: short, effort: short, projectId: short,expectedVersion:{type:'string',minLength:1,maxLength:512},lastTaskRevision:{type:'integer',minimum:1,maximum:Number.MAX_SAFE_INTEGER} }, ['model']) }, async request => {
    const input = request.body as {model:string;effort?:string;projectId?:string;expectedVersion?:string;lastTaskRevision?:number};
    if(!input.expectedVersion)throw settingsError(409,'SETTINGS_VERSION_REQUIRED','缺少读取时的配置版本，请刷新页面后再保存。');
    const cwd = input.projectId ? (await projects.resolve(input.projectId)).path : projects.root;
    const guard=input.lastTaskRevision===undefined?undefined:()=>{
      if(metadata.lastTaskSettings().revision!==input.lastTaskRevision)throw settingsError(409,'SETTINGS_LAST_TASK_SUPERSEDED','已有更新的任务设置。');
    };
    guard?.();
    return runtime.saveModelDefaults(cwd, input.model, input.effort,input.expectedVersion,guard);
  });
  app.post('/api/projects/refresh', async () => {const result=await projects.refresh();await catalog.sync();void catalog.maintain();return {projects:result,workRoot:projects.root,desktopProjectlessRoot};});
  app.get('/api/models',{schema:{querystring:{type:'object',additionalProperties:false,properties:{refresh:{type:'string',enum:['true']}}}}},async request=>shared.readModels((request.query as any).refresh==='true',request.headers['x-codex-read-mode']==='passive'));
  app.post('/api/models/reload',{schema:body({mode:{enum:['normal','force']},version:{type:'string',pattern:'^[a-f0-9]{64}$'}},[])},async request=>({...await runtime.reloadModels(request.body as any),source:runtime.modelInfo()}));
  app.get('/api/permission-modes',{schema:{querystring:{type:'object',additionalProperties:false,properties:{projectId:short}}}},async request=>runtime.permissionModes((request.query as any).projectId?(await projects.resolve((request.query as any).projectId)).path:projects.root));
  const projectFields = { name: short, folderName: { ...short, maxLength: 80 }, initialPrompt: {...text,minLength:0}, clientRequestId: requestId, ...newTaskFields };
  for (const clone of [false, true]) {
    app.post(clone ? '/api/projects/clone' : '/api/projects', {
      schema: body({ ...projectFields, ...(clone ? { repoUrl: { ...text, maxLength: 2048 } } : {}) }, clone ? ['name','folderName','repoUrl'] : ['name','folderName']),
    }, async (request, reply) => {
      const input = request.body as any;
      if (input.initialPrompt && !input.clientRequestId) return reply.code(400).send({ error: 'clientRequestId required with initialPrompt' });
      const project = await projects.create(input);
      catalog.invalidate();
      try {
        if(!input.clientRequestId)return {project,nativeProjectId:await catalog.resolve(project.id)};
        return { project, session: await createSession({ ...input, projectId: project.id, prompt: input.initialPrompt },request) };
      } catch (error: any) {
        if(error.code==='SHARED_STATE_UNAVAILABLE')return reply.code(error.statusCode).send({error:error.message,code:error.code,project});
        const known = typeof error.code === 'string' && error.code.startsWith('RUNTIME_');
        return reply.code(known ? error.statusCode : 500).send({
          error: !input.clientRequestId ? 'Project directory created; native project synchronization failed. Retry adding this directory.' : error.statusCode === 504 ? 'Project created; session result is uncertain. Check Recent Sessions before retrying.' : 'Project created; session could not be confirmed. Check Recent Sessions before retrying.',
          code: known ? error.code : 'SESSION_CREATION_FAILED', project, partial: known ? error.partial : undefined, nativeReason: known ? error.nativeReason : undefined,
        });
      }
    });
  }
  app.get('/api/sessions', { schema: { querystring: { type: 'object', additionalProperties: false, properties: { cursor: { ...text, maxLength: 4096 }, searchTerm:{type:'string',maxLength:200}, sortKey:{type:'string',enum:['updated_at','created_at']},includeHidden:{type:'string',enum:['true','false']},archived:{type:'string',enum:['true','false']},refresh:{type:'string',enum:['true']},recovery:{type:'string',enum:['foreground','stream-ready','shared-update','manual']} } } } }, async request => {
    const query=request.query as any;
    return shared.readSessions({cursor:query.cursor,sortKey:query.sortKey??'updated_at',archived:query.archived==='true',includeHidden:query.includeHidden==='true',searchTerm:(query.searchTerm??'').trim()},query.refresh==='true',true,request.id,request.headers['x-codex-read-mode']==='passive');
  });
  async function loadSessions(query:SessionQuery,signal:AbortSignal){
    const {sortKey,archived,includeHidden,searchTerm}=query;
    let nativeCursor:string|null|undefined=query.cursor,forkBefore=Number.MAX_SAFE_INTEGER;
    if(query.cursor){
      try{
        if(!/^web2:[A-Za-z0-9_-]+$/.test(query.cursor))throw Error();
        const page=JSON.parse(Buffer.from(query.cursor.slice(5),'base64url').toString());
        if(!page||!['archived,forkBefore,includeHidden,native,sortKey','archived,forkBefore,includeHidden,native,searchTerm,sortKey'].includes(Object.keys(page).sort().join(','))||(page.searchTerm??'')!==searchTerm||page.sortKey!==sortKey||page.archived!==archived||page.includeHidden!==includeHidden||!Number.isSafeInteger(page.forkBefore)||page.forkBefore<1||(page.native!==null&&(typeof page.native!=='string'||!page.native||page.native.length>2048)))throw Error();
        nativeCursor=page.native;forkBefore=page.forkBefore;
      }catch{throw Object.assign(new Error('Session cursor is invalid; refresh the list'),{statusCode:400,code:'SESSION_CURSOR_INVALID'});}
    }
    signal.throwIfAborted();
    let result=nativeCursor===null?{data:[],nextCursor:null}:await runtime.list(nativeCursor,archived,sortKey,searchTerm);signal.throwIfAborted();const wanted=Math.max(1,result.data.length);const data:any[]=[],nativeIds=new Set<string>();
    // Keep hidden-heavy histories bounded; the existing Load more action continues at nextCursor.
    const seen=new Set<string>(nativeCursor?[nativeCursor]:[]);
    for(let pages=1;;pages++){
      for(const thread of result.data){nativeIds.add(thread.id);const meta=readMeta(thread.id);if(archived||includeHidden||!meta?.hidden)data.push({...thread,metadata:meta});}
      if(result.nextCursor&&seen.has(result.nextCursor))throw Object.assign(new Error('Native session pagination is invalid'),{statusCode:503,code:'RUNTIME_UNAVAILABLE'});
      if(data.length>=wanted||!result.nextCursor||pages>=5)break;
      signal.throwIfAborted();seen.add(result.nextCursor);result=await runtime.list(result.nextCursor,archived,sortKey,searchTerm);signal.throwIfAborted();
    }
    const candidates=metadata.knownForks(forkBefore),deadline=Date.now()+5000;let processed=0,forkReadsFailed=false;
    // ponytail: two bounded streams, sort all loaded rows in the browser; no whole-history snapshot.
    for(let offset=0;offset<candidates.length&&Date.now()<deadline;offset+=4){
      signal.throwIfAborted();
      const batch=candidates.slice(offset,offset+4);
      const rows=await Promise.all(batch.map(async candidate=>{if(nativeIds.has(candidate.id))return null;try{return await runtime.forkListHeader(candidate.id,Math.max(1,deadline-Date.now()));}catch(error){if((error as any)?.code==='RUNTIME_BACKGROUND_DEFERRED')throw error;forkReadsFailed=true;return null;}}));
      signal.throwIfAborted();
      for(const row of rows)if(row&&row.archived===archived&&!data.some(thread=>thread.id===row.thread.id)){const meta=readMeta(row.thread.id);if((archived||includeHidden||!meta?.hidden)&&(!searchTerm||String(row.thread.name||meta?.web_title||'').toLowerCase().includes(searchTerm.toLowerCase())))data.push({...row.thread,metadata:meta});}
      processed+=batch.length;
    }
    if(processed)forkBefore=candidates[processed-1].seq;
    const forksPending=metadata.hasForksBefore(forkBefore),native=result.nextCursor;
    const nextCursor=native||forksPending?'web2:'+Buffer.from(JSON.stringify({native,forkBefore,sortKey,archived,includeHidden,searchTerm})).toString('base64url'):null;
    const time=(thread:any)=>Number(sortKey==='created_at'?thread.createdAt:thread.recencyAt??thread.createdAt)||0;
    data.sort((a,b)=>time(b)-time(a)||String(a.id).localeCompare(String(b.id)));
    return { data, nextCursor,forksPending,forkReadsFailed };
  }
  app.post('/api/sessions', { schema: body({ projectId: short,nativeProjectId:{...short,type:['string','null']}, clientRequestId: requestId, prompt: {...text,minLength:0}, ...newTaskFields }, ['clientRequestId']) }, async request => createSession(request.body,request));
  app.post('/api/sessions/:threadId/cwd',{schema:body({workspaceId:{type:'string',minLength:1,maxLength:120}})},async request=>{
    const id=params(request).threadId,workspaceId=(request.body as any).workspaceId,workspace=await projects.resolve(workspaceId),thread=await runtime.threadHeaderRead(id);
    if(typeof thread.projectId!=='string'||!thread.projectId)throw Object.assign(new Error('请选择已归属项目的会话。'),{statusCode:409,code:'RUNTIME_PROJECT_SYNC_FAILED'});
    await catalog.resolve(workspaceId,thread.projectId);
    const result=await runtime.setThreadCwd(id,workspace.path,thread.projectId);shared.invalidateSessions('metadata');return {...result,workspaceId};
  });
  app.post('/api/sessions/:threadId/fork', { schema: body({ lastTurnId: { ...short, maxLength: 256, pattern: '^[a-zA-Z0-9:_-]+$' }, clientRequestId: requestId }) }, async request => {
    const result = await runtime.fork(params(request).threadId, request.body as { lastTurnId: string; clientRequestId: string },source=>metadata.nextForkTitle(source));
    let warning: string | undefined;
    try{saveFork(result.header);}catch{warning='Web fork metadata could not be saved; native thread history remains available.';}
    try { const project = await projectForCwd(result.cwd); warning = saveMeta(result.threadId, project?.path ?? null, null)??warning; }
    catch { warning = 'Web metadata could not be saved; native thread history remains available.'; }
    return { threadId: result.threadId, status: result.status, warning };
  });
  app.get('/api/sessions/:threadId',{schema:{querystring:{type:'object',additionalProperties:false,properties:{restartHistory:{type:'string',enum:['true']}}}}}, async (request,reply) => {const id=params(request).threadId;const snapshot=await associated(id,readSignal(reply),(request.query as any).restartHistory==='true');return {...snapshot,attachmentPreviews:attachmentPreviews(request,id,snapshot.thread.turns)};});
  app.get('/api/sessions/:threadId/history', { schema: { querystring: { type: 'object', additionalProperties: false, required: ['before'], properties: { before: { ...short, maxLength: 256, pattern: '^[a-zA-Z0-9:_-]+$' } } } } }, async (request,reply) => {
    const id = params(request).threadId;
    const page=await runtime.history(id,(request.query as any).before,readSignal(reply));
    inputs.reconcile(id,{thread:{turns:page.turns}});
    return { ...page, inputAnswers:inputs.states(id), attachmentPreviews:attachmentPreviews(request,id,page.turns) };
  });
  app.get('/api/sessions/:threadId/turns/:turnId/items/:itemId/output', async request => {
    const { threadId, turnId, itemId } = params(request);
    return runtime.output(threadId, turnId, itemId);
  });
  // At most 4 MiB of thumbnails; two workers keep decoding off the history response path.
  type ImageResult=Awaited<ReturnType<typeof renderNativeImage>>;
  const thumbnails=new Map<string,ImageResult>(),imageJobs=new Map<string,Promise<ImageResult>>(),workers=[Promise.resolve(),Promise.resolve()];let nextWorker=0;
  app.get('/api/sessions/:threadId/turns/:turnId/items/:itemId/images/:imageId',{schema:{querystring:{type:'object',additionalProperties:false,properties:{size:{type:'string',enum:['thumbnail','original']}}}}},async(request,reply)=>{
    const {threadId,turnId,itemId,imageId}=request.params as any,original=(request.query as any).size==='original';
    const key=JSON.stringify([threadId,turnId,itemId,imageId,original]);
    let result=!original?thumbnails.get(key):undefined;
    if(!result){
      let job=imageJobs.get(key);
      if(!job){
        if(imageJobs.size>=32)return reply.code(429).header('retry-after','2').send({error:'图片加载繁忙，请稍后重试。'});
        const worker=nextWorker++%workers.length;
        job=workers[worker].then(async()=>renderNativeImage(await runtime.image(threadId,turnId,itemId,imageId),original));
        workers[worker]=job.then(()=>{},()=>{});imageJobs.set(key,job);
      }
      try{result=await job;if(!original){thumbnails.set(key,result);while(thumbnails.size>64)thumbnails.delete(thumbnails.keys().next().value!);}}
      finally{if(imageJobs.get(key)===job)imageJobs.delete(key);}
    }
    return reply.header('cache-control','no-store').header('content-disposition','inline').type(result.type).send(result.bytes);
  });
  app.post('/api/sessions/:threadId/messages', { schema: body({ text:{...text,minLength:0}, clientRequestId: requestId, expectedTurnId:short, ...turnFields }, ['text','clientRequestId']) }, async request => {const input=request.body as any;const nativeInput=await attachments(input,request,params(request).threadId);try{const result=await runtime.send(params(request).threadId,{text:input.text,clientRequestId:input.clientRequestId,expectedTurnId:input.expectedTurnId,model:input.model,effort:input.effort,permissionMode:input.permissionMode,...(nativeInput.length?{nativeInput}:{})});if(nativeInput.length)await options.uploads!.bindClaim(options.uploadOwner!(request),input.clientRequestId,params(request).threadId);return result;}catch(error){await settleFailedAttachments(input,request,error);throw error;}});
  app.post('/api/sessions/:threadId/abort',{schema:body({expectedTurnId:short},[])},async request=>runtime.abort(params(request).threadId,(request.body as {expectedTurnId?:string}|undefined)?.expectedTurnId));
  for(const archived of [true,false])app.post('/api/sessions/:threadId/'+(archived?'archive':'unarchive'),{schema:body({},[])},async request=>{const result=await runtime.archive(params(request).threadId,archived);shared.invalidateSessions('archive');return result;});
  app.post('/api/sessions/:threadId/open',{schema:body({},[])},async request=>runtime.open(params(request).threadId));
  app.post('/api/sessions/:threadId/release', async request => {const result=await runtime.release(params(request).threadId);shared.refreshSessions('release');return result;});
  app.post('/api/sessions/:threadId/release-on-leave', async request => {const result=await runtime.requestRelease(params(request).threadId);shared.refreshSessions('release');return result;});
  app.post('/api/sessions/:threadId/cancel-release', async request => {const result=await runtime.cancelRelease(params(request).threadId);shared.refreshSessions('release');return result;});
  app.post('/api/sessions/:threadId/name',{schema:body({name:short},['name'])},async request=>{const id=params(request).threadId;const name=(request.body as any).name.trim();if(!name)throw Object.assign(new Error('Invalid name'),{statusCode:400});await runtime.rename(id,name);const current=readMeta(id);const value=metadata.update(id,{webTitle:name});shared.invalidateSessions('name');return {name,metadata:value,warning:current===null?'Web metadata created':undefined};});
  app.post('/api/sessions/:threadId/metadata',{schema:body({favorite:{type:'boolean'},hidden:{type:'boolean'}},[])},async request=>{const value=metadata.update(params(request).threadId,request.body as any);shared.invalidateSessions();return {metadata:value};});
  app.post('/api/sessions/:threadId/metadata/clear',{schema:body({},[])},async request=>{const id=params(request).threadId;metadata.clear(id);runtime.invalidateForkHeader(id);shared.invalidateSessions();return {metadata:null};});
  app.post('/api/sessions/:threadId/requests/:requestId/respond', { schema: body({ answer: { type: 'object', maxProperties: 8 } }) }, async request => runtime.respond(params(request).threadId, params(request).requestId, (request.body as any).answer));

  const boundProject=async(threadId:string)=>{const project=await projectForCwd(await runtime.threadCwd(threadId));if(!project)throw Object.assign(new Error('This thread is not bound to a project in WORK_ROOT'),{statusCode:404,code:'PROJECT_ERROR'});return project;};
  const boundFiles=async(threadId:string)=>{const cwd=await runtime.threadCwd(threadId),project=await projectForCwd(cwd);if(project)return project.id;if(typeof cwd==='string'&&isAbsolute(cwd)&&pathKey(resolve(cwd))===pathKey(resolve(projects.root)))return undefined;throw Object.assign(new Error('This thread has no readable file root in WORK_ROOT'),{statusCode:404,code:'PROJECT_ERROR'});};
  registerRichPreviewRoutes(app,projects,boundProject);
  app.get('/api/sessions/:threadId/git/status', { schema: { querystring: { type: 'object', additionalProperties: false, properties: { staged: { type: 'string', enum: ['true','false'] } } } } }, async request => {
    const project = await boundProject(params(request).threadId);
    return projects.gitStatus(project.id);
  });
  const repositoryPath={type:'string',maxLength:1024};
  app.get('/api/sessions/:threadId/git/repositories',async request=>{const project=await boundProject(params(request).threadId);return projects.gitRepositories(project.id);});
  app.post('/api/sessions/:threadId/git/fetch',{schema:body({repository:repositoryPath},[])},async request=>{const project=await boundProject(params(request).threadId);return projects.fetchRemotes(project.id,(request.body as any)?.repository);});
  app.get('/api/sessions/:threadId/git/log',{schema:{querystring:{type:'object',additionalProperties:false,properties:{repository:repositoryPath,ref:{type:'string',minLength:1,maxLength:512},cursor:{type:'string',minLength:1,maxLength:4096}}}}},async request=>{const project=await boundProject(params(request).threadId),q=request.query as any;return projects.gitLog(project.id,q.ref??'HEAD',q.cursor,q.repository);});
  app.get('/api/sessions/:threadId/git/commit',{schema:{querystring:{type:'object',additionalProperties:false,required:['commit'],properties:{repository:repositoryPath,commit:{type:'string',pattern:'^[0-9a-fA-F]{40,64}$'},parent:{type:'string',pattern:'^[0-9a-fA-F]{40,64}$'}}}}},async request=>{const project=await boundProject(params(request).threadId),q=request.query as any;return projects.gitCommit(project.id,q.commit,q.parent,q.repository);});
  app.get('/api/sessions/:threadId/git/commit/diff',{schema:{querystring:{type:'object',additionalProperties:false,required:['commit','path'],properties:{repository:repositoryPath,commit:{type:'string',pattern:'^[0-9a-fA-F]{40,64}$'},parent:{type:'string',pattern:'^[0-9a-fA-F]{40,64}$'},path:{type:'string',minLength:1,maxLength:1024}}}}},async request=>{const project=await boundProject(params(request).threadId),q=request.query as any;return projects.gitCommitDiff(project.id,q.commit,q.parent,q.path,q.repository);});
  app.get('/api/sessions/:threadId/git/files',{schema:{querystring:{type:'object',additionalProperties:false,properties:{repository:repositoryPath,staged:{type:'string',enum:['true','false']}}}}},async request=>{const project=await boundProject(params(request).threadId),q=request.query as any;return projects.gitFiles(project.id,q.staged==='true',q.repository);});
  app.get('/api/sessions/:threadId/git/diff',{schema:{querystring:{type:'object',additionalProperties:false,properties:{repository:repositoryPath,staged:{type:'string',enum:['true','false']},path:{type:'string',minLength:1,maxLength:1024}}}}},async request=>{const project=await boundProject(params(request).threadId),q=request.query as any;return q.path?projects.gitFileDiff(project.id,q.path,q.staged==='true',q.repository):projects.gitDiff(project.id,q.staged==='true',q.repository);});
  app.get('/api/sessions/:threadId/git/diff/patch',{schema:{querystring:{type:'object',additionalProperties:false,required:['path'],properties:{repository:repositoryPath,staged:{type:'string',enum:['true','false']},path:{type:'string',minLength:1,maxLength:1024}}}}},async(request,reply)=>{const project=await boundProject(params(request).threadId),q=request.query as any;const patch=await projects.gitPatch(project.id,q.path,q.staged==='true',q.repository);if(Buffer.byteLength(patch)>5*1024*1024)return reply.code(413).send({error:'Patch exceeds 5 MiB'});return reply.type('text/x-diff; charset=utf-8').header('content-disposition','attachment; filename="change.patch"').send(patch);});
  function fileRoutes(base:string,target:(request:FastifyRequest)=>Promise<string|undefined>,sessionFiles=false){
    const path={type:'string',minLength:1,maxLength:1024},directory={type:'string',maxLength:1024},
      name={type:'string',minLength:1,maxLength:255},workspaceId={type:'string',pattern:'^[a-f0-9]{24}$'};
    const query=(properties:Record<string,unknown>,required:string[]=[])=>({querystring:{type:'object',additionalProperties:false,properties,required}});
    const fileBody=(properties:Record<string,unknown>)=>({
      ...query({}), ...body({...properties,workspaceId},[...Object.keys(properties),...(sessionFiles?['workspaceId']:[])]),
    });
    const writableTarget=async(request:FastifyRequest,expected?:string)=>{
      const id=await target(request);
      if(!id)throw Object.assign(new Error('The workspace overview is read-only.'),{statusCode:403,code:'FILE_WRITE_FORBIDDEN'});
      if(expected!==undefined&&id!==expected)throw Object.assign(new Error('The active workspace has changed.'),{statusCode:409,code:'WORKSPACE_CHANGED'});
      return id;
    };
    app.get(base,{schema:query({directory})},async request=>projects.listFiles(await target(request),(request.query as any).directory??''));
    app.get(base+'/entry',{schema:query({path},['path'])},async request=>projects.fileEntry(await target(request),(request.query as any).path));
    app.get(base+'/content',{schema:query({path},['path'])},async request=>projects.readFile(await target(request),(request.query as any).path));
    app.get(base+'/raw',{schema:query({path},['path'])},async(request,reply)=>{
      const image=await projects.readRawImage(await target(request),(request.query as any).path);
      return reply.headers({'cache-control':'no-store','x-content-type-options':'nosniff','content-security-policy':"default-src 'none'; sandbox",'content-disposition':'inline'}).type(image.type).send(image.bytes);
    });
    app.get(base+'/image',{schema:query({path,v:{type:'string',maxLength:64},...(sessionFiles?{repository:repositoryPath,revision:{type:'string',pattern:'^(index|[0-9a-fA-F]{40,64})$'}}:{})},['path'])},async(request,reply)=>{
      const id=await target(request),q=request.query as any;
      if(id===undefined&&(q.revision!==undefined||q.repository!==undefined))return reply.code(400).send({error:'Root file previews do not support Git versions'});
      const image=await projects.readImage(id,q.path,q.revision,q.repository);return reply.headers({'cache-control':'no-store','x-content-type-options':'nosniff','content-security-policy':"default-src 'none'; sandbox"}).type('image/webp').send(image);
    });
    app.get(base+'/edit',{schema:query({path,workspaceId},['path'])},async(request,reply)=>{
      const input=request.query as {path:string;workspaceId?:string};
      const document=await projects.editFile(await writableTarget(request,input.workspaceId),input.path);
      return reply.header('cache-control','no-store').send(document);
    });
    app.post(base+'/save',{bodyLimit:FILE_SAVE_BODY_LIMIT,schema:fileBody({path,text:{type:'string'},version:{type:'string',pattern:'^[a-f0-9]{64}$'}})},async request=>{
      const input=request.body as {path:string;text:string;version:string;workspaceId?:string};
      return projects.saveFile(await writableTarget(request,input.workspaceId),input);
    });
    app.post(base+'/create',{schema:fileBody({directory,name,type:{type:'string',enum:['file','directory']}})},async request=>{
      const input=request.body as {directory:string;name:string;type:'file'|'directory';workspaceId?:string};
      return projects.createFileEntry(await writableTarget(request,input.workspaceId),input);
    });
    app.post(base+'/rename',{schema:fileBody({path,name})},async request=>{
      const input=request.body as {path:string;name:string;workspaceId?:string};
      return projects.renameFileEntry(await writableTarget(request,input.workspaceId),input);
    });
    app.post(base+'/delete',{schema:fileBody({path})},async request=>{
      const input=request.body as {path:string;workspaceId?:string};
      return projects.deleteFileEntry(await writableTarget(request,input.workspaceId),input.path);
    });
  }
  fileRoutes('/api/files',async()=>undefined);
  fileRoutes('/api/projects/:workspaceId/files',async request=>(request.params as {workspaceId:string}).workspaceId);
  fileRoutes('/api/sessions/:threadId/files',request=>boundFiles(params(request).threadId),true);
  app.post('/api/sessions/:threadId/test-reports',{schema:body({turnId:short,commandItemId:short,relativePath:{type:'string',minLength:1,maxLength:1024},format:{type:'string',enum:['junit']}},['turnId','commandItemId','relativePath','format'])},async request=>{const id=params(request).threadId,input=request.body as any,project=await boundProject(id),command=await runtime.command(id,input.turnId,input.commandItemId);return parseTestReport(projects,project.id,command,input);});

  app.get('/api/sessions/:threadId/status', { schema: { querystring: { type: 'object', additionalProperties: false, properties: { epoch: { ...short, pattern: '^[a-zA-Z0-9-]+$' } } } } }, async request => runtime.status(params(request).threadId, (request.query as any).epoch));
  function eventStream(request:FastifyRequest,reply:FastifyReply,changed?:(event:any)=>void){
    const valid = options.authenticated(request);
    reply.hijack();
    const stream = reply.raw;
    stream.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive', 'x-accel-buffering': 'no' });
    let closed = false;
    const close = () => {
      if (closed) return; closed = true;
      clearInterval(heartbeat);if(changed)runtime.off('change',changed);unsubscribe();connections.delete(connection);stream.end();
    };
    const write = (kind: string, data: unknown, id?: string) => {
      if (closed) return;
      if (stream.destroyed || stream.writableEnded) return close();
      if (!valid() || stream.writableLength > 256 * 1024) return close();
      try { stream.write(`${id ? `id: ${id}\n` : ''}event: ${kind}\ndata: ${JSON.stringify(data)}\n\n`); }
      catch { close(); }
    };
    const heartbeat = setInterval(() => write('ping', {}), eventHeartbeatMs); heartbeat.unref();
    const connection = { valid, close }; connections.add(connection);
    let unsubscribe=()=>{};
    stream.on('error', close); stream.on('close', close);if(changed)runtime.on('change',changed);
    const subscribe=()=>{
      write('ready',shared.resumeVersions());
      if(closed)return;
      try{write('last-task-settings',readLastTaskSettings());}
      catch{try{options.diagnostic?.({event:'last_task_settings_read_failed',requestId:request.id});}catch{/* Shared snapshots remain available. */}}
      if(closed)return;
      unsubscribe=shared.subscribe(valid,write);if(closed)unsubscribe();
    };
    return {write,close,subscribe};
  }
  app.get('/api/state/events',{schema:{querystring:empty}},async(request,reply)=>{eventStream(request,reply).subscribe();});
  app.get('/api/sessions/:threadId/events', { schema: { querystring: { type: 'object', additionalProperties: false, properties: { cursor: { type: 'string', maxLength: 160, pattern: '^[a-zA-Z0-9-]+:[0-9]+$' } } } } }, async (request, reply) => {
    const threadId = params(request).threadId;
    const changed=(event:any)=>{if(event.threadId===threadId)write(event.kind==='resync'?'resync':'change',event,event.id);};
    const {write,subscribe}=eventStream(request,reply,changed);
    const lastId = request.headers['last-event-id'];
    const replay = runtime.replay(threadId, typeof lastId === 'string' ? lastId : (request.query as any).cursor);
    if (replay.reset) write('resync', {});
    else for (const event of replay.events) write(event.kind === 'resync' ? 'resync' : 'change', event, event.id);
    subscribe();
  });
  return { closeInvalid };
}
