// Google PreToolUse delegates review tools to the per-run gateway, which enforces its allowlist.
const server = 'codex_web_harness';
const prefix = 'mcp_' + server + '_';
let input = '', bytes = 0, allowed = false;
try {
  for await (const chunk of process.stdin) {
    bytes += chunk.length;
    if (bytes > 1024 * 1024) break;
    input += chunk.toString('utf8');
  }
  if (bytes <= 1024 * 1024) {
    const { toolCall } = JSON.parse(input);
    const name = toolCall.name;
    const tool = name === 'call_mcp_tool' && toolCall.args?.ServerName === server
      ? toolCall.args.ToolName : typeof name === 'string' && name.startsWith(prefix) ? name.slice(prefix.length) : undefined;
    allowed = typeof tool === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(tool);
  }
} catch { /* Missing or malformed hook input must produce a real denial response. */ }
process.stdout.write(JSON.stringify(allowed ? {decision:'allow'} : {decision:'deny',reason:'Use the scoped Harness gateway for this review.'})+'\n');
