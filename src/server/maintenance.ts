import { createHash,randomUUID } from 'node:crypto';
import type { RestartInspection,RestartScope,RestartSelection,RestartSession,Runtime } from '../codex/runtime.ts';

declare module 'fastify' {
  interface FastifyInstance { maintenance:Maintenance }
}

import type {MaintenanceActivity,MaintenanceAdmission} from '../shared/maintenance.ts';
export type {MaintenanceActivity} from '../shared/maintenance.ts';
type Snapshot=RestartInspection&{instance:string;activities:MaintenanceActivity[]};
type NativeMaintenance=Pick<Runtime,'inspectRestart'|'authorizeRestart'|'prepareRestart'>&
  Partial<Pick<Runtime,'setMaintenanceFence'|'cancelMaintenance'|'hasMaintenanceWrites'|'prepareMaintenanceAfterNativeExit'>>;
const empty:RestartInspection={checkedAt:'',complete:true,sessions:[],blockers:[],issues:[],canRestart:true,canForce:false,version:''};
const updating=()=>Object.assign(Error('服务正在维护，请稍后重试。'),{statusCode:503,code:'RUNTIME_UPDATING'});
const changed=(inspection:Snapshot)=>Object.assign(Error('活动任务或服务实例已变化，请重新检查并确认。'),{statusCode:409,code:'RUNTIME_RESTART_CHANGED',inspection});
const invalid=()=>Object.assign(Error('A checked restart version is required for force restart'),{statusCode:400,code:'RUNTIME_INVALID_INPUT'});

export class Maintenance implements MaintenanceAdmission {
  private readonly instance=randomUUID();
  private readonly readers=new Set<()=>readonly MaintenanceActivity[]>();
  private readonly writes=new Set<MaintenanceActivity>();
  private revision=0;
  private gate?:'checking'|'update'|'stop';
  private readonly native?:NativeMaintenance;

  constructor(native?:NativeMaintenance){
    this.native=native;
    native?.setMaintenanceFence?.(()=>this.assertAdmission());
  }

  register(inspect:()=>readonly MaintenanceActivity[]){
    this.readers.add(inspect);
    return ()=>{this.readers.delete(inspect);};
  }

  assertAdmission(){
    if(this.gate)throw updating();
  }

  get accepting(){return this.gate===undefined;}

  tryAdmit(activity:MaintenanceActivity){
    if(this.gate)return;
    this.revision++;
    this.writes.add(activity);
    return ()=>{if(this.writes.delete(activity))this.revision++;};
  }

  admit(activity:MaintenanceActivity){
    const release=this.tryAdmit(activity);
    if(!release)throw updating();
    return release;
  }

  private async inspect(){
    const native=await this.native?.inspectRestart()??empty;
    return {nativeVersion:native.version,snapshot:this.snapshot(native)};
  }

  private readActivities(){return [...this.readers].flatMap(read=>read());}

  private snapshot(native:RestartInspection,local=this.readActivities()):Snapshot{
    const activities=new Map<string,MaintenanceActivity>();
    const pendingWrites=[...this.writes];
    const nativeByKey=new Map(native.sessions.map(session=>[JSON.stringify([session.threadId,session.turnId]),session]));
    const blockers=[...native.blockers];
    const extraSessions:MaintenanceActivity[]=[];
    let webBlocked=false,unconfirmed=false;
    const put=(key:string,activity:MaintenanceActivity)=>activities.set(key,{...activity,ownership:activity.ownership??'web'});
    for(const session of native.sessions)put(JSON.stringify(['codex',session.threadId,session.turnId]),{
      source:'codex',operationId:session.threadId,turnId:session.turnId,kind:session.kind,ownership:session.ownership,
      nativeSessionId:session.threadId,nativeTurnId:session.turnId,label:session.name,
    });
    for(const activity of local){
      const {source,provider=source,nativeSessionId,nativeTurnId,operationId,turnId,kind,ownership}=activity;
      const key=JSON.stringify([provider,nativeSessionId,nativeTurnId]);
      const matchesNative=provider==='codex'&&nativeSessionId&&nativeTurnId&&nativeByKey.has(JSON.stringify([nativeSessionId,nativeTurnId]));
      const forceable=source==='codex'&&matchesNative&&['running','input','approval'].includes(kind);
      if(matchesNative){
        const original=activities.get(key)!;
        put(key,{...original,...activity,ownership:original.ownership,operationId,turnId,label:activity.label??original.label});
      }else{
        put(JSON.stringify([source,operationId,turnId]),activity);
        if(ownership!=='external')extraSessions.push(activity);
      }
      if(!forceable&&ownership!=='external')webBlocked=true;
      if(kind==='unknown'&&ownership!=='external')unconfirmed=true;
    }
    for(const activity of pendingWrites)put(JSON.stringify([activity.source,activity.operationId,activity.turnId]),activity);
    const values=[...activities].sort(([a],[b])=>a.localeCompare(b)).map(([,value])=>value);
    const sessions:RestartSession[]=[...native.sessions,...extraSessions.map(activity=>({
      threadId:activity.operationId,turnId:activity.turnId,name:activity.label??activity.source,
      kind:activity.kind==='queued'?'writing':activity.kind,category:'session' as const,
    }))];
    if(webBlocked||pendingWrites.length)blockers.push('web-work');
    const complete=native.complete&&!unconfirmed;
    const evidence=values.map(({source,provider,operationId,turnId,nativeSessionId,nativeTurnId,kind,ownership})=>
      [source,provider,operationId,turnId,nativeSessionId,nativeTurnId,kind,ownership]);
    const version=createHash('sha256').update(JSON.stringify([this.instance,this.revision,native.version,evidence,blockers])).digest('hex');
    return {instance:this.instance,checkedAt:native.checkedAt||new Date().toISOString(),
      activities:values,sessions,blockers,issues:native.issues,complete,version,
      canRestart:native.canRestart&&!blockers.length,canForce:native.canForce&&!blockers.length};
  }

