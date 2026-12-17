export type MaintenanceActivity={
  source:string;provider?:string;operationId:string;turnId?:string;nativeSessionId?:string;nativeTurnId?:string;
  kind:'running'|'approval'|'input'|'writing'|'ending'|'unknown'|'queued';ownership?:'web'|'external';label?:string;
};
export interface MaintenanceAdmission {
  readonly accepting:boolean;
  assertAdmission():void;
  tryAdmit(activity:MaintenanceActivity):(()=>void)|undefined;
  admit(activity:MaintenanceActivity):()=>void;
  register(inspect:()=>readonly MaintenanceActivity[]):()=>void;
}
