// Digital Senior Benefits CRM client (MCP over HTTP, JSON-RPC).
// Shared by the my-policy functions. Works with several CRM accounts: pass the
// account's API token, or leave it out to use DSB_MCP_TOKEN.
// DSB_MCP_URL is optional.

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

// One MCP session per token, reused while the function container is warm.
const sessions = new Map();
function sessionFor(token) {
  if (!sessions.has(token)) sessions.set(token, { id: null, initialized: false });
  return sessions.get(token);
}

async function mcpPost(token, payload) {
  const s = sessionFor(token);
  const h = {
    'Content-Type': 'application/json',
    'Accept': 'application/json, text/event-stream',
    'Authorization': `Bearer ${token}`
  };
  if (s.id) h['Mcp-Session-Id'] = s.id;
  const res = await fetch(MCP_URL, { method: 'POST', headers: h, body: JSON.stringify(payload) });
  const sid = res.headers.get('mcp-session-id');
  if (sid) s.id = sid;
  if (res.status === 202) return null; // notification accepted
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    const err = new Error(`CRM HTTP ${res.status}: ${body.slice(0, 200)}`);
    err.status = res.status;
    throw err;
  }
  return parseMcpResponse(res);
}

async function mcpInit(token) {
  const s = sessionFor(token);
  if (s.initialized) return;
  await mcpPost(token, {
    jsonrpc: '2.0', id: 1, method: 'initialize',
    params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'alpine-fairview-my-policy', version: '1.0.0' } }
  });
  await mcpPost(token, { jsonrpc: '2.0', method: 'notifications/initialized' });
  s.initialized = true;
}

async function callTool(name, args, token, retried = false) {
  token = String(token || process.env.DSB_MCP_TOKEN || '').trim();
  if (!token) throw new Error('No CRM token configured');
  await mcpInit(token);
  let msg;
  try {
    msg = await mcpPost(token, { jsonrpc: '2.0', id: Date.now(), method: 'tools/call', params: { name, arguments: args } });
  } catch (err) {
    // Expired or refused MCP session: start a fresh one once.
    const s = sessionFor(token);
    if (!retried && [400, 401, 403, 404, 409].includes(err.status)) {
      s.id = null; s.initialized = false;
      return callTool(name, args, token, true);
    }
    throw err;
  }
  if (msg.error) {
    // Session-level errors come back as JSON-RPC errors: retry once on a new session.
    const s = sessionFor(token);
    if (!retried && /session/i.test(msg.error.message || '')) {
      s.id = null; s.initialized = false;
      return callTool(name, args, token, true);
    }
    throw new Error(`CRM error: ${msg.error.message || JSON.stringify(msg.error)}`);
  }
  const result = msg.result || {};
  if (result.structuredContent) return result.structuredContent;
  const text = (result.content || []).filter((c) => c.type === 'text').map((c) => c.text).join('');
  const data = JSON.parse(text);
  if (result.isError || data.success === false) throw new Error(`CRM tool ${name} failed: ${text.slice(0, 200)}`);
  return data;
}

module.exports = { callTool, parseMcpResponse };
