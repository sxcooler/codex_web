import { harnessArtifacts, type HarnessRun } from '../harness.ts';
import { harnessApi } from './harnessProject.tsx';
import { useLocale } from './i18n/LocaleProvider.tsx';

export function HarnessArtifacts({projectId,taskId,run}:{projectId:string;taskId:string;run:HarnessRun}) {
  const {t}=useLocale(), files=harnessArtifacts(run);
  if (!files.length) return null;
  const prefix='/api'+harnessApi(projectId)+'/tasks/'+encodeURIComponent(taskId)+'/runs/'+encodeURIComponent(run.id)+'/artifacts/';
  return <div>
    <h5>{t('harness.artifacts')}</h5>
    <ul>{files.map(file=><li key={file.name}><a href={prefix+encodeURIComponent(file.name)} download={file.name}>{file.name}</a></li>)}</ul>
  </div>;
}
