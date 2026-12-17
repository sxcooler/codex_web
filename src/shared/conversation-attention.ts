export type ConversationAttentionKind='approval'|'input';
type AttentionPosition={roundId:string;threadId?:never;turnId?:never}|{roundId?:never;threadId:string;turnId:string};
export type ConversationAttentionItem=AttentionPosition&{
  conversationId:string;agentId:string;projectId?:string;requestId:string;kind:ConversationAttentionKind;
};
export type AttentionCoverage='observed'|'limited'|'unavailable';
export type ConversationAttention={items:ConversationAttentionItem[];coverage:Record<'native'|'editor'|'canonical',AttentionCoverage>};
