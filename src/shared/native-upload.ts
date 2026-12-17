export type NativeUploadInput =
  | {type:'localImage';path:string}
  | {type:'text';text:string;text_elements:[]};

export type NativeUploadSource = {input:NativeUploadInput;uploadId:string;name:string;kind:'image'|'file'};

export function nativeUploadInput(name:string,path:string,image:boolean):NativeUploadInput{
  if(image)return {type:'localImage',path};
  return {type:'text',text:`Attached file ${JSON.stringify(name)} is stored at ${JSON.stringify(path)}. Read it only if needed for this request.`,text_elements:[]};
}

// Recognize the exact serialization used by older Web uploads, including moved data directories.
export function encodedUploadName(text:string):string|undefined{
  if(!text.startsWith('Attached file '))return;
  const match=/^Attached file ("(?:[^"\\]|\\.)*") is stored at ("(?:[^"\\]|\\.)*")\. Read it only if needed for this request\.$/.exec(text);
  if(!match)return;
  try{
    const name=JSON.parse(match[1]),path=JSON.parse(match[2]);
    if(typeof name!=='string'||!name||name.length>255||/[\\/\r\n]/.test(name))return;
    if(typeof path!=='string'||!/(?:^|[\\/])uploads[\\/][\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}\.[\da-z]+$/i.test(path))return;
    return name;
  }catch{return;}
}
