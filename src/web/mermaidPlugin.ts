import mermaid,{type MermaidConfig} from 'mermaid';
import type {DiagramPlugin} from 'streamdown';

const instance:ReturnType<DiagramPlugin['getMermaid']>={
  initialize(config:MermaidConfig){
    mermaid.initialize({startOnLoad:false,theme:'default',securityLevel:'strict',fontFamily:'monospace',suppressErrorRendering:true,...config});
  },
  async render(id,source){
    // A separate attached host keeps SVG measurement out of page layout, including queued renders.
    const host=document.createElement('div');
    host.className='mermaid-measure';
    host.setAttribute('aria-hidden','true');
    document.body.append(host);
    try{return await mermaid.render(id,source,host);}
    finally{host.remove();}
  },
};

export const mermaidPlugin:DiagramPlugin={
  name:'mermaid',type:'diagram',language:'mermaid',
  getMermaid(config?:MermaidConfig){
    instance.initialize(config??{});
    return instance;
  },
};
