import test from 'node:test';
import assert from 'node:assert/strict';
import { McpClient } from '../src/mcp.js';
import { discover, discoverHalden } from '../src/discovery.js';

test('MCP client initializes, keeps session, negotiates version and reads paginated tools', async () => {
  const seen = [];
  const mockFetch = async (url, options) => {
    const body = JSON.parse(options.body);
    seen.push({ url, options, body });
    if (body.method === 'initialize') return Response.json({
      jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-03-26' }
    }, { headers: { 'mcp-session-id': 'session' } });
    if (body.method === 'notifications/initialized') return new Response(null, { status: 202 });
    const result = body.params.cursor
      ? { tools: [{ name: 'b' }] }
      : { tools: [{ name: 'a' }], nextCursor: 'next' };
    return new Response(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: body.id, result })}\n\n`, {
      headers: { 'content-type': 'text/event-stream' }
    });
  };
  const client = new McpClient('https://example.test/mcp', 'secret', { fetchImpl: mockFetch });
  await client.connect();
  assert.deepEqual((await client.listTools()).map(tool => tool.name), ['a', 'b']);
  assert.equal(seen[1].options.headers['mcp-session-id'], 'session');
  assert.equal(seen[1].options.headers['mcp-protocol-version'], '2025-03-26');
  assert.equal(seen[0].options.redirect, 'error');
});

test('MCP rejects errors and insecure remote URLs', async () => {
  assert.throws(() => new McpClient('http://example.test', 'token'), /HTTPS/);
  const client = new McpClient('https://example.test', 'token', {
    fetchImpl: async () => new Response('', { status: 403 })
  });
  await assert.rejects(client.connect(), /HTTP 403/);
});

test('MCP tool results may contain plain text or report an error', async () => {
  let isError = false;
  let text = 'answer';
  const client = new McpClient('https://example.test', 'token', {
    fetchImpl: async (_url, options) => {
      const { id } = JSON.parse(options.body);
      return Response.json({
        jsonrpc: '2.0', id, result: { isError, content: [{ type: 'text', text }] }
      });
    }
  });
  assert.equal(await client.callTool('ask_person', {}), 'answer');
  isError = true;
  await assert.rejects(client.callTool('ask_person', {}), /failed: answer/);
  text = '503 service_unavailable';
  await assert.rejects(client.callTool('helpdesk_reply', {}), { code: 'service_unavailable' });
});

test('MCP preserves temporary JSON-RPC errors for safe retries', async () => {
  const client = new McpClient('https://example.test', 'token', {
    fetchImpl: async (_url, options) => {
      const { id } = JSON.parse(options.body);
      return Response.json({ jsonrpc: '2.0', id, error: {
        code: -32000, message: 'temporarily unavailable', data: { status: 503 }
      } });
    }
  });
  await assert.rejects(client.callTool('helpdesk_reply', {}), { code: 'service_unavailable', status: 503 });
});

test('discovery records questions and marks unverified mapping as a default', async () => {
  const calls = [];
  const client = {
    listTools: async () => [{ name: 'view' }, { name: 'ask_person' }],
    callTool: async (name, args) => {
      calls.push({ name, args });
      return name === 'view' ? { phase: 'build' } : { answer: 'answer' };
    }
  };
  const mold = await discover({ client });
  assert.equal(mold.view.phase, 'build');
  assert.equal(mold.answers.length, 4);
  assert.equal(mold.defaults[0].source, 'default');
  assert.ok(calls.slice(1).every(call => call.args.question.length <= 500));
});

test('Halden discovery records persona answers and reads practice policy', async () => {
  const names = ['ask_person', 'policy_list', 'policy_read', 'mark_build_complete',
    'report_change_live', 'helpdesk_get_ticket', 'helpdesk_customer_returns', 'helpdesk_reply',
    'helpdesk_note', 'helpdesk_set_status', 'payments_find_orders', 'payments_get_order',
    'payments_refund', 'payments_credit', 'payments_label', 'payments_replacement',
    'payments_exchange', 'teamchat_request_approval'];
  const calls = [];
  const world = {
    async callTool(name, args) {
      calls.push({ name, args });
      if (name === 'ask_person') return { ok: true, data: { reply: 'Not resolved' } };
      if (name === 'policy_list') return { ok: true, data: { status: 'ok', response: { pages: [{ id: 'returns' }] } } };
      return { ok: true, data: { status: 'ok', response: { page: { text: 'Returns policy' } } } };
    }
  };
  let saved;
  const view = { data: { scenario: { id: 'halden-trail' }, run: { clock: '23:00' }, personas: [] } };
  const result = await discoverHalden(world, view, names.map(name => ({ name })), mold => {
    saved = structuredClone(mold);
  });
  assert.ok(result.answers.length >= 17);
  assert.equal(saved.answers.length, result.answers.length);
  assert.ok(saved.answers.some(answer => /gift recipient/i.test(answer.question)));
  assert.ok(saved.answers.some(answer => /holiday.*bonus/i.test(answer.question)));
  assert.equal(saved.practicePolicy.text, 'Returns policy');
  assert.equal(saved.defaults[0].source, 'default');
  assert.ok(calls.filter(call => call.name === 'ask_person').every(call => call.args.question.length <= 500));
});

test('Halden discovery fails explicitly when required services are absent', async () => {
  await assert.rejects(discoverHalden({}, { data: {} }, [], () => {}), /missing required tools/);
});
