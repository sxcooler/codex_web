import {isAbsolute,relative,sep} from 'node:path';
import {pathKey} from '../projects.ts';

function contains(parent:string,child:string){
  const path=relative(pathKey(parent),pathKey(child));
  return !isAbsolute(path)&&path!=='..'&&!path.startsWith('..'+sep);
}

export function worktreesOverlap(left:string,right:string){
  return contains(left,right)||contains(right,left);
}
