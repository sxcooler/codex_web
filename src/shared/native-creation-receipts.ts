export type NativeCreationReceipt = {
  scope:string;
  account:string|null;
  signature:string;
  threadId:string|null;
  turnId:string|null;
  status:string|null;
};

export interface NativeCreationStore {
  read(clientKey:string):NativeCreationReceipt|undefined;
  reserve(clientKey:string,scope:string,account:string|null,signature:string):boolean;
  bindThread(clientKey:string,threadId:string):void;
  confirm(clientKey:string,turnId:string|null,status:string):void;
}
