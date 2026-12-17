import {agyAttachmentMime,agyPromptBytes,type AgyAttachment,type PrepareAgyAttachments} from '../shared/agy-attachments.ts';
import {conversationTurnError} from '../shared/conversation-turn-driver.ts';
import type {UploadService} from './uploads.ts';

export const agyAttachmentIds={type:'array',maxItems:5,uniqueItems:true,items:{type:'string',pattern:'^[a-f0-9-]{36}$'}};

export function prepareAgyAttachments(uploads:UploadService|undefined,owner:string,authorized:()=>boolean):PrepareAgyAttachments{
  return async(threadId,requestId,ids,format='acp')=>{
    if(!uploads)throw conversationTurnError(503,'CONVERSATION_ATTACHMENTS_UNAVAILABLE','Attachments are unavailable.');
    if(!authorized())throw conversationTurnError(401,'AUTH_REQUIRED','Authentication required');
    const {uploads:files,inputs}=await uploads.claim(owner,threadId,requestId,ids);
    try{
      const blocks:AgyAttachment[]=[];
      let size=0;
      for(const file of format==='acp'?files:[]){
        const {mime,name,uploadId}=file;
        const unsupported=()=>conversationTurnError(415,'CONVERSATION_ATTACHMENT_UNSUPPORTED',`This upload is not a supported image or UTF-8 text file: ${name}`);
        const tooLarge=()=>conversationTurnError(413,'CONVERSATION_ATTACHMENT_LIMIT',`The prompt exceeds the upload size limit with ${name}.`);
        if(!agyAttachmentMime(mime))throw unsupported();
        if(file.size+size>=agyPromptBytes)throw tooLarge();
        const {data}=await uploads.read(owner,uploadId);
        let block:AgyAttachment;
        if(file.kind==='image')block={type:'image',data:data.toString('base64'),mimeType:mime};
        else{
          let text:string;
          try{text=new TextDecoder('utf-8',{fatal:true}).decode(data);}catch{throw unsupported();}
          if(text.includes('\0'))throw unsupported();
          block={type:'resource',resource:{uri:`urn:codex-web:attachment:${uploadId}:${encodeURIComponent(name)}`,mimeType:mime,text}};
        }
        size+=Buffer.byteLength(JSON.stringify(block))+1;
        if(size>=agyPromptBytes)throw tooLarge();
        blocks.push(block);
      }
      if(!authorized())throw conversationTurnError(401,'AUTH_REQUIRED','Authentication required');
      return {blocks,...(format==='native'&&{nativeInput:inputs}),files:files.map(({uploadId,name,kind})=>({uploadId,name,kind})),current:authorized,settle:async state=>{
        if(state==='received')await uploads.bindClaim(owner,requestId,threadId);
        if(state==='not-sent')await uploads.rollbackClaim(owner,requestId);
      }};
    }catch(error){await uploads.rollbackClaim(owner,requestId);throw error;}
  };
}
