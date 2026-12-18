// Digital Senior Benefits CRM client (MCP over HTTP, JSON-RPC).
// Shared by the my-policy functions. Needs DSB_MCP_TOKEN (and optional DSB_MCP_URL).

const MCP_URL = (process.env.DSB_MCP_URL || 'https://mcp-api.crm.digitalseniorbenefits.com/').trim();


async function parseMcpResponse(res) {
  const type = res.headers.get('content-type') || '';
  const text = await res.text();
  if (type.includes('text/event-stream')) {
    // Take the last "data:" JSON message from the SSE stream.
    const datas = text.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim());
    for (let i = datas.length - 1; i >= 0; i--) {
      try { return JSON.parse(datas[i]); } catch (_) { /* keep looking */ }
    }
    throw new Error('Unreadable CRM response');
  }
  return JSON.parse(text);
}

let mcpSessionId = null; // reused while the function container is warm

async function mcpPost(payload) {
  const token = (process.env.DSB_MCP_TOKEN || '').trim();
  if (!token) throw new Error('DSB_MCP_TOKEN is not set');
  const h = {
    'Content-Type': 'application/json',
    'Accept': 'application/json, text/event-stream',
    'Authorization': `Bearer ${token}`
  };
  if (mcpSessionId) h['Mcp-Session-Id'] = mcpSessionId;
  const res = await fetch(MCP_URL, { method: 'POST', headers: h, body: JSON.stringify(payload) });
  const sid = res.headers.get('mcp-session-id');
  if (sid) mcpSessionId = sid;
  if (res.status === 202) return null; // notification accepted
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    const err = new Error(`CRM HTTP ${res.status}: ${body.slice(0, 200)}`);
    err.status = res.status;
    throw err;
  }
  return parseMcpResponse(res);
}

let initialized = false;
async function mcpInit() {
  if (initialized) return;
  await mcpPost({
    jsonrpc: '2.0', id: 1, method: 'initialize',
    params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'alpine-fairview-my-policy', version: '1.0.0' } }
  });
  await mcpPost({ jsonrpc: '2.0', method: 'notifications/initialized' });
  initialized = true;
}

async function callTool(name, args, retried = false) {
  await mcpInit();
  let msg;
  try {
    msg = await mcpPost({ jsonrpc: '2.0', id: Date.now(), method: 'tools/call', params: { name, arguments: args } });
  } catch (err) {
    // Expired MCP session: start a fresh one once.
    if (!retried && (err.status === 404 || err.status === 400) && mcpSessionId) {
      mcpSessionId = null; initialized = false;
      return callTool(name, args, true);
    }
    throw err;
  }
  if (msg.error) throw new Error(`CRM error: ${msg.error.message || JSON.stringify(msg.error)}`);
  const result = msg.result || {};
  if (result.structuredContent) return result.structuredContent;
  const text = (result.content || []).filter((c) => c.type === 'text').map((c) => c.text).join('');
  const data = JSON.parse(text);
  if (result.isError || data.success === false) throw new Error(`CRM tool ${name} failed: ${text.slice(0, 200)}`);
  return data;
}

module.exports = { callTool, parseMcpResponse };
