import {useState,useSyncExternalStore,type ComponentPropsWithRef} from 'react';

const draftKind=(text:string):'empty'|'ready'|'blank'=>text===''?'empty':text.trim()?'ready':'blank';

// Each mounted conversation owns its live editor. Only the textarea subscribes to every edit.
function createDraftText(initial:string){
  let value=initial,kind=draftKind(initial);
  const listeners=new Set<()=>void>();
  return {
    getText:()=>value,
    getKind:()=>kind,
    setText(next:string){
      if(next===value)return;
      value=next;kind=draftKind(next);
      for(const notify of listeners)notify();
    },
    subscribe(notify:()=>void){
      listeners.add(notify);
      return ()=>{listeners.delete(notify);};
    },
  };
}

export function useComposerDraft(initial:string){
  const [text]=useState(()=>createDraftText(initial));
  const kind=useSyncExternalStore(text.subscribe,text.getKind);
  return {text,kind};
}

export function ComposerTextarea({draft,...props}:Omit<ComponentPropsWithRef<'textarea'>,'value'|'defaultValue'>&{draft:ReturnType<typeof createDraftText>}){
  const value=useSyncExternalStore(draft.subscribe,draft.getText);
  return <textarea {...props} value={value}/>;
}
