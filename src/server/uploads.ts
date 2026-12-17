import { createHash, randomUUID } from 'node:crypto';
import { basename, extname, join, resolve } from 'node:path';
import { chmod, mkdir, open, readFile, rename, rm } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import sharp from 'sharp';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { readUploadParts } from './upload-multipart.ts';
import { UPLOAD_FORMATS } from './upload-formats.ts';
import { inspectVideoContainer } from './video-upload.ts';
import {nativeUploadInput,type NativeUploadInput,type NativeUploadSource} from '../shared/native-upload.ts';

const formatByExtension=new Map(UPLOAD_FORMATS.flatMap(format=>format.extensions.map(extension=>[extension,format] as const)));
const formatByMime=new Map(UPLOAD_FORMATS.map(format=>[format.mime,format]));
const DEFAULTS={maxFileBytes:15*1024*1024,maxBatchBytes:75*1024*1024,maxFiles:5,quotaBytes:1024**3,draftTtlMs:86400_000};
type StoredUpload={uploadId:string;name:string;mime:string;size:number;kind:'file'|'image'};
type UploadInput={name:string;mime:string;data:Buffer};
type UploadStream={name:string;mime:string;data:AsyncIterable<Uint8Array>&{truncated?:boolean}};
type NativeMessage={clientId:string;content:Array<{type?:unknown;text?:unknown;path?:unknown}>};
type ClaimAccess=(clientId:string|undefined,threadId:string|null)=>boolean;
function uploadError(statusCode:number,message:string,code='UPLOAD_ERROR'){return Object.assign(new Error(message),{statusCode,code});}
function safeName(value:string){return basename(value.replaceAll('\\','/')).replace(/[\r\n"]/g,'_').slice(0,255)||'attachment';}
function mutex(){let tail=Promise.resolve();return <T>(work:()=>Promise<T>|T)=>{const next=tail.then(work,work);tail=next.then(()=>undefined,()=>undefined);return next;};}

async function validate(input:{name:string;mime:string},path:string,head:Buffer):Promise<Pick<StoredUpload,'kind'|'mime'>>{
  const ext=extname(input.name).toLowerCase();
  const format=formatByExtension.get(ext);
  const declaredMime=input.mime.split(';',1)[0].trim().toLowerCase();
  if(!format)throw uploadError(400,'File content type is not allowed','UPLOAD_TYPE_UNSUPPORTED');
  if(format.kind==='video'){
    if(declaredMime&&declaredMime!=='application/octet-stream'&&declaredMime!==format.mime){
      throw uploadError(400,'Video extension does not match content type','UPLOAD_TYPE_MISMATCH');
    }
    const {family,valid}=inspectVideoContainer(await readFile(path));
    const expected=ext==='.webm'?'webm':'iso-bmff';
    if(family&&family!==expected)throw uploadError(400,'Video extension does not match the container','UPLOAD_TYPE_MISMATCH');
    if(!valid)throw uploadError(400,'Invalid video container or missing local video samples','UPLOAD_VIDEO_INVALID');
    return {kind:'file',mime:format.mime};
  }
  const unspecifiedImageMime=format.kind==='image'&&(!declaredMime||declaredMime==='application/octet-stream');
  const declaredFormat=unspecifiedImageMime?format:formatByMime.get(declaredMime||'text/plain');
  if(!declaredFormat)throw uploadError(400,'File content type is not allowed','UPLOAD_TYPE_UNSUPPORTED');
  if(declaredFormat!==format&&!(format.kind==='image'&&declaredFormat.kind==='image'))throw uploadError(400,'File extension does not match content type','UPLOAD_TYPE_MISMATCH');
  if(format.kind==='image'){
    // A path-backed HDR decoder can keep the staging file locked after decoding on Windows.
    const bytes=await readFile(path);
    try{
      const image=sharp(bytes,{limitInputPixels:40_000_000,failOn:'error'});
      const meta=await image.metadata();
      const decoded=formatByMime.get(`image/${meta.format}`);
      if(decoded?.kind!=='image'||!meta.width||!meta.height)throw new Error();
      await image.toBuffer();
      return {kind:'image',mime:decoded.mime};
    }catch(error){
      // Sharp enforces limitInputPixels when reading metadata and exposes only an error message.
      if(error instanceof Error&&error.message==='Input image exceeds pixel limit')throw uploadError(400,'Image exceeds 40 million pixels','UPLOAD_IMAGE_PIXEL_LIMIT');
      throw uploadError(400,'Invalid image content or dimensions','UPLOAD_TYPE_MISMATCH');
    }
  }
  const mime=format.mime;
  const signature=head.subarray(0,4).toString('hex'),text=head.toString('utf8').trimStart().toLowerCase();
  if(mime==='application/pdf'){if(head.subarray(0,5).toString()!=='%PDF-')throw uploadError(400,'File content does not match MIME type','UPLOAD_TYPE_MISMATCH');return {kind:'file',mime};}
  if(head.includes(0)||head.subarray(0,2).toString()==='MZ'||signature==='7f454c46'||signature.startsWith('504b')||signature.startsWith('1f8b')||/^(?:<!doctype\s+html|<html|<svg|<script)/.test(text))throw uploadError(400,'Binary or executable content is not allowed','UPLOAD_TYPE_MISMATCH');
  return {kind:'file',mime};
}

export async function createUploadService(options:{dataDir:string;maxFileBytes?:number;maxBatchBytes?:number;maxFiles?:number;quotaBytes?:number;draftTtlMs?:number}){
  const limits={...DEFAULTS,...options},uploadDir=join(options.dataDir,'uploads'),exclusive=mutex();
  const claimEpoch=randomUUID();
  await mkdir(uploadDir,{recursive:true,mode:0o700});await chmod(uploadDir,0o700);
  const db=new DatabaseSync(join(options.dataDir,'uploads.sqlite'));
  db.exec(`CREATE TABLE IF NOT EXISTS uploads(id TEXT PRIMARY KEY,owner_id TEXT NOT NULL,original_name TEXT NOT NULL,mime TEXT NOT NULL,size INTEGER NOT NULL,sha256 TEXT NOT NULL,relative_path TEXT NOT NULL,created_at INTEGER NOT NULL,claimed_thread_id TEXT,claimed_request_id TEXT,accepted_at INTEGER,claim_epoch TEXT);CREATE INDEX IF NOT EXISTS uploads_owner ON uploads(owner_id);`);
  const columns=new Set(db.prepare('PRAGMA table_info(uploads)').all().map(row=>row.name));
  if(!columns.has('accepted_at'))db.exec('ALTER TABLE uploads ADD COLUMN accepted_at INTEGER');
  if(!columns.has('claim_epoch'))db.exec('ALTER TABLE uploads ADD COLUMN claim_epoch TEXT');
  db.exec(`CREATE INDEX IF NOT EXISTS uploads_thread ON uploads(owner_id,claimed_thread_id,created_at);
    CREATE INDEX IF NOT EXISTS uploads_request ON uploads(owner_id,claimed_request_id) WHERE claimed_request_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS uploads_pending ON uploads(owner_id,claimed_thread_id) WHERE claimed_request_id IS NOT NULL AND accepted_at IS NULL;`);
  const get=db.prepare('SELECT * FROM uploads WHERE id=? AND owner_id=?');
  const getRequestClaims=db.prepare('SELECT id,claimed_thread_id,accepted_at,claim_epoch FROM uploads WHERE owner_id=? AND claimed_request_id=?');
  const setClaim=db.prepare('UPDATE uploads SET claimed_thread_id=COALESCE(claimed_thread_id,?),claimed_request_id=?,claim_epoch=? WHERE id=? AND owner_id=?');
  const pendingClaims=db.prepare(`SELECT mime,relative_path,original_name,claimed_request_id,claimed_thread_id,accepted_at FROM uploads
    WHERE owner_id=$owner AND claimed_thread_id=$target AND claimed_request_id IS NOT NULL
    UNION ALL SELECT mime,relative_path,original_name,claimed_request_id,claimed_thread_id,accepted_at FROM uploads
    WHERE owner_id=$owner AND claimed_thread_id IS NULL AND claimed_request_id IS NOT NULL AND accepted_at IS NULL
    UNION ALL SELECT mime,relative_path,original_name,claimed_request_id,claimed_thread_id,accepted_at FROM uploads
    WHERE owner_id=$owner AND claimed_thread_id=$legacy AND claimed_request_id IS NOT NULL`);
  const confirmClaim=db.prepare(`UPDATE uploads SET claimed_thread_id=$target,accepted_at=coalesce(accepted_at,$now)
    WHERE owner_id=$owner AND claimed_request_id=$request
    AND (claimed_thread_id=$legacy OR (accepted_at IS NULL AND (claimed_thread_id=$target OR claimed_thread_id IS NULL)))
    AND NOT EXISTS(SELECT 1 FROM uploads AS conflict WHERE conflict.owner_id=uploads.owner_id
      AND conflict.claimed_request_id=uploads.claimed_request_id AND conflict.claimed_thread_id<>$target
      AND ($legacy IS NULL OR conflict.claimed_thread_id<>$legacy))`);
  const acceptedUploads=db.prepare('SELECT * FROM uploads WHERE owner_id=? AND claimed_thread_id=? AND accepted_at IS NOT NULL ORDER BY created_at');
  const acceptedRequests=db.prepare('SELECT DISTINCT claimed_request_id FROM uploads WHERE owner_id=? AND claimed_thread_id=? AND accepted_at IS NOT NULL AND claimed_request_id IS NOT NULL');
  const metadata=(row:any):StoredUpload=>({uploadId:row.id,name:row.original_name,mime:row.mime,size:row.size,kind:row.mime.startsWith('image/')?'image':'file'});
  function nativeInput(row: {mime:string;relative_path:string;original_name:string}): NativeUploadInput {
    return nativeUploadInput(row.original_name,resolve(uploadDir,row.relative_path),row.mime.startsWith('image/'));
  }
  const service={
    limits,
    nativeSources(owner:string,requestId:string):NativeUploadSource[]{
      const rows=db.prepare('SELECT id,mime,relative_path,original_name FROM uploads WHERE owner_id=? AND claimed_request_id=?').all(owner,requestId);
      return rows.map(row=>{
        const input=nativeInput(row as Parameters<typeof nativeInput>[0]);
        return {input,uploadId:String(row.id),name:String(row.original_name),kind:input.type==='localImage'?'image':'file'};
      });
    },
    async store(ownerId:string,input:UploadInput){return(await service.storeMany(ownerId,[input]))[0];},
    async storeMany(ownerId:string,inputs:UploadInput[]):Promise<StoredUpload[]>{
      if(!ownerId)throw uploadError(401,'Authentication required');
      if(!inputs.length||inputs.length>limits.maxFiles)throw uploadError(400,`At most ${limits.maxFiles} files are allowed`,inputs.length?'UPLOAD_TOO_MANY_FILES':undefined);
      if(inputs.some(input=>input.data.length>limits.maxFileBytes))throw uploadError(413,`File exceeds ${limits.maxFileBytes} bytes`);
      if(inputs.reduce((total,input)=>total+input.data.length,0)>limits.maxBatchBytes)throw uploadError(413,`Batch exceeds ${limits.maxBatchBytes} bytes`);
      return service.storeStreams(ownerId,inputs.map(input=>({...input,data:(async function*(){yield input.data;})()})));
    },
    storeStreams(ownerId:string,inputs:AsyncIterable<UploadStream>|Iterable<UploadStream>):Promise<StoredUpload[]>{
      // ponytail: one storage/decode queue bounds quota and image memory; split reservations if throughput requires parallel uploads.
      return exclusive(async()=>{
        if(!ownerId)throw uploadError(401,'Authentication required');
        const used=Number((db.prepare('SELECT COALESCE(SUM(size),0) used FROM uploads').get() as any).used);
        const paths:string[]=[],created:{item:StoredUpload;relative:string;sha:string}[]=[];
        let total=0,transaction=false;
        try{
          for await(const input of inputs){
            if(created.length>=limits.maxFiles)throw uploadError(400,`At most ${limits.maxFiles} files are allowed`,'UPLOAD_TOO_MANY_FILES');
            const id=randomUUID(),temp=join(uploadDir,`${id}.tmp`);
            paths.push(temp);
            const hash=createHash('sha256');let size=0,head=Buffer.alloc(0);
            const handle=await open(temp,'wx',0o600);
            try{
              for await(const chunk of input.data){
                size+=chunk.length;total+=chunk.length;
                if(size>limits.maxFileBytes)throw uploadError(413,`File exceeds ${limits.maxFileBytes} bytes`);
                if(total>limits.maxBatchBytes)throw uploadError(413,`Batch exceeds ${limits.maxBatchBytes} bytes`);
                if(used+total>limits.quotaBytes)throw uploadError(507,'Private upload quota exceeded');
                if(head.length<256)head=Buffer.concat([head,chunk.subarray(0,256-head.length)]);
                hash.update(chunk);await handle.writeFile(chunk);
              }
              if(input.data.truncated)throw uploadError(413,`File exceeds ${limits.maxFileBytes} bytes`);
              await handle.sync();
            }finally{await handle.close();}
            const {kind,mime}=await validate(input,temp,head);
            const suffix=kind==='image'?formatByMime.get(mime)!.extensions[0]:extname(input.name);
            const relative=`${id}${suffix}`,final=join(uploadDir,relative);
            paths.push(final);
            await rename(temp,final);
            created.push({item:{uploadId:id,name:safeName(input.name),mime,size,kind},relative,sha:hash.digest('hex')});
          }
          if(!created.length)throw uploadError(400,`At most ${limits.maxFiles} files are allowed`);
          db.exec('BEGIN IMMEDIATE');transaction=true;
          for(const {item,relative,sha} of created)db.prepare('INSERT INTO uploads(id,owner_id,original_name,mime,size,sha256,relative_path,created_at) VALUES(?,?,?,?,?,?,?,?)').run(item.uploadId,ownerId,item.name,item.mime,item.size,sha,relative,Date.now());
          db.exec('COMMIT');transaction=false;
          return created.map(x=>x.item);
        }catch(e){if(transaction)db.exec('ROLLBACK');for(const path of paths)await rm(path,{force:true}).catch(()=>{});throw e;}
      });
    },
    claimedThread(ownerId:string,requestId:string){
      const existing=getRequestClaims.all(ownerId,requestId);
      return existing.length?existing[0].claimed_thread_id as string|null:undefined;
    },
    recoveryInputs(ownerId:string,requestId:string,ids:string[]){
      const existing=getRequestClaims.all(ownerId,requestId);
      if(!existing.length||new Set(ids).size!==existing.length||ids.length!==existing.length)return;
      const claimedIds=new Set(existing.map(row=>String(row.id)));
      if(!ids.every(id=>claimedIds.has(id)))return;
      const rows=ids.map(id=>get.get(id,ownerId) as Parameters<typeof nativeInput>[0]|undefined);
      if(rows.every((row):row is Parameters<typeof nativeInput>[0]=>!!row))return rows.map(nativeInput);
    },
    claim(ownerId:string,threadId:string|null,requestId:string,ids:string[],createRetry?:{threadId?:string}){
      return exclusive(()=>{
        const requestedIds=new Set(ids);
        if(!ids.length||ids.length>limits.maxFiles||requestedIds.size!==ids.length)throw uploadError(400,'Invalid attachment IDs');
        const rows=ids.map(id=>get.get(id,ownerId) as any);
        if(rows.some(row=>!row))throw uploadError(404,'Upload not found');
        if(rows.reduce((n,row)=>n+row.size,0)>limits.maxBatchBytes)throw uploadError(413,`Attachments exceed ${limits.maxBatchBytes} bytes`);
        db.exec('BEGIN IMMEDIATE');
        try{
          if(rows.some(row=>row.claimed_request_id&&(row.claimed_request_id!==requestId||(threadId&&row.claimed_thread_id&&row.claimed_thread_id!==threadId)))){
            throw uploadError(409,'Upload already claimed');
          }
          const existing=getRequestClaims.all(ownerId,requestId);
          if(existing.length&&(existing.length!==ids.length||existing.some(row=>!requestedIds.has(String(row.id))))){
            throw uploadError(409,'Request already claimed different attachments','RUNTIME_IDEMPOTENCY_CONFLICT');
          }
          // The runtime deduplicates within a Web lifetime. Older claims must be verified in history.
          if(existing.some(row=>row.claim_epoch!==claimEpoch||createRetry&&(!createRetry.threadId||row.claimed_thread_id!==createRetry.threadId))){
            const confirmed=existing.every(row=>row.accepted_at!==null);
            const error=confirmed
              ?uploadError(409,'The attachment request was already accepted','RUNTIME_IDEMPOTENCY_CONFLICT')
              :uploadError(504,'The attachment request may have been received; check session history','RUNTIME_RESULT_UNKNOWN');
            const previousThread=existing.find(row=>typeof row.claimed_thread_id==='string')?.claimed_thread_id;
            throw Object.assign(error,previousThread?{partial:{threadId:previousThread}}:{});
          }
          for(const id of ids)setClaim.run(threadId,requestId,claimEpoch,id,ownerId);
          db.exec('COMMIT');
        }catch(error){db.exec('ROLLBACK');throw error;}
        return {inputs:rows.map(nativeInput),uploads:rows.map(metadata)};
      });
    },
    bindClaim(ownerId:string,requestId:string,threadId:string,{confirmed=true}={}){return exclusive(()=>{const conflict=db.prepare('SELECT 1 FROM uploads WHERE owner_id=? AND claimed_request_id=? AND claimed_thread_id IS NOT NULL AND claimed_thread_id<>?').get(ownerId,requestId,threadId);if(conflict)throw uploadError(409,'Upload claim belongs to another thread');return Number(db.prepare('UPDATE uploads SET claimed_thread_id=?,accepted_at=COALESCE(accepted_at,?) WHERE owner_id=? AND claimed_request_id=?').run(threadId,confirmed?Date.now():null,ownerId,requestId).changes);});},
    confirmClaims(ownerId:string,threadId:string,messages:Iterable<NativeMessage>,legacyThreadId?:string,allowed?:ClaimAccess){
      const keys={owner:ownerId,target:threadId,legacy:legacyThreadId&&legacyThreadId!==threadId?legacyThreadId:null};
      const pending=pendingClaims.all(keys) as (Parameters<typeof nativeInput>[0]&{claimed_request_id:string;claimed_thread_id:string|null;accepted_at:number|null})[];
      if(!pending.length)return;
      const claims=Map.groupBy(pending,row=>row.claimed_request_id);
      for(const {clientId,content} of messages){
        const rows=claims.get(clientId);
        if(!rows||rows.every(row=>row.claimed_thread_id===threadId&&row.accepted_at!==null)||
          allowed&&rows.some(row=>!allowed(clientId,row.claimed_thread_id)))continue;
        const present=rows.every(row=>{
          const input=nativeInput(row);
          return content.some(item=>item?.type===input.type&&(input.type==='text'?item.text===input.text:item.path===input.path));
        });
        if(present){
          confirmClaim.run({...keys,now:Date.now(),request:clientId});
          claims.delete(clientId);
          if(!claims.size)break;
        }
      }
    },
    rollbackClaim(ownerId:string,requestId:string){return exclusive(()=>Number(db.prepare('UPDATE uploads SET claimed_thread_id=NULL,claimed_request_id=NULL,claim_epoch=NULL WHERE owner_id=? AND claimed_request_id=? AND accepted_at IS NULL').run(ownerId,requestId).changes));},
    acceptedRequestIds(ownerId:string,threadId:string){return acceptedRequests.all(ownerId,threadId).map(row=>String(row.claimed_request_id));},
    listForThread(ownerId:string,threadId:string,allowed?:ClaimAccess){
      return(acceptedUploads.all(ownerId,threadId) as any[]).filter(row=>!allowed||allowed(row.claimed_request_id??undefined,threadId))
        .map(row=>({...metadata(row),path:resolve(uploadDir,row.relative_path)}));
    },
    async read(ownerId:string,id:string){const row=get.get(id,ownerId) as any;if(!row)throw uploadError(404,'Upload not found');return{...row,path:join(uploadDir,row.relative_path),data:await readFile(join(uploadDir,row.relative_path))};},
    cleanup(now=Date.now()){return exclusive(async()=>{const rows=db.prepare('SELECT id,relative_path FROM uploads WHERE claimed_request_id IS NULL AND created_at<?').all(now-limits.draftTtlMs) as any[];for(const row of rows){await rm(join(uploadDir,row.relative_path),{force:true});db.prepare('DELETE FROM uploads WHERE id=? AND claimed_request_id IS NULL').run(row.id);}return rows.length;});},
    close(){db.close();}
  };return service;
}
export type UploadService=Awaited<ReturnType<typeof createUploadService>>;
type Access={authenticated:(request:FastifyRequest)=>boolean;owner:(request:FastifyRequest)=>string};
export async function registerUploadRoutes(app:FastifyInstance,service:UploadService,access:Access){
  app.addContentTypeParser('multipart/form-data',(_request,_payload,done)=>done(null));
  app.post('/api/uploads',async(request,reply)=>{
    if(!access.authenticated(request))return reply.code(401).send({error:'Authentication required'});
    const uploads=await service.storeStreams(access.owner(request),readUploadParts(request.raw,service.limits));
    return uploads.length===1?uploads[0]:{uploads};
  });
  app.get('/api/uploads/:id',async(request,reply)=>{if(!access.authenticated(request))return reply.code(401).send({error:'Authentication required'});const item=await service.read(access.owner(request),(request.params as any).id);reply.headers({'x-content-type-options':'nosniff','cache-control':'no-store','content-disposition':`${item.mime.startsWith('image/')?'inline':'attachment'}; filename*=UTF-8''${encodeURIComponent(item.original_name)}`,'content-type':item.mime});return item.data;});
}
