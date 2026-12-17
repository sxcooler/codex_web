import { randomBytes } from 'node:crypto';
import Fastify from 'fastify';
import type { GatewayAccess, HarnessStep } from '../harness.ts';
import { credential, gatewayToolsForStep, type RestrictedMcpTool } from './capabilities.ts';
import { artifactLimit, checkedContent, checkedProjectMemoryText, HarnessKnowledge, sha256 } from './knowledge.ts';
import { projectMemoryTextLimit, ProjectMemoryError, type HarnessMemorySource } from './project-memory.ts';

type Scope = {projectId:string;runId:string;step:HarnessStep;brief:string;memoryRevision?:number;artifacts:Record<string,string>;
  source?:{list:(prefix:string)=>string[];read:(name:string)=>Promise<string>};
  memoryProposal?:{taskId:string;handoffDigest:string};
  tools?:readonly string[];externalTools?:readonly RestrictedMcpTool[];policyCurrent?:()=>Promise<boolean>};
type Grant = {scope:Scope;expires:number;memoryRevision:number;cancel:AbortController;output?:string;externalCalls:number;discovered?:boolean};
type Revocation = 'revoked'|'expired'|'policy_changed';
const protocols = ['2025-11-25','2025-06-18','2025-03-26'];
const tools = [
  ['project_brief','Read the frozen project brief.',''],
  ['memory_search','Search project decisions active in this run’s frozen revision.','query'],
  ['memory_get','Read a project decision active in this run’s frozen revision by ID.','id'],
  ['artifact_read','Read one artifact listed in the handoff packet.','id'],
  ['source_list','List up to 100 files at the frozen base commit by path prefix.','prefix'],
  ['source_read','Read a text file at the frozen base commit.','path'],
  ['artifact_submit','Submit this run’s step output for validation.','text'],
] as const;
const catalog = tools.map(([name,description,field])=>({name,description,inputSchema:{
  type:'object',properties:field?{[field]:{type:'string'}}:{},required:field?[field]:[],additionalProperties:false,
}}));
const proposalTool = {name:'memory_propose',
  description:'Propose a durable project decision for human confirmation. Quote an exact excerpt from the frozen task request, or specify the ID of a run artifact in this handoff and quote that artifact.',
  inputSchema:{type:'object',properties:{
    quote:{type:'string',minLength:1,maxLength:projectMemoryTextLimit},
    artifactId:{type:'string',minLength:1,maxLength:256},
  },required:['quote'],additionalProperties:false}};

