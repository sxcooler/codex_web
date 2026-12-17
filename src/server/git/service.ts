import { createHmac,randomBytes,randomUUID } from 'node:crypto';
import { pathKey,type Projects } from '../../projects.ts';
import type { MaintenanceAdmission } from '../../shared/maintenance.ts';
import { gitActions,type GitCommand,type GitPreview,type GitResult,type GitState } from './contracts.ts';
import { fail,gitRunner,sha256,type GitContext } from './context.ts';
import { checkRewrite,readState,restricted,gitSupports,retainedRefs,type Location,type Pause } from './state.ts';
import { publishedTips } from './publications.ts';
import { GitJournal,recoveryPlan } from './journal.ts';
import { executeBranches,previewBranches } from './branches.ts';
import { executeChanges,previewChanges,stagedPrompt } from './changes.ts';

export type GitAccess={
  workspaceId:string; owner:string; admitted?:boolean;
  authorize:()=>Promise<void>; busy:()=>boolean|Promise<boolean>; writerConfirmed?:()=>boolean;
  ai?:{agent:string;model?:string;generate:(prompt:string)=>Promise<string>};
};
type Request={
  mode:'state'|'preview'|'execute'|'result';workspaceId:string;repository:string;command?:GitCommand;
  identity?:string;version?:string;token?:string;operationId?:string;model?:string|null;
};
const uuid=/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/;
const changes=new Set(['stage','unstage','stageHunk','unstageHunk','restore','commit','amend','upstream','push']);
const exclusive=new Set(['generate','restore','create','switch','merge','squashMerge','rebase','stash','apply','pop','continue','skip','abort','resolve']);
const resume=new Set(['continue','abort','skip','resolve']);
const sharedKey=(location:Location)=>sha256(pathKey(location.commonDir));
const remoteTips=(state:GitState)=>state.refs.filter(ref=>ref.ref.startsWith('refs/remotes/')).map(ref=>ref.oid);
const sorted=(command:GitCommand)=>Object.fromEntries(Object.entries(command).sort(([a],[b])=>a.localeCompare(b)));

function validate(access:GitAccess,value:unknown){
  const r=value as Request;
  if(!r||typeof r!=='object'||!['state','preview','execute','result'].includes(r.mode)||r.workspaceId!==access.workspaceId||
    typeof r.repository!=='string'||r.model!=null&&typeof r.model!=='string'||
    Object.keys(r).some(k=>!['mode','workspaceId','repository','command','identity','version','operationId','token','model'].includes(k)))fail('Invalid Git request.',400);
  if(r.mode==='state')return r;
  if(typeof r.identity!=='string'||!r.identity)fail('Repository identity required.',400);
  if((r.mode==='result'||r.mode==='execute')&&(typeof r.operationId!=='string'||!uuid.test(r.operationId)))fail('Invalid Git operation ID.',400);
  if(r.mode==='result')return r;
  const q=r.command;
  if(!q||typeof q!=='object'||!gitActions.includes(q.action)||typeof r.version!=='string'||!r.version||
    r.mode==='execute'&&(typeof r.token!=='string'||r.token.length!==64))fail('Invalid Git operation.',400);
  for(const [k,v] of Object.entries(q)){
    if(k==='paths'){
      if(!Array.isArray(v)||v.length>4096||v.some(p=>typeof p!=='string'||!p||p.length>4096||restricted(p)))fail('Invalid or restricted file selection.',400);
    }else if(['track','includeUntracked','ffOnly'].includes(k)){
      if(typeof v!=='boolean')fail('Invalid Git option.',400);
    }else if(k==='hunk'){
      if(!Number.isSafeInteger(v))fail('Invalid Git hunk.',400);
    }else if(typeof v!=='string'||v.includes('\0')||v.length>(k==='content'?1048576:k==='message'?12000:4096))fail('Invalid Git argument.',400);
  }
  return r;
}

export class GitService {
  private projects:Projects;
  private journal:GitJournal;
  private maintenance?:MaintenanceAdmission;
  private secret=randomBytes(32);
  private active=new Set<string>();
  private notify?:(workspaceId:string,repository:string,version:string)=>void;
  constructor(projects:Projects,dataDir:string,maintenance?:MaintenanceAdmission,notify?:GitService['notify']){
    this.projects=projects;
    this.journal=new GitJournal(dataDir);
    this.maintenance=maintenance;
    this.notify=notify;
  }
  close(){this.journal.close();}

