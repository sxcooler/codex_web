import {createHash} from 'node:crypto';
import type {DatabaseSync} from 'node:sqlite';
import type {Projects} from '../projects.ts';

type Input=Parameters<Projects['create']>[0]&{clientRequestId?:string};
type Receipt={fingerprint:string;projectId:string|null};

export class ProjectCreation {
  private db:DatabaseSync;
  private projects:Projects;
  constructor(db:DatabaseSync,projects:Projects){
    this.db=db;this.projects=projects;
    db.exec('CREATE TABLE IF NOT EXISTS web_project_creations (requestId TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, projectId TEXT)');
  }
  has(key:string){return !!this.db.prepare('SELECT 1 FROM web_project_creations WHERE requestId=?').get(key);}
  async create(input:Input){
    const key=input.clientRequestId;
    if(!key)return this.projects.create(input);
    const fingerprint=createHash('sha256').update(JSON.stringify(Object.entries(input)
      .filter(([field])=>field!=='recoverCreation').sort(([a],[b])=>a.localeCompare(b)))).digest('hex');
    const existing=this.db.prepare('SELECT fingerprint,projectId FROM web_project_creations WHERE requestId=?').get(key) as Receipt|undefined;
    if(existing){
      if(existing.fingerprint!==fingerprint)throw Object.assign(new Error('Project creation request changed.'),{statusCode:409,code:'PROJECT_ERROR'});
      if(!existing.projectId)throw Object.assign(new Error('Project creation is in progress or its result is unknown. Check the workspace before retrying.'),{statusCode:409,code:'PROJECT_ERROR'});
      return this.projects.resolve(existing.projectId);
    }
    this.db.prepare('INSERT INTO web_project_creations (requestId,fingerprint) VALUES (?,?)').run(key,fingerprint);
    try{
      const project=await this.projects.create(input);
      this.db.prepare('UPDATE web_project_creations SET projectId=? WHERE requestId=?').run(project.id,key);
      return project;
    }catch(error){
      if((error as {code?:string}).code==='PROJECT_ERROR'&&!(error as {partial?:unknown}).partial)
        this.db.prepare('DELETE FROM web_project_creations WHERE requestId=? AND projectId IS NULL').run(key);
      throw error;
    }
  }
}
