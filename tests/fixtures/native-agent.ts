// Native account usage is served by /api/account/usage even when the adapter has no usage callback.
export const nativeAgent={id:'codex',label:'Codex',view:'native',available:true,conversation:true,operations:{
  models:{state:'supported'},nativeSettings:{state:'supported'},usage:{state:'unsupported',reason:'not-declared'},
}};
