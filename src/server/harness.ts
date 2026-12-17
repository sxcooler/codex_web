import {requireNative} from '../adapters/codex/registration.ts';
import { join } from 'node:path';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { harnessArtifacts, harnessModelAgents, harnessModelSteps, harnessSelection, type AgentExecutor, type HarnessCommand, type HarnessOverviewTask, type HarnessTask } from '../harness.ts';
import type { Runtime } from '../codex/runtime.ts';
import type { Projects } from '../projects.ts';
import { createExecutors, inspectRun } from '../adapters/index.ts';
import {readBoundConversation} from '../adapters/codex/index.ts';
import {probeAdapters} from '../adapters/probe.ts';
import { compareHarnessBranches } from '../orchestration/comparison.ts';
import { HarnessDispatcher } from '../orchestration/dispatcher.ts';
import { HarnessStore, HarnessStoreError } from '../orchestration/store.ts';
import {receiveLocalEvent} from '../orchestration/local-intake.ts';
import { freezeWorkflowTemplate, listWorkflowTemplates } from '../orchestration/templates.ts';
import { diffLimit, taskWorkspace, workspaceDiff } from '../orchestration/workspace.ts';
import { HarnessGateway } from '../shared/gateway.ts';
import { checkedContent, HarnessKnowledge, sha256 } from '../shared/knowledge.ts';
import type { ProjectMemoryReference, RecordAgentConversationMemory, VerifyProjectMemorySource } from '../shared/project-memory.ts';
import type { HarnessNotice } from './push.ts';
import { eventHeartbeatMs } from './event-stream.ts';
import { registerProjectMemory } from './project-memory.ts';
import type { Maintenance } from './maintenance.ts';

const base = '/api/harness/v1/projects/:projectId';
const nativeSetting={type:'string',minLength:1,maxLength:120};
const stepSelection={anyOf:[{type:'null'},{type:'object',additionalProperties:false,required:['agent'],
  properties:{agent:{enum:harnessModelAgents},model:nativeSetting,effort:nativeSetting}}]};
type Options = {
  dataDir:string;projects:Projects;runtime?:Runtime;authenticated:(request:FastifyRequest)=>boolean;
  notify:(notice:HarnessNotice)=>void;executors?:Record<'codex'|'antigravity'|'local',AgentExecutor>;editorBusy?:()=>boolean;
  verifyProjectMemorySource?:VerifyProjectMemorySource;antigravityProxyFile?:string;maintenance?:Maintenance;
};
const fields = {
  commandId:{type:'string',pattern:'^[a-zA-Z0-9_-]{8,128}$'},expectedVersion:{type:'integer',minimum:0,maximum:Number.MAX_SAFE_INTEGER},
  type:{enum:['create','approve','revise','manual_review','accept','retry','reconcile','fork','freeze_join','resolve_join']},taskId:{type:'string',format:'uuid'},
  title:{type:'string',minLength:1,maxLength:4096},text:{type:'string',maxLength:96*1024},
  model:{type:['string','null'],minLength:1,maxLength:120},effort:{type:['string','null'],minLength:1,maxLength:120},
  selections:{type:'object',additionalProperties:false,properties:Object.fromEntries(harnessModelSteps.map(step=>[step,stepSelection]))},
  templateId:{type:'string',pattern:'^[a-z0-9][a-z0-9-]{0,63}$'},templateRevision:{type:'string',pattern:'^[a-f0-9]{64}$'},
  intakeSource:{enum:['web','cli']},
  joinId:{type:'string',format:'uuid'},
  join:{type:'object',additionalProperties:false,required:['name','branchIds'],properties:{
    name:{type:'string',minLength:1,maxLength:120},strategy:{enum:['all_success','collect_all']},
    branchIds:{type:'array',minItems:2,maxItems:8,uniqueItems:true,items:{type:'string',format:'uuid'}},
  }},
};