  async inspectMaintenance():Promise<Snapshot>{
    const {snapshot}=await this.inspect();
    if(this.gate)return {...snapshot,canRestart:false,canForce:false,blockers:[...new Set([...snapshot.blockers,'maintenance'])]};
    return snapshot;
  }

  private requireReady(inspection:Snapshot,force=false){
    if(inspection.canRestart||force&&inspection.canForce)return;
    const active=inspection.activities.some(entry=>entry.ownership!=='external'&&entry.kind!=='unknown')||inspection.blockers.length;
    throw Object.assign(Error(active?'仍有活动任务、排队操作或待处理请求。请等待任务结束后再试。':'无法可靠核实活动任务的状态，请稍后重试。'),
      {statusCode:active?409:503,code:active?'RUNTIME_THREAD_BUSY':'RUNTIME_UNAVAILABLE',inspection});
  }

  async authorizeRestart(selection:RestartSelection={}):Promise<RestartScope|undefined>{
    if(!selection||typeof selection!=='object'||Array.isArray(selection)||Object.keys(selection).some(key=>!['mode','version'].includes(key))||
      selection.mode!==undefined&&!['normal','force'].includes(selection.mode)||
      selection.version!==undefined&&!/^[a-f0-9]{64}$/.test(selection.version)||selection.mode==='force'&&!selection.version)throw invalid();
    this.assertAdmission();
    const {snapshot,nativeVersion}=await this.inspect();
    if(selection.version&&selection.version!==snapshot.version)throw changed(snapshot);
    this.requireReady(snapshot,selection.mode==='force');
    if(selection.mode!=='force')return;
    const nativeScope=await this.native?.authorizeRestart({mode:'force',version:nativeVersion});
    if(!nativeScope)throw changed(snapshot);
    return {...nativeScope,instance:this.instance,version:snapshot.version};
  }

  async beginMaintenance(scope?:RestartScope,mode:'stop'|'update'='stop',verifyNativeExit?:()=>Promise<boolean>){
    if(this.gate==='update'&&!scope){this.gate=mode;return;}
    this.assertAdmission();
    this.gate='checking';
    try{
      // Already-admitted Web writes finish without waiting for native inspection.
      const local=this.readActivities();
      if(this.native?.hasMaintenanceWrites?.()){
        this.requireReady(this.snapshot({...empty,blockers:['write']},local));
      }
      if(this.writes.size||local.some(entry=>entry.ownership!=='external'&&(!scope||entry.source!=='codex'||!['running','input','approval'].includes(entry.kind)))){
        this.requireReady(this.snapshot(empty,local));
      }
      if(verifyNativeExit){
        if(!this.native?.prepareMaintenanceAfterNativeExit||!await verifyNativeExit()){
          throw Object.assign(Error('Native exit evidence changed; no process was stopped.'),{statusCode:409,code:'RUNTIME_UNAVAILABLE'});
        }
        const report=this.snapshot(empty);
        this.requireReady(report);
        this.native.prepareMaintenanceAfterNativeExit();
      }else if(scope){
        const {snapshot:report,nativeVersion}=await this.inspect();
        if(scope.instance!==this.instance||scope.version!==report.version)throw changed(report);
        this.requireReady(report,true);
        await this.native?.prepareRestart({epoch:scope.epoch,sessions:scope.sessions},false,nativeVersion);
      }else{
        // Native preparation repeats inspection while holding both Web and native write admission.
        const {snapshot:report}=await this.inspect();
        this.requireReady(report);
        await this.native?.prepareRestart();
      }
      this.gate=mode;
    }catch(error){
      this.native?.cancelMaintenance?.();
      this.gate=undefined;
      throw error;
    }
  }

  cancelUpdate(){
    if(this.gate!=='update')return;
    this.native?.cancelMaintenance?.();
    this.gate=undefined;
  }
}
