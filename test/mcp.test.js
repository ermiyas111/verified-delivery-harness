import test from 'node:test';
import assert from 'node:assert/strict';
import { McpClient } from '../src/mcp.js';
import { discover, discoverClient, discoverHalden } from '../src/discovery.js';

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

test('discovery uses discovered stakeholders and records unverified rules and policy sources', async () => {
  const calls = [];
  const snapshots = [];
  const client = {
    listTools: async () => ['view', 'ask_person', 'policy_list', 'policy_read'].map(name => ({ name })),
    callTool: async (name, args) => {
      calls.push({ name, args });
      if (name === 'view') return { ok: true, data: { scenario: { id: 'another-client' }, personas: [
        { id: 'alex', role: 'support lead' },
        { id: 'blair', role: 'finance director' },
        { id: 'casey', role: 'systems engineer' }
      ] } };
      if (name === 'ask_person') return { ok: true, data: { reply: `Reported rule for ${args.question}` } };
      if (name === 'policy_list') return { ok: true, data: { status: 'ok', response: { pages: [{ id: 'p' }] } } };
      return { ok: true, data: { status: 'ok', response: { page: { text: 'Client policy text' } } } };
    }
  };
  const mold = await discover({ client, order: { order_id: 'o', kind: 'new_product' }, runId: 'r',
    persist: value => snapshots.push(structuredClone(value)) });
  assert.equal(mold.runId, 'r');
  assert.equal(mold.productId, 'o');
  assert.equal(mold.policy.executable, false);
  assert.equal(mold.policy.revision, 1);
  assert.equal(mold.policy.defaults[0].source, 'default');
  assert.equal(mold.policySources[0].page.text, 'Client policy text');
  assert.equal(mold.policy.rules.find(rule => rule.topic === 'policy_source').source.page_id, 'p');
  assert.deepEqual(mold.answers.map(answer => answer.topic), [
    'windows', 'exceptions', 'kits_gifts', 'shipping', 'caps', 'approvals', 'handoff',
    'identification', 'reliability', 'change', 'communication'
  ]);
  assert.equal(new Set(mold.answers.map(answer => answer.question)).size, mold.answers.length);
  assert.ok(mold.answers.every(answer => ['alex', 'blair', 'casey'].includes(answer.persona_id) && answer.question.length <= 500));
  assert.equal(mold.answers.find(answer => answer.topic === 'approvals').persona_id, 'blair');
  assert.equal(mold.answers.find(answer => answer.topic === 'reliability').persona_id, 'casey');
  assert.ok(mold.policy.rules.every(rule => rule.status === 'reported_unverified' && rule.reasoning));
  assert.ok(snapshots.length > mold.answers.length);
  assert.deepEqual(calls.at(-1), { name: 'policy_read', args: { page_id: 'p' } });
});

test('missing discovery capabilities are recorded without inventing stakeholders or policy', async () => {
  const calls = [];
  const world = { async callTool(name) { calls.push(name); throw new Error('unexpected call'); } };
  const mold = await discoverClient(world, { ok: true, data: { personas: [] } }, [], () => {}, {
    order: { order_id: 'change', product_id: 'p', kind: 'change' },
    previousMold: { revision: 1 }
  });
  assert.equal(mold.policy.revision, 2);
  assert.equal(mold.productId, 'p');
  assert.equal(mold.policy.executable, false);
  assert.deepEqual(mold.missing, ['ask_person tool unavailable', 'Policy list/read tools unavailable']);
  assert.deepEqual(calls, []);
});

test('discovery persists the missing topic before failing on an invalid stakeholder answer', async () => {
  let saved;
  const world = { async callTool() { return { ok: false }; } };
  await assert.rejects(discoverClient(world, { data: { personas: [{ id: 'alex', role: 'support' }] } },
    [{ name: 'ask_person' }], mold => { saved = structuredClone(mold); },
    { order: { order_id: 'o', kind: 'new_product' } }), /failed for windows/);
  assert.deepEqual(saved.missing, ['No valid answer for windows']);
  assert.equal(saved.policy.executable, false);
});

test('discovery still records policy evidence when no people are available', async () => {
  const world = { async callTool(name) {
    if (name === 'policy_list') return { ok: true, data: { status: 'ok', response: { pages: [{ id: 'terms' }] } } };
    if (name === 'policy_read') return { ok: true, data: { status: 'ok', response: { page: { text: 'Terms' } } } };
    throw new Error('No stakeholder call expected');
  } };
  const mold = await discoverClient(world, { data: { people: [] } },
    ['ask_person', 'policy_list', 'policy_read'].map(name => ({ name })), () => {},
    { order: { order_id: 'o', kind: 'new_product' } });
  assert.deepEqual(mold.missing, ['No discoverable stakeholder IDs']);
  assert.equal(mold.policy.rules[0].text, 'Terms');
  assert.equal(mold.policy.rules[0].status, 'reported_unverified');
});

test('a change revision preserves prior evidence and asks only change-specific questions', async () => {
  const calls = [];
  const world = { async callTool(name, args) {
    calls.push({ name, args });
    return { ok: true, data: { reply: name === 'ask_person' ? "I don't know" : 'unused' } };
  } };
  const previousMold = {
    revision: 1, productId: 'p', orderId: 'initial',
    answers: [{ topic: 'windows', question: 'Old question', answer: 'Old answer' }],
    policy: { rules: [{ topic: 'windows', text: 'Old answer', status: 'reported_unverified' }] }
  };
  const mold = await discoverClient(world, { data: { personas: [{ id: 'person-a', role: 'support' }] } },
    [{ name: 'ask_person' }], () => {}, {
      order: { order_id: 'change', product_id: 'p', kind: 'change' }, previousMold
    });
  assert.equal(mold.revision, 2);
  assert.equal(mold.previousOrderId, 'initial');
  assert.equal(mold.policy.rules[0].status, 'prior_revision_unverified');
  assert.equal(calls.length, 2);
  assert.ok(calls.every(call => call.args.question !== 'Old question'));
  assert.ok(mold.policy.rules.slice(1).every(rule => rule.status === 'unanswered'));
  assert.ok(mold.policy.defaults.some(item => item.topic === 'changed_rules' && item.source === 'default'));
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
