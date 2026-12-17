import {useEffect,useId,useLayoutEffect,useRef,useState} from 'react';
import type {ManagementCommand,ManagementField,ManagementState} from '../harness.ts';
import {api,authenticationVersion,type Json} from './api.ts';
import {useLocale} from './i18n/LocaleProvider.tsx';
import {msg,type UiText} from './i18n/text.ts';
import {submissionUnknown} from './submission.ts';

type MenuUpdate={
  management?:ManagementState;
  field?:ManagementField;
  value?:boolean;
  focused?:boolean;
  error?:UiText;
  recovered?:boolean;
};

function positionMenu(box:HTMLDivElement,button:HTMLButtonElement){
  const rect=button.getBoundingClientRect(),height=box.offsetHeight,width=box.offsetWidth;
  box.style.left=`${Math.max(8,Math.min(rect.right-width,innerWidth-width-8))}px`;
  box.style.top=`${Math.max(8,Math.min(rect.bottom+4+height<=innerHeight-8?rect.bottom+4:rect.top-height-4,innerHeight-height-8))}px`;
  box.style.visibility='visible';
}
const focusFirst=(box:HTMLDivElement)=>box.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus({preventScroll:true});
const fields=['favorite','hidden','archived'] as const;
const validManagement=(value:any):value is ManagementState=>!!value&&Number.isSafeInteger(value.version)&&value.version>=0
  &&fields.every(field=>typeof value[field]==='boolean')
  &&(value.pending===undefined||!!value.pending&&fields.includes(value.pending.field)&&typeof value.pending.value==='boolean'
    &&typeof value.pending.clientRequestId==='string');

