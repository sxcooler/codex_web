// Web policy for one prompt. Full access never becomes a process-wide CLI flag.
export const agyPermissionModes=['ask','accept-edits','auto','full-access'] as const;
export type AgyPermissionMode=typeof agyPermissionModes[number];
export const isAgyPermissionMode=(value:unknown):value is AgyPermissionMode=>
  agyPermissionModes.some(mode=>mode===value);

export function agyPolicy(id:AgyPermissionMode){
  const approval=id==='auto'?'auto-review' as const:id==='full-access'?'none' as const:'per-item' as const;
  return {id,available:true,writeScope:'unknown' as const,approval};
}
