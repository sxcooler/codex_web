import {createContext,useContext} from 'react';
import {conversationTransport,type RestrictedConversation} from './conversationIdentity.ts';

export const ConversationScope=createContext<ReturnType<typeof conversationTransport>&{onRestricted?:(entry:RestrictedConversation)=>void}>(conversationTransport());
export const useConversationScope=()=>useContext(ConversationScope);
