export const fixedConversationWriteCeilings=['read-only','workspace'] as const;
export const conversationWriteCeilingUnsupported='CONVERSATION_WRITE_CEILING_UNSUPPORTED';
export type FixedConversationWriteCeiling=typeof fixedConversationWriteCeilings[number];
export type ConversationWriteCeiling=FixedConversationWriteCeiling|'inherit';
export type ConversationWriteCeilingCommand={
  mode:ConversationWriteCeiling;expectedVersion:number;clientRequestId:string;
};
