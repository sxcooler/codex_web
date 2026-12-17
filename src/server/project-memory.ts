import type { FastifyInstance, FastifyRequest } from 'fastify';
import { checkedProjectMemoryText, type HarnessKnowledge, sha256 } from '../shared/knowledge.ts';
import { projectMemoryTextLimit, ProjectMemoryError, type ProjectMemoryCommand, type VerifyProjectMemorySource } from '../shared/project-memory.ts';

const base='/api/harness/v1/projects/:projectId/memory';
const commandId={type:'string',pattern:'^[a-zA-Z0-9_-]{8,128}$'};
const id={type:'string',format:'uuid'};
const version={type:'integer',minimum:1,maximum:Number.MAX_SAFE_INTEGER};
const text={type:'string',minLength:1,maxLength:projectMemoryTextLimit};
const sourceId={type:'string',minLength:1,maxLength:256};
const source={type:'object',additionalProperties:false,required:['conversationId','turnId','role','quote','digest'],properties:{
  conversationId:sourceId,turnId:sourceId,role:{enum:['user','assistant']},quote:text,digest:{type:'string',pattern:'^[a-f0-9]{64}$'},
}};
const commands={oneOf:[
  {type:'object',additionalProperties:false,required:['type','commandId','expectedVersion','source'],
    properties:{type:{const:'propose'},commandId,expectedVersion:{const:0},source}},
  {type:'object',additionalProperties:false,required:['type','commandId','expectedVersion','id'],
    properties:{type:{enum:['confirm','revoke']},commandId,expectedVersion:version,id}},
  {type:'object',additionalProperties:false,required:['type','commandId','expectedVersion','id','text'],
    properties:{type:{const:'correct'},commandId,expectedVersion:version,id,text}},
]};

type Access = {
  authenticated:(request:FastifyRequest)=>boolean;project:(request:FastifyRequest)=>Promise<string>;
  verifySource?:VerifyProjectMemorySource;
};

export function registerProjectMemory(app:FastifyInstance,knowledge:HarnessKnowledge,access:Access) {
  const preHandler=async(request:FastifyRequest)=>{
    if(!access.authenticated(request))throw new ProjectMemoryError(401,'Authentication required');
  };
  app.get(base,{preHandler},async(request,reply)=>{
    const projectId=await access.project(request);
    return reply.header('cache-control','no-store').send({entries:knowledge.projectMemoryEntries(projectId)});
  });
  app.get(base+'/:id',{preHandler,schema:{params:{type:'object',properties:{id}}}},async(request,reply)=>{
    const projectId=await access.project(request);
    const entries=knowledge.projectMemoryEntries(projectId,(request.params as {id:string}).id);
    if(!entries.length)throw new ProjectMemoryError(404,'Project memory was not found');
    return reply.header('cache-control','no-store').send({entries});
  });
  app.get(base+'/:id/:version/evidence',{preHandler,schema:{params:{type:'object',properties:{id,version:{type:'string',pattern:'^[1-9][0-9]{0,15}$'}}}}},
    async(request,reply)=>{
      const projectId=await access.project(request);
      const {id,version}=request.params as {id:string;version:string};
      const source=knowledge.projectMemoryEntries(projectId,id).find(entry=>String(entry.version)===version)?.source;
      if(source?.kind!=='harness')throw new ProjectMemoryError(404,'Frozen project memory evidence is unavailable');
      const content=await knowledge.artifact(source.artifact?.digest??source.handoffDigest)
        .catch(()=>{throw new ProjectMemoryError(410,'Frozen project memory evidence is unavailable');});
      const filename=source.artifact?'artifact.txt':'handoff.json';
      return reply.type('text/plain; charset=utf-8').header('cache-control','no-store')
        .header('content-disposition',`attachment; filename="${filename}"`)
        .header('x-content-type-options','nosniff').send(content);
    });
  app.post(base+'/commands',{preHandler,schema:{body:commands}},async(request,reply)=>{
    const projectId=await access.project(request),input=request.body as ProjectMemoryCommand;
    const prior=knowledge.projectMemoryReceipt(projectId,input);
    if(prior)return reply.code(202).send({entry:prior});
    if(input.type==='propose'){
      const {conversationId,turnId,role,quote,digest}=input.source;
      checkedProjectMemoryText(quote);
      const selected=await access.verifySource?.(projectId,{conversationId,turnId,role});
      if(!selected || selected.projectId!==projectId || selected.conversationId!==conversationId
        || selected.turnId!==turnId || selected.role!==role)throw new ProjectMemoryError(404,'Conversation source is unavailable in this project');
      if(!selected.text.includes(quote) || sha256(quote)!==digest)throw new ProjectMemoryError(409,'The selection no longer matches the recorded conversation');
    }else if(input.type==='correct')checkedProjectMemoryText(input.text);
    return reply.code(202).send({entry:knowledge.writeProjectMemory(projectId,input)});
  });
}
