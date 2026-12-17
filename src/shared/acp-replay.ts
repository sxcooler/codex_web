export type AcpReplayRole='user'|'assistant';
export const acpReplayBytesLimit=64*1024;
export const acpReplayChunkLimit=128;
export type AcpReplayObservation={
  chunks:{role:AcpReplayRole;text:string;messageId?:string}[];
  limited?:true;
};
export type AcpReplayFingerprint={role:AcpReplayRole;bytes:number;digest:string};
export type AcpReplayGap={fragments:AcpReplayFingerprint[];limited?:true};
export type AcpReplayCoverage=AcpReplayGap&{bindingId:string;agentId:string};
