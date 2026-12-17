export const gitActions = ['stage','unstage','restore','stageHunk','unstageHunk','commit','amend','push','upstream',
  'switch','create','rename','delete','compare','merge','squashMerge','rebase','stash','apply','pop','dropStash',
  'resolve','continue','abort','skip','fetch','recover','clearRecovery','generate'] as const;
export type GitAction = typeof gitActions[number];
export type GitCommand = {
  action:GitAction; paths?:string[]; message?:string; ref?:string; name?:string; remote?:string;
  ffOnly?:boolean; hunk?:number; includeUntracked?:boolean; track?:boolean; content?:string;
  side?:'ours'|'theirs'|'manual'|'delete'; model?:string; sourceVersion?:string;
};
export type GitFileState = {path:string; index:string; worktree:string; originalPath?:string};
export type GitRef = {name:string; ref:string; oid:string; occupied?:boolean; protected?:boolean; upstream?:string};
export type GitProgress = {kind:'merge'|'rebase'|'stash'|'conflict'; step?:number; total?:number; subject?:string; current?:string; target?:string; owned:boolean; squash?:boolean; message?:string; empty?:boolean};
export type GitState = {
  identity:string; version:string; gitVersion:string; writable:boolean; reason?:string; head:string; branch:string;
  writerUnconfirmed?:true;
  upstream?:string; upstreamRef?:string; upstreamRemote?:string; upstreamRemoteRef?:string; upstreamFetchedAt?:number; ahead?:number; behind?:number; fetchedAt?:number;
  files:GitFileState[]; restricted:number; restrictedStaged:number; restrictedConflicts:number;
  conflicts:string[]; progress?:GitProgress; refs:GitRef[]; remotes:string[];
  stashes:{oid:string;subject:string}[]; subject:string; message:string; protected:boolean;
  recovery:{id:string;head:string;created:number;action:string}[]; ai?:{agent:string;model?:string};
};
export type GitPreview = {
  token?:string; fingerprint?:string; sourceVersion?:string; title?:string; detail?:string; files?:string[]; diff?:string;
  incoming?:{id:string;subject:string}[]; outgoing?:{id:string;subject:string}[];
  ours?:string; theirs?:string; oursExists?:boolean; theirsExists?:boolean; base?:string; result?:string; binary?:boolean; originalDiff?:string; combinedDiff?:string;
};
export type GitResult = {progressTarget?:string;progress?:'squash'|'stash';id?:string;status?:string;message?:string;head?:string;remotes?:{name:string;status:string;error?:string}[]};