function overviewTask(task:HarnessTask):HarnessOverviewTask {
  const {id,projectId,title,version,status,step,gate,round,updatedAt,attention,forkedFrom,model,effort,intake}=task;
  const selections=step==='verify'?undefined:{[step]:harnessSelection(task,step)};
  const keep=new Set([task.runs.at(-1),task.runs.findLast(run=>run.step==='verify'),task.runs.findLast(run=>run.endedAt&&run.digest)]);
  const runs=task.runs.filter(run=>keep.has(run)).map(run=>{
    const {id,conversationId,adapter,step,round,status,startedAt,endedAt,digest}=run;
    const model=typeof run.manifest.model==='string'?run.manifest.model:undefined;
    const effort=typeof run.manifest.effort==='string'?run.manifest.effort:undefined;
    const selection=harnessModelAgents.some(agent=>agent===adapter)&&run.manifest.selection?{agent:adapter,model,effort}:undefined;
    const confirmed=!!model&&!!run.binding&&(adapter==='codex'?!!run.binding.turnId:adapter==='antigravity'&&status==='succeeded'&&!run.reconciliation);
    return {id,conversationId,adapter,step,round,status,startedAt,endedAt,digest,manifest:{
      branch:typeof run.manifest.branch==='string'?run.manifest.branch:undefined,selection,model,effort,...(confirmed&&{modelConfirmed:true}),
    }};
  });
  return {id,projectId,title,version,status,step,gate,round,updatedAt,attention,forkedFrom,model,effort,selections,runs,
    ...(intake&&{intake:{source:intake.source}}),findings:[],responses:[]};
}

