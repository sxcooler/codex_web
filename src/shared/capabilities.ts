import { realpath } from 'node:fs/promises';
import type { AdapterId, HarnessStep, NativeProjection } from '../harness.ts';
import { artifactLimit, projectFile, projectProjection, sha256, skillCompatibility, skillSupported } from './knowledge.ts';

const managedRoot = 'harness-capabilities';
const inputLimit = 24 * 1024;
const idPattern = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,47}$/;
const stepNames = ['spec', 'review', 'respond', 'plan', 'implement', 'verify'];
const policyPath = [managedRoot, 'policy.json'];
const policyKeys = ['version', 'allowOrigins', 'global', 'steps', 'projectPackages', 'packages', 'mcp', 'disableTools', 'disablePackages'];
const readTools = ['project_brief', 'memory_search', 'memory_get', 'artifact_read', 'source_list', 'source_read'] as const;
const writeOutput = 'artifact_submit';
export type GatewayToolName = typeof readTools[number] | typeof writeOutput | 'memory_propose';

export function gatewayToolsForStep(step: HarnessStep): GatewayToolName[] {
  if(step==='verify')return ['artifact_read'];
  return step==='review'?[...readTools,writeOutput]:[...readTools,writeOutput,'memory_propose'];
}

export type RestrictedMcpTool = Readonly<{
  name: string;
  remoteName: string;
  endpoint: string;
  projectId: string;
  step: HarnessStep;
  secretRef?: string;
}>;
type Status = 'projected' | 'unsupported' | 'not_loaded' | 'disabled';
type ModelAdapter = 'codex' | 'antigravity';
type Context = { dataDir: string; cwd: string; projectId: string; adapter: AdapterId; step: HarnessStep };
type CapabilityPackage = { kind: 'portable'; rules: string[]; skills: string[]; mcp: string[] }
  | { kind: 'adapter_native'; adapter: ModelAdapter };
type McpRegistration = { transport: 'http-json'; url: string; tools: string[]; projects: string[]; secretRef?: string }
  | { transport: 'http-direct'; url: string; tools: string[]; projects: string[] }
  | { transport: 'adapter_native'; adapter: ModelAdapter }
  | { transport: 'sse' | 'stdio' };
type ToolProjection = { name: string; transport: string; status: Status; tools?: string[]; reason?: string };

