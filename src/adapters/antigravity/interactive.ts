import {execFile, spawn, type ChildProcessWithoutNullStreams} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {isAbsolute, join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {editorForm,validateMcpValue} from '../../shared/elicitation.ts';
import type {ConversationPending} from '../../shared/conversation-turns.ts';
import manifest from '../../../package.json' with {type: 'json'};
import type {EditorNativeSession, EditorPermission, EditorPermissionActivity, EditorToolStep, EditorSessionEvent, EditorSessionDetails, OwnedAcpSession} from '../../shared/agents.ts';
import {acpReplayBytesLimit,acpReplayChunkLimit,type AcpReplayObservation} from '../../shared/acp-replay.ts';
import {conversationTurnError} from '../../shared/conversation-turn-driver.ts';
import {antigravityUserHome,readAntigravityVersion,resolveAntigravityCli,supportsAcpModeOverride} from './cli.ts';
import {Acp, AcpError} from './acp.ts';
import {agyPromptBytes,type AgyAttachment} from '../../shared/agy-attachments.ts';
import {AcpSessionConfig} from './config.ts';
import {sessionCommands,sessionMode,sessionTitle} from './session-details.ts';
import {readAntigravityPermissionSources} from './permissions.ts';
import {isAgyPermissionMode} from '../../shared/agy-permissions.ts';

type Events = Parameters<EditorNativeSession['prompt']>[1];
type Selection = Awaited<ReturnType<EditorNativeSession['select']>>;
type RpcId = string | number;
type Permission = {rpcId: RpcId; request: EditorPermission};
type PermissionKind=NonNullable<EditorPermission['options'][number]['kind']>;
type Turn = {
  fullAccess:boolean;
  ended?:boolean;
  tools:Map<string,EditorToolStep>;
  events: Events;
  finished: Promise<void>;
  bytes: number;
  chunks: number;
  diagnosticText?: string;
  idleTimer?: ReturnType<typeof setTimeout>;
  cancelTimer?: ReturnType<typeof setTimeout>;
  permissionHistory: Map<string,EditorPermissionActivity>;
  plan?: string;
  limit?: string;
};
type Options = {launch?: (cwd: string) => ChildProcessWithoutNullStreams; cancelTimeoutMs?: number;
  strictClose?: boolean; oneTimePermissions?: boolean; beforePrompt?:()=>void; beforeBind?:(id:string)=>void; configuredAgent?:string; proxyFile?:string; allowAttachments?:boolean};

const bytesLimit = 1024 * 1024;
const isObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const validId = (value: unknown): value is string => typeof value === 'string' && value.length <= 512 && !!value.trim() && !/[\x00-\x1f\x7f]/.test(value);
const boundedText = (value: unknown, max = 2048) => typeof value === 'string' && value.length > max ? value.slice(0, max) + '…' : typeof value === 'string' ? value : '';
const permissionKinds = new Set<PermissionKind>(['allow_once', 'allow_always', 'reject_once', 'reject_always']);
// shortcut: agy emits this error as a message. Prefer a structured ACP error when agy provides one.
const locationRejection = /^\s*⚠\uFE0F?\s*FAILED_PRECONDITION \(code 400\): User location is not supported for the API use\.\s*$/u;

export async function launchNative(cwd: string,proxyFile?:string) {
  const cli=await resolveAntigravityCli(proxyFile);
  if(!cli)throw new Error('Antigravity CLI is not installed.');
  return spawnNative(cli,cwd);
}

function spawnNative(cli:{file:string;env:NodeJS.ProcessEnv},cwd:string){
  return spawn(cli.file, ['acp'], {
    cwd, env: cli.env, shell: false, windowsHide: true,
    stdio: 'pipe', detached: process.platform !== 'win32',
  });
}

async function launchNativeEditor(cwd:string,proxyFile?:string){
  const cli=await resolveAntigravityCli(proxyFile);
  if(!cli)throw new Error('Antigravity CLI is not installed.');
  const {evidence,cliAuto}=await readAntigravityPermissionSources(antigravityUserHome(cli.env),cwd);
  let supported:Promise<boolean>|undefined;
  return {child:spawnNative(cli,cwd),evidence,cliAuto,
    supportsModes:()=>supported??=readAntigravityVersion(cli,cwd).then(supportsAcpModeOverride)};
}

export async function stopChild(child: ChildProcessWithoutNullStreams, closed: Promise<true>, flush: boolean) {
  if (flush) {
    child.stdin.end();
    await Promise.race([closed, delay(750, false, {ref: false})]);
  }
  if (process.platform === 'win32') {
    if (child.pid && child.exitCode === null && child.signalCode === null) {
      const taskkill = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'taskkill.exe');
      await new Promise<void>(resolve => {
        execFile(taskkill, ['/pid', String(child.pid), '/t', '/f'], {timeout: 2000, windowsHide: true}, () => resolve());
      });
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    }
  } else if (child.pid) {
    try { process.kill(-child.pid, 'SIGKILL'); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') child.kill('SIGKILL');
    }
  }
  child.stdin.destroy();
  if (!await Promise.race([closed, delay(2000, false, {ref: false})])) {
    throw new Error('ACP process cleanup could not be confirmed.');
  }
}

