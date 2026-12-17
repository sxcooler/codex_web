import {useLayoutEffect,useState,type CSSProperties,type Dispatch,type ReactNode,type SetStateAction} from 'react';
import {moveFileTreeFocus} from './fileTreeNavigation.ts';
import {useLocale} from './i18n/LocaleProvider.tsx';

type TreeEntry<File>={name:string;path:string;children:TreeEntry<File>[];file?:File};
type TreeBranch<File>={name:string;path:string;children:Map<string,TreeBranch<File>>;file?:File};
type ChangeTree<File>={group:string;entries:TreeEntry<File>[];directories:string[]};
type TreeExpansion={collapsed:ReadonlySet<string>;setCollapsed:Dispatch<SetStateAction<ReadonlySet<string>>>};
const directoryKey=(group:string,path:string)=>`${group}:${path}`;

export function buildGitChangeTree<File extends {path:string}>(files:readonly File[],group:string):ChangeTree<File>{
  const root=new Map<string,TreeBranch<File>>();
  for(const file of files){
    const parts=file.path.split('/');
    let children=root,path='';
    for(const [index,name] of parts.entries()){
      path=path?path+'/'+name:name;
      const isFile=index===parts.length-1,key=isFile?name:name+'/';
      let entry=children.get(key);
      if(!entry){entry={name,path,children:new Map(),file:isFile?file:undefined};children.set(key,entry);}
      children=entry.children;
    }
  }
  const directories:string[]=[];
  const compact=(children:Map<string,TreeBranch<File>>):TreeEntry<File>[]=>Array.from(children.values(),entry=>{
    let name=entry.name;
    while(!entry.file&&entry.children.size===1){
      const child=entry.children.values().next().value!;
      if(child.file)break;
      entry=child;
      name+='/'+entry.name;
    }
    if(!entry.file)directories.push(directoryKey(group,entry.path));
    return {...entry,name,children:compact(entry.children)};
  });
  return {group,entries:compact(root),directories};
}

export function GitChangeList({directories,heading,listId,sectionCollapsed,children}:{
  directories:readonly string[];
  heading:ReactNode;
  listId:string;
  sectionCollapsed:boolean;
  children:(expansion:TreeExpansion)=>ReactNode;
}){
  const {t}=useLocale();
  const [collapsed,setCollapsed]=useState<ReadonlySet<string>>(()=>new Set());
  const canExpand=directories.some(path=>collapsed.has(path));
  return <>
    <div className="git-change-list-heading">
      {heading}
      {!sectionCollapsed&&directories.length>0?<button type="button" className="git-change-tree-toggle" aria-controls={listId}
        onClick={()=>setCollapsed(new Set(canExpand?[]:directories))}>
        {t(canExpand?'panels.history.expandAll':'panels.history.collapseAll')}
      </button>:null}
    </div>
    {children({collapsed,setCollapsed})}
  </>;
}

export function GitChangeTree<File extends {path:string}>({tree,collapsed,setCollapsed,label,selectedPath,errorPath,renderDirectoryAction,renderFile}:TreeExpansion&{
  tree:ChangeTree<File>;
  label:string;
  selectedPath?:string;
  errorPath?:string;
  renderDirectoryAction?:(directory:string)=>ReactNode;
  renderFile:(file:File,name:string,level:number,tabIndex:number)=>ReactNode;
}){
  const [focusedPath,setFocusedPath]=useState<string>();
  const {group,entries}=tree;
  useLayoutEffect(()=>{
    if(!selectedPath&&!errorPath)return;
    setCollapsed(previous=>{
      if(!previous.size)return previous;
      const next=new Set(previous);
      for(const path of [selectedPath,errorPath]){
        if(!path)continue;
        for(let slash=path.indexOf('/');slash!==-1;slash=path.indexOf('/',slash+1))next.delete(directoryKey(group,path.slice(0,slash)));
      }
      return next.size===previous.size?previous:next;
    });
  },[selectedPath,errorPath,group,setCollapsed]);

  const visible:{entry:TreeEntry<File>;level:number;open:boolean}[]=[];
  const addVisible=(children:TreeEntry<File>[],level:number)=>{
    for(const entry of children){
      const open=!collapsed.has(directoryKey(group,entry.path));
      visible.push({entry,level,open});
      if(open&&!entry.file)addVisible(entry.children,level+1);
    }
  };
  addVisible(entries,1);
  const itemPath=(entry:TreeEntry<File>)=>entry.file?entry.path:entry.path+'/';
  const first=visible[0]?.entry;
  const tabPath=visible.some(({entry})=>itemPath(entry)===focusedPath)?focusedPath:
    visible.some(({entry})=>entry.file&&entry.path===selectedPath)?selectedPath:first&&itemPath(first);

  return <div role="tree" aria-label={label} className="git-change-tree" onKeyDown={moveFileTreeFocus} onFocus={event=>{
    const target=event.target as HTMLElement;
    if(target.matches('[role="treeitem"]'))setFocusedPath(target.dataset.path);
  }}>
    {visible.map(({entry,level,open})=>{
      const path=itemPath(entry),tabIndex=path===tabPath?0:-1;
      return <div key={path} role="presentation" className="git-change-tree-row" style={{'--git-tree-indent':`${Math.min(level-1,5)*12}px`} as CSSProperties}>
        {entry.file?renderFile(entry.file,entry.name,level,tabIndex):<button type="button" role="treeitem" data-path={path} aria-level={level} aria-expanded={open} tabIndex={tabIndex}
          className="git-change-directory" title={entry.path} onClick={()=>setCollapsed(previous=>{
            const key=directoryKey(group,entry.path),next=new Set(previous);
            if(next.has(key))next.delete(key);else next.add(key);
            return next;
          })}>
          <span aria-hidden="true">{open?'▾':'▸'}</span><span>{entry.name}</span>
        </button>}
        {!entry.file&&renderDirectoryAction?.(entry.path)}
      </div>;
    })}
  </div>;
}
