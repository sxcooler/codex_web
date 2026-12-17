import {createRoot} from 'react-dom/client';
import {LocaleProvider,useLocale} from '../src/web/i18n/LocaleProvider.tsx';
import {PaneLayout} from '../src/web/PaneLayout.tsx';
import {Session} from '../src/web/SessionView.tsx';
import '../src/web/style.css';
const changed=async()=>{};
function Fixture(){
  const {setPreference}=useLocale();
  return <div style={{height:'100dvh',display:'flex',flexDirection:'column'}}>
    <div><button id="english" onClick={()=>setPreference('en')}>English</button><button id="chinese" onClick={()=>setPreference('zh-CN')}>中文</button></div>
    <PaneLayout className="shell">
      <div className="workspace">
        <div className="workspace-content" tabIndex={-1}>
          <Session id="i18n-test" onChanged={changed} onReleased={()=>{}} onNotificationHandled={()=>{}}/>
        </div>
      </div>
    </PaneLayout>
  </div>;
}
createRoot(document.getElementById('root')!).render(<LocaleProvider initial={{locale:'zh-CN',preference:'zh-CN',persisted:true}}><Fixture/></LocaleProvider>);
