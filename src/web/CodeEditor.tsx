import {useLayoutEffect,useRef} from 'react';
import {basicSetup} from 'codemirror';
import {Compartment,EditorState,Prec} from '@codemirror/state';
import {EditorView,keymap,runScopeHandlers} from '@codemirror/view';
import {indentUnit} from '@codemirror/language';
import {indentWithTab,redo,undo} from '@codemirror/commands';
import {openSearchPanel} from '@codemirror/search';
import {oneDark} from '@codemirror/theme-one-dark';
import {javascript} from '@codemirror/lang-javascript';
import {json} from '@codemirror/lang-json';
import {markdown} from '@codemirror/lang-markdown';
import {html} from '@codemirror/lang-html';
import {css} from '@codemirror/lang-css';
import {python} from '@codemirror/lang-python';
import {useLocale} from './i18n/LocaleProvider.tsx';
import {sourceLanguageFor} from './SourcePreview.tsx';

function languageFor(path:string){
  const ext=path.toLowerCase().split('.').at(-1);
  switch(ext){
    case 'js':case 'mjs':case 'cjs':case 'jsx':case 'ts':case 'mts':case 'cts':case 'tsx':
      return javascript({typescript:['ts','mts','cts','tsx'].includes(ext),jsx:ext==='jsx'||ext==='tsx'});
    case 'json':case 'webmanifest':return json();
    case 'md':case 'markdown':return markdown();
    case 'html':case 'htm':return html();
    case 'css':return css();
    case 'py':return python();
    default:return [];
  }
}

const chinese={Find:'查找',Replace:'替换',next:'下一个',previous:'上一个',all:'全部',replace:'替换','replace all':'全部替换',
  'match case':'区分大小写',regexp:'正则表达式','by word':'全字匹配',close:'关闭',Search:'查找','Fold line':'折叠行','Unfold line':'展开行',
  'Go to line':'转到行',go:'转到','current match':'当前匹配','on line':'位于行','No matches':'没有匹配项',
  'Replace all':'全部替换','Replace next':'替换下一个','replaced $ matches':'已替换 $ 处','replaced match on line $':'已替换第 $ 行的匹配项'};
const phrases=new Compartment();
const shortcuts={undo:'z',redo:'Shift-z',find:'f',save:'s',close:'Shift-e'} as const;
type EditorAction=keyof typeof shortcuts;
const icons={
  undo:'M9 5 4 10l5 5M4 10h9a6 6 0 0 1 6 6v2',
  redo:'m15 5 5 5-5 5M20 10h-9a6 6 0 0 0-6 6v2',
  find:'M15 10a5 5 0 1 1-10 0 5 5 0 0 1 10 0Zm-1.5 3.5L20 20'
};
type EditorProps={
  path:string;initialText:string;dirty:boolean;saving:boolean;
  onChange:(text:string)=>void;onSave:()=>void;onFinish:()=>void;
};
export default function CodeEditor({path,initialText,dirty,saving,onChange,onSave,onFinish}:EditorProps){
  const {locale,t}=useLocale(),host=useRef<HTMLDivElement>(null),view=useRef<EditorView|null>(null);
  const start=useRef(initialText),callbacks=useRef({onChange,onSave,onFinish});
  useLayoutEffect(()=>{callbacks.current={onChange,onSave,onFinish};},[onChange,onSave,onFinish]);
  const run=(action:EditorAction,editor:EditorView)=>{
    switch(action){
      case 'undo': undo(editor);editor.focus();break;
      case 'redo': redo(editor);editor.focus();break;
      case 'find': openSearchPanel(editor);break;
      case 'save': callbacks.current.onSave();break;
      case 'close': callbacks.current.onFinish();break;
    }
    return true;
  };
  const languageSettings=()=>[EditorState.phrases.of(locale==='en'?{}:chinese),EditorView.contentAttributes.of({'aria-label':t('editor.label'),'aria-multiline':'true',spellcheck:'false'})];
  useLayoutEffect(()=>{
    const commands=(Object.keys(shortcuts) as EditorAction[]).map(action=>({
      key:'Mod-'+shortcuts[action],run:(editor:EditorView)=>run(action,editor),preventDefault:true,
      scope:action==='undo'||action==='redo'?'editor editor-controls':'editor editor-controls search-panel'
    }));
    const filename=path.split('/').at(-1)!.toLowerCase();
    const sourceLanguage=sourceLanguageFor(path);
    const wrap=sourceLanguage==='markdown'||(!sourceLanguage&&(/\.(txt|text|log)$/.test(filename)||!filename.includes('.')));
    const editor=new EditorView({parent:host.current!,state:EditorState.create({doc:start.current,extensions:[
      basicSetup,oneDark,languageFor(path),wrap?EditorView.lineWrapping:[],indentUnit.of('  '),phrases.of(languageSettings()),
      Prec.high(keymap.of([...commands,{win:'Ctrl-y',linux:'Ctrl-y',scope:'editor editor-controls',run:()=>true},indentWithTab])),
      EditorView.updateListener.of(update=>{if(update.docChanged)callbacks.current.onChange(update.state.doc.toString());})
    ]})});
    const shell=host.current?.closest('dialog');
    const controls=(event:KeyboardEvent)=>{
      if(event.defaultPrevented||event.isComposing||event.keyCode===229||!(event.target instanceof Node))return;
      const inside=editor.dom.contains(event.target);
      if(event.key==='Escape'&&!shell?.querySelector(':popover-open')){
        const closeDialog=editor.dom.querySelector<HTMLButtonElement>('.cm-dialog-close');
        if(closeDialog){event.preventDefault();closeDialog.click();return;}
        if(!inside&&editor.dom.querySelector('.cm-panel,.cm-tooltip-autocomplete')&&runScopeHandlers(editor,event,'editor')){
          event.preventDefault();
          return;
        }
      }
      if(inside)return;
      if(runScopeHandlers(editor,event,'editor-controls'))event.preventDefault();
    };
    shell?.addEventListener('keydown',controls);
    view.current=editor;
    if(!shell?.querySelector('.editor-tree-separator:focus'))editor.focus();
    return()=>{shell?.removeEventListener('keydown',controls);view.current=null;editor.destroy();};
  },[path]);
  useLayoutEffect(()=>{view.current?.dispatch({effects:phrases.reconfigure(languageSettings())});},[locale]);
  const apple=/Mac|iPhone|iPad|iPod/.test(navigator.platform);
  const button=(action:EditorAction)=>{
    const name=t(`editor.${action}`),suffix=shortcuts[action].replace(/[a-z]$/,key=>key.toUpperCase()).replace('-','+');
    const hint=name+' ('+(apple?'Cmd':'Ctrl')+'+'+suffix+')';
    const icon=action==='save'||action==='close'?null:icons[action];
    const control=<button type="button" className={icon?'editor-icon':undefined} aria-label={name} title={hint}
      aria-keyshortcuts={(apple?'Meta':'Control')+'+'+suffix} disabled={action==='save'&&(!dirty||saving)}
      onClick={()=>{if(view.current)run(action,view.current);}}>{icon?<svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d={icon}/></svg>:name}</button>;
    return action==='save'?<span className="editor-save" title={hint}>{control}</span>:control;
  };
  return <div className="workspace-editor">
    <div className="editor-tools">
      <div className="editor-buttons">{button('undo')}{button('redo')}{button('find')}</div>
      <span role="status">{t(saving?'editor.saving':dirty?'editor.dirty':'editor.saved')}</span>
      <div className="editor-buttons">{button('save')}{button('close')}</div>
    </div>
    <div className="code-editor-host" ref={host}/>
  </div>;
}
