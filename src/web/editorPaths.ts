import type {PanelState} from './panelState.ts';

export function afterFileMutation(files:PanelState['files'],from:string,to?:string):PanelState['files']{
  const remap=(path:string)=>path===from||path.startsWith(from+'/')?to===undefined?'':to+path.slice(from.length):path;
  const visits=(items:typeof files.back)=>items.map(item=>({...item,path:remap(item.path)})).filter(item=>item.path);
  const path=remap(files.path);
  const directory=files.directory&&(remap(files.directory)||from.split('/').slice(0,-1).join('/'));
  return {...files,path,directory,back:visits(files.back),forward:visits(files.forward),recent:[...new Set(files.recent.map(remap).filter(Boolean))],
    ...(!path&&files.path?{fragment:'',contentScroll:0,mode:'preview' as const}:{})};
}
