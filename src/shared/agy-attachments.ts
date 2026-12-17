export const agyPromptBytes=1024*1024;
export const agyAttachmentMime=(mime:string)=>/^(?:image\/(?:png|jpeg|webp)|text\/(?:plain|markdown|csv)|application\/json)$/.test(mime);

export type AgyAttachment=
  |{type:'image';data:string;mimeType:string}
  |{type:'resource';resource:{uri:string;mimeType:string;text:string}};

export type AgyAttachmentFile={uploadId:string;name:string;kind:'image'|'file'};
export type PreparedAgyAttachments={blocks:AgyAttachment[];nativeInput?:import('./native-upload.ts').NativeUploadInput[];files:AgyAttachmentFile[];current():boolean;settle(state:'not-sent'|'possibly-sent'|'received'):Promise<void>};
export type PrepareAgyAttachments=(threadId:string,requestId:string,ids:string[],format?:'acp'|'native')=>Promise<PreparedAgyAttachments>;
