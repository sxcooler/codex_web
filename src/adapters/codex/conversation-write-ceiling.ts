import {isAbsolute} from 'node:path';
import type {FixedConversationWriteCeiling} from '../../shared/conversation-write-ceiling.ts';
import {harnessReadOnlyPolicy,type PermissionPolicy} from './permissions.ts';

const allows=(options:unknown,value:string)=>options==null||Array.isArray(options)&&options.includes(value);

export function fixedConversationPolicy(cwd:string,ceiling:FixedConversationWriteCeiling,config:any,requirements:any,platform?:string):PermissionPolicy|undefined{
  const windows=platform==='windows'||platform==null&&process.platform==='win32';
  if(!isAbsolute(cwd)||requirements!==null&&(typeof requirements!=='object'||Array.isArray(requirements))||
    !allows(requirements?.allowedApprovalsReviewers,'user')||windows&&config.windows?.sandbox==='disabled')return undefined;
  if(ceiling==='read-only'){
    if(!allows(requirements?.allowedSandboxModes,'read-only')||!allows(requirements?.allowedApprovalPolicies,'never'))return undefined;
    return harnessReadOnlyPolicy(config,requirements,platform);
  }
  if(ceiling!=='workspace'||!allows(requirements?.allowedSandboxModes,'workspace-write')||!allows(requirements?.allowedApprovalPolicies,'never')
    ||requirements?.allowedPermissionProfiles||requirements?.defaultPermissions)return undefined;
  return {approvalPolicy:'never',approvalsReviewer:'user',sandbox:{
    type:'workspaceWrite',writableRoots:[cwd],networkAccess:false,excludeTmpdirEnvVar:true,excludeSlashTmp:true,
  }};
}

export function writeCeilingDenial(method:string){
  if(method==='item/permissions/requestApproval')return {permissions:{},scope:'turn'};
  if(method==='item/commandExecution/requestApproval'||method==='item/fileChange/requestApproval')return {decision:'decline'};
  return undefined;
}
