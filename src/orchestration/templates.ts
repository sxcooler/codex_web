import { createHash } from 'node:crypto';
import { parseDocument } from 'yaml';
import { builtinHarnessTemplate, harnessDefaultAgents, harnessModelSteps, harnessStepRoles, reviewHarnessWorkflow, validHarnessScriptChecks,
  type HarnessSelections, type HarnessTemplate } from '../harness.ts';
import { git, type Projects } from '../projects.ts';
import { HarnessStoreError, validateSelections, workflowPolicy } from './workflow.ts';

const path='.agents/workflows/';
const limit=16*1024;
const defaults=Object.fromEntries(harnessModelSteps.map(step=>[step,{agent:harnessDefaultAgents[step]}])) as HarnessSelections;
const defaultChecks=['test'] as const;
const builtin:HarnessTemplate={id:builtinHarnessTemplate,version:workflowPolicy.version,workflow:builtinHarnessTemplate,
  revision:digest(JSON.stringify({workflowPolicy,defaults,scriptChecks:defaultChecks})),defaults,reviewRounds:workflowPolicy.reviewRounds,scriptChecks:defaultChecks};

function digest(text:string) {return createHash('sha256').update(text).digest('hex');}

async function projectTemplates(projects:Projects,projectId:string) {
  const cwd=await projects.gitRoot(projectId).catch(error=>{
    if(error.statusCode===409 && error.message==='Directory is not a repository root')return;
    throw error;
  });
  if (!cwd) return;
  const commit=(await git(cwd,['rev-parse','--verify','HEAD^{commit}']).catch(()=> '')).trim();
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(commit)) return;
  const tree=await git(cwd,['ls-tree','-rz',commit,'--',path],5000,limit);
  const entries=new Map<string,string>();
  for (const entry of tree.split('\0')) {
    if (!entry) continue;
    const file=/(?:^|\t)\.agents\/workflows\/([a-z0-9][a-z0-9-]{0,63})\.(?:ya?ml|json)$/.exec(entry);
    if (!file) continue;
    const blob=/^100(?:644|755) blob ([a-f0-9]{40}|[a-f0-9]{64})\t/.exec(entry)?.[1];
    if (!blob || file[1]===builtin.id || entries.has(file[1]) || entries.size>=16) {
      throw new HarnessStoreError(400,'Workflow templates require uniquely named regular Git files');
    }
    entries.set(file[1],blob);
  }
  const read=async(id:string):Promise<HarnessTemplate>=>{
    const blob=entries.get(id);
    if (!blob) throw new HarnessStoreError(404,'Workflow template is not present in the committed project');
    if (Number((await git(cwd,['cat-file','-s',blob],5000)).trim())>limit) throw new HarnessStoreError(400,'Workflow template exceeds 16 KiB');
    const source=await git(cwd,['cat-file','blob',blob],5000,limit);
    let value:unknown;
    try {
      const doc=parseDocument(source,{schema:'core',uniqueKeys:true});
      if (doc.errors.length || doc.warnings.length) throw new Error('Invalid YAML');
      value=doc.toJS({maxAliasCount:0});
    } catch {throw new HarnessStoreError(400,'Invalid workflow template YAML');}
    if (!record(value) || Object.keys(value).some(key=>!['version','workflow','roleDefaults','stepDefaults','reviewLoop','humanGate','parallelJoin','scriptChecks'].includes(key))
      || typeof value.version!=='number' || !Number.isSafeInteger(value.version) || value.version<1
      || (value.workflow!==builtinHarnessTemplate&&value.workflow!==reviewHarnessWorkflow)) throw new HarnessStoreError(400,'Invalid workflow template definition');
    const loop=value.reviewLoop??{maxRounds:workflowPolicy.reviewRounds};
    if (!record(loop) || Object.keys(loop).length!==1 || (loop.maxRounds!==1&&loop.maxRounds!==2)) {
      throw new HarnessStoreError(400,'Workflow reviewLoop.maxRounds must be 1 or 2');
    }
    if (value.humanGate!==undefined &&
      (!record(value.humanGate) || Object.keys(value.humanGate).length!==1 || value.humanGate.beforePlan!==true)) {
      throw new HarnessStoreError(400,'A workflow cannot disable the pre-Plan human gate');
    }
    const parallel=value.parallelJoin;
    if (parallel!==undefined && (value.workflow!==builtinHarnessTemplate || !record(parallel)
      || Object.keys(parallel).length!==1 || (parallel.strategy!=='all_success'&&parallel.strategy!=='collect_all'))) {
      throw new HarnessStoreError(400,'Parallel joins require a delivery workflow and a supported strategy');
    }
    const roleDefaults=value.roleDefaults??{}, roleNames=new Set(harnessModelSteps.map(step=>harnessStepRoles[step]));
    if (!record(roleDefaults) || Object.keys(roleDefaults).some(role=>![...roleNames].some(candidate=>candidate===role))) {
      throw new HarnessStoreError(400,'Invalid workflow role defaults');
    }
    const roleSteps=Object.fromEntries(harnessModelSteps.filter(step=>Object.hasOwn(roleDefaults,harnessStepRoles[step]))
      .map(step=>[step,roleDefaults[harnessStepRoles[step]]]));
    const roles=validateSelections(roleSteps,false) as HarnessSelections;
    const steps=validateSelections(value.stepDefaults??{},false) as HarnessSelections;
    if (value.workflow===reviewHarnessWorkflow && ([roles,steps].some(config=>config.plan||config.implement)
      || value.scriptChecks!==undefined)) throw new HarnessStoreError(400,'A review-only workflow cannot configure delivery steps');
    const scriptChecks=value.scriptChecks===undefined?defaultChecks:value.scriptChecks;
    if (!validHarnessScriptChecks(scriptChecks)) {
      throw new HarnessStoreError(400,'Invalid verification script checks. Include test and use only test, typecheck, or build.');
    }
    const strategy=record(parallel) && (parallel.strategy==='all_success'||parallel.strategy==='collect_all')?parallel.strategy:undefined;
    return {id,version:value.version,revision:digest(source),defaults:{...defaults,...roles,...steps},
      workflow:value.workflow,reviewRounds:loop.maxRounds,...(strategy&&{parallelJoin:strategy}),
      ...(value.workflow===builtinHarnessTemplate&&{scriptChecks})};
  };
  return {commit,entries,read};
}

function record(value:unknown):value is Record<string,unknown> {
  return !!value && typeof value==='object' && !Array.isArray(value);
}

export async function listWorkflowTemplates(projects:Projects,projectId:string) {
  const project=await projectTemplates(projects,projectId);
  const templates=project?await Promise.all([...project.entries.keys()].map(project.read)):[];
  return {defaultId:project?.entries.has('default')?'default':builtin.id,templates:[builtin,...templates]};
}

export async function freezeWorkflowTemplate(projects:Projects,projectId:string,templateId?:string,revision?:string) {
  const project=await projectTemplates(projects,projectId);
  const id=templateId??(project?.entries.has('default')?'default':builtin.id);
  const template=id===builtin.id?builtin:await project?.read(id);
  if (!template) throw new HarnessStoreError(404,'Workflow template is not present in the committed project');
  if (revision!==undefined && template.revision!==revision) {
    throw new HarnessStoreError(409,'Workflow template changed; reload the project templates');
  }
  return {template,baseCommit:project?.commit};
}