  async fetchLegacy(access:GitAccess|undefined,workspaceId:string,repository:string){
    const location=await this.projects.gitLocation(workspaceId,repository);
    if(!location.isRepository)return {skipped:'not-repository',remotes:[]};
    if(!access){
      if(!(await gitRunner(location.path).git(['remote'])).trim())return {skipped:'no-remotes',remotes:[]};
      fail('Open a linked conversation to fetch Git remotes.',403);
    }
    const state=await this.request(access,{mode:'state',workspaceId,repository}) as GitState;
    const query={workspaceId,repository,command:{action:'fetch'},identity:state.identity,version:state.version};
    const preview=await this.request(access,{...query,mode:'preview'}) as GitPreview;
    return this.request(access,{...query,mode:'execute',token:preview.token,operationId:randomUUID()});
  }

  private async inspect(access:GitAccess,location:Location,operationId=''){
    const shared=sharedKey(location),pause=this.journal.progress(location.identity);
    const {state,marker,runner,recoveries,remoteVersion}=await readState(location,pause);
    if(state.progress&&marker&&marker===pause?.marker&&pause.owner===access.owner){
      state.progress.owned=true;
    }
    const protectedBranches=this.journal.defaultBranches(shared);
    if(protectedBranches.includes(state.branch))state.protected=true;
    for(const ref of state.refs)if(ref.ref.startsWith('refs/heads/')&&protectedBranches.includes(ref.name))ref.protected=true;
    state.fetchedAt=this.journal.fetched(shared,remoteVersion,state.remotes);
    if(state.upstreamRemote)state.upstreamFetchedAt=this.journal.fetched(shared,remoteVersion,[state.upstreamRemote]);
    state.recovery=this.journal.recoveries(shared,recoveries);
    if(access.writerConfirmed?.()===false){
      state.writable=false;
      state.writerUnconfirmed=true;
    }else if(access.ai)state.ai={agent:access.ai.agent,model:access.ai.model};
    const context:GitContext={...runner,state,operationId,path:location.path,gitDir:location.gitDir,commonDir:location.commonDir,
      restricted,resolutionPath:pause&&state.progress?.owned?this.journal.resolutionScope(pause.id):undefined,
      checkRewrite:base=>checkRewrite(context,this.journal.knownTips(shared),base),
      recovery:()=>this.journal.protect(context)};
    return {context,pause,remoteVersion};
  }

  private async guard(access:GitAccess,c:GitContext,q:GitCommand){
    if(q.action==='compare'||q.action==='resolve'&&!q.side)return;
    if(!c.state.writable)fail(c.state.reason||'This Git version is read-only.');
    if(q.action==='push'&&!gitSupports(c.state.gitVersion,'push'))fail('Push requires Git 2.31.0 or later to pin the remote endpoint.');
    if(resume.has(q.action)){
      if(!c.state.progress?.owned)fail('Continue the existing operation in its original workspace or local Git client.');
    }else if(c.state.progress&&q.action!=='fetch')fail('Finish the current Git operation first.');
    if(exclusive.has(q.action)&&await access.busy())fail('A task is using this worktree. Wait for it to finish and preview again.');
  }

  private async preview(access:GitAccess,c:GitContext,q:GitCommand):Promise<GitPreview>{
    await this.guard(access,c,q);
    const only=(...fields:string[])=>{
      if(Object.keys(q).some(key=>key!=='action'&&!fields.includes(key)))fail('Unexpected Git parameters.',400);
    };
    switch(q.action){
      case 'fetch':
        only('remote');
        if(q.remote!==undefined&&!c.state.remotes.includes(q.remote))fail('Remote changed.');
        return {title:'Fetch',detail:q.remote??c.state.remotes.join(', ')};
      case 'generate':
        only('model');
        if(!access.ai||q.model&&access.ai.model!==q.model)fail('Text generation is unavailable for the selected model.');
        return {title:access.ai.agent,detail:access.ai.model,diff:await stagedPrompt(c)};
      case 'recover':case 'clearRecovery':{
        only(...(q.action==='recover'?['ref','name']:['ref']));
        const point=await recoveryPlan(c,q);
        return {title:q.name||point.action,detail:point.head};
      }
      default:{
        const plan=await (changes.has(q.action)?previewChanges(c,q):previewBranches(c,q));
        if(q.action==='amend'||q.action==='rebase'){
          const target=q.action==='rebase'?c.state.refs.find(ref=>ref.ref===q.ref)?.oid:undefined;
          const retained=await retainedRefs(c,target);
          if(retained.length)plan.detail=[plan.detail,'Retain old history · '+retained.join(', ')].filter(Boolean).join(' · ');
        }
        return plan;
      }
    }
  }

