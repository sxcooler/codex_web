import {sha256} from '../../shared/knowledge.ts';
import type {NativeFirstMemory} from '../../shared/project-memory.ts';

export function originalFirstMemoryItem(receipt:NativeFirstMemory|undefined,turnId:unknown,item:Record<string,any>){
  if(!receipt||item?.type!=='userMessage'||(item.clientId!==receipt.clientRequestId&&(!receipt.turnId||turnId!==receipt.turnId)))return undefined;
  const first=item.content?.[0];
  if(first?.type!=='text'||typeof first.text!=='string'||sha256(first.text)!==receipt.promptDigest)return undefined;
  return {...item,content:[...(receipt.text?[{...first,text:receipt.text}]:[]),...item.content.slice(1)]};
}

export function originalFirstMemoryTurns(receipt:NativeFirstMemory|undefined,turns:readonly Record<string,any>[]){
  if(!receipt)return turns;
  return turns.map(turn=>({...turn,items:turn.items?.map((item:Record<string,any>)=>originalFirstMemoryItem(receipt,turn.id,item)??item)}));
}
