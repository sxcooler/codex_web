import type { AgentCatalog } from '../../shared/agents.ts';
import { AcpError, type Acp } from './acp.ts';
import {sessionMode} from './session-details.ts';

type Choice = { value: string; name: string };
type Select = { id: string; currentValue: string; options: Choice[] };
type ConfigRequest = (method: string, params: object) => ReturnType<Acp['request']>;
const text = (value: unknown): value is string =>
  typeof value === 'string' && value.trim() === value && value.length > 0 && value.length <= 256 && !/[\u0000-\u001f\u007f]/.test(value);

function selectOption(raw: unknown, category: string): Select | undefined {
  if (!Array.isArray(raw)) return;
  const matches = raw.filter(option => option?.type === 'select' && option.category === category);
  if (matches.length !== 1) return;
  const {id,currentValue,options} = matches[0];
  if (!text(id) || !text(currentValue) || !Array.isArray(options) || options.length > 256) return;
  const choices: Choice[] = options.flatMap(item => Array.isArray(item?.options) ? item.options : [item])
    .filter((item): item is Choice => text(item?.value) && text(item?.name)
      && (item.disabled!==true||item.value===currentValue)).slice(0, 256);
  if (!choices.some(choice=>choice.value===currentValue) || new Set(choices.map(choice=>choice.value)).size!==choices.length) return;
  return {id,currentValue,options:choices};
}

export class AcpSessionConfig {
  private options: unknown;
  private revision = 0;
  private modernModelSeen = false;
  private readonly sessionId: string;
  private readonly request: ConfigRequest;
  private readonly name: string;
  private readonly legacyModels?: {model?:string;models:AgentCatalog['models']};

  constructor(
    acp: Pick<Acp,'request'>,
    sessionId: string,
    initial: {configOptions?:unknown;models?:{currentModelId?:unknown;availableModels?:unknown}},
    request: ConfigRequest = acp.request.bind(acp),
    name = 'Antigravity',
  ) {
    this.update(initial.configOptions);
    this.sessionId = sessionId;
    this.request = request;
    this.name = name;
    const native=initial.models;
    if (text(native?.currentModelId) && Array.isArray(native.availableModels) && native.availableModels.length<=256) {
      const models=native.availableModels.filter(item=>text(item?.modelId)&&text(item?.name))
        .map(item=>({id:item.modelId as string,label:item.name as string}));
      if (new Set(models.map(item=>item.id)).size===models.length && models.some(item=>item.id===native.currentModelId)) {
        this.legacyModels={model:native.currentModelId,models};
      }
    }
  }

  update(configOptions: unknown) {
    this.options = configOptions;
    this.modernModelSeen ||= Array.isArray(configOptions) && configOptions.some(option=>option?.category==='model');
    this.revision++;
  }

  get selected(): {model?:string;effort?:string} {
    return {model:selectOption(this.options,'model')?.currentValue??(this.modernModelSeen?undefined:this.legacyModels?.model),
      effort:selectOption(this.options,'thought_level')?.currentValue};
  }

  get catalog(): AgentCatalog {
    const {model,effort} = this.selected;
    const efforts = selectOption(this.options,'thought_level')?.options.map(item=>item.value);
    const choices=selectOption(this.options,'model')?.options;
    const models = choices?.map(item=>({
      id:item.value, label:item.name, ...(item.value===model&&efforts?.length?{efforts}:{}),
    })) ?? (this.modernModelSeen?undefined:this.legacyModels?.models) ?? [];
    return {models, ...(model?{defaultModel:model}:{}), ...(effort?{defaultEffort:effort}:{})};
  }

  async selectPermissionMode(mode:string) {
    if(!selectOption(this.options,'mode')?.options.some(choice=>choice.value===mode))return false;
    await this.apply('mode',mode);
    return sessionMode(this.options);
  }

  async select(model?: string, effort?: string, allowUnreportedModel=false): Promise<{model?:string;effort?:string}> {
    if (model !== undefined && model!==this.selected.model) await this.apply('model',model);
    if (effort !== undefined) await this.apply('thought_level',effort);
    const selected=this.selected;
    if ((!selected.model&&!(allowUnreportedModel&&model===undefined&&effort===undefined)) || (model!==undefined&&selected.model!==model) || (effort!==undefined&&selected.effort!==effort)) {
      throw new Error(this.name+' did not confirm the selected model or thinking level.');
    }
    return {model:selected.model,effort:selected.effort};
  }

  private async apply(category:string,value:string) {
    if(category==='model'&&!this.modernModelSeen&&this.legacyModels){
      await this.applyLegacyModel(this.legacyModels,value);
      return;
    }
    const option=selectOption(this.options,category);
    if (!option?.options.some(choice=>choice.value===value)) throw new Error('The selected '+this.name+' '+(category==='mode'?'mode':'model or thinking level')+' is unavailable.');
    if (option.currentValue===value) return;
    const revision=this.revision;
    const result=await this.request('session/set_config_option',{sessionId:this.sessionId,configId:option.id,value});
    const acknowledged=selectOption(result?.configOptions,category);
    if (acknowledged?.id!==option.id || acknowledged.currentValue!==value) {
      throw new Error(this.name+' did not acknowledge the requested configuration.');
    }
    if (revision===this.revision) this.update(result.configOptions);
    else if (selectOption(this.options,category)?.currentValue!==value) {
      throw new Error('The '+this.name+' configuration changed while selecting it.');
    }
  }

  private async applyLegacyModel(legacy:NonNullable<AcpSessionConfig['legacyModels']>,modelId:string) {
    if(!legacy.models.some(model=>model.id===modelId))throw new Error('The selected '+this.name+' model is unavailable.');
    try{
      const result=await this.request('session/set_model',{sessionId:this.sessionId,modelId});
      if(!result||typeof result!=='object'||Array.isArray(result))throw new Error('Invalid ACP model acknowledgement');
      legacy.model=modelId;
    }catch(error){
      if(!(error instanceof AcpError)||![-32601,-32602].includes(error.code))legacy.model=undefined;
      throw new Error(this.name+' did not acknowledge the requested model.');
    }
  }
}
