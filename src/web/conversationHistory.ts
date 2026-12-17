export type HistoryCursor={value?:string;anchor?:string};
type Positioned<T>={turns:T[];window?:{positions:number[]}};

export function rememberTurnPositions<T extends {id:string}>(known:Map<string,number>,page:Positioned<T>){
  page.window?.positions?.forEach((position,index)=>{
    const turn=page.turns[index];
    if(turn&&Number.isSafeInteger(position))known.set(turn.id,position);
  });
}

export function mergeLocatedTurns<T extends {id:string}>(saved:T[],located:Positioned<T>,known:Map<string,number>,stale=false){
  const turns=new Map(saved.map(turn=>[turn.id,turn]));
  rememberTurnPositions(known,located);
  for(const turn of located.turns)if(!stale||!turns.has(turn.id))turns.set(turn.id,turn);
  return [...turns.values()].sort((left,right)=>(known.get(left.id)??0)-(known.get(right.id)??0));
}

export function mergeLatestTurns<T extends {id:string}>(saved:T[],head:T[]){
  const incoming=new Set(head.map(turn=>turn.id));
  return {
    overlaps:saved.some(turn=>incoming.has(turn.id)),
    turns:[...saved.filter(turn=>!incoming.has(turn.id)),...head],
  };
}

export function insertEarlierTurns<T extends {id:string}>(saved:T[],earlier:T[],anchor?:string,stale=false){
  const incoming=new Set(earlier.map(turn=>turn.id));
  const retained=saved.filter(turn=>!incoming.has(turn.id));
  const at=Math.max(0,retained.findIndex(turn=>turn.id===anchor));
  if(stale){
    const known=new Map(saved.map(turn=>[turn.id,turn]));
    earlier=earlier.map(turn=>known.get(turn.id)??turn);
  }
  return [...retained.slice(0,at),...earlier,...retained.slice(at)];
}