export async function loadRunCapabilities({ dataDir, cwd, projectId, adapter, step }: Context) {
  const root = await realpath(dataDir);
  const checkout = await realpath(cwd);
  const [policy, selection, project] = await Promise.all([
    config(root, policyPath, policyKeys, 'managed capability policy'),
    config(checkout, ['.agents', 'harness-capabilities.json'], ['version', 'packages'], 'project capability selection'),
    projectProjection(checkout, adapter),
  ]);
  const enabled = object(policy.steps ?? {}, stepNames, 'step capability selection');
  const allowedProjects = map(policy.projectPackages, list, 'project package allowlist');
  const selected = list(selection.packages);
  const permitted = allowedProjects.get(projectId) ?? [];
  if (selected.some(id => !permitted.includes(id))) throw new Error('A project capability package is not permitted by the server policy');

  const packages = map(policy.packages, decodePackage, 'capability package index');
  const disabledPackages = new Set(list(policy.disablePackages));
  const policyRevision = sha256(JSON.stringify(policy));
  const allowedOrigins = new Set(list(policy.allowOrigins, exactOrigin));
  const registry = map(policy.mcp, value => decodeMcp(value, allowedOrigins), 'MCP registry');
  const disabled = new Set(list(policy.disableTools, item => typeof item === 'string'
    && gatewayToolsForStep('spec').some(tool => tool === item)));
  const model = modelAdapter(adapter) && step !== 'verify';
  const tools = step === 'verify' ? gatewayToolsForStep(step) : model
    ? gatewayToolsForStep(step).filter(tool => !disabled.has(tool)) : [];
  const externalTools: RestrictedMcpTool[] = [];
  const externalNames = new Set<string>();
  const rules = [project.rules].filter(Boolean);
  const managedRules = new Set<string>();
  const managedSkills = new Set<string>();
  const managedMcp = new Set<string>();
  const packageReport: { name: string; kind: CapabilityPackage['kind']; status: Status }[] = [];
  for (const name of new Set([...list(policy.global), ...list(enabled[step]), ...selected])) {
    const entry = packages.get(name);
    if (!entry) throw new Error('Capability policy names an undefined package');
    if (disabledPackages.has(name)) {
      packageReport.push({ name, kind: entry.kind, status: 'disabled' });
      continue;
    }
    if (entry.kind === 'adapter_native') {
      packageReport.push({ name, kind: entry.kind, status: model && entry.adapter === adapter ? 'not_loaded' : 'unsupported' });
      continue;
    }
    packageReport.push({ name, kind: entry.kind, status: model ? 'projected' : 'unsupported' });
    if (!model) continue;
    for (const rule of entry.rules) managedRules.add(rule);
    for (const skill of entry.skills) managedSkills.add(skill);
    for (const mcp of entry.mcp) managedMcp.add(mcp);
  }

  const skills = [...project.skills];
  const skillReport: { name: string; compat: string; status: Status; digest?: string }[] = [
    ...project.skills.map(({ name, digest, compat }) => ({ name, digest, compat, status: 'projected' as const })),
    ...project.unavailable.map(({ name, compat }) => ({ name, compat, status: 'unsupported' as const })),
  ];
  const skillNames = new Set(skillReport.map(skill => skill.name.toLowerCase()));
  const ruleFiles: NativeProjection['managedRules'][number][] = [];
  for (const name of managedRules) {
    const text = await projectFile(root, [managedRoot, 'rules', name + '.md'], inputLimit);
    if (!text) throw new Error('A selected managed rule is unavailable');
    rules.push(text);
    ruleFiles.push({name,text});
  }
  for (const name of managedSkills) {
    if (skillNames.has(name.toLowerCase())) throw new Error('Project and managed skill names overlap');
    skillNames.add(name.toLowerCase());
    const text = await projectFile(root, [managedRoot, 'skills', name, 'SKILL.md'], inputLimit);
    const compat = skillCompatibility(text);
    if (compat === undefined) throw new Error('A selected managed skill is missing valid metadata');
    if (!skillSupported(compat, adapter)) {
      skillReport.push({ name, compat, status: 'unsupported' });
      continue;
    }
    const digest = sha256(text);
    skills.push({ name, text, digest, compat });
    skillReport.push({ name, digest, compat, status: 'projected' });
  }

  if (skills.length && !tools.includes('artifact_read')) throw new Error('artifact_read is required for projected skills');
  const mcp: ToolProjection[] = [{ name: 'harness', transport: 'gateway', status: tools.length ? 'projected' : 'unsupported', tools }];
  for (const name of managedMcp) {
    const entry = registry.get(name);
    if (!entry) throw new Error('Capability package names an undefined MCP registration');
    if (entry.transport !== 'http-json') {
      const reason = entry.transport==='http-direct'
        ? adapter==='antigravity'
          ? 'Managed ACP accepts only the scoped gateway. ACP HTTP does not carry a tool allowlist or run revocation.'
          : 'Native direct connections lack a verified run lease and approved-origin redirect enforcement. Use the scoped gateway.'
        : entry.transport==='stdio' ? 'Native stdio can launch a host process without a managed sandbox and revocable tool lease.'
        : entry.transport==='sse' ? 'The managed gateway requires Streamable HTTP. Legacy SSE has no supported leased bridge.'
        : 'A native registration does not authorize its tools in a managed run.';
      mcp.push({ name, transport: entry.transport,
        status: entry.transport === 'adapter_native' && entry.adapter === adapter ? 'not_loaded' : 'unsupported',reason });
      continue;
    }
    if (!entry.projects.includes(projectId) || (entry.secretRef && !credential(entry.secretRef))) {
      mcp.push({ name, transport: entry.transport, status: 'not_loaded', reason: 'Project authorization or credential unavailable' });
      continue;
    }
    const names = entry.tools.map(remoteName => {
      const publicName = 'ext_' + name + '__' + remoteName;
      if (externalNames.has(publicName)) throw new Error('External MCP tool names overlap');
      externalNames.add(publicName);
      externalTools.push(Object.freeze({
        name: publicName, remoteName, endpoint: entry.url, secretRef: entry.secretRef, projectId, step,
      }));
      return publicName;
    });
    mcp.push({ name, transport: entry.transport, status: 'projected', tools: names });
  }
  const rulesText = rules.join('\n\n');
  if (Buffer.byteLength(rulesText) + skills.reduce((total, skill) => total + Buffer.byteLength(skill.text), 0) > artifactLimit) {
    throw new Error('Projected rules and skills exceed the shared context budget');
  }
  const permission = step === 'implement' ? 'workspace-write' : step === 'verify' ? 'verification' : 'artifact-only';
  const security = {
    admission:['registered Git worktree','frozen handoff',...(adapter==='antigravity'?['managed enterprise identity','read-only worker attestation']:[])],
    requiredDuringExecution:adapter==='antigravity'?['scoped gateway','PreToolUse','ACP permission denial']:
      adapter==='codex'?['scoped gateway','native sandbox','native approval policy']:['isolated deterministic verifier'],
    outputInspection:['artifact size and credential checks',...(['implement','verify'].includes(step)?['worktree diff and digest']:[])],
  };
  return {
    rules: rulesText, skills,
    nativeProjection: {projectRules:project.rules, managedRules:ruleFiles,
      skills:skills.map((skill,index)=>({...skill,scope:index<project.skills.length?'project':'managed'}))} satisfies NativeProjection,
    async policyCurrent() {
      const latest = await config(root, policyPath, policyKeys, 'managed capability policy');
      return sha256(JSON.stringify(latest)) === policyRevision;
    },
    tools: Object.freeze(tools), externalTools: Object.freeze(externalTools),
    manifest: { permission, rules: sha256(rulesText), skills: skillReport, packages: packageReport, mcp, tools, security, policyRevision },
  };
}

