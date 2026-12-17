import {formatNumber} from './i18n/format.ts';
import {useLocale} from './i18n/LocaleProvider.tsx';
import {msg,type UiText} from './i18n/text.ts';
import {useEffect,useMemo,useRef,useState,type ReactNode} from 'react';
import {UPLOAD_FORMATS} from '../server/upload-formats.ts';
import {api} from './api.ts';
import {bindPastedText} from './pastedText.ts';
import {AttachmentPreview} from './AttachmentPreview.tsx';
import {agyAttachmentMime,agyPromptBytes,type AgyAttachmentFile} from '../harness.ts';

const acceptedFileTypes=UPLOAD_FORMATS.flatMap(({extensions,mime})=>[...extensions,mime]).join(',');
export type AttachmentKind='image'|'text'|'file';
const acpTypes=['image','text'] as const;
const acceptsAcpMime=(mime:string,types:readonly AttachmentKind[])=>agyAttachmentMime(mime)&&types.includes(mime.startsWith('image/')?'image':'text');

function uploadFailure(error:unknown,name:string):UiText{
  if(!(error instanceof Error))return msg('common.unknownError');
  const {data,status}=error as Error&{data?:{code?:string};status?:number};
  switch(data?.code){
    case 'UPLOAD_TYPE_UNSUPPORTED':return msg('session.attachment.unsupported',name);
    case 'UPLOAD_TYPE_MISMATCH':return msg('session.attachment.typeMismatch',name);
    case 'UPLOAD_IMAGE_PIXEL_LIMIT':return msg('session.attachment.pixelLimit',name);
    case 'UPLOAD_VIDEO_INVALID':return msg('session.attachment.videoInvalid',name);
    case 'UPLOAD_TOO_MANY_FILES':return msg('session.attachment.countLimit');
  }
  switch(status){
    case 400:return msg('error.request.invalid');
    case 401:return msg('error.auth.required');
    case 413:return msg('session.attachment.oversized',name);
    case 507:return msg('session.attachment.quotaExceeded');
    default:return error;
  }
}