export function registerHarness(app:FastifyInstance,options:Options) {
  const store = new HarnessStore(join(options.dataDir,'harness.sqlite'));
  const unregister=options.maintenance?.register(()=>store.maintenanceTasks().map(({task,agent})=>{
    const run=task.runs.at(-1);
    const kind=task.attention?.kind??(task.status==='needs_you'?'input':task.status==='running'&&run?.manifest.dispatchPhase==='not_sent'?'writing':task.status as 'queued'|'running'|'unknown');
    return {source:'harness',provider:run?.adapter??agent,operationId:task.id,turnId:run?.id,label:task.title,
      nativeSessionId:run?.binding?.nativeSessionId,nativeTurnId:run?.binding?.turnId,kind};
  }));
  app.addHook('onClose',async()=>{unregister?.();store.close();});
  const knowledge = new HarnessKnowledge(options.dataDir);
  const gateway = new HarnessGateway(knowledge);
  app.addHook('onClose',async()=>{try{await gateway.close();}finally{knowledge.close();}});
  const executors=options.executors??createExecutors(options.runtime);
  const dispatcher = new HarnessDispatcher({dir:options.dataDir,store,knowledge,gateway,projects:options.projects,
    executors,foregroundBusy:()=>options.runtime?.foregroundBusy()||!!options.editorBusy?.(),maintenance:options.maintenance,
    quota:adapter=>executors[adapter]?.quota?.()??Promise.resolve({quota:'unknown'}),
    inspect:(run,signal)=>inspectRun(executors,run,signal)});
  const streams = new Set<()=>void>(), revocations = new Set<()=>void>();
  const pendingThreads=new Set<string>();
  const nativeChange=(event:{threadId:string;kind:string;patch?:{state?:{pending?:{requestId:string;method:string;params?:{turnId?:string}}[]}}})=>{
    if (event.kind!=='request' && !pendingThreads.has(event.threadId)) return;
    const requests=event.patch?.state?.pending;
    if (!requests) return;
    const first=requests[0];
    if (first && store.activeBinding(event.threadId)) {
      pendingThreads.add(event.threadId);
      store.setAttention(event.threadId,{nativeSessionId:event.threadId,requestId:first.requestId,turnId:first.params?.turnId,
        kind:['item/tool/requestUserInput','mcpServer/elicitation/request'].includes(first.method)?'input':'approval'});
    } else if (pendingThreads.delete(event.threadId)) store.setAttention(event.threadId,undefined);
  };
  options.runtime?.on('change',nativeChange);
  const accountChanged=(event?:{method?:string})=>{if (event?.method!=='account/rateLimits/updated') dispatcher.wake();};
  options.runtime?.on('accountChanged',accountChanged);
  app.addHook('preHandler',async request=>{
    const route=request.routeOptions.url;
    if (request.method!=='POST' || !route || !/^\/api\/sessions\/:threadId\/(?:messages|cwd|fork|release|release-on-leave|archive)$/.test(route)) return;
    if (store.activeBinding((request.params as {threadId:string}).threadId)) throw new HarnessStoreError(409,'The task owns this active session');
  });
  let activity:((task:HarnessTask)=>void)|undefined;
  const stop = store.onChange((projectId,taskId)=>{
    const task = store.get(projectId,taskId);
    activity?.(task);
    const kind=task.attention?'needs_you':task.status;
    if(kind==='needs_you'||kind==='ready'||kind==='unknown'||kind==='blocked'){
      options.notify({projectId,taskId,kind,eventKey:task.attention?'attention-'+task.attention.requestId:'task-'+task.version});
    }
  });
  app.addHook('preClose',async()=>{
    stop();options.runtime?.off('change',nativeChange);options.runtime?.off('accountChanged',accountChanged);
    for (const close of streams) close();
    await dispatcher.close();
  });
  const verify = async(request:FastifyRequest)=>{
    const {projectId} = request.params as {projectId:string};
    if (!/^[a-f0-9]{24}$/.test(projectId)) throw new HarnessStoreError(400,'Invalid project ID');
    await options.projects.resolve(projectId);
    return projectId;
  };
  registerProjectMemory(app,knowledge,{authenticated:options.authenticated,project:verify,verifySource:options.verifyProjectMemorySource});
  const recordAgentConversationMemory:RecordAgentConversationMemory=(projectId,source)=>{
    const commandId='conversation-proposal:'+sha256(JSON.stringify([source.conversationId,source.turnId]));
    knowledge.writeProjectMemory(projectId,{type:'propose-agent',commandId,expectedVersion:0,source,text:source.quote});
  };
  const selected = async(request:FastifyRequest)=>{
    const projectId = await verify(request);
    return store.get(projectId,(request.params as {taskId:string}).taskId);
  };
  app.get('/api/harness/v1/adapters',async()=>({adapters:await probeAdapters(options.runtime,options.antigravityProxyFile),dispatch:dispatcher.capacity()}));
  app.get('/api/harness/v1/overview',async(_request,reply)=>{
    reply.header('cache-control','no-store');
    const visible=await options.projects.list();
    const projects=await Promise.all(visible.map(async({id,path})=>{
      try {
        if ((await options.projects.resolve(id)).path===path) return {projectId:id,tasks:store.snapshot(id).tasks.map(overviewTask)};
      } catch { /* Report an unconfirmed project without exposing its previous tasks. */ }
      return {projectId:id,unavailable:true};
    }));
    return {projects};
  });
  app.get(base+'/templates',async request=>listWorkflowTemplates(options.projects,await verify(request)));
  app.get('/api/harness/v1/conversations/:nativeId',async request=>{
    const {nativeId}=request.params as {nativeId:string};
    if (!/^[a-zA-Z0-9-]{1,256}$/.test(nativeId)) throw new HarnessStoreError(400,'Invalid native session ID');
    return store.conversation(nativeId);
  });
  app.get(base+'/snapshot',async request=>store.snapshot(await verify(request)));
  app.get(base+'/tasks/:taskId/intake',async request=>store.intakeItem(await verify(request),(request.params as {taskId:string}).taskId));
  app.post(base+'/intake',{schema:{body:{type:'object',additionalProperties:false,required:['ruleId','source'],properties:{
    ruleId:{type:'string',pattern:'^[a-z0-9][a-z0-9-]{0,63}$'},source:{enum:['timer','ci','local']},
    windowKey:{type:'string',maxLength:128},commitSha:{type:'string',pattern:'^(?:[a-f0-9]{40}|[a-f0-9]{64})$'},
  }}}},async(request,reply)=>{
    if(!['127.0.0.1','::1','::ffff:127.0.0.1'].includes(request.ip))throw new HarnessStoreError(403,'Only the authenticated local host can submit system events');
    return reply.code(202).send(await receiveLocalEvent(store,options.projects,await verify(request),request.body as Parameters<typeof receiveLocalEvent>[3],
      ()=>options.maintenance?.assertAdmission()));
  });
  app.get(base+'/canvases',async request=>({canvases:store.canvases(await verify(request))}));
  app.post(base+'/canvases',{schema:{body:{type:'object',additionalProperties:false,required:['commandId','expectedVersion','name','taskIds'],properties:{
    commandId:fields.commandId,expectedVersion:fields.expectedVersion,id:{type:'string',format:'uuid'},name:{type:'string',minLength:1,maxLength:100},
    taskIds:{type:'array',maxItems:64,uniqueItems:true,items:{type:'string',format:'uuid'}},
  }}}},async request=>store.saveCanvas(await verify(request),request.body as Parameters<typeof store.saveCanvas>[1]));
  app.get(base+'/tasks/:taskId/runs/:runId/conversation',{schema:{querystring:{type:'object',additionalProperties:false,properties:{
    subagentId:{type:'string',pattern:'^[a-zA-Z0-9-]{1,128}$'},
  }}}},async request=>{
    const task=await selected(request),{runId}=request.params as {runId:string},run=task.runs.find(item=>item.id===runId);
    if(!run)throw new HarnessStoreError(410,'Run is no longer available in this task');
    const child=(request.query as {subagentId?:string}).subagentId;
    if(child&&!run.subagents?.some(item=>item.nativeSessionId===child))throw new HarnessStoreError(410,'No recorded subagent relationship');
    if(run.adapter!=='codex'||!run.binding||typeof run.manifest.executionCwd!=='string')return {reason:'A native conversation transcript is unavailable for this run.'};
    return readBoundConversation(requireNative(options.runtime),run.binding,run.manifest.executionCwd,child);
  });
  app.get(base+'/tasks/:taskId/runs/:runId/gateway-audit',async (request,reply)=>{
    const task=await selected(request),{runId}=request.params as {runId:string};
    if (!task.runs.some(run=>run.id===runId)) throw new HarnessStoreError(410,'Run is no longer available in this task');
    return reply.header('cache-control','no-store').send({records:knowledge.auditForRun(task.projectId,runId)});
  });
  app.get(base+'/tasks/:taskId/comparison',async request=>{
    const task=await selected(request);
    const {strategy}=request.query as {strategy?:unknown};
    return compareHarnessBranches(task,store.snapshot(task.projectId),strategy);
  });
  app.post(base+'/commands',{schema:{body:{type:'object',additionalProperties:false,properties:fields,required:['commandId','expectedVersion','type']}}},
    async(request,reply)=>{
      const id = await verify(request), input = request.body as HarnessCommand;
      try {
        if (input.title) checkedContent(input.title,4096);
        if (input.text) checkedContent(input.text);
        if (input.join?.name) checkedContent(input.join.name,120);
      } catch { throw new HarnessStoreError(400,'Command contains sensitive, binary or oversized input'); }
      const receipt=store.receipt(id,input);
      if (receipt) return reply.code(202).send(receipt);
      if ((input.type==='accept' || input.type==='manual_review' || input.type==='resolve_join') && input.taskId) {
        const current=store.get(id,input.taskId);
        if (input.type==='manual_review' && current.step==='review' && current.status==='blocked' && current.version===input.expectedVersion
            && typeof current.runs.at(-1)?.manifest.handoffDigest!=='string') {
          throw new HarnessStoreError(409,'Prepare the current frozen specification before importing its manual review.');
        }
        if (input.type!=='manual_review' && current.version===input.expectedVersion) {
          const join=current.joins?.at(-1);
          const branchIds=(input.type==='resolve_join'&&join?.id===input.joinId || input.type==='accept')
            ? join?.branchIds??[current.id] : [];
          for (const branchId of branchIds) {
            const branch=branchId===current.id?current:store.get(id,branchId);
            if (branch.status!=='ready') continue;
            const proof=branch.runs.at(-1)?.manifest.verifiedDiff as {digest?:string}|undefined;
            const workspace=await taskWorkspace(options.dataDir,options.projects,branch,false);
            const diff=await workspaceDiff(workspace.worktree,workspace.baseCommit);
            if (sha256(diff.patch)!==proof?.digest) throw new HarnessStoreError(409,'Worktree changed after verification. Send it back for verification before accepting.');
          }
        }
      }
      const workflow=input.type==='create'
        ? await freezeWorkflowTemplate(options.projects,id,input.templateId,input.templateRevision) : undefined;
      options.maintenance?.assertAdmission();
      const task = store.command(id,input,workflow);
      return reply.code(202).send(task);
    });
  app.get(base+'/tasks/:taskId/handoff',async request=>{
    const task=await selected(request);
    const run=task.runs.findLast(item=>item.step==='review' && item.adapter!=='human');
    if (typeof run?.manifest.handoffDigest!=='string') throw new HarnessStoreError(410,'A frozen handoff for the current review is not available');
    const frozenDigest=String(run.manifest.handoffDigest), packet=JSON.parse(await knowledge.artifact(frozenDigest));
    const inputs=run.manifest.inputs as Record<string,string>;
    for (const source of packet.artifacts) {
      if (source.content===undefined) source.content=await knowledge.artifact(inputs[source.id]);
    }
    for (const skill of packet.skills) skill.content=await knowledge.artifact(inputs[skill.id]);
    if (Object.hasOwn(inputs,'rules/project')) packet.rules=await knowledge.artifact(inputs['rules/project']);
    const text=JSON.stringify(packet,null,2);
    return {runId:run.id,frozenDigest,digest:sha256(text),text};
  });
  app.get(base+'/tasks/:taskId/runs/:runId/artifacts/:artifact',async(request,reply)=>{
    const task=await selected(request), {runId,artifact}=request.params as {runId:string;artifact:string};
    const run=task.runs.find(item=>item.id===runId);
    const file=run&&harnessArtifacts(run).find(item=>item.name===artifact);
    if (!file) throw new HarnessStoreError(404,'This run has no artifact with that name');
    const text=run?.digest===file.digest&&run.output!==undefined?run.output
      :await knowledge.artifact(file.digest,file.mediaType==='text/x-diff'?diffLimit:undefined);
    if (sha256(text)!==file.digest) throw new HarnessStoreError(409,'The artifact no longer matches its recorded digest');
    return reply.type(file.mediaType+'; charset=utf-8')
      .header('cache-control','no-store').header('content-disposition',`attachment; filename="${file.name}"`)
      .header('x-content-type-options','nosniff').send(Buffer.from(text));
  });
  app.get(base+'/tasks/:taskId/diff',async request=>{
    const task=await selected(request);
    const verified=task.runs.at(-1);
    const proof=verified?.manifest.verifiedDiff as {digest:string;files:string[]}|undefined;
    if ((task.status==='ready' || task.status==='completed') && proof) {
      return {patch:await knowledge.artifact(proof.digest,diffLimit),files:proof.files,baseCommit:verified!.manifest.baseCommit};
    }
    if (!task.runs.some(run=>run.manifest.worktree)) throw new HarnessStoreError(409,'Task worktree has not been prepared');
    try {
      const workspace=await taskWorkspace(options.dataDir,options.projects,task,false);
      return await workspaceDiff(workspace.worktree,workspace.baseCommit);
    } catch { throw new HarnessStoreError(409,'Task diff could not be safely inspected'); }
  });
  app.get(base+'/events',async(request,reply)=>{
    const projectId = await verify(request);
    const raw = request.headers['last-event-id'] ?? (request.query as {after?:string}).after ?? '0';
    if (typeof raw!=='string' || !/^\d{1,16}$/.test(raw) || !Number.isSafeInteger(Number(raw))) throw new HarnessStoreError(400,'Invalid event cursor');
    let cursor=Number(raw),closed=false;
    if (store.events(projectId,cursor).reset) return reply.code(410).send({code:'snapshot_required'});
    reply.hijack();
    reply.raw.writeHead(200,{'content-type':'text/event-stream','cache-control':'no-store','x-accel-buffering':'no'});
    reply.raw.write(': connected\n\n');
    const send=(text:string)=>{if (!reply.raw.write(text)) close();};
    const deliver=()=>{
      if (closed) return;
      if (!options.authenticated(request)) return close();
      const batch=store.events(projectId,cursor);
      if (batch.reset) {
        send('event: snapshot_required\ndata: {}\n\n');
        close();return;
      }
      for (const event of batch.events) {
        if (closed) break;
        cursor=event.cursor;
        send(`id: ${cursor}\nevent: change\ndata: ${JSON.stringify(event)}\n\n`);
      }
    };
    const check=()=>{if (!options.authenticated(request)) close();};
    const unsubscribe=store.onChange(id=>{if (id===projectId) deliver();});
    const heartbeat=setInterval(()=>{check();if(!closed)send(': heartbeat\n\n');},eventHeartbeatMs);
    heartbeat.unref();
    const close=()=>{
      if (closed) return;
      closed=true;clearInterval(heartbeat);unsubscribe();streams.delete(close);revocations.delete(check);
      reply.raw.end();
    };
    streams.add(close);revocations.add(check);reply.raw.once('close',close);deliver();
  });
  return {watchActivity:(listener:(task:HarnessTask)=>void,since:string)=>{
      activity=listener;
      return store.activityTasks(since);
    },
    ownsNativeThread:(threadId:string)=>store.conversation(threadId).kind==='run',
    closeInvalid:()=>{for(const check of revocations)check();},
    projectMemorySnapshot:(projectId:string,previous?:readonly ProjectMemoryReference[])=>knowledge.projectMemorySnapshot(projectId,previous),
    recordAgentConversationMemory};
}
