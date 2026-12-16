import test from 'node:test';
import assert from 'node:assert/strict';
import { McpClient } from '../src/mcp.js';
import { discover } from '../src/discovery.js';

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
  const client = new McpClient('https://example.test', 'token', {
    fetchImpl: async (_url, options) => {
      const { id } = JSON.parse(options.body);
      return Response.json({
        jsonrpc: '2.0', id, result: { isError, content: [{ type: 'text', text: 'answer' }] }
      });
    }
  });
  assert.equal(await client.callTool('ask_person', {}), 'answer');
  isError = true;
  await assert.rejects(client.callTool('ask_person', {}), /failed: answer/);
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
