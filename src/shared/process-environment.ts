export function childEnvironment():NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(process.env).filter(([name])=>!name.toUpperCase().startsWith('HARNESS_MCP_')));
}
