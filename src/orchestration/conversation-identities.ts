import {randomUUID} from 'node:crypto';
import type {DatabaseSync,StatementSync} from 'node:sqlite';

export type ConversationSource='native'|'editor';
export type ConversationAlias={source:ConversationSource;scope:string;sourceId:string;agentId:string};
export type ConversationIdentity=ConversationAlias&{conversationId:string};

export const validConversationId=(id:string)=>/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(id);
export const validConversationSourceId=(id:string)=>/^[a-zA-Z0-9-]{1,120}$/.test(id);
export const conversationDataKey=(conversationId:string)=>'web:'+conversationId;

export class ConversationIdentities{
  onBound?:(identities:ConversationIdentity[])=>void;
  private readonly db:DatabaseSync;
  private readonly byId:StatementSync;
  private readonly byAlias:StatementSync;
  private readonly insert:StatementSync;

  constructor(db:DatabaseSync){
    this.db=db;
    db.exec(`CREATE TABLE IF NOT EXISTS conversation_identities(
      conversationId TEXT PRIMARY KEY NOT NULL,
      source TEXT NOT NULL CHECK(source IN ('native','editor')),
      scope TEXT NOT NULL CHECK(length(scope)>0),
      sourceId TEXT NOT NULL CHECK(length(sourceId)>0),
      agentId TEXT NOT NULL CHECK(length(agentId)>0),
      UNIQUE(source,scope,sourceId)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS conversation_identities_source ON conversation_identities(source,sourceId)`);
    this.byId=db.prepare('SELECT * FROM conversation_identities WHERE conversationId=?');
    this.byAlias=db.prepare('SELECT * FROM conversation_identities WHERE source=? AND scope=? AND sourceId=?');
    this.insert=db.prepare(`INSERT INTO conversation_identities(conversationId,source,scope,sourceId,agentId)
      VALUES(?,?,?,?,?) ON CONFLICT(source,scope,sourceId) DO NOTHING`);
  }

  findById(id:string):ConversationIdentity|null{
    const row=this.byId.get(id) as ConversationIdentity|undefined;
    return row?{...row}:null;
  }

  findByAlias(source:ConversationSource,scope:string,sourceId:string):ConversationIdentity|null{
    const row=this.byAlias.get(source,scope,sourceId) as ConversationIdentity|undefined;
    return row?{...row}:null;
  }

  hasSourceId(source:ConversationSource,sourceId:string){
    return !!this.db.prepare('SELECT 1 FROM conversation_identities WHERE source=? AND sourceId=? LIMIT 1').get(source,sourceId);
  }

  bindBatch(aliases:readonly ConversationAlias[]):ConversationIdentity[]{
    if(!aliases.length)return [];
    if(aliases.some(({source,scope,sourceId,agentId})=>
      (source!=='native'&&source!=='editor')||!scope||scope.includes('\0')||!validConversationSourceId(sourceId)||!agentId)){
      throw new Error('Invalid conversation alias');
    }
    const identities=aliases.map(alias=>this.matchAlias(alias));
    if(identities.every(identity=>identity!==null))return identities;
    const inserted:ConversationIdentity[]=[];
    this.db.exec('BEGIN IMMEDIATE');
    try{
      const bound=aliases.map((alias,index)=>{
        const identity=identities[index]??this.matchAlias(alias);
        if(identity)return identity;
        const conversationId=randomUUID();
        const {source,scope,sourceId,agentId}=alias;
        this.insert.run(conversationId,source,scope,sourceId,agentId);
        const created={conversationId,source,scope,sourceId,agentId};
        inserted.push(created);
        return created;
      });
      this.db.exec('COMMIT');
      if(inserted.length&&this.onBound)queueMicrotask(()=>this.onBound?.(inserted));
      return bound;
    }catch(error){
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  private matchAlias({source,scope,sourceId,agentId}:ConversationAlias){
    const identity=this.findByAlias(source,scope,sourceId);
    if(identity&&identity.agentId!==agentId)throw new Error('Conversation alias changed agent');
    return identity;
  }
}
