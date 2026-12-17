import type {EditorSessionDetails} from '../../shared/agents.ts';

const safeText=(value:unknown,limit:number)=>typeof value==='string'&&value.trim()&&!/[\x00-\x1f\x7f]/.test(value)
  ?value.trim().slice(0,limit):undefined;

export function sessionTitle(value:unknown){
  return safeText(value,200);
}

export function sessionMode(config:unknown,reported?:unknown):EditorSessionDetails['mode']{
  if(reported&&typeof reported==='object'){
    const {currentModeId,availableModes}=reported as {currentModeId:unknown;availableModes:unknown};
    if(!Array.isArray(config)||!config.some(option=>option?.category==='mode'))
      return validateMode(currentModeId,availableModes);
  }
  if(!Array.isArray(config))return;
  const modes=config.filter(option=>option?.type==='select'&&option.category==='mode');
  if(modes.length!==1)return;
  const option=modes[0];
  return validateMode(option.currentValue,Array.isArray(option.options)&&option.options.length<=32?option.options
    .map((item:unknown)=>item&&typeof item==='object'?{...item,id:'value' in item?item.value:undefined}:item):undefined);
}

function validateMode(current:unknown,options:unknown){
  const selected=safeText(current,128);
  if(!selected||!Array.isArray(options)||!options.length||options.length>32)return;
  const available=options.flatMap(option=>{
    const id=safeText(option?.id,128),label=safeText(option?.name,128);
    return id&&label?[{id,label,description:safeText(option.description,400)}]:[];
  });
  if(available.length===options.length&&new Set(available.map(mode=>mode.id)).size===available.length&&
    available.some(mode=>mode.id===selected))return {selected,available};
}

export function sessionCommands(value:unknown):EditorSessionDetails['commands']{
  if(!Array.isArray(value)||value.length>128)return;
  const commands=value.flatMap(item=>typeof item?.name==='string'&&/^[a-zA-Z][a-zA-Z0-9_.:-]{0,79}$/.test(item.name)
    ?[{name:item.name as string,description:safeText(item.description,500)}]:[]);
  return [...new Map(commands.map(command=>[command.name,command])).values()];
}