function describeTool(tool: any) {
  const title = boundedText(tool?.title);
  const action = boundedText(tool?.rawInput?.command ?? tool?.locations?.[0]?.path);
  return action && !title.includes(action) ? [title, action].filter(Boolean).join('\n') : title;
}

const promptText=(text:string)=>({type:'text' as const,text});

function acpPromptParams(sessionId:string,text:string,attachments:readonly AgyAttachment[]){
  return {sessionId,prompt:[...(text.trim()?[promptText(text)]:[]),...attachments]};
}

function promptFrameBytes(params:ReturnType<typeof acpPromptParams>){
  return Buffer.byteLength(JSON.stringify({jsonrpc:'2.0',id:Number.MAX_SAFE_INTEGER,method:'session/prompt',params})+'\n');
}

export function acpPromptSizer(sessionId:string,attachments:readonly AgyAttachment[]){
  const bytes=promptFrameBytes(acpPromptParams(sessionId,'',attachments));
  const separator=attachments.length?1:0;
  return (text:string)=>text.trim()?bytes+separator+Buffer.byteLength(JSON.stringify(promptText(text))):bytes;
}

export async function openAntigravityEditor(cwd: string, knownSessionId?: string, options: Options = {}): Promise<OwnedAcpSession> {
  const name=options.configuredAgent??'Antigravity';
  if (!isAbsolute(cwd)) throw new Error(name+' requires an absolute project directory.');
  if (knownSessionId !== undefined && !validId(knownSessionId)) throw new Error('Invalid ACP session binding.');
  const native = options.launch ? undefined : await launchNativeEditor(cwd,options.proxyFile);
  const child = native?.child ?? options.launch!(cwd);
  let childClosed = false;
  const closed = new Promise<true>(resolve => child.once('close', () => {
    childClosed = true;
    resolve(true);
  }));
  const acp = new Acp(child);
  let sessionId: string | undefined;
  let replaying=false,replay:AcpReplayObservation|undefined,replayBytes=0;
  let config: AcpSessionConfig | undefined;
  let selection: Selection | undefined;
  let selecting = false;
  let supportsClose = false;
  let closeConfirmed = false;
  let recoveryApprovalUnconfirmed = false;
  let closing: Promise<void> | undefined;
  let active: Turn | undefined;
  let onSessionEvent:EditorNativeSession['onSessionEvent'];
  let details:EditorSessionDetails={};
  const earlyDetails:{sessionId:string;update:any}[]=[];
  const detailUpdates=new Set(['available_commands_update','current_mode_update','session_info_update']);
  const updateDetails=(update:any)=>{
    if(update?.sessionUpdate==='available_commands_update')details={...details,commands:sessionCommands(update.availableCommands)};
    else if(update?.sessionUpdate==='current_mode_update'&&details.mode?.available.some(mode=>mode.id===update.currentModeId))
      details={...details,mode:{...details.mode,selected:update.currentModeId}};
    else if(update?.sessionUpdate==='session_info_update'){
      const title=sessionTitle(update.title);
      if(title&&title!==details.title){
        details={...details,title};
        report('title',title);
      }
    }
  };
  const priorTools=new Set<string>();
  const report=(kind:EditorSessionEvent['kind'],value:unknown)=>{
    const text=boundedText(value,4096);
    if(text)onSessionEvent?.({kind,text,time:Date.now()});
  };
  const permissions: Permission[] = [];
  const forms=new Map<RpcId,{request:ConversationPending;schema:unknown}>();
  const requestsSeen=new Set<RpcId>();
  const rememberRequest=(id:RpcId)=>{
    if(requestsSeen.has(id))return false;
    if(requestsSeen.size>=32_768){acp.end(new Error(name+' exceeded the ACP request limit.'));return false;}
    requestsSeen.add(id);
    return true;
  };
  const publishPermissions=()=>{
    if(active)active.events.permissionHistory?.([...active.permissionHistory.values()].map(activity=>({...activity})));
  };
  const settlePermission=(request:EditorPermission,response:EditorPermissionActivity['response'],decision?:PermissionKind)=>{
    const activity=active?.permissionHistory.get(request.id);
    if(activity){activity.response=response;activity.decision=decision;publishPermissions();}
  };
  const presentPermission=()=>{
    active?.events.permissionCleared?.();
    const next=permissions[0];
    if(next)queueMicrotask(()=>{
      if(permissions[0]!==next||!active||active.cancelTimer||acp.failure)return;
      try{active.events.permission(next.request);}
      catch{acp.end(new Error(name+' permission could not be presented.'));}
    });
    armIdle();
  };
  const publishForms=()=>active?.events.pending?.([...forms.values()].map(form=>form.request));
  const cancelForm=(id:RpcId)=>{
    if(!forms.delete(id))return;
    acp.send({id,result:{action:'cancel'}});
    publishForms();
    armIdle();
  };
  const cancelPermission = (rpcId: RpcId) => acp.send({id: rpcId, result: {outcome: {outcome: 'cancelled'}}});

  async function boundedRequest(method: string, params: object, timeoutMs = 15_000,onResponse?:()=>void) {
    const timer = setTimeout(() => acp.end(new Error(name+' did not respond to '+method+' within '+timeoutMs+' ms.')), timeoutMs).unref();
    try { return await acp.request(method, params,undefined,onResponse); }
    finally { clearTimeout(timer); }
  }

  function armIdle(){
    if(!active)return;
    clearTimeout(active.idleTimer);
    if(active.ended||active.cancelTimer||permissions.length||forms.size)return;
    active.idleTimer=setTimeout(()=>cancel(name+' exceeded the ACP execution idle limit.'),15*60_000).unref();
  }

  function cancel(limit?: string,beforeWrite?:()=>void) {
    if (!active || active.cancelTimer || !sessionId || acp.failure) return false;
    beforeWrite?.();
    active.limit = limit;
    clearTimeout(active.idleTimer);
    active.cancelTimer = setTimeout(() => acp.end(new Error(name+' did not confirm cancellation.')), options.cancelTimeoutMs ?? 5_000).unref();
    const written=acp.send({method: 'session/cancel', params: {sessionId}});
    for(const id of forms.keys())cancelForm(id);
    for (const {rpcId,request} of permissions.splice(0)){
      if(cancelPermission(rpcId))settlePermission(request,'cancelled');
    }
    active.events.permissionCleared?.();
    if(!written&&beforeWrite)throw new Error(name+' disconnected before confirming a local write.');
    return written;
  }

  function shutdown(graceful: boolean) {
    return closing ??= (async () => {
      if (graceful && active) {
        const finished = active.finished;
        cancel();
        await finished;
      }
      if (graceful && supportsClose && sessionId && !acp.failure) {
        await boundedRequest('session/close', {sessionId}, 2000).then(result=>{closeConfirmed=isObject(result);},()=>{});
      }
      const flush = graceful && !acp.failure;
      acp.end(new Error(name+' ACP connection closed.'));
      await stopChild(child, closed, flush);
    })();
  }

  function withinBudget(size: number) {
    if (!active||active.ended) return false;
    active.bytes += size;
    active.chunks++;
    if (active.bytes <= bytesLimit && active.chunks <= 4096) return true;
    cancel(name+' exceeded the editor output limit.');
    return false;
  }

  acp.onEnd = () => { void shutdown(false).catch(() => {}); };
  acp.onMessage = message => {
    const {id, method, params} = message;
    if (validId(id) || Number.isSafeInteger(id)) {
      if(replaying&&knownSessionId&&params?.sessionId===knownSessionId&&
        (method==='elicitation/create'||method==='session/request_permission')){
        acp.end(new Error(name+' still has a pending request. Resolve it in the original session before continuing.'));
        return;
      }
      if(method==='elicitation/create'&&!options.configuredAgent){
        if(!rememberRequest(id))return;
        const data=editorForm(params);
        if(!data||!active?.events.pending||active.ended||active.cancelTimer||!sessionId||params.sessionId!==sessionId
          ||forms.size>=16||!withinBudget(Buffer.byteLength(JSON.stringify(data)))){
          if(data&&(!active||active.ended)&&params.sessionId===sessionId)report('request',data.message);
          acp.send({id,result:{action:'cancel'}});return;
        }
        forms.set(id,{request:{id:randomUUID(),kind:'input',method,data},schema:data.requestedSchema});
        armIdle();
        publishForms();return;
      }
      if (method !== 'session/request_permission') {
        acp.send({id, error: {code: -32601, message: 'This editor does not expose ACP client tools.'}});
        return;
      }
      if(!rememberRequest(id))return;
      if (!active || active.ended || active.cancelTimer || !sessionId || params?.sessionId !== sessionId || !Array.isArray(params.options)) {
        if((!active||active.ended)&&sessionId&&params?.sessionId===sessionId)report('request',describeTool(params.toolCall));
        cancelPermission(id);
        return;
      }
      const offered = new Map<string, EditorPermission['options'][number]>();
      for (const option of params.options.slice(0, 12)) {
        if (permissionKinds.has(option?.kind) && (!(options.oneTimePermissions||native)||option.kind.endsWith('_once'))
          && validId(option?.optionId) && typeof option.name === 'string' && option.name.trim()) {
          offered.set(option.optionId,{id:option.optionId,label:boundedText(option.name,160),kind:option.kind});
        }
      }
      const title = describeTool(params.toolCall) || name+' requested permission.';
      const {toolCallId,kind}=params.toolCall??{};
      const request:EditorPermission={id:randomUUID(),title,options:[...offered.values()],
        native:{sessionId,rpcId:id,...(validId(toolCallId)&&{toolCallId}),...(validId(kind)&&{action:kind})}};
      if (!offered.size || permissions.length >= 16 || !withinBudget(Buffer.byteLength(JSON.stringify(request)))) {
        cancelPermission(id);
        return;
      }
      // Only acknowledge a one-shot tool grant for this prompt. Forms, planning
      // decisions and unrecognized requests stay interactive.
      const allow=active.fullAccess&&details.mode?.selected==='default'&&validId(toolCallId)&&
        ['execute','read','search','edit','delete','move','fetch'].includes(kind)&&
        request.options.find(option=>option.kind==='allow_once');
      if(allow){
        if(!acp.send({id,result:{outcome:{outcome:'selected',optionId:allow.id}}})){
          acp.end(new Error('Failed to send the Antigravity approval.'));return;
        }
        active.permissionHistory.set(request.id,{request,automatic:true});
        settlePermission(request,'written','allow_once');
        armIdle();return;
      }
      permissions.push({rpcId: id, request});
      active.permissionHistory.set(request.id,{request});
      armIdle();
      publishPermissions();
      if (permissions.length === 1) active.events.permission(request);
      return;
    }
    if(method==='$/cancel_request'){
      if(params?.sessionId!==undefined&&params.sessionId!==sessionId)return;
      const id=params?.requestId;
      cancelForm(id);
      const index=permissions.findIndex(permission=>permission.rpcId===id);
      if(index>=0){
        const [{request,rpcId}]=permissions.splice(index,1);
        if(cancelPermission(rpcId))settlePermission(request,'cancelled');
        if(index===0)presentPermission();
      }
      return;
    }
    if(method==='session/update'&&detailUpdates.has(params?.update?.sessionUpdate)){
      if(sessionId&&params.sessionId===sessionId)updateDetails(params.update);
      else if(!sessionId&&earlyDetails.length<12&&validId(params.sessionId))earlyDetails.push(params);
      return;
    }
    if(method==='session/update'&&replaying&&params?.sessionId===knownSessionId){
      const update=params.update;
      const role=update?.sessionUpdate==='user_message_chunk'?'user':update?.sessionUpdate==='agent_message_chunk'?'assistant':undefined;
      if(role&&update.content?.type==='text'&&typeof update.content.text==='string'&&update.content.text){
        const text=update.content.text;
        replay??={chunks:[]};
        if(replay.limited)return;
        replayBytes+=Buffer.byteLength(text);
        if(replayBytes>acpReplayBytesLimit||replay.chunks.length>=acpReplayChunkLimit)replay.limited=true;
        if(!replay.limited)replay.chunks.push({role,text,...(validId(update.messageId)&&{messageId:update.messageId})});
      }
      return;
    }
    if (method !== 'session/update' || !sessionId || params?.sessionId !== sessionId) return;
    const update = params.update;
    if (update?.sessionUpdate === 'config_option_update') {
      config?.update(update.configOptions);
      const mode=sessionMode(update.configOptions);
      if(mode)details={...details,mode};
      return;
    }
    if(update?.sessionUpdate==='plan'&&Array.isArray(update.entries)){
      const plan=update.entries.slice(0,32).map((e:any)=>[boundedText(e?.status,32),boundedText(e?.content,256)].filter(Boolean).join(' · ')).join('\n');
      if(active&&!active.ended&&plan&&active.plan!==plan){active.plan=plan;armIdle();}
      report('plan',plan);return;
    }
    if(update?.sessionUpdate==='usage_update'&&Number.isSafeInteger(update.used)&&update.used>=0&&Number.isSafeInteger(update.size)&&update.size>0){
      report('context',update.used+' / '+update.size);return;
    }
    if(!active||active.ended||update?.sessionUpdate==='tool_call_update'&&priorTools.has(update.toolCallId)&&!active.tools.has(update.toolCallId)){
      if(update?.sessionUpdate==='agent_message_chunk'&&update.content?.type==='text')report('reply',update.content.text);
      if(update?.sessionUpdate==='tool_call_update'||update?.sessionUpdate==='tool_call')report('tool',[describeTool(update)||boundedText(update.toolCallId),boundedText(update.status)].filter(Boolean).join(' · '));
      return;
    }
    if (update?.sessionUpdate === 'agent_message_chunk' && update.content?.type === 'text') {
      const text = update.content.text;
        if (typeof text === 'string' && text && withinBudget(Buffer.byteLength(text))) {
          if (active.diagnosticText !== undefined) {
            active.diagnosticText = active.diagnosticText.length + text.length <= 256 ? active.diagnosticText + text : undefined;
          }
          armIdle();
          active.events.text(text);
        }
    } else if (update?.sessionUpdate === 'tool_call' || update?.sessionUpdate === 'tool_call_update') {
      const title = describeTool(update);
      const diffs = Array.isArray(update.content) ? update.content.slice(0, 8).flatMap((entry: any) => {
        if(entry?.type==='content'&&entry.content?.type==='text')return [boundedText(entry.content.text,3000)];
        if (entry?.type !== 'diff') return [];
        const before = typeof entry.oldText === 'string' ? `Before\n${boundedText(entry.oldText, 3000)}` : '';
        const after = typeof entry.newText === 'string' ? `After\n${boundedText(entry.newText, 3000)}` : '';
        return [boundedText(entry.path), before, after].filter(Boolean);
      }) : [];
      const summary = [title, ...diffs].filter(Boolean).join('\n');
      const id=update.toolCallId;
      if(!validId(id)){
        if(summary&&withinBudget(Buffer.byteLength(summary)))active.events.tool(summary);
        return;
      }
      const prior=active.tools.get(id);
      const status=prior?.status==='completed'||prior?.status==='failed'?prior.status:
        ['pending','in_progress','completed','failed'].includes(update.status)?update.status:prior?.status;
      const step:EditorToolStep={id,title:title||prior?.title||id,status,detail:Array.isArray(update.content)?diffs.join('\n'):prior?.detail};
      if(prior&&prior.title===step.title&&prior.status===step.status&&prior.detail===step.detail)return;
      if(!withinBudget(Buffer.byteLength(summary)+Buffer.byteLength(id)))return;
      active.tools.set(id,step);
      if(status&&status!=='pending'){
        let changed=false;
        for(const approval of active.permissionHistory.values()){
          if(approval.request.native?.toolCallId!==id||approval.response!=='written'||!approval.decision?.startsWith('allow_'))continue;
          if(approval.toolState===status||approval.toolState==='completed'||approval.toolState==='failed')continue;
          approval.toolState=status;changed=true;
        }
        if(changed)publishPermissions();
      }
      armIdle();
      active.events.tool(summary||prior?.title||id,[...active.tools.values()]);
    }
  };

  try {
    const init = await boundedRequest('initialize', {
      protocolVersion: 1, clientCapabilities: options.configuredAgent?{}:{elicitation:{form:{}}}, clientInfo: {name: 'codex-web', title: 'Codex Web', version: manifest.version},
    });
    if (init?.protocolVersion !== 1) throw new Error(name+' ACP v1 negotiation failed.');
    const capabilities = init.agentCapabilities?.sessionCapabilities;
    supportsClose = isObject(capabilities?.close);
    const reopen=isObject(capabilities?.resume)?'session/resume':
      options.configuredAgent&&init.agentCapabilities?.loadSession===true?'session/load':undefined;
    if(knownSessionId&&!reopen)
      throw conversationTurnError(409,'CONVERSATION_CAPABILITY_UNAVAILABLE',name+' does not advertise loading or resuming native sessions.');
    replaying=!!knownSessionId;
    const session = await boundedRequest(knownSessionId ? reopen! : 'session/new', {
      cwd, mcpServers: [], ...(knownSessionId ? {sessionId: knownSessionId} : {}),
    },undefined,()=>{replaying=false;});
    if (!isObject(session)) throw new Error(name+' did not confirm the native session.');
    const nativeSessionId = knownSessionId ?? session.sessionId;
    if (!validId(nativeSessionId) || (session.sessionId !== undefined && session.sessionId !== nativeSessionId)) {
      throw new Error(name+' did not confirm the expected native session.');
    }
    options.beforeBind?.(nativeSessionId);
    sessionId = nativeSessionId;
    const settings = config = new AcpSessionConfig(acp, sessionId, session, boundedRequest,name);
    const attachmentTypes:('image'|'text')[]=[];
    if(!options.configuredAgent||options.allowAttachments){
      if(init.agentCapabilities?.promptCapabilities?.image===true)attachmentTypes.push('image');
      if(init.agentCapabilities?.promptCapabilities?.embeddedContext===true)attachmentTypes.push('text');
    }
    const promptParams=(text:string,attachments:readonly AgyAttachment[])=>{
      const params=acpPromptParams(nativeSessionId,text,attachments);
      if(!params.prompt.length)throw new Error(name+' requires a nonempty prompt.');
      if(attachments.some(block=>!attachmentTypes.includes(block.type==='image'?'image':'text')))
        throw conversationTurnError(415,'CONVERSATION_ATTACHMENT_UNSUPPORTED',name+' did not confirm support for the selected attachment type.');
      if(promptFrameBytes(params)>agyPromptBytes)
        throw conversationTurnError(413,'CONVERSATION_ATTACHMENT_LIMIT',name+' prompt and attachments exceed the ACP frame limit.');
      return params;
    };
    details={title:sessionTitle(session.title),mode:sessionMode(session.configOptions,session.modes)};
    for(const event of earlyDetails.splice(0))if(event.sessionId===sessionId)updateDetails(event.update);
    let policyApplied=false;
    let selectedPolicy:string|undefined;
    let expectedMode:string|undefined;
    return {
      nativeSessionId,
      get onSessionEvent(){return onSessionEvent;},
      set onSessionEvent(listener){onSessionEvent=listener;},
      takeReplay(){const observed=replay;replay=undefined;return observed;},
      sessionCapabilities:{resume:!!reopen,close:supportsClose},
      attachmentTypes,
      checkPrompt:promptParams,
      get catalog() {
        const mode=details.mode?.selected;
        return {...settings.catalog,
          ...(details.mode||details.commands||details.title?{sessionDetails:details}:{}),
          ...(native&&{defaultPermissionMode:'native',nativePermissions:{...native.evidence,...(mode&&{
            session:{state:'reported' as const,modeId:mode,source:policyApplied&&mode==='auto'?'cli-settings' as const:'session' as const,
              ...(mode==='auto'&&{autoConfirmed:true as const})},
          })}})};
      },
      async select(model, effort, permissionMode) {
        if (closing || acp.failure || selecting || active) throw new Error(name+' is busy or disconnected.');
        selecting = true;
        selection = undefined;
        selectedPolicy=expectedMode=undefined;
        policyApplied=false;
        try {
          const result=await settings.select(model,effort,!!options.configuredAgent);
          const explicit=!options.configuredAgent&&isAgyPermissionMode(permissionMode);
          const inheritAuto=!explicit&&native?.cliAuto&&!knownSessionId&&details.mode?.selected==='default'&&
            details.mode.available.some(mode=>mode.id==='auto');
          if(explicit||inheritAuto){
            const mode=explicit?(permissionMode==='ask'||permissionMode==='full-access'?'default':permissionMode):'auto';
            const supported=!native||await native.supportsModes();
            const selected=supported&&await settings.selectPermissionMode(mode);
            if(selected&&selected.selected===mode){
              details={...details,mode:selected};
              expectedMode=mode;
              policyApplied=!!inheritAuto;
              selectedPolicy=permissionMode;
            }else if(explicit){
              throw conversationTurnError(409,'CONVERSATION_CAPABILITY_UNAVAILABLE','Antigravity cannot confirm the requested permission mode: '+mode);
            }
          }
          return selection=result;
        }
        finally { selecting = false; }
      },
      async prompt(text, events, attachments=[]) {
        if (closing || acp.failure || selecting || active) throw new Error(name+' is busy or disconnected.');
        const params=promptParams(text,attachments);
        if (expectedMode&&details.mode?.selected!==expectedMode)throw new Error('Antigravity permission mode changed before dispatch.');
        if (!selection || selection.model !== settings.selected.model || selection.effort !== settings.selected.effort) {
          throw new Error('Select a current model and thinking level for '+name+' before sending.');
        }
        const finished = Promise.withResolvers<void>();
        const turn: Turn = {fullAccess:selectedPolicy==='full-access',events, tools:new Map(), finished: finished.promise, bytes: 0, chunks: 0,
          diagnosticText: options.configuredAgent ? undefined : '',permissionHistory:new Map()};
        let uncertain=false;
        active = turn;
        armIdle();
        try {
          const result = await acp.request('session/prompt',params,options.beforePrompt,()=>{turn.ended=true;});
          if (result?.stopReason === 'end_turn') {
            return {status: locationRejection.test(turn.diagnosticText ?? '') ? 'failed' : 'completed'};
          }
          if (result?.stopReason === 'cancelled') return turn.limit ? {status:'failed',error:turn.limit} : {status:'cancelled'};
          if (['max_tokens', 'max_turn_requests', 'refusal'].includes(result?.stopReason)) {
            return {status: 'failed', error: `${name} ended this turn with ${result.stopReason}.`};
          }
          uncertain=true;
          return {status: 'unknown', error: name+' did not confirm the turn outcome.'};
        } catch (error) {
            if (error instanceof AcpError && [-32600,-32601,-32602].includes(error.code))
              return {status: 'failed', received:false, error: `${name} rejected the turn (ACP ${error.code}).`};
          uncertain=true;
          return {status: 'unknown', error: error instanceof Error ? error.message : name+' disconnected during the turn.'};
        } finally {
          turn.ended=true;
          clearTimeout(turn.idleTimer);
          clearTimeout(turn.cancelTimer);
          if(uncertain&&forms.size)recoveryApprovalUnconfirmed=true;
          for(const id of forms.keys())cancelForm(id);
          if(uncertain&&permissions.length)recoveryApprovalUnconfirmed=true;
          for(const {rpcId,request} of permissions.splice(0)){
            if(cancelPermission(rpcId))settlePermission(request,'cancelled');
          }
          for(const key of turn.tools.keys()){
            if(priorTools.size>=1024)priorTools.delete(priorTools.values().next().value!);
            priorTools.add(key);
          }
          selectedPolicy=expectedMode=undefined;
          active = undefined;
          finished.resolve();
        }
      },
      respond(requestId,answer,beforeWrite){
        const pending=[...forms].find(([,form])=>form.request.id===requestId);
        if(!pending||!active||active.cancelTimer||acp.failure)throw new Error('This question is no longer pending.');
        if(!isObject(answer)||Buffer.byteLength(JSON.stringify(answer))>16384||!['accept','decline','cancel'].includes(String(answer.action))
          ||answer.action==='accept'&&!validateMcpValue(pending[1].schema,answer.content))throw new Error('Invalid form response.');
        const result=answer.action==='accept'?{action:answer.action,content:answer.content}:{action:answer.action};
        beforeWrite?.();
        if(!acp.send({id:pending[0],result}))throw new Error('The agent disconnected during the form response.');
        forms.delete(pending[0]);publishForms();armIdle();
      },
      answer(requestId, optionId,beforeWrite) {
        const pending = permissions[0];
        if (!pending || pending.request.id !== requestId || !active || active.cancelTimer || acp.failure) throw new Error(name+' permission request is no longer pending.');
        const option=pending.request.options.find(option=>option.id===optionId);
        if(!option)throw new Error('Invalid ACP permission option.');
        beforeWrite?.();
        if (!acp.send({id: pending.rpcId, result: {outcome: {outcome: 'selected', optionId}}})) {
          throw new Error(name+' disconnected before the permission response could be sent.');
        }
        permissions.shift();
        settlePermission(pending.request,'written',option.kind);
        presentPermission();
      },
      cancel: beforeWrite => cancel(undefined,beforeWrite),
      disconnect:()=>shutdown(false),
      async close(requireNativeConfirmation=options.strictClose===true){
        if(!closeConfirmed||!childClosed)await shutdown(true);
        if(requireNativeConfirmation&&!closeConfirmed)throw new Error(name+' did not confirm session close.');
      },
      async closeForRecovery(){
        if(!supportsClose||!sessionId||active||selecting||recoveryApprovalUnconfirmed)return false;
        if(closeConfirmed)return childClosed;
        if(acp.failure||closing)return false;
        await shutdown(true).catch(()=>{});
        return closeConfirmed&&childClosed;
      },
    };
  } catch (error) {
    await shutdown(true);
    if (error instanceof AcpError && error.code === -32000) throw new Error(options.configuredAgent
      ? 'Verify '+name+' and its login in the host terminal.'
      : 'Sign in with agy in the host terminal to reuse your Antigravity login.');
    throw error;
  }
}
