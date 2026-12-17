import type {AgentCatalog} from './agents.ts';

export type ProviderSelection={model?:string;effort?:string};

export function mergeAntigravityCatalog(discovered:AgentCatalog,live?:AgentCatalog):AgentCatalog{
  if(!live?.models.length)return live?.sessionDetails?{...discovered,sessionDetails:live.sessionDetails}:discovered;
  const options=new Map(discovered.models.map(model=>[model.id,model]));
  return {...live,
    models:live.models.map(model=>({...model,efforts:model.efforts??(model.id===live.defaultModel?undefined:options.get(model.id)?.efforts)})),
    discovery:{source:'session',candidates:[
      ...discovered.models.filter(model=>!live.models.some(item=>item.id===model.id))
        .map(({id,label})=>({id,label,availability:'cli-only' as const})),
      ...discovered.discovery?.candidates.filter(candidate=>!live.models.some(item=>item.id===candidate.id))??[],
    ]}};
}

// An empty effort explicitly selects the current model's default. Omission keeps a known setting.
export function providerSelection(catalog:AgentCatalog|undefined,choice:ProviderSelection,current?:ProviderSelection){
  const model=choice.model??current?.model??catalog?.defaultModel;
  const entry=catalog?.models.find(candidate=>candidate.id===model);
  const prior=catalog?.models.find(candidate=>candidate.id===current?.model);
  const inherited=model===current?.model?current?.effort:undefined;
  const effort=choice.effort===undefined
    ? inherited??(model===catalog?.defaultModel&&!current?.effort?catalog?.defaultEffort:undefined)
    : choice.effort||undefined;
  const missingModel=!!catalog&&!!(choice.model??current?.model)&&!entry;
  const priorEffortUnavailable=!!current?.effort&&!!prior&&
    (prior.efforts!==undefined||prior.id===catalog?.defaultModel)&&!prior.efforts?.includes(current.effort);
  const inheritedEffortRequiresChoice=choice.effort===undefined&&!!current?.effort&&
    (model===current.model?priorEffortUnavailable:!prior||priorEffortUnavailable);
  // For an alternate model whose levels were omitted, the native session verifies the selected level after switching models.
  const unavailableEffort=!!choice.effort&&!!entry&&!entry.efforts?.includes(choice.effort)
    &&(entry.efforts!==undefined||entry.id===catalog?.defaultModel);
  const missingEffort=!!catalog&&!!entry&&(inheritedEffortRequiresChoice||unavailableEffort);
  return {model,effort,entry,missingModel,missingEffort,missingEffortValue:missingEffort?(choice.effort??current?.effort):undefined,
    ready:!!catalog&&!missingModel&&!missingEffort};
}

export function verifiedProviderSelection<T extends ProviderSelection>(catalog:AgentCatalog,choice:T,current?:ProviderSelection):T{
  const resolved=providerSelection(catalog,choice,current);
  if(resolved.missingModel||resolved.missingEffort){
    throw Object.assign(new Error(resolved.missingModel
      ? 'Choose a model from the current provider catalog before sending.'
      : 'Choose a reasoning level or the model’s current default before sending.'),{
        code:resolved.missingModel?'CONVERSATION_MODEL_RESELECT':'CONVERSATION_EFFORT_RESELECT',statusCode:409,
      });
  }
  return {...choice,model:choice.model??current?.model,effort:choice.effort===''?undefined:choice.effort??(resolved.model===current?.model?current?.effort:undefined)};
}