  private sign(access:GitAccess,c:GitContext,q:GitCommand,preview:GitPreview){
    return createHmac('sha256',this.secret).update(JSON.stringify([access.owner,access.workspaceId,c.state.identity,c.state.version,sorted(q),preview])).digest('hex');
  }

  private async execute(c:GitContext,q:GitCommand,location:Location,config:string):Promise<GitResult>{
    const shared=sharedKey(location);
    switch(q.action){
      case 'fetch':{
        const result=await this.projects.fetchGitLocked(c.path,q.remote);
        for(const remote of result.remotes){
          this.journal.recordFetch(shared,config,remote.name,false);
          if(remote.status!=='updated')continue;
          try{
            const proof=await publishedTips(c,remote.name);
            this.journal.remember(shared,proof.tips);
            this.journal.recordFetch(shared,config,remote.name,true,proof.defaultBranch);
          }catch{
            remote.status='failed';
            remote.error='已更新本地引用，但无法核对远端分支或标签。请在本机检查后重新获取。';
          }
        }
        return {...result,status:result.remotes.some(r=>r.status!=='updated')?'partial':'success'};
      }
      case 'recover':case 'clearRecovery':{
        const point=await recoveryPlan(c,q);
        if(q.action==='recover')await c.git(['branch','--no-track','--',q.name!,point.head]);
        else await this.journal.clear(c,point);
        return {status:'success'};
      }
      case 'compare':case 'generate':return fail('This operation has no write step.',400);
      default:return changes.has(q.action)?executeChanges(c,q):executeBranches(c,q);
    }
  }

  private async afterWrite(access:GitAccess,location:Location,c:GitContext,q:GitCommand,previous:Pause|undefined,result:GitResult,plan:GitPreview){
    const shared=sharedKey(location);
    const resuming=c.state.progress?.owned&&previous;
    const pause:Pause=resuming||{id:c.operationId,kind:result.progress??q.action,owner:access.owner,marker:'',target:result.progressTarget};
    const {state,marker}=await readState(location,pause);
    if(q.action==='fetch'||q.action==='push'){
      this.journal.remember(shared,remoteTips(state));
      if(q.action==='push'&&result.status!=='unknown'&&result.head)this.journal.remember(shared,[result.head]);
    }
    if(q.action!=='fetch'){
      if(state.progress&&marker&&(result.status==='paused'||c.state.progress?.owned)){
        const affected=new Set(plan.files);
        const staged=state.files.filter(file=>file.index.trim()&&file.index!=='?'&&affected.has(file.path));
        const scope=resuming&&q.action==='resolve'?undefined:[...state.conflicts,...staged.map(file=>file.path)];
        this.journal.checkpoint(location.identity,{...pause,marker,kind:state.progress.squash?'squash':state.progress.kind},scope);
        if(result.status==='success'&&q.action!=='resolve')result.status='paused';
      }else if(!state.progress){
        if(resuming)this.journal.completePause(resuming.id,state,q.action==='abort');
        this.journal.checkpoint(location.identity);
        if(result.status==='paused')result.status='unknown';
      }
    }
    this.journal.finish(c.operationId,result.status??'success',state,result);
    if(q.action==='amend'||q.action==='rebase'||resume.has(q.action))await this.journal.trim(c,shared);
    return state;
  }

