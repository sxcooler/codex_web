import {isDeepStrictEqual} from 'node:util';

const isObject=(value:unknown):value is Record<string,any>=>value!==null&&typeof value==='object'&&!Array.isArray(value);

export function editorForm(params:any){
  const schema=params?.requestedSchema;
  if(params?.mode!=='form'||typeof params.message!=='string'||!params.message.trim()||params.message.length>2048
    ||schema?.type!=='object'||!isObject(schema.properties)||Buffer.byteLength(JSON.stringify(schema))>16384
    ||Object.keys(schema).some(k=>!['$schema','type','properties','required','additionalProperties','title','description'].includes(k))
    ||schema.additionalProperties!==undefined&&typeof schema.additionalProperties!=='boolean')return;
  const fields=Object.entries(schema.properties);
  if(fields.length>24||schema.required!==undefined&&(!Array.isArray(schema.required)
    ||!schema.required.every((key:unknown)=>typeof key==='string'&&Object.hasOwn(schema.properties,key))))return;
  for(const [key,field] of fields){
    if(!key||key.length>128||Object.hasOwn(Object.prototype,key)||key==='prototype'||!isObject(field)
      ||!['boolean','integer','number','string'].includes(field.type)
      ||Object.keys(field).some(k=>!['type','title','description','enum','minimum','maximum','minLength','maxLength','default'].includes(k)))return;
    if([field.title,field.description].some(v=>v!==undefined&&typeof v!=='string')
      ||[field.minimum,field.maximum].some(v=>v!==undefined&&!Number.isFinite(v))
      ||[field.minLength,field.maxLength].some(v=>v!==undefined&&(!Number.isSafeInteger(v)||v<0))
      ||field.enum!==undefined&&(field.type!=='string'||!Array.isArray(field.enum)||!field.enum.length
        ||field.enum.some((v:unknown)=>typeof v!=='string'||v.length<field.minLength||v.length>field.maxLength))
      ||field.minimum>field.maximum||field.minLength>field.maxLength
      ||field.default!==undefined&&!validateMcpValue(field,field.default))return;
  }
  return {mode:'form',message:params.message as string,requestedSchema:schema};
}

export function validateMcpValue(schema: any, value: any): boolean {
  if (!isObject(schema)) return false;
  if (Array.isArray(schema.enum)) return schema.enum.some((choice: any) => isDeepStrictEqual(choice, value));
  if (schema.type === 'string') return typeof value === 'string' && (schema.minLength === undefined || value.length >= schema.minLength) && (schema.maxLength === undefined || value.length <= schema.maxLength);
  if (schema.type === 'number') return typeof value === 'number' && Number.isFinite(value) && (schema.minimum === undefined || value >= schema.minimum) && (schema.maximum === undefined || value <= schema.maximum);
  if (schema.type === 'integer') return Number.isInteger(value) && (schema.minimum === undefined || value >= schema.minimum) && (schema.maximum === undefined || value <= schema.maximum);
  if (schema.type === 'boolean') return typeof value === 'boolean';
  if (schema.type !== 'object' || !isObject(value) || !isObject(schema.properties)) return false;
  const required = Array.isArray(schema.required) ? schema.required : [];
  if (!required.every((key: unknown) => typeof key === 'string' && Object.hasOwn(value, key))) return false;
  if (!Object.keys(value).every((key) => Object.hasOwn(schema.properties, key))) return false;
  return Object.entries(value).every(([key, child]) => validateMcpValue(schema.properties[key], child));
}
