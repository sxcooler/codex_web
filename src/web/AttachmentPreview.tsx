import {useEffect,useLayoutEffect,useRef,useState} from 'react';
import {UPLOAD_FORMATS} from '../server/upload-formats.ts';
import type {Attachment} from './Attachments.tsx';
import {useLocale} from './i18n/LocaleProvider.tsx';
import {formatNumber} from './i18n/format.ts';
import {PreviewShell} from './PreviewShell.tsx';
import {pastedTextPreview,pastedTextPreviewBytes} from './pastedText.ts';
import './AttachmentPreview.css';

type Preview={url:string;type:'text'|'image'|'video'|'pdf'|'unsupported';source?:string;truncated?:boolean};
type ReadFailure='unavailable'|'failed';

function previewMime(file:Blob,name:string,mime?:string){
  const recognized=UPLOAD_FORMATS.find(format=>format.mime===(mime||file.type));
  if(recognized)return recognized.mime;
  if(!file.type||file.type==='application/octet-stream')return UPLOAD_FORMATS.find(format=>
    format.extensions.some(extension=>name.toLowerCase().endsWith(extension)))?.mime;
}

async function classify(file:Blob,mime?:string):Promise<Preview['type']>{
  if(mime?.startsWith('image/'))return 'image';
  if(mime?.startsWith('text/')||mime==='application/json')return 'text';
  if(mime?.startsWith('video/')&&document.createElement('video').canPlayType(mime))return 'video';
  if(mime==='application/pdf'&&navigator.pdfViewerEnabled&&await file.slice(0,5).text()==='%PDF-')return 'pdf';
  return 'unsupported';
}

function usePreview({file,uploadId:remoteId,name,mime:remoteMime,key}:Attachment){
  // The draft keeps its local file when upload finishes. Keep the same active preview.
  const uploadId=file?undefined:remoteId;
  const mime=file?file.type:remoteMime;
  const [state,setState]=useState<{key:string;preview:Preview|ReadFailure}>();
  useEffect(()=>{
    const request=new AbortController();
    let url:string|undefined;
    const setPreview=(preview:Preview|ReadFailure)=>{if(!request.signal.aborted)setState({key,preview});};
    async function read(){
      try{
        let blob:Blob|undefined=file;
        if(!blob&&uploadId){
          const response=await fetch('/api/uploads/'+encodeURIComponent(uploadId),{cache:'no-store',signal:request.signal});
          if([401,403,404,410].includes(response.status)){setPreview('unavailable');return;}
          if(!response.ok)throw new Error('Attachment read failed');
          blob=await response.blob();
        }
        request.signal.throwIfAborted();
        if(!blob){setPreview('unavailable');return;}
        const typeMime=previewMime(blob,name,mime);
        const type=await classify(blob,typeMime);
        const source=type==='text'?await pastedTextPreview(blob):undefined;
        request.signal.throwIfAborted();
        // Only expose an embeddable MIME type selected from the upload formats.
        url=URL.createObjectURL(blob.slice(0,blob.size,type==='unsupported'?'application/octet-stream':typeMime));
        setPreview({url,type,source,truncated:type==='text'&&blob.size>pastedTextPreviewBytes});
      }catch{
        setPreview('failed');
      }
    }
    setState(undefined);
    void read();
    return()=>{request.abort();if(url)URL.revokeObjectURL(url);};
  },[file,uploadId,name,mime,key]);
  return state?.key===key?state.preview:undefined;
}

function AttachmentVideo({url,name,onError}:{url:string;name:string;onError:()=>void}){
  const player=useRef<HTMLVideoElement>(null);
  useLayoutEffect(()=>{
    const video=player.current;
    if(!video)return;
    video.src=url;
    return()=>{
      video.pause();
      video.removeAttribute('src');
      video.load();
    };
  },[url]);
  return <video ref={player} controls playsInline aria-label={name} onError={onError}/>;
}

function PreviewContent({item,preview,zoomed,onMediaError}:{item:Attachment;preview:Preview|ReadFailure|undefined;zoomed:boolean;onMediaError:()=>void}){
  const {t,locale}=useLocale();
  if(!preview)return <p role="status">{t('session.attachment.previewLoading')}</p>;
  if(preview==='unavailable')return <p role="status">{t('session.attachment.previewUnavailable')}</p>;
  if(preview==='failed')return <p role="status">{t('session.attachment.previewFailed')}</p>;
  if(preview.type==='image')return <img className="attachment-preview-image" data-zoomed={zoomed} src={preview.url} alt={item.name} onError={onMediaError}/>;
  if(preview.type==='video')return <AttachmentVideo key={preview.url} url={preview.url} name={item.name} onError={onMediaError}/>;
  if(preview.type==='pdf')return <iframe title={item.name} src={preview.url} onError={onMediaError}/>;
  if(preview.type==='text')return <>
    {preview.truncated?<p role="status">{t('session.attachment.previewTruncated')}</p>:null}
    <pre>{preview.source}</pre>
  </>;
  return <p role="status">{t('session.attachment.previewUnsupported',formatNumber(Math.ceil(item.size/1024),locale))}</p>;
}

export function AttachmentPreview({items,index,onSelect,onClose}:{items:Attachment[];index:number;onSelect:(key:string)=>void;onClose:()=>void}){
  const {t,locale}=useLocale();
  const item=items[index];
  const [zoomedKey,zoom]=useState<string>();
  const [mediaErrorKey,reportMediaError]=useState<string>();
  const preview=usePreview(item);
  const media=preview&&typeof preview==='object'?preview:undefined;
  const zoomed=zoomedKey===item.key;
  const mediaError=mediaErrorKey===item.key;
  const move=(delta:number)=>{
    zoom(undefined);reportMediaError(undefined);
    onSelect(items[(items.length+index+delta)%items.length].key);
  };
  const position=t('session.attachment.position',formatNumber(index+1,locale),formatNumber(items.length,locale));
  return <PreviewShell label={item.name} active resetKey={item.key} modal={{open:true,onClose}} className="attachment-preview"
    headingControls={<span className="attachment-preview-position muted small" aria-live="polite" aria-label={position}>{position}</span>}
    controls={<>
      <div className="attachment-preview-actions">
        {media?<a href={media.url} download={item.name}>{t('session.attachment.downloadFull')}</a>:null}
        {media?.type==='image'&&!mediaError?<button type="button" aria-pressed={zoomed} onClick={()=>zoom(zoomed?undefined:item.key)}>
          {t(zoomed?'session.attachment.fitImage':'session.attachment.actualImage')}</button>:null}
      </div>
      {items.length>1?<div className="file-preview-navigation">
        <button type="button" aria-label={t('session.attachment.previous')} onClick={()=>move(-1)}>‹</button>
        <button type="button" aria-label={t('session.attachment.next')} onClick={()=>move(1)}>›</button>
      </div>:null}
    </>}>
    <div key={item.key} className="preview-content attachment-preview-body">{mediaError?
      <p role="status">{t('session.attachment.previewFailed')}</p>:
      <PreviewContent item={item} preview={preview} zoomed={zoomed} onMediaError={()=>reportMediaError(item.key)}/>}
    </div>
  </PreviewShell>;
}
