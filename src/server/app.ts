import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import packageInfo from '../../package.json' with { type: 'json' };

import Fastify, { type FastifyError, type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';

import { openAuth } from './auth.ts';
import type {GitTextProvider} from './git-ai.ts';
import { registerApi } from './api.ts';
import type {ConversationAgent,ConversationDriver} from '../orchestration/conversation-turns.ts';
import {editorDirectoryChanged,editorNotification} from '../orchestration/editor-conversations.ts';
import { registerHarness } from './harness.ts';
import {registerEditorConversations} from './editor-conversations.ts';
import {editorAgents} from '../adapters/editor-registry.ts';
import type {EditorAgent} from '../shared/agents.ts';
import type { AgentExecutor } from '../harness.ts';
import {registerCodexSettingsRoutes} from './codex-settings.ts';
import {Instructions} from './instructions.ts';
import type { Runtime } from '../codex/runtime.ts';
import {turnNotStartedErrors} from '../codex/runtime-errors.ts';
import type { Projects } from '../projects.ts';
import { registerStatic } from './static.ts';
import { registerResponseHooks } from './response.ts';
import { createUploadService, registerUploadRoutes } from './uploads.ts';
import { UPLOAD_VALIDATION_CODES } from './upload-formats.ts';
import { createPushService, registerPushRoutes, type PushNotice, type PushTransport } from './push.ts';
import type {RoundNotification} from '../shared/conversation-turns.ts';
import type {NativeFirstMemory} from '../shared/project-memory.ts';
import { configuredOrigins } from './origins.ts';
import type {Diagnostics} from './diagnostics.ts';
import {Maintenance} from './maintenance.ts';
import type {WebRestart} from './restart.ts';

const CSRF_COOKIE = 'codex_csrf';
const SESSION_COOKIE = 'codex_session';
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const PUBLIC_ROUTES = new Set(['/api/auth/session', '/api/auth/login']);

type AuthCookies = { csrf?: string; session?: string };

function parseCookies(header: string | undefined): AuthCookies {
  const cookies: AuthCookies = {};
  if (!header) return cookies;

  for (const part of header.split(';')) {
    const separator = part.indexOf('=');
    if (separator < 1) continue;
    const name = part.slice(0, separator).trim();
    if (name !== CSRF_COOKIE && name !== SESSION_COOKIE) continue;
    const field = name === CSRF_COOKIE ? 'csrf' : 'session';
    if (cookies[field] !== undefined) throw new Error('Duplicate authentication cookie');
    const value = part.slice(separator + 1).trim();
    if (!TOKEN_PATTERN.test(value)) throw new Error('Invalid authentication cookie');
    cookies[field] = value;
  }
  return cookies;
}

function tokenHeader(value: string | string[] | undefined): string | undefined {
  return typeof value === 'string' && TOKEN_PATTERN.test(value) ? value : undefined;
}

function sameToken(left: string | undefined, right: string | undefined): boolean {
  if (!left || !right) return false;
  return timingSafeEqual(Buffer.from(left), Buffer.from(right));
}

function cookieValue(name: string, value: string, secure: boolean, clear = false): string {
  return `${name}=${value}; HttpOnly; SameSite=Strict; Path=/${secure ? '; Secure' : ''}${clear ? '; Max-Age=0' : ''}`;
}

function setCookie(reply: FastifyReply, name: string, value: string, secure: boolean, clear = false): void {
  reply.header('set-cookie', cookieValue(name, value, secure, clear));
}

function matchedApiRoute(request: FastifyRequest): string | undefined {
  const route = request.routeOptions.url;
  return route?.startsWith('/api/') ? route : undefined;
}

function passwordSchema(properties: Record<string, unknown>,required=Object.keys(properties)) {
  return {
    body: {
      type: 'object',
      additionalProperties: false,
      required,
      properties,
    },
  };
}

const passwordField = { type: 'string', minLength: 12, maxLength: 256 };

export async function buildServer(options: { dataDir: string; origin: string; allowedOrigins?: unknown; runtime?: Runtime; nativeUnavailableReason?:string; projects?: Projects; distDir?: string;diagnostics?:Diagnostics;webRestart?:WebRestart;harnessExecutors?:Record<'codex'|'antigravity'|'local',AgentExecutor>;editorAgents?:EditorAgent[];conversationDrivers?:Partial<Record<ConversationAgent,ConversationDriver>>;gitTextProvider?:GitTextProvider;pushTransport?:PushTransport;antigravityProxyFile?:string }): Promise<FastifyInstance> {
  const origins = configuredOrigins(options.origin, options.allowedOrigins);
  const originsByHost = new Map(origins.map(origin => [origin.host, origin]));
  const requestOrigins = new WeakMap<FastifyRequest, URL>();
  const requestOrigin = (request: FastifyRequest) => requestOrigins.get(request)!;
  const auth = await openAuth(options.dataDir);
  const app = Fastify({
    logger: false,
    bodyLimit: 128 * 1024, // 12,000 Unicode characters plus JSON escaping and envelope.
    ajv: { customOptions: { removeAdditional: false, coerceTypes: false } },
  });
  const maintenance=new Maintenance(options.runtime);
  app.decorate('maintenance',maintenance);
  options.diagnostics?.attach(app);
  registerResponseHooks(app);
  const requestCookies = new WeakMap<FastifyRequest, AuthCookies>();
  const authenticatedTokens = new WeakMap<FastifyRequest, string>();
  // ponytail: one process-wide window shares the single administrator's quota; add per-account limits only with multi-user auth.
  let rateWindowStarted = Date.now();
  let passwordChecks = 0;
  let closeInvalidStreams = () => {};
  let pruneSubscriptions: () => Promise<unknown> = async () => {};
  let inspectAgents:(()=>Promise<{id:string;available:boolean;reason?:string}[]>)|undefined;

  function consumePasswordCheck(reply: FastifyReply): boolean {
    const now = Date.now();
    if (now - rateWindowStarted >= 60_000) {
      rateWindowStarted = now;
      passwordChecks = 0;
    }
    if (passwordChecks >= 5) {
      reply.header('retry-after', String(Math.max(1, Math.ceil((60_000 - (now - rateWindowStarted)) / 1_000))));
      reply.code(429).send({ error: 'Too many password attempts', code: 'AUTH_RATE_LIMITED' });
      return false;
    }
    passwordChecks += 1;
    return true;
  }

  app.addHook('onClose', async () => auth.close());
  app.addHook('onSend', async (request, reply, payload) => {
    reply.header('x-content-type-options', 'nosniff');
    reply.header('referrer-policy', 'same-origin');
    // Mermaid generates SVG styles and layout attributes; script sources remain self-only.
    reply.header('content-security-policy', "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https://files.openai.com https://chatgpt.com; media-src 'self' blob:; frame-src 'self' blob:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
    if (matchedApiRoute(request)) reply.header('cache-control', 'no-store');
    return payload;
  });
  app.addHook('onRequest', async (request, reply) => {
    const origin = originsByHost.get(request.headers.host ?? '');
    if (!origin) {
      return reply.code(403).send({ error: 'Forbidden', code: 'REQUEST_FORBIDDEN' });
    }
    requestOrigins.set(request, origin);

    let cookies: AuthCookies;
    try {
      cookies = parseCookies(request.headers.cookie);
    } catch {
      return reply.code(403).send({ error: 'Forbidden', code: 'REQUEST_FORBIDDEN' });
    }
    requestCookies.set(request, cookies);

    if (!['GET', 'HEAD'].includes(request.method)) {
      const csrfHeader = tokenHeader(request.headers['x-csrf-token']);
      if (request.headers.origin !== origin.origin || !sameToken(cookies.csrf, csrfHeader)) {
        return reply.code(403).send({ error: 'Forbidden', code: 'REQUEST_FORBIDDEN' });
      }
    }

    const route = matchedApiRoute(request);
    if (route && !PUBLIC_ROUTES.has(route)) {
      if (!cookies.session || !auth.authenticate(cookies.session)) {
        return reply.code(401).send({ error: 'Authentication required', code: 'AUTH_REQUIRED' });
      }
      authenticatedTokens.set(request, cookies.session);
    }
  });

  app.setErrorHandler((error: FastifyError, request, reply) => {
    if (error.code === 'FST_ERR_CTP_BODY_TOO_LARGE' && request.routeOptions.url?.endsWith('/files/save')) {
      return reply.code(413).send({ error: 'Editable text is limited to 1 MiB and 20,000 lines.', code: 'FILE_TOO_LARGE' });
    }
    const uploadValidation = UPLOAD_VALIDATION_CODES.has(error.code ?? '');
    if (error.validation || error.code === 'FST_ERR_CTP_BODY_TOO_LARGE' || (error.statusCode === 400 && error.code!=='AGENT_CHAT_ERROR' && !turnNotStartedErrors.has(error.code ?? '') && !uploadValidation)) {
      return reply.code(400).send({ error: 'Invalid request', code: 'REQUEST_VALIDATION_FAILED' });
    }
    const known = uploadValidation || ['PROJECT_ERROR', 'RUNTIME_ERROR', 'UPLOAD_ERROR', 'PUSH_ERROR', 'REPORT_ERROR', 'WORKSPACE_CHANGED','HARNESS_ERROR','AGENT_CHAT_ERROR'].includes(error.code ?? '') || ['RUNTIME_', 'ACCOUNT_', 'SETTINGS_', 'INSTRUCTIONS_', 'PLUGINS_', 'EXTENSION_', 'SHARED_', 'RICH_', 'FILE_', 'CONVERSATION_', 'HANDOFF_'].some(prefix => error.code?.startsWith(prefix));
    if (request.routeOptions.url?.startsWith('/api/') && (!known || (error.statusCode ?? 500) >= 500)) {
      try {
        const event = {event:'api_error',time:new Date().toISOString(),pid:process.pid,requestId:request.id,method:request.method,route:request.routeOptions.url,name:error.name,code:error.code,message:error.message,stack:error.stack};
        try { console.error(JSON.stringify(event)); } catch { /* Logging cannot change the response. */ }
        try { options.diagnostics?.recordHttpError(request,event); } catch { /* Keep ordinary logging independent of diagnostics. */ }
      } catch { /* An unreadable exception must still receive the safe error response. */ }
    }
    if (known) {
      return reply.code(error.statusCode ?? 500).send({ error: error.message, code: error.code, partial: (error as any).partial,nativeReason:(error as any).nativeReason,restartReason:(error as any).restartReason,...((error as any).inspection?{inspection:(error as any).inspection}:{}),...((error as any).dispatch==='not-started'?{dispatch:'not-started'}:{}) });
    }
    return reply.code(500).send({ error: 'Internal server error', code: 'INTERNAL_ERROR' });
  });
  app.setNotFoundHandler((_request, reply) => reply.code(404).send({ error: 'Not found', code: 'ROUTE_NOT_FOUND' }));

  app.get('/api/auth/session', async (request, reply) => {
    const cookies = requestCookies.get(request) ?? {};
    const csrfToken = cookies.csrf ?? randomBytes(32).toString('base64url');
    if (!cookies.csrf) setCookie(reply, CSRF_COOKIE, csrfToken, requestOrigin(request).protocol === 'https:');
    const authenticated = auth.authenticate(cookies.session);
    reply.header('cache-control','no-store');
    return { authenticated, expired: !!cookies.session && !authenticated, csrfToken,
      ...(authenticated?{roundDraftScope:createHash('sha256').update('round-draft-v1:').update(auth.sessionId(cookies.session!)).digest('hex')}:{}),
      ...(options.projects?{conversationIdentity:true,activityWorkbench:true}:{}) };
  });

  app.post(
    '/api/auth/login',
    { schema: passwordSchema({ password: passwordField }) },
    async (request, reply) => {
      if (!consumePasswordCheck(reply)) return;
      const body = request.body as { password: string };
      const checked = await auth.verifyPassword(body.password);
      if (checked.status === 'busy') {
        return reply.header('retry-after', '1').code(503).send({ error: 'Password service busy', code: 'AUTH_PASSWORD_BUSY' });
      }
      if (checked.status !== 'valid') return reply.code(401).send({ error: 'Invalid credentials', code: 'AUTH_INVALID_CREDENTIALS' });

      const session = auth.issueSession(checked.credentialFingerprint, requestCookies.get(request)?.session);
      closeInvalidStreams();
      await pruneSubscriptions().catch(() => {});
      if (!session) return reply.code(401).send({ error: 'Invalid credentials', code: 'AUTH_INVALID_CREDENTIALS' });
      setCookie(reply, SESSION_COOKIE, session, requestOrigin(request).protocol === 'https:');
      return { authenticated: true };
    },
  );

  app.post('/api/auth/renew', async (request, reply) => {
    if (!auth.renewSession(authenticatedTokens.get(request)!)) {
      return reply.code(401).send({ error: 'Authentication required', code: 'AUTH_REQUIRED' });
    }
    return { authenticated: true };
  });

  app.post('/api/auth/logout', async (request, reply) => {
    auth.revokeSession(authenticatedTokens.get(request)!);
    options.runtime?.emit('accountChanged');
    closeInvalidStreams();
    await pruneSubscriptions().catch(() => {});
    setCookie(reply, SESSION_COOKIE, '', requestOrigin(request).protocol === 'https:', true);
    return { authenticated: false };
  });

  app.post(
    '/api/auth/password',
    { schema: passwordSchema({ currentPassword: passwordField, newPassword: passwordField }) },
    async (request, reply) => {
      if (!consumePasswordCheck(reply)) return;
      const body = request.body as { currentPassword: string; newPassword: string };
      const changed = await auth.changePassword(body.currentPassword, body.newPassword);
      if (changed.status === 'busy') {
        return reply.header('retry-after', '1').code(503).send({ error: 'Password service busy', code: 'AUTH_PASSWORD_BUSY' });
      }
      if (changed.status === 'conflict') return reply.code(409).send({ error: 'Password changed concurrently' });
      if (changed.status === 'invalid') return reply.code(401).send({ error: 'Invalid credentials', code: 'AUTH_INVALID_CREDENTIALS' });
      closeInvalidStreams();
      await pruneSubscriptions().catch(() => {});
      setCookie(reply, SESSION_COOKIE, '', requestOrigin(request).protocol === 'https:', true);
      return { authenticated: false };
    },
  );

  app.addHook('onRoute',route=>{
    if(!options.runtime||!route.url.startsWith('/api/')||/^\/api\/(harness\/|agents(?:\/|$)|agent-conversations(?:\/|$)|conversations\/|conversation-aliases\/)/.test(route.url)||route.url.endsWith('/events')||!(Array.isArray(route.method)?route.method.includes('GET'):route.method==='GET'))return;
    const handler=route.handler;
    route.handler=async function(request,reply){
      if(request.headers['x-codex-read-mode']!=='passive'){options.runtime!.touch();return handler.call(this,request,reply);}
      try{return await options.runtime!.background(async()=>handler.call(this,request,reply));}
      catch(error){if((error as any)?.code==='RUNTIME_BACKGROUND_DEFERRED')return {deferred:true};throw error;}
    };
  });
  app.get('/api/settings', async request => ({ origin: requestOrigin(request).origin, appVersion: packageInfo.version, nodeVersion: process.version,
    ...(inspectAgents&&{agents:await inspectAgents()}),
    workRoot: options.projects?.root, ...(options.projects&&{nativeAvailable:!!options.runtime,nativeUnavailableReason:options.nativeUnavailableReason}), runtime: options.runtime ? await options.runtime.diagnostics({currentOnly:true}) : undefined,modelSource:options.runtime?.modelInfo?.(),
    diagnostics:options.diagnostics?.status()??{enabled:false,lastWriteAt:null,dropped:0,writeFailures:0},
    webRestart: options.webRestart ? await options.webRestart.status() : {available:false,status:'idle',unavailableReason:'unmanaged'} }));
  const restartAttempt={type:'string',pattern:'^[a-f0-9]{32}$'};
  app.post('/api/server/restart', {schema:passwordSchema({confirmed:{type:'boolean',const:true},mode:{enum:['normal','force']},version:{type:'string',pattern:'^[a-f0-9]{64}$'},attemptId:restartAttempt,expectedInstance:{type:'string',pattern:'^[a-f0-9]{64}$'}},['confirmed'])}, async request => {
    if (!options.webRestart) throw Object.assign(new Error('Web restart is unavailable.'), {statusCode:503,code:'RUNTIME_RESTART_UNAVAILABLE',restartReason:'unmanaged'});
    const {confirmed,attemptId,expectedInstance,...selection}=request.body as {confirmed:true;mode?:'normal'|'force';version?:string;attemptId?:string;expectedInstance?:string};
    const scope=await maintenance.authorizeRestart(selection);
    return options.webRestart.schedule(scope,attemptId,expectedInstance);
  });
  app.get('/api/server/restart',{schema:{querystring:{type:'object',additionalProperties:false,properties:{attemptId:restartAttempt}}}}, async request =>
    options.webRestart?options.webRestart.status((request.query as {attemptId?:string}).attemptId):{available:false,status:'idle',unavailableReason:'unmanaged'});
  app.get('/api/runtime/restart-check',{schema:{querystring:{type:'object',additionalProperties:false,properties:{scope:{enum:['web','native']}}}}}, async request => {
    if((request.query as {scope?:string}).scope==='native'){
      if(!options.runtime)throw Object.assign(new Error(options.nativeUnavailableReason??'Codex CLI unavailable.'),{statusCode:503,code:'RUNTIME_UNAVAILABLE'});
      return options.runtime.inspectRestart();
    }
    if(!options.runtime&&!options.projects)throw Object.assign(new Error('无法查询服务活动状态。'),{statusCode:503,code:'RUNTIME_UNAVAILABLE'});
    return maintenance.inspectMaintenance();
  });
  try {
  if (options.projects) {
    if(options.runtime){
      const instructions=new Instructions({codexHome:()=>options.runtime!.configurationHome(),projects:options.projects});
      registerCodexSettingsRoutes(app,{runtime:options.runtime,projects:options.projects,instructions});
    }else{
      app.route({method:['GET','POST'],url:'/api/codex/*',handler:async(_req,reply)=>reply.code(503).send({code:'RUNTIME_UNAVAILABLE',error:options.nativeUnavailableReason??'Codex CLI unavailable.'})});
    }
    const uploads = await createUploadService({dataDir:options.dataDir});
    app.addHook('onClose',async()=>uploads.close());
    const access={authenticated:(request:FastifyRequest)=>auth.authenticate(authenticatedTokens.get(request)),owner:(request:FastifyRequest)=>auth.sessionId(authenticatedTokens.get(request)!)};
    // This application has one administrator; attachments survive login renewal and password changes.
    const uploadAccess={...access,owner:(_request:FastifyRequest)=>'administrator'};
    await registerUploadRoutes(app,uploads,uploadAccess);
    const push=await createPushService({dataDir:options.dataDir,origin:(origins.find(origin=>origin.protocol==='https:')??origins[0]).origin,sessionValid:id=>auth.authenticateSessionId(id),diagnostic:options.diagnostics?.record,...options.pushTransport});
    app.addHook('onClose',async()=>push.close());
    pruneSubscriptions=()=>push.pruneInvalid();
    registerPushRoutes(app,push,{...access,secure:request=>requestOrigin(request).protocol==='https:'});
    const jobs=new Set<Promise<unknown>>();let closing=false;
    const enqueue=(build:()=>PushNotice|undefined|Promise<PushNotice|undefined>)=>{
      if(closing||!push.available)return;
      const job=Promise.resolve().then(build).then(notice=>notice&&push.notify(notice)).catch(()=>{});
      jobs.add(job);void job.finally(()=>jobs.delete(job));
    };
    const notifyNative=(event:Parameters<ReturnType<typeof registerApi>['notificationNative']>[0])=>enqueue(()=>api.notificationNative(event));
    const notifyEditor=(id:string,notice:RoundNotification)=>enqueue(()=>api.notificationEditor(id,notice));
    const cleanup=setInterval(()=>{if(!closing)void uploads.cleanup().catch(()=>{});},60*60_000);cleanup.unref();
    app.addHook('preClose',async()=>{closing=true;clearInterval(cleanup);options.runtime?.off('notification',notifyNative);await Promise.allSettled([...jobs]);});
    const agents=editorAgents(options.runtime,{
      dataDir:options.dataDir,nativeUnavailableReason:options.nativeUnavailableReason,warn:message=>console.warn(message),agents:options.editorAgents,drivers:options.conversationDrivers,
        antigravityProxyFile:options.antigravityProxyFile,
      verifyAcpProbe:(agentId,scope,nativeSessionId):void=>api.verifyAcpProbe(agentId,scope,nativeSessionId),
      firstNativeMemory:(scope,id):NativeFirstMemory|undefined=>api.nativeFirstMemory(scope,id),
      nativeUploadSources:clientId=>uploads.nativeSources('administrator',clientId),
      legacy:{
        scope:()=>editor.chats.conversationScope,
        releaseLegacy:async target=>!!target.legacyId&&await editor.chats.releaseForConversation(target.legacyId),
        legacyCatalog:id=>editor.chats.conversationCatalog(id),
        legacyLiveCatalog:id=>editor.chats.connectedConversationCatalog(id),
      },
    });
    const drivers={...options.conversationDrivers,...Object.fromEntries(agents.flatMap(agent=>agent.conversation?[[agent.id,agent.conversation]]:[]))};
    const api = registerApi(app, { maintenance,dataDir: options.dataDir, runtime: options.runtime, projects: options.projects,
      createEditorSession:input=>editor.chats.create(input),
      editorConversations:()=>editor.chats,
      conversationDrivers:drivers,
      gitTextProvider:options.gitTextProvider,
      projectMemorySnapshot:(id,previous)=>harness.projectMemorySnapshot(id,previous),
      recordAgentConversationMemory:(id,source)=>harness.recordAgentConversationMemory(id,source),
      notifyRound:(id,notice)=>enqueue(()=>api.notificationRound(id,notice)),
      authenticated: request => { const token = authenticatedTokens.get(request); return () => auth.authenticate(token); },
      catalogOwner:access.owner,
      uploads,uploadOwner:uploadAccess.owner,diagnostic:options.diagnostics?.record,
    });
    options.runtime?.on('notification',notifyNative);
    const harness=registerHarness(app,{maintenance,dataDir:options.dataDir,runtime:options.runtime,projects:options.projects,editorBusy:()=>editor.chats.busy()||api.conversationBusy(),
      antigravityProxyFile:options.antigravityProxyFile,
      verifyProjectMemorySource:api.verifyProjectMemorySource,
      authenticated:access.authenticated,executors:options.harnessExecutors,notify:notice=>enqueue(()=>notice)});
    const editor=registerEditorConversations(app,{maintenance,dataDir:options.dataDir,projects:options.projects,agents,...access,
      uploads,uploadOwner:uploadAccess.owner,
      acpOwner:api.editorAcpOwner,reserveAcpModelProbe:api.reserveAcpModelProbe});
    inspectAgents=async()=>{
      const sources=(await editor.chats.registry.list()).map(({id,available,reason})=>({id,available,reason}));
      options.diagnostics?.observeAgents(sources);
      return sources;
    };
    if(options.diagnostics)app.addHook('onReady',async()=>{await inspectAgents!();});
    editor.chats.restoreAcpOwners();
    api.workbench.connect(editor.chats,harness.ownsNativeThread);
    editor.chats.changes.on(editorDirectoryChanged,api.editorSessionsChanged);
    editor.chats.changes.on(editorNotification,notifyEditor);
    app.addHook('preClose',async()=>{editor.chats.changes.off(editorDirectoryChanged,api.editorSessionsChanged);editor.chats.changes.off(editorNotification,notifyEditor);});
    closeInvalidStreams = ()=>{api.closeInvalid();harness.closeInvalid();editor.closeInvalid();};
  }
  if (options.distDir) registerStatic(app, options.distDir);

  return app;
  } catch(error) { await app.close(); throw error; }
}
