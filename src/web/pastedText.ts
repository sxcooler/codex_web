export function pastedMarkdown(text:string):File|null {
  return text.length>=5000?new File([text],`pasted-text-${Date.now()}.md`,{type:'text/markdown'}):null;
}

export function bindPastedText(field:HTMLTextAreaElement,attach:(file:File)=>void,unreadable:()=>void){
  const limit=field.maxLength;
  // An IME can deliver only an input event. Read the whole edit before enforcing the draft limit.
  field.removeAttribute('maxlength');
  const selection=()=>({value:field.value,start:field.selectionStart,end:field.selectionEnd});
  let lastSelection=selection();
  const rememberSelection=()=>{lastSelection=selection();};
  let before:(ReturnType<typeof selection>&{data:string|null})|undefined;
  let revision=0;
  const invalidate=()=>{revision++;before=undefined;};
  const attachText=(text:string)=>{
    const file=pastedMarkdown(text);
    if(!file)return false;
    attach(file);
    return true;
  };
  const paste=async(event:ClipboardEvent)=>{
    invalidate();
    if(field.readOnly||event.defaultPrevented||event.clipboardData?.files.length)return;
    const text=event.clipboardData?.getData('text/plain');
    if(text){
      if(attachText(text))event.preventDefault();
      return;
    }
    // Leave native insertion enabled. Ignore a delayed clipboard read after another edit or paste.
    const attempt=revision,original=selection();
    let recovered='';
    try{recovered=await navigator.clipboard.readText();}catch{/* Native insertion may still succeed. */}
    await new Promise<void>(resolve=>setTimeout(resolve,0));
    if(attempt!==revision||field.readOnly||field.value!==original.value||field.selectionStart!==original.start||field.selectionEnd!==original.end)return;
    if(!recovered){unreadable();return;}
    if(!attachText(recovered)){
      field.setRangeText(recovered,original.start,original.end,'end');
      field.dispatchEvent(new InputEvent('input',{bubbles:true,inputType:'insertFromPaste',data:recovered}));
    }
  };
  const beforeInput=(event:InputEvent)=>{
    const data=event.data||event.dataTransfer?.getData('text/plain')||null;
    before={...selection(),data};
    if(!field.readOnly&&!event.defaultPrevented&&event.cancelable&&event.inputType.startsWith('insert')&&data&&attachText(data)){
      event.preventDefault();
      invalidate();
    }
  };
  const input=(event:Event)=>{
    const prior=before;
    invalidate();
    const edit=event as InputEvent;
    const value=field.value,caret=field.selectionEnd,previous=prior?.value??field.defaultValue;
    if(!field.readOnly&&(!edit.inputType||edit.inputType.startsWith('insert'))){
      const data=prior?.data||edit.data;
      const range=prior??(previous===lastSelection.value&&caret>=lastSelection.start&&
        value.startsWith(previous.slice(0,lastSelection.start))&&value.slice(caret)===previous.slice(lastSelection.end)?lastSelection:undefined);
      let start=range?.start;
      if(start===undefined){
        if(data)start=Math.max(0,caret-data.replace(/\r\n?/g,'\n').length);
        else{
          start=0;
          while(start<caret&&start<previous.length&&value[start]===previous[start])start++;
        }
      }
      if(attachText(data||value.slice(start,caret))){
        field.value=previous;
        field.setSelectionRange(start,range?.end??previous.length-(value.length-caret));
        return;
      }
    }
    if(limit>=0&&value.length>limit)field.setRangeText('',Math.max(0,caret-(value.length-limit)),caret,'end');
  };
  field.addEventListener('paste',paste);
  field.addEventListener('beforeinput',beforeInput);
  field.addEventListener('input',input);
  field.addEventListener('selectionchange',rememberSelection);
  field.addEventListener('blur',invalidate);
  return ()=>{
    invalidate();
    field.removeEventListener('paste',paste);
    field.removeEventListener('beforeinput',beforeInput);
    field.removeEventListener('input',input);
    field.removeEventListener('selectionchange',rememberSelection);
    field.removeEventListener('blur',invalidate);
    if(limit>=0)field.maxLength=limit;
  };
}

export const pastedTextPreviewBytes=256*1024;
export async function pastedTextPreview(file:Blob):Promise<string>{
  // A streaming decode omits an incomplete character at the byte limit; preserve any original BOM.
  return new TextDecoder('utf-8',{ignoreBOM:true}).decode(await file.slice(0,pastedTextPreviewBytes).arrayBuffer(),{stream:true});
}
