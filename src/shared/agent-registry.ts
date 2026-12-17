import type {AgentDescriptor,EditorAgent} from './agents.ts';
import {conversationOperations} from './conversation-turn-driver.ts';

export class AgentRegistry{
  readonly agents:Map<string,EditorAgent>;

  constructor(agents:EditorAgent[]){
    this.agents=new Map(agents.map(agent=>[agent.id,agent]));
  }

  get(id:string){return this.agents.get(id);}

  list():Promise<AgentDescriptor[]>{
    return Promise.all([...this.agents.values()].map(async agent=>{
      let available=false;
      try{available=await agent.available();}catch{ /* A failed probe affects only its own registration. */ }
      const driver=typeof agent.conversation==='object'?agent.conversation:undefined;
      return {id:agent.id,label:agent.label,view:agent.view,available,conversation:!!agent.conversation,configured:!!agent.commandIdentity,
        ...(agent.permissionModes&&{permissionModes:agent.permissionModes}),
        ...(available?{}:{reason:agent.unavailableReason??'Agent unavailable.'}),
        operations:conversationOperations(driver,agent,undefined,available)};
    }));
  }
}
