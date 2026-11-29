import type {TurnSettings} from './TurnOptions.tsx';

const key='codex-web:turn-settings:v2';
const localMode=(mode:unknown):mode is string=>mode==='ask'||mode==='auto-review'||mode==='full-access';

export function loadLocalTaskPermission():Pick<TurnSettings,'permissionMode'> {
  try {
    const mode=JSON.parse(localStorage.getItem(key)??'null')?.permissionMode;
    return localMode(mode)?{permissionMode:mode}:{};
  }catch{return {};}
}

export function rememberTaskPermission(permissionMode?:string):void {
  const next=JSON.stringify(localMode(permissionMode)?{permissionMode}:{});
  try{if(localStorage.getItem(key)!==next)localStorage.setItem(key,next);}catch{}
}

export function followsLastTask(settings:TurnSettings):boolean {
  // An explicit choice to inherit is stored as an own property with value undefined.
  return !Object.hasOwn(settings,'model')&&!Object.hasOwn(settings,'effort');
}
