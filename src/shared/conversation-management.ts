export type ManagementField='favorite'|'hidden'|'archived';
export type ManagementCommand={clientRequestId:string;expectedVersion:number;field:ManagementField;value:boolean};
export type ManagementFlags=Record<ManagementField,boolean>;
export type ManagementState=ManagementFlags&{version:number;pending?:Pick<ManagementCommand,'clientRequestId'|'field'|'value'>};