function modelAdapter(value: unknown): value is ModelAdapter {
  return value === 'codex' || value === 'antigravity';
}

function identifier(value: unknown): value is string {
  return typeof value === 'string' && idPattern.test(value);
}

function object(value: unknown, keys: string[] | undefined, label: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)
      || Object.keys(value).some(key => keys ? !keys.includes(key) : !identifier(key))) {
    throw new Error('Invalid ' + label);
  }
  return value as Record<string, unknown>;
}

function list(value: unknown, valid: (item: unknown) => boolean = identifier): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 128 || value.some(item => !valid(item))) {
    throw new Error('Invalid capability allowlist');
  }
  return [...new Set(value)] as string[];
}

function map<T>(value: unknown, decode: (value: unknown) => T, label: string): Map<string, T> {
  return new Map(Object.entries(object(value ?? {}, undefined, label)).map(([key, entry]) => [key, decode(entry)]));
}

async function config(root: string, path: string[], keys: string[], label: string) {
  const text = await projectFile(root, path, inputLimit);
  if (!text) return {};
  let decoded: unknown;
  try { decoded = JSON.parse(text); }
  catch { throw new Error('Invalid ' + label); }
  const parsed = object(decoded, keys, label);
  if (parsed.version !== 1) throw new Error('Unsupported ' + label + ' version');
  return parsed;
}

function decodePackage(value: unknown): CapabilityPackage {
  const entry = object(value, ['kind', 'adapter', 'rules', 'skills', 'mcp'], 'capability package');
  if (entry.kind === 'portable' && !Object.hasOwn(entry, 'adapter')) {
    return { kind: 'portable', rules: list(entry.rules), skills: list(entry.skills), mcp: list(entry.mcp) };
  }
  if (entry.kind === 'adapter_native' && modelAdapter(entry.adapter)) {
    object(value, ['kind', 'adapter'], 'native capability package');
    return { kind: 'adapter_native', adapter: entry.adapter };
  }
  throw new Error('Invalid capability package kind');
}

function exactOrigin(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  const url = URL.parse(value);
  return url !== null && url.origin === value
    && (url.protocol === 'https:' || (url.protocol === 'http:' && url.hostname === '127.0.0.1'));
}

function decodeMcp(value: unknown, allowedOrigins: Set<string>): McpRegistration {
  const entry = object(value, ['transport', 'adapter', 'url', 'secretRef', 'tools', 'projects'], 'MCP registration');
  if (entry.transport === 'stdio' || entry.transport === 'sse') {
    object(value, ['transport'], 'unsupported MCP registration');
    return { transport: entry.transport };
  }
  if (entry.transport === 'adapter_native' && modelAdapter(entry.adapter)) {
    object(value, ['transport', 'adapter'], 'native MCP registration');
    return { transport: entry.transport, adapter: entry.adapter };
  }
  if (entry.transport !== 'http-json' && entry.transport !== 'http-direct') throw new Error('Invalid MCP registration transport');
  if (entry.transport==='http-direct') object(value,['transport','url','tools','projects'],'credentialless direct MCP registration');
  else object(value, ['transport', 'url', 'secretRef', 'tools', 'projects'], 'HTTP MCP registration');
  const url = typeof entry.url === 'string' ? URL.parse(entry.url) : null;
  if (!url || !allowedOrigins.has(url.origin) || url.username || url.password || url.search || url.hash) {
    throw new Error('HTTP MCP endpoint must use an approved origin and a fixed path');
  }
  const secretRef = entry.secretRef;
  if (secretRef !== undefined && (typeof secretRef !== 'string' || !/^HARNESS_MCP_[A-Z0-9_]{1,64}$/.test(secretRef))) {
    throw new Error('Use a HARNESS_MCP environment credential reference');
  }
  const tools = list(entry.tools);
  const projects = list(entry.projects);
  if (!tools.length || !projects.length) throw new Error('HTTP MCP requires fixed tool and project allowlists');
  return entry.transport==='http-direct' ? {transport:entry.transport,url:url.href,tools,projects}
    : { transport:entry.transport, url:url.href, secretRef, tools, projects };
}

export function credential(reference: string): string | undefined {
  const secret = process.env[reference];
  return secret && /^[\x21-\x7e]{1,8192}$/.test(secret) ? secret : undefined;
}
