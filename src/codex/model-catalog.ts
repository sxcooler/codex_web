export type ModelList={data:any[];nextCursor:null};
export type ModelCatalog=ModelList&{
 instance:string;
 revision:number;
 source:{executable:string;version:string|null;readAt:number|null;remote:'unknown'};
 stale?:boolean;
 error?:{code:string;failedAt:number};
 deferred?:boolean;
};