export type Attachment={key:string;name:string;size:number;file?:File;uploadId?:string;kind?:string;mime?:string;pasted?:boolean;status:'uploading'|'ready'|'failed'|'unconfirmed';error?:UiText};
export function acpAttachmentErrors(items:Attachment[],types:readonly AttachmentKind[]=acpTypes){
  const errors=new Map<string,UiText>();
  let bytes=0;
  for(const item of items){
    const mime=item.mime||UPLOAD_FORMATS.find(format=>format.extensions.some(suffix=>item.name.toLowerCase().endsWith(suffix)))?.mime;
    if(types.includes('file')){
      if(mime?.startsWith('image/')&&!types.includes('image'))errors.set(item.key,msg('round.modelImageUnsupported',item.name));
      continue;
    }
    if(!mime||!acceptsAcpMime(mime,types)){errors.set(item.key,msg('session.attachment.agyType',item.name));continue;}
    bytes+=mime.startsWith('image/')?Math.ceil(item.size/3)*4:item.size;
    if(bytes>=agyPromptBytes)errors.set(item.key,msg('session.attachment.agySize',item.name));
  }
  return errors;
}
export function SentAttachments({files}:{files?:AgyAttachmentFile[]}){
  const {t}=useLocale();
  if(!files?.length)return null;
  return <div className="attachments"><ul aria-label={t('session.attachment.label')}>{files.map(file=>{
    const url='/api/uploads/'+encodeURIComponent(file.uploadId);
    return <li key={file.uploadId}>{file.kind==='image'?<img src={url} alt="" loading="lazy"/>:null}<span><a href={url} download={file.name}>{file.name}</a></span></li>;
  })}</ul></div>;
}
const attachmentState={ready:'session.attachment.ready',uploading:'session.attachment.uploading',failed:'session.attachment.failed',unconfirmed:'session.attachment.unconfirmed'} as const;
export function Attachments({items,onChange,disabled=false,compact=false,agy=false,attachmentTypes=agy?acpTypes:undefined,canAdd=true,children,onError}:{items:Attachment[];onChange:(items:Attachment[])=>void;disabled?:boolean;compact?:boolean;agy?:boolean;attachmentTypes?:readonly AttachmentKind[];canAdd?:boolean;children?:ReactNode;onError?:(error:UiText)=>void}){
  const {t,text,locale}=useLocale();
  const latest=useRef(items);latest.current=items;const notify=useRef(onChange);notify.current=onChange;const input=useRef<HTMLInputElement>(null),[error,setError]=useState<UiText>('');
  const pending=useRef(new Set<AbortController>()),disposed=useRef(false),root=useRef<HTMLDivElement>(null);
  const [previewKey,setPreviewKey]=useState<string>(),previewButton=useRef<HTMLButtonElement>(null);
  const previewIndex=compact?-1:items.findIndex(item=>item.key===previewKey);
  const closePreview=()=>{setPreviewKey(undefined);previewButton.current?.focus({preventScroll:true});};
  useEffect(()=>{if(previewKey&&previewIndex<0)setPreviewKey(undefined);},[previewKey,previewIndex]);
  const capabilityErrors=useMemo(()=>attachmentTypes?acpAttachmentErrors(items,attachmentTypes):undefined,[attachmentTypes,items]);
  const native=attachmentTypes?.includes('file');
  const accepted=attachmentTypes?UPLOAD_FORMATS.filter(({mime})=>native?(!mime.startsWith('image/')||attachmentTypes.includes('image')):acceptsAcpMime(mime,attachmentTypes)).flatMap(({extensions,mime})=>[...extensions,mime]).join(','):acceptedFileTypes;
  const reportedError=error||capabilityErrors?.values().next().value||items.find(item=>item.status==='failed'&&item.error)?.error||'';
  useEffect(()=>{onError?.(reportedError);},[reportedError,onError]);
  const change=(next:Attachment[])=>{latest.current=next;notify.current(next);};
  useEffect(()=>()=>{disposed.current=true;for(const request of pending.current)request.abort();if(latest.current.some(item=>item.status==='uploading'))change(latest.current.map(item=>item.status==='uploading'?{...item,status:'failed',error:msg('session.attachment.paused')}:item));},[]);
  const upload=async(item:Attachment)=>{const request=new AbortController();pending.current.add(request);const form=new FormData();form.append('file',item.file!);try{const response=await api('/uploads',form,request.signal),result=response.uploads?.[0]??response;if(!disposed.current)change(latest.current.map(x=>x.key===item.key?{...x,...result,status:'ready',error:undefined}:x));}catch(error){if(!disposed.current)change(latest.current.map(x=>x.key===item.key?{...x,status:'failed',error:uploadFailure(error,item.name)}:x));}finally{pending.current.delete(request);}};
  const validate=(files:File[],existing=latest.current):UiText=>{
    if(existing.length+files.length>5)return msg('session.attachment.countLimit');
    const oversized=files.find(file=>file.size>15*1024*1024);
    if(oversized)return msg('session.attachment.oversized',oversized.name);
    if(files.reduce((n,f)=>n+f.size,existing.reduce((n,f)=>n+f.size,0))>75*1024*1024)return msg('session.attachment.totalLimit');
    return '';
  };
  const add=(files:File[],pasted=false)=>{
    if(disabled||!canAdd)return;
    const error=validate(files);setError(error);
    if(error&&!pasted)return;
    // Preserve rejected long pastes as recoverable files instead of a truncated textarea fallback.
    const added=files.map(file=>({key:crypto.randomUUID(),name:file.name,size:file.size,file,...(pasted?{pasted:true}:{}),status:error?'failed' as const:'uploading' as const,...(error?{error}:{})}));
    const problems=attachmentTypes?acpAttachmentErrors([...latest.current,...added],attachmentTypes):undefined;
    const next=added.map(item=>{const problem=problems?.get(item.key);return problem?{...item,status:'failed' as const,error:problem}:item;});
    change([...latest.current,...next]);for(const item of next)if(item.status==='uploading')void upload(item);
  };
  const retry=(item:Attachment)=>{
    if(disabled||!canAdd||!item.file||capabilityErrors?.has(item.key))return;
    const error=validate([item.file],latest.current.filter(x=>x.key!==item.key));setError(error);
    change(latest.current.map(x=>x.key===item.key?{...x,status:error?'failed':'uploading',error:error||undefined}:x));
    if(!error)void upload(item);
  };
  useEffect(()=>{const form=root.current?.closest('form');if(!form||!canAdd)return;
    const field=form.querySelector<HTMLTextAreaElement>('textarea[data-attachment-composer]');
    const unbind=field&&!disabled?bindPastedText(field,file=>add([file],true),()=>setError(msg('session.attachment.clipboardUnreadable'))):undefined;
    const paste=(event:ClipboardEvent)=>{
      if(disabled||event.defaultPrevented)return;
      const files=[...(event.clipboardData?.files??[])];
      if(files.length){event.preventDefault();add(files);return;}
    };
    const drag=(event:DragEvent)=>{if(event.dataTransfer?.types.includes('Files'))event.preventDefault();};
    const drop=(event:DragEvent)=>{if(event.dataTransfer?.files.length){event.preventDefault();add([...event.dataTransfer.files]);}};
    form.addEventListener('paste',paste);form.addEventListener('dragover',drag);form.addEventListener('drop',drop);return()=>{unbind?.();form.removeEventListener('paste',paste);form.removeEventListener('dragover',drag);form.removeEventListener('drop',drop);};
  },[disabled,canAdd,attachmentTypes]);
  return <div ref={root} className="attachments" data-attachment-mode={native?'native':attachmentTypes?'acp':undefined}>
    {canAdd?<><input hidden ref={input} type="file" accept={accepted} multiple onChange={e=>{add([...(e.target.files??[])]);e.target.value='';}}/><button className="attachment-picker" type="button" aria-label={t('session.attachment.add')} aria-description={compact&&items.length?t('session.attachment.count',items.length):undefined} title={t('session.attachment.add')} disabled={disabled} onClick={()=>input.current?.click()}><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="m21 11-9 9a6 6 0 0 1-8.5-8.5l9-9a4 4 0 0 1 5.7 5.7l-9 9a2 2 0 0 1-2.8-2.8l8.5-8.5"/></svg>{!compact?t('session.attachment.label'):items.length?<span className="attachment-count" aria-hidden="true">{formatNumber(items.length,locale)}</span>:null}</button><span hidden={compact} className="muted small attachment-hint">{t(attachmentTypes&&!native?attachmentTypes.length>1?'session.attachment.agyHint':attachmentTypes[0]==='image'?'session.attachment.imageHint':'session.attachment.textHint':'session.attachment.hint')}</span></>:null}{!compact?children:null}
    {!compact&&items.length?<ul>{items.map(item=>{
      const problem=item.error??capabilityErrors?.get(item.key);
      return <li key={item.key} data-draft-attachment>
        <button type="button" className="attachment-preview-trigger" aria-haspopup="dialog"
          aria-label={t(item.pasted?'session.attachment.previewPasted':'session.attachment.previewFile',item.name)}
          onClick={event=>{previewButton.current=event.currentTarget;setPreviewKey(item.key);}}>
          {item.kind==='image'&&item.uploadId?<img src={'/api/uploads/'+encodeURIComponent(item.uploadId)} alt={item.name}/>:null}
          <span>{item.name}<small>{formatNumber(Math.ceil(item.size/1024),locale)} KiB{item.error||!problem?` · ${t(attachmentState[item.status])}`:null}</small>
            {problem?<small role="alert">{text(problem)}</small>:null}</span>
        </button>
        {item.status==='failed'?<button type="button" disabled={disabled||!canAdd||capabilityErrors?.has(item.key)} onClick={()=>retry(item)}>{t('session.retry')}</button>:null}
        <button type="button" aria-label={t('session.attachment.remove',item.name)} disabled={disabled} onClick={()=>change(latest.current.filter(x=>x.key!==item.key))}>×</button>
      </li>;
    })}</ul>:null}{!compact&&error?<p role="alert">{text(error)}</p>:null}
    {previewIndex>=0?<AttachmentPreview items={items} index={previewIndex} onSelect={setPreviewKey} onClose={closePreview}/>:null}
  </div>;
}