export function ConversationMenu({id,title,native,webName,conversationId,management,archived,favorite,hidden,legacyPreferenceRecovery,attempts,onChanged}:{
  id:string;title:string;native:boolean;webName?:boolean;conversationId?:string;management?:ManagementState;
  archived:boolean;favorite:boolean;hidden:boolean;legacyPreferenceRecovery?:string;attempts:Map<string,ManagementCommand>;
  onChanged:(update:MenuUpdate)=>void;
}){
  const {t,text}=useLocale();
  const [error,setError]=useState<UiText>(''),[busy,setBusy]=useState(false),[open,setOpen]=useState(false);
  const menuId=useId(),menu=useRef<HTMLDivElement>(null),trigger=useRef<HTMLButtonElement>(null),running=useRef(false);
  const path=conversationId&&management?'/conversations/'+encodeURIComponent(conversationId)+'/management':undefined;
  const pending=management?.pending,attempt=conversationId?attempts.get(conversationId):undefined;
  const ownsFocus=()=>document.activeElement===trigger.current||!!menu.current?.contains(document.activeElement);
  const close=()=>{
    const focused=ownsFocus();
    menu.current?.hidePopover();
    if(focused)trigger.current?.focus({preventScroll:true});
    return focused;
  };
  useEffect(()=>{
    if(!open)return;
    const dismiss=(event:Event)=>{
      if(event.target instanceof Node&&menu.current?.contains(event.target))return;
      menu.current?.hidePopover();
    };
    window.addEventListener('resize',dismiss);document.addEventListener('scroll',dismiss,true);
    return()=>{window.removeEventListener('resize',dismiss);document.removeEventListener('scroll',dismiss,true);};
  },[open]);
  useLayoutEffect(()=>{
    const box=menu.current,button=trigger.current;
    if(!open||!box?.matches(':popover-open')||!button)return;
    positionMenu(box,button);
    if(document.activeElement===box)focusFirst(box);
  },[open,busy,error,pending,attempt]);

  const run=async(action:()=>Promise<void>)=>{
    if(running.current)return;
    running.current=true;setBusy(true);setError('');
    if(menu.current?.matches(':popover-open'))menu.current.focus({preventScroll:true});
    try{await action();}
    catch(error){setError(error instanceof Error?error:String(error));}
    finally{running.current=false;setBusy(false);}
  };
  const legacy=(action:string,body:Json,field?:ManagementField,value?:boolean)=>run(async()=>{
    const login=authenticationVersion();
    await api('/sessions/'+encodeURIComponent(id)+action,body,undefined,undefined,conversationId);
    if(login===authenticationVersion())onChanged({field,value,focused:close()});
  });
  const rename=()=>run(async()=>{
    const name=window.prompt(t('app.menu.webNamePrompt'),title)?.trim();
    if(!name)return;
    const login=authenticationVersion();
    await api('/agent-conversations/'+encodeURIComponent(id)+'/name',{name},undefined,undefined,conversationId);
    if(login===authenticationVersion())onChanged({focused:close()});
  });
  const send=(command?:ManagementCommand)=>run(async()=>{
    if(!path||!conversationId)return;
    const login=authenticationVersion();
    const discard=()=>{if(attempts.get(conversationId)===command)attempts.delete(conversationId);};
    if(command)attempts.set(conversationId,command);
    let response;
    try{
      response=await api(path,command,AbortSignal.timeout(15_000),undefined,conversationId);
      if(!validManagement(response?.management)||command&&!(response.status==='applied'&&response.management[command.field]===command.value
        ||response.status==='pending'&&response.management.pending?.clientRequestId===command.clientRequestId)){
        throw Object.assign(new Error('Invalid conversation management receipt'),{i18n:msg('app.menu.invalidReceipt')});
      }
    }catch(error:any){
      if(login!==authenticationVersion())return;
      if(command&&(error.data?.managementRejected===true||!submissionUnknown(error)))discard();
      if(validManagement(error.data?.management))onChanged({management:error.data.management,focused:ownsFocus(),error});
      throw error;
    }
    if(login!==authenticationVersion())return;
    discard();
    const next=response.management;
    const confirmed=command??pending;
    const applied=confirmed&&response.status!=='pending'&&!next.pending&&next[confirmed.field]===confirmed.value;
    if(applied)onChanged({management:next,field:confirmed.field,value:confirmed.value,focused:close()});
    else onChanged({management:next,focused:ownsFocus()});
  });
  const change=(field:ManagementField,value:boolean)=>{
    if(!path||!management){
      void legacy(field==='archived'?(value?'/archive':'/unarchive'):'/metadata',field==='archived'?{}:{[field]:value},field,value);
      return;
    }
    if(pending||attempt||running.current)return;
    void send({field,value,clientRequestId:crypto.randomUUID(),expectedVersion:management.version});
  };
  const confirmArchive=()=>{
    if(window.confirm(t(archived?'app.menu.restoreConfirm':native?'app.menu.archiveConfirm':'app.menu.editorArchiveConfirm')))change('archived',!archived);
  };
  const recover=()=>{
    if(!conversationId||!legacyPreferenceRecovery||!window.confirm(t('app.menu.recoverLegacyConfirm')))return;
    void run(async()=>{
      const login=authenticationVersion();
      const result=await api('/conversations/'+encodeURIComponent(conversationId)+'/legacy-preferences',
        {confirmation:legacyPreferenceRecovery},AbortSignal.timeout(15_000),undefined,conversationId);
      if(!validManagement(result?.management))throw Object.assign(new Error('Invalid conversation management receipt'),{i18n:msg('app.menu.invalidReceipt')});
      if(login===authenticationVersion())onChanged({management:result.management,focused:close(),recovered:true});
    });
  };
  return <div className="session-menu" onKeyDown={event=>{
    if(event.key==='Escape'&&menu.current?.matches(':popover-open')){
      event.preventDefault();event.stopPropagation();close();
    }
  }}>
    <button type="button" ref={trigger} aria-label={t('app.menu.label',title)} aria-controls={menuId} aria-expanded={open} popoverTarget={menuId}>⋯</button>
    <div id={menuId} ref={menu} popover="auto" tabIndex={-1}
      onBeforeToggle={event=>{if(event.newState==='open'&&menu.current)menu.current.style.visibility='hidden';}}
      onToggle={event=>{
        const opened=event.newState==='open',box=menu.current,button=trigger.current;
        setOpen(opened);
        if(opened&&box&&button){positionMenu(box,button);focusFirst(box);}
      }}>
      {pending?<><div className="small muted" role="status">{t('app.menu.pending')}</div><button type="button" disabled={busy} onClick={()=>void send()}>{t('app.menu.checkStatus')}</button></>
        :attempt&&!busy?<button type="button" onClick={()=>void send(attempt)}>{t('app.menu.retryRequest')}</button>
        :<>
          {!archived?<>
            {native?<button type="button" disabled={busy} onClick={()=>{
              const name=window.prompt(t('app.menu.name'),title);
              if(name?.trim())void legacy('/name',{name:name.trim()});
            }}>{t('app.menu.rename')}</button>:null}
            {webName?<button type="button" disabled={busy} onClick={rename}>{t('app.menu.webName')}</button>:null}
            <button type="button" disabled={busy} onClick={()=>change('favorite',!favorite)}>{t(favorite?'app.menu.unfavorite':'app.menu.favorite')}</button>
            <button type="button" disabled={busy} onClick={()=>change('hidden',!hidden)}>{t(hidden?'app.menu.show':'app.menu.hide')}</button>
            {native?<button type="button" disabled={busy} onClick={()=>{
              if(window.confirm(t('app.menu.clearConfirm')))void legacy('/metadata/clear',{});
            }}>{t('app.menu.clear')}</button>:null}
          </>:null}
          {native&&conversationId&&legacyPreferenceRecovery?<button type="button" disabled={busy} onClick={recover}>{t('app.menu.recoverLegacy')}</button>:null}
          <button type="button" disabled={busy} onClick={confirmArchive}>{t(archived?'app.menu.restore':'app.menu.archive')}</button>
        </>}
      {busy?<div className="small muted" role="status">{t('app.menu.working')}</div>:null}
      {error?<div role="alert" className="notice error">{text(error)}</div>:null}
    </div>
  </div>;
}
