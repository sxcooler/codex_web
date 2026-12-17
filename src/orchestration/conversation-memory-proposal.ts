import {checkedProjectMemoryText,sha256} from '../shared/knowledge.ts';
import type {ConversationTurn} from '../shared/conversation-turns.ts';
import type {AgentConversationMemorySource} from '../shared/project-memory.ts';

export function projectMemoryProposalPrompt(text:string) {
  return 'The user has enabled project memory proposals for this turn. If the current user message contains a durable project decision, append one fenced project-memory-proposal JSON block with a single "quote" field containing an exact excerpt from this user message. A human will review the candidate. Use only the current user message as evidence.\n\nCurrent user message:\n'+text;
}

export function conversationMemoryProposal(conversationId:string,turn:ConversationTurn):AgentConversationMemorySource|undefined {
  if(turn.source!=='web'||turn.deliveryState!=='received'||turn.status!=='completed'||turn.recovery)return;
  const marker='\n```project-memory-proposal';
  const reply=turn.reply.startsWith(marker.slice(1))?'\n'+turn.reply:turn.reply;
  const start=reply.lastIndexOf(marker);
  if(start<0||reply.indexOf(marker)!==start||reply.length-start>16*1024)return;
  const match=/^\n```project-memory-proposal\r?\n([\s\S]+?)\r?\n```\s*$/.exec(reply.slice(start));
  if(!match)return;
  try{
    const value=JSON.parse(match[1]);
    if(!value||typeof value!=='object'||Array.isArray(value)||Object.keys(value).length!==1||typeof value.quote!=='string')return;
    const quote=checkedProjectMemoryText(value.quote);
    if(turn.text.includes(quote))return {kind:'conversation',conversationId,turnId:turn.id,role:'user',quote,
      digest:sha256(quote),proposedBy:turn.agentId};
  }catch{ /* Invalid envelopes leave the terminal conversation reply intact. */ }
}