  async request(access:GitAccess,body:unknown):Promise<unknown>{
    const r=validate(access,body),{workspaceId,repository}=r;
    await access.authorize();
    const location=await this.projects.gitLocation(workspaceId,repository);
    if(!location.isRepository)fail('Select a Git repository.');
    if(r.mode==='state')return (await this.inspect(access,location)).context.state;
    if(location.identity!==r.identity)fail('Repository changed. Refresh and preview again.');
    const id=r.operationId!,q=r.command!;
    const digest=r.mode==='execute'?sha256(JSON.stringify([workspaceId,repository,r.version,sorted(q),r.token])):undefined;
    if(r.mode==='result'||r.mode==='execute'){
      const existing=this.journal.lookup(id,access.owner,location.identity,digest);
      if(existing){
        if(!this.active.has(id)&&['queued','running'].includes(existing.status!))existing.status='unknown';
        return existing;
      }
      if(r.mode==='result')fail('Git operation not found.',404);
    }
    if(r.mode==='preview'){
      const {context:c}=await this.inspect(access,location);
      if(c.state.version!==r.version)fail('Repository changed. Refresh and preview again.');
      const plan=await this.preview(access,c,q);
      const {fingerprint:_,...visible}=plan;
      return {...visible,token:this.sign(access,c,q,plan)};
    }
    const release=access.admitted?undefined:this.maintenance?.admit({source:'git',operationId:id,kind:'writing',label:q.action});
    const shared=sharedKey(location);
    let started=false,attempted=false,finished=false;
    try{
      this.journal.start(id,access.owner,location.identity,shared,digest!,q.action,r.version!);
      started=true;
      this.active.add(id);
      const perform=async()=>{
        await access.authorize();
        const current=await this.projects.gitLocation(workspaceId,repository);
        if(current.identity!==location.identity)fail('Repository changed. Refresh and preview again.');
        const {context:c,pause,remoteVersion}=await this.inspect(access,current,id);
        if(c.state.version!==r.version)fail('Repository changed. Refresh and preview again.');
        const plan=await this.preview(access,c,q);
        if(r.token!==this.sign(access,c,q,plan))fail('Preview changed. Review the operation again.');
        await access.authorize();
        await this.guard(access,c,q);
        // Authority checks and remote previews can take time. Re-resolve the directory before
        // invoking Git, and recheck disk bytes for paths that the command may read or replace.
        const confirmed=await this.projects.gitLocation(workspaceId,repository);
        if(confirmed.identity!==location.identity)fail('Repository changed. Refresh and preview again.');
        if(exclusive.has(q.action)||q.action==='stage'||q.action==='unstage'||q.action==='stageHunk'||q.action==='unstageHunk'){
          if((await readState(confirmed,pause)).state.version!==r.version)fail('Repository changed. Refresh and preview again.');
        }
        this.journal.running(id,c.state.head);
        if(q.action==='generate'){
          const message=await access.ai!.generate(plan.diff!);
          await access.authorize();
          const latest=await this.projects.gitLocation(workspaceId,repository);
          if(latest.identity!==location.identity)fail('Repository changed. Refresh and preview again.');
          const {state}=await readState(latest);
          if(state.version!==r.version)fail('Staged changes are out of date. Generate a new suggestion.');
          if(!message.trim()||message.length>12000)fail('No usable commit message was generated.');
          this.journal.finish(id,'success',state);
          finished=true;
          return {id,status:'success',message};
        }
        this.journal.remember(shared,remoteTips(c.state));
        attempted=true;
        let result:GitResult;
        try{
          result=await this.execute(c,q,current,remoteVersion);
        }catch(error:any){
          const verified=await readState(current,pause).catch(()=>undefined);
          if(verified&&verified.state.version===c.state.version&&error.statusCode===409&&q.action!=='push'){
            this.journal.finish(id,'failed',verified.state);
            finished=true;
          }
          throw error;
        }
        const state=await this.afterWrite(access,current,c,q,pause,result,plan);
        finished=true;
        this.notify?.(workspaceId,repository,state.version);
        return {...result,id,head:result.head??state.head};
      };
      return await (q.action==='generate'?perform():this.projects.withGitWrite(workspaceId,location,perform));
    }catch(error){
      if(started&&!finished){
        this.journal.finish(id,attempted?'unknown':'failed');
        if(attempted)this.notify?.(workspaceId,repository,'unknown');
      }
      throw error;
    }finally{
      if(started)this.active.delete(id);
      release?.();
    }
  }
}
