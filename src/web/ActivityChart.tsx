import {useEffect,useRef} from 'react';
import {awaitsUser,isFinished,type ActivityRow,type ActivityState} from '../harness.ts';
import {useLocale} from './i18n/LocaleProvider.tsx';

const color=(state:ActivityState)=>awaitsUser(state)?'#ffcb62':state==='running'||state==='completed'?'#82d9b4':
  state==='failed'?'#f3a9a9':'#a3b6c6';

// The canvas is just the chart. Session identity, state, time and actions are native DOM controls.
export function ActivityChart({row,members,minutes,now}:{row:ActivityRow;members?:ActivityRow[];minutes:number;now:number}){
  const ref=useRef<HTMLCanvasElement>(null);
  const {t}=useLocale();
  useEffect(()=>{
    const canvas=ref.current!;
    const ctx=canvas.getContext('2d');
    if(!ctx)return;
    let visible=false;
    function draw(){
      if(!visible||!ctx)return;
      const w=canvas.clientWidth,h=canvas.clientHeight;
      if(!w||!h)return;
      const scale=Math.min(2,window.devicePixelRatio);
      canvas.width=Math.round(w*scale);canvas.height=Math.round(h*scale);
      ctx.scale(scale,scale);
      const width=w-16,y=h/2;
      const x=(at:number)=>8+width*Math.max(0,Math.min(1,1-(now-at)/(minutes*60_000)));
      const line=(x1:number,y1:number,x2:number,y2:number,stroke:string,size:number,dashed=false)=>{
        ctx.setLineDash(dashed?[3,4]:[]);ctx.strokeStyle=stroke;ctx.lineWidth=size;
        ctx.beginPath();ctx.moveTo(x1,y1);ctx.lineTo(x2,y2);ctx.stroke();
      };
      for(let tick=0;tick<=6;tick++){
        const at=8+width*tick/6;
        line(at,0,at,h,tick===6?'#619e88':'#414b50',1,tick!==6);
      }
      if(members||minutes>60){
        // Superimpose actual spans, without connecting unrelated branches or bridging idle days.
        const marks=new Map<number,ActivityState>();
        for(const task of members??[row]){
          const end=isFinished(task.state)?task.updatedAt:now;
          if(end<now-minutes*60_000)continue;
          for(const [i,event] of task.events.entries()){
            const next=task.events[i+1];
            const right=x(next?.at??end);
            if(!isFinished(event.state)&&right>0&&event.at<now)
              line(x(event.at),y,right,y,color(event.state),3,event.state==='unknown'||event.state==='queued');
            if(event.at<now-minutes*60_000)continue;
            const column=Math.round(x(event.at)/3)*3;
            if(!marks.has(column))marks.set(column,event.state);
          }
        }
        for(const [column,state] of marks)line(column,y-5,column,y+5,color(state),2);
        return;
      }
      const events=row.events;
      for(const [i,event] of events.entries()){
        const left=x(event.at),right=x(events[i+1]?.at??(isFinished(row.state)?event.at:now));
        const stroke=color(event.state);
        if(!isFinished(event.state)&&right>left)line(left,y,right,y,stroke,2,event.state==='unknown'||event.state==='queued');
        if(event.at>=now-minutes*60_000){
          if(event.state==='unknown'){
            ctx.fillStyle=stroke;
            ctx.beginPath();ctx.moveTo(left,y-6);ctx.lineTo(left+6,y);ctx.lineTo(left,y+6);ctx.lineTo(left-6,y);ctx.fill();
          }else line(left,y-5,left,y+5,stroke,1.75);
        }
        if(event.step&&event.state==='running'){
          const text=t(`activity.step.${event.step}`);
          ctx.font='12px system-ui';
          const size=ctx.measureText(text).width+18;
          if(right-left>=size+16){
            ctx.setLineDash([]);ctx.fillStyle='#1c2c27';ctx.strokeStyle=stroke;ctx.lineWidth=1;
            ctx.beginPath();ctx.roundRect((left+right-size)/2,y-10,size,20,6);ctx.fill();ctx.stroke();
            ctx.fillStyle='#ecf5ef';ctx.textBaseline='middle';ctx.textAlign='center';ctx.fillText(text,(left+right)/2,y);
          }
        }
      }
      if(isFinished(row.state)&&row.updatedAt<now-minutes*60_000)return;
      const end=x(isFinished(row.state)?row.updatedAt:now);
      ctx.fillStyle=color(row.state);
      ctx.beginPath();
      if(awaitsUser(row.state))ctx.rect(end-5,y-5,10,10);
      else if(row.state==='unknown'){ctx.moveTo(end-6,y);ctx.lineTo(end,y-6);ctx.lineTo(end+6,y);ctx.lineTo(end,y+6);ctx.closePath();}
      else ctx.arc(end,y,5,0,Math.PI*2);
      ctx.fill();
    }
    const size=new ResizeObserver(draw);
    const viewport=new IntersectionObserver(entries=>{visible=entries[0].isIntersecting;draw();});
    size.observe(canvas);viewport.observe(canvas);
    return ()=>{size.disconnect();viewport.disconnect();};
  },[row,members,minutes,now,t]);
  return <canvas className="activity-chart" ref={ref} aria-hidden/>;
}