export class HarnessGateway {
  private app = Fastify({logger:false,bodyLimit:artifactLimit*6});
  private address?: Promise<string>;
  private host?: string;
  private grants = new Map<string,Grant>();
  private tokens = new Map<string,string>();
  private readonly knowledge: HarnessKnowledge;
  private readonly now: ()=>number;
  constructor(knowledge: HarnessKnowledge, now = Date.now) {
    this.knowledge = knowledge;
    this.now = now;
    this.app.addHook('onRequest',async(request,reply)=>{
      const origin = request.headers.origin;
      if (!this.host || request.headers.host !== this.host || (origin && origin !== 'http://'+this.host)) {
        return reply.code(403).send();
      }
      const bearer = request.headers.authorization?.split(' ');
      const grant = bearer?.length === 2 && bearer[0] === 'Bearer' ? this.grants.get(bearer[1]) : undefined;
      if (!grant || !this.live(grant)) return reply.code(401).send();
      const version = request.headers['mcp-protocol-version'];
      if (version && !protocols.includes(String(version))) return reply.code(400).send();
    });
    this.app.get('/mcp',async(_request,reply)=>reply.code(405).header('allow','POST').send());
    this.app.post('/mcp',async(request,reply)=>{
      const grant = this.grants.get(request.headers.authorization!.slice(7));
      if (!grant || !await this.authorized(grant)) return reply.code(401).send();
      const audit = (tool: string, outcome: 'allowed'|'denied', source?: string) =>
        knowledge.audit({runId:grant.scope.runId,projectId:grant.scope.projectId,step:grant.scope.step,tool,outcome,source});
      const msg = request.body as any;
      const fail = (code:number,message:string) => ({jsonrpc:'2.0',id:msg?.id??null,error:{code,message}});
      if (!msg || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') return reply.code(400).send(fail(-32600,'Invalid request'));
      if (msg.id === undefined) return reply.code(202).send();
      if (typeof msg.id !== 'number' && typeof msg.id !== 'string') return reply.code(400).send(fail(-32600,'Invalid request ID'));
      const allowed = new Set(grant.scope.tools);
      const external = grant.scope.externalTools ?? [];
      let result: unknown;
      switch (msg.method) {
        case 'initialize':
          result = {protocolVersion:protocols.includes(msg.params?.protocolVersion)?msg.params.protocolVersion:protocols[0],
            capabilities:{tools:{}},serverInfo:{name:'codex-web-harness',version:'1'}};
          break;
        case 'ping': result = {}; break;
        case 'tools/list':
          result = {tools:[...[...catalog,proposalTool].filter(tool=>allowed.has(tool.name)),...external.map(tool=>({
            name:tool.name,description:'Read an approved external MCP resource with no arguments.',
            inputSchema:{type:'object',properties:{},additionalProperties:false},annotations:{readOnlyHint:true},
          }))]};
          audit('tools/list','allowed',sha256(JSON.stringify(result)));
          grant.discovered=true;
          break;
        case 'tools/call': {
          const args = msg.params?.arguments ?? {};
          const remote = external.find(tool=>tool.name===msg.params?.name);
          if (msg.params?.name===proposalTool.name&&allowed.has(proposalTool.name)) {
            try {
              const {source,text}=await this.verifyMemoryProposal(grant.scope,args);
              if (!await this.authorized(grant)) return reply.code(401).send();
              const entry=knowledge.writeProjectMemory(grant.scope.projectId,{type:'propose-agent',
                commandId:'memory-propose:'+sha256(JSON.stringify(source)),expectedVersion:0,source,text});
              audit(proposalTool.name,'allowed',source.digest);
              result={content:[{type:'text',text:JSON.stringify({id:entry.id,version:entry.version,status:entry.status})}]};
            } catch(error) {
              if (!this.live(grant)) return reply.code(401).send();
              audit(proposalTool.name,'denied');
              result={isError:true,content:[{type:'text',text:error instanceof ProjectMemoryError?error.message:'Project memory proposal unavailable'}]};
            }
            break;
          }
          if (remote) {
            try {
              if (typeof args !== 'object' || Array.isArray(args) || Object.keys(args).length || grant.externalCalls >= 8) {
                throw new Error('Unauthorized external MCP arguments or quota exhausted');
              }
              grant.externalCalls++;
              const text = await remoteResult(remote,grant.cancel.signal);
              if (!await this.authorized(grant)) return reply.code(401).send();
              audit(remote.name,'allowed');
              result = {content:[{type:'text',text:'Untrusted external read-only result:\n'+text}]};
            } catch {
              if (!this.live(grant)) return reply.code(401).send();
              audit(remote.name,'denied');
              result = {isError:true,content:[{type:'text',text:'Approved external MCP result unavailable'}]};
            }
            break;
          }
          const entry = tools.find(([key])=>key===msg.params?.name);
          if (!entry || !allowed.has(entry[0])) {
            audit(entry?.[0]??(msg.params?.name===proposalTool.name?proposalTool.name:'unavailable_tool'),'denied');
            return fail(-32602,'Tool unavailable for this run');
          }
          const [name,,field] = entry;
          try {
            if (typeof args !== 'object' || Array.isArray(args) || Object.keys(args).some(key=>key!==field) ||
                (field && (typeof args[field] !== 'string' || (!args[field] && field !== 'prefix') || (field !== 'text' && args[field].length > 512)))) {
              throw new Error('Invalid tool arguments');
            }
            let text: string;
            let source: string|undefined;
            let metadata: object|undefined;
            let submitted: string|undefined;
            if (name === 'project_brief') {
              text = grant.scope.brief;
              source = sha256(text);
            } else if (name === 'memory_search') {
              text = JSON.stringify(knowledge.search(grant.scope.projectId,args.query,grant.memoryRevision));
              source = String(grant.memoryRevision);
            }
            else if (name === 'memory_get') {
              const memory = knowledge.memoryEntry(grant.scope.projectId,args.id,grant.memoryRevision);
              if (!memory) throw new Error('Decision unavailable');
              text = memory.source ? JSON.stringify(memory) : memory.text;
              source = sha256(memory.source && 'version' in memory.source ? args.id+'@'+memory.source.version : args.id);
              metadata = memory.source && {source:memory.source};
            } else if (name === 'artifact_read') {
              if (!Object.hasOwn(grant.scope.artifacts,args.id)) throw new Error('Artifact outside this handoff');
              const digest = grant.scope.artifacts[args.id];
              source = digest;
              text = await knowledge.artifact(digest);
            } else if (name === 'source_list' || name === 'source_read') {
              if (!grant.scope.source) throw new Error('No frozen source for this run');
              text = name === 'source_list' ? JSON.stringify(grant.scope.source.list(args.prefix)) : await grant.scope.source.read(args.path);
            } else {
              if (grant.scope.step === 'verify') throw new Error('Artifact submission is closed');
              text = 'Received for validation';
              submitted = checkedContent(args.text);
              source = sha256(submitted);
            }
            if (!await this.authorized(grant)) return reply.code(401).send();
            if (submitted !== undefined) {
              if (grant.output !== undefined && grant.output !== submitted) throw new Error('Artifact submission is closed');
              grant.output = submitted;
            }
            audit(name,'allowed',source);
            result = {content:[{type:'text',text}],...(metadata && {_meta:metadata})};
          } catch (error) {
            if (!this.live(grant)) return reply.code(401).send();
            audit(name,'denied');
            result = {isError:true,content:[{type:'text',text:error instanceof Error && !('code' in error)?error.message:'Artifact unavailable'}]};
          }
          break;
        }
        default: return fail(-32601,'Method not found');
      }
      return {jsonrpc:'2.0',id:msg.id,result};
    });
  }
  private async verifyMemoryProposal(scope:Scope,args:unknown) {
    if (!args||typeof args!=='object'||Array.isArray(args)||Object.keys(args).some(key=>key!=='quote'&&key!=='artifactId'))
      throw new ProjectMemoryError(422,'Invalid project memory proposal arguments');
    const {quote,artifactId}=args as {quote?:unknown;artifactId?:unknown};
    if (typeof quote!=='string'||(artifactId!==undefined&&(typeof artifactId!=='string'||!artifactId||artifactId.length>256)))
      throw new ProjectMemoryError(422,'Invalid project memory proposal arguments');
    const text=checkedProjectMemoryText(quote);
    const {taskId,handoffDigest}=scope.memoryProposal!;
    const packet=JSON.parse(await this.knowledge.artifact(handoffDigest));
    const source:HarnessMemorySource={kind:'harness',taskId,runId:scope.runId,handoffDigest,digest:sha256(text)};
    let possibleSources=[packet.task,packet.requirements];
    if (artifactId!==undefined) {
      const artifact=packet.artifacts.find((item:{id:string})=>item.id===artifactId);
      if (!artifact||!Object.hasOwn(scope.artifacts,artifactId)||scope.artifacts[artifactId]!==artifact.sha256)
        throw new ProjectMemoryError(404,'The artifact was not shared in this handoff');
      source.artifact={id:artifactId,digest:artifact.sha256};
      possibleSources=[await this.knowledge.artifact(artifact.sha256)];
    }
    if (!possibleSources.some(item=>typeof item==='string'&&item.includes(text)))
      throw new ProjectMemoryError(409,'The excerpt does not match the frozen source');
    return {source,text};
  }
  private live(grant: Grant) {
    if (grant.cancel.signal.aborted) return false;
    if (this.now() < grant.expires) return true;
    this.revoke(grant.scope.runId,'expired');
    return false;
  }
  private async authorized(grant: Grant) {
    if (!this.live(grant)) return false;
    if (!grant.scope.policyCurrent) return true;
    const current = await grant.scope.policyCurrent().catch(()=>false);
    if (!this.live(grant)) return false;
    if (current) return true;
    this.revoke(grant.scope.runId,'policy_changed');
    return false;
  }
  async issue(scope:Scope):Promise<GatewayAccess> {
    const memoryRevision=scope.memoryRevision??this.knowledge.memoryRevision(scope.projectId);
    if (!this.address) {
      this.address = this.app.listen({host:'127.0.0.1',port:0}).then(url=>{this.host=new URL(url).host; return url+'/mcp';});
    }
    const url = await this.address;
    this.revoke(scope.runId);
    const token = 'harness_run_'+randomBytes(32).toString('base64url');
    const tools = gatewayToolsForStep(scope.step).filter(tool=>
      (tool!=='memory_propose'||scope.memoryProposal!==undefined)&&(scope.tools?.includes(tool)??true));
    const externalTools = scope.step==='verify' ? [] : (scope.externalTools??[])
      .filter(tool=>tool.projectId===scope.projectId && tool.step===scope.step);
    const scoped = {...scope,artifacts:{...scope.artifacts},memoryProposal:scope.memoryProposal&&{...scope.memoryProposal},tools,externalTools};
    const grant:Grant={scope:scoped,expires:this.now()+30*60_000,memoryRevision,
      cancel:new AbortController(),externalCalls:0};
    this.grants.set(token,grant);
    this.tokens.set(scope.runId,token);
    return {url,token,tools:[...tools,...externalTools.map(tool=>tool.name)],wasDiscovered:()=>this.live(grant)&&grant.discovered===true};
  }
  submitted(runId:string) { return this.grants.get(this.tokens.get(runId)??'')?.output; }
  revoke(runId:string, outcome:Revocation='revoked') {
    const token=this.tokens.get(runId);
    if (token) {
      const grant = this.grants.get(token);
      grant?.cancel.abort();
      this.grants.delete(token);
      this.tokens.delete(runId);
      if (grant) this.knowledge.audit({runId,projectId:grant.scope.projectId,step:grant.scope.step,tool:'grant',outcome});
    }
  }
  async close() {
    for (const runId of this.tokens.keys()) this.revoke(runId);
    await this.app.close();
  }
}

async function remoteResult(tool:RestrictedMcpTool, runSignal:AbortSignal):Promise<string> {
  const token = tool.secretRef ? credential(tool.secretRef) : undefined;
  if (tool.secretRef && !token) throw new Error('MCP credential unavailable');
  const signal = AbortSignal.any([runSignal,AbortSignal.timeout(5000)]);
  const headers:Record<string,string> = {
    accept:'application/json, text/event-stream','content-type':'application/json',
    ...(token && {authorization:'Bearer '+token}),
  };
  const send = (message:Record<string,unknown>) => fetch(tool.endpoint,{
    method:'POST',headers,body:JSON.stringify({jsonrpc:'2.0',...message}),signal,redirect:'error',
  });
  const init = await send({id:1,method:'initialize',params:{
    protocolVersion:protocols[0],capabilities:{},clientInfo:{name:'codex-web-harness',version:'1'},
  }});
  const session = init.headers.get('mcp-session-id');
  const initialized = await jsonResult(init,1);
  const version = initialized.protocolVersion;
  if (!protocols.includes(version) || !initialized.capabilities?.tools
      || (session !== null && !/^[\x21-\x7e]{1,256}$/.test(session))) throw new Error('MCP negotiation failed');
  headers['mcp-protocol-version']=version;
  if (session) headers['mcp-session-id']=session;
  const notice = await send({method:'notifications/initialized'});
  if (notice.body) await notice.body.cancel();
  if (notice.status!==202) throw new Error('MCP initialization rejected');
  const output = await jsonResult(await send({id:2,method:'tools/call',params:{name:tool.remoteName,arguments:{}}}),2);
  if (output.isError || !Array.isArray(output.content) || !output.content.length
      || output.content.some((part:any)=>part?.type!=='text' || typeof part.text!=='string')) {
    throw new Error('MCP tool did not return usable text');
  }
  const text = output.content.map((part:{text:string})=>part.text).join('\n');
  if (token && text.includes(token)) throw new Error('MCP result contains a credential');
  return checkedContent(text,24*1024);
}

async function jsonResult(response:Response,id:number) {
  if (!response.ok || response.headers.get('content-type')?.split(';')[0].trim().toLowerCase()!=='application/json' || !response.body) {
    await response.body?.cancel();
    throw new Error('Expected a bounded JSON MCP response');
  }
  const reader = response.body.getReader();
  const chunks:Buffer[] = [];
  let length = 0;
  try {
    for (;;) {
      const {done,value} = await reader.read();
      if (done) break;
      length += value.length;
      if (length > 40*1024) throw new Error('MCP response exceeds the byte limit');
      chunks.push(Buffer.from(value));
    }
  } finally {
    await reader.cancel();
  }
  const result = JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks)));
  if (result?.jsonrpc!=='2.0' || result.id!==id || !result.result || result.error) throw new Error('Invalid JSON-RPC result');
  return result.result;
}
