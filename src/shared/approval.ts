import { isAbsolute, relative, resolve, sep } from 'node:path';

export function harnessDenial(method:string,params:Record<string,unknown>,cwd:string) {
  if (method==='item/permissions/requestApproval') return {permissions:{},scope:'turn'};
  if (method==='item/commandExecution/requestApproval') return {decision:'decline'};
  if (method==='mcpServer/elicitation/request' && params.mode==='url') return {action:'decline',content:null,_meta:null};
  if (method==='item/fileChange/requestApproval') {
    if (typeof params.grantRoot!=='string' || !isAbsolute(params.grantRoot)) return {decision:'decline'};
    const path=relative(resolve(cwd),resolve(params.grantRoot));
    if (isAbsolute(path) || path==='..' || path.startsWith('..'+sep)) return {decision:'decline'};
  }
  return undefined;
}
