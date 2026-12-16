import test from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../src/store.js';
import { HaldenApprovals } from '../src/halden-approvals.js';
import { RelayWorker } from '../src/relay.js';

const plan = {
  caseId: 'ticket-1', productId: 'product', ticketId: 'ticket-1', orderId: 'order',
  lineId: 'line', customer: 'customer', version: '1.0.0', action: 'refund',
  amount: 41200, clauses: ['R1', 'R5', 'R10']
};
const result = response => ({ ok: true, data: { status: 'ok', response } });

test('approval is durable, replays event, checks balance and uses stable world keys', async () => {
  const store = new Store(':memory:');
  const calls = [];
  const world = {
    async callTool(name, args) {
      calls.push({ name, args });
      if (name === 'teamchat_request_approval') return result({ approval_id: 'a1' });
      if (name === 'teamchat_get_approval') return result({
        approval: { subject: plan.ticketId, amount: plan.amount, status: 'approved' }
      });
      if (name === 'payments_get_order') return result({ order: { lines: [{ line_id: 'line', remaining: 42000 }] } });
      return result({});
    }
  };
  const app = new HaldenApprovals(store, async () => world);
  assert.equal(await app.request('run', plan, world), 'a1');
  assert.equal(await app.request('run', plan, world), 'a1');
  const event = { type: 'approval.decided', data: { approval_id: 'a1', decision: 'approved' } };
  const [a, b] = await Promise.all([app.handle('run', event), app.handle('run', event)]);
  assert.deepEqual(a, b);
  assert.deepEqual(await app.handle('run', event), a);
  assert.equal(calls.filter(call => call.name === 'teamchat_request_approval').length, 1);
  assert.equal(calls.filter(call => call.name === 'payments_refund').length, 1);
  assert.equal(calls.filter(call => call.name === 'helpdesk_reply').length, 1);
  assert.ok(calls.filter(call => ['payments_refund', 'helpdesk_reply', 'helpdesk_set_status'].includes(call.name))
    .every(call => call.args.idempotency_key.startsWith('halden:')));
  store.close();
});

test('approval fails closed for mismatched decisions and insufficient remaining balance', async () => {
  const store = new Store(':memory:');
  let status = 'pending';
  const calls = [];
  const world = {
    async callTool(name, args) {
      calls.push(name);
      if (name === 'teamchat_request_approval') return result({ approval_id: 'a1' });
      if (name === 'teamchat_get_approval') return result({ subject: plan.ticketId, amount: plan.amount, status });
      if (name === 'payments_get_order') return result({ lines: [{ line_id: plan.lineId, remaining: 100 }] });
      return result({});
    }
  };
  const app = new HaldenApprovals(store, async () => world);
  await app.request('run', plan, world);
  const event = { type: 'approval.decided', data: { approval_id: 'a1', decision: 'approved' } };
  await assert.rejects(app.handle('run', event), /does not match/);
  status = 'approved';
  await assert.rejects(app.handle('run', event), /exceeds/);
  assert.ok(!calls.includes('payments_refund'));
  store.close();
});

test('after partial completion the same idempotency key is reused', async () => {
  const store = new Store(':memory:');
  const seen = [];
  let fail = true;
  const world = {
    async callTool(name, args) {
      if (name === 'teamchat_request_approval') return result({ approval_id: 'a1' });
      if (name === 'teamchat_get_approval') return result({ subject: plan.ticketId, amount: plan.amount, status: 'approved' });
      if (name === 'payments_get_order') return result({ lines: [{ line_id: 'line', remaining: 42000 }] });
      if (name === 'payments_refund') seen.push(args.idempotency_key);
      if (name === 'helpdesk_reply' && fail) {
        fail = false;
        throw new Error('network failure');
      }
      return result({});
    }
  };
  const app = new HaldenApprovals(store, async () => world);
  await app.request('run', plan, world);
  const event = { type: 'approval.decided', data: { approval_id: 'a1', decision: 'approved' } };
  await assert.rejects(app.handle('run', event), /network failure/);
  await app.handle('run', event);
  assert.equal(seen.length, 2);
  assert.equal(seen[0], seen[1]);
  store.close();
});

test('rejected approval hands off without moving money and retries transient helpdesk errors', async () => {
  const store = new Store(':memory:');
  const replies = [];
  const world = {
    async callTool(name, args) {
      if (name === 'teamchat_request_approval') return result({ approval_id: 'a1' });
      if (name === 'teamchat_get_approval') return result({ subject: plan.ticketId, amount: plan.amount, status: 'rejected' });
      if (name === 'payments_refund') throw new Error('must not refund');
      if (name === 'helpdesk_reply') {
        replies.push(args);
        if (replies.length === 1) return { ok: true, data: { status: 'error', response: { error: 'service_unavailable' } } };
      }
      if (name === 'helpdesk_set_status') assert.equal(args.status, 'with_person');
      return result({});
    }
  };
  const app = new HaldenApprovals(store, async () => world);
  await app.request('run', plan, world);
  const outcome = await app.handle('run', { type: 'approval.decided', data: { approval_id: 'a1', decision: 'rejected' } });
  assert.equal(outcome.status, 'rejected');
  assert.equal(replies.length, 2);
  assert.equal(replies[0].idempotency_key, replies[1].idempotency_key);
  store.close();
});

test('relay forwards webhook bodies and does not acknowledge failure as success', async () => {
  const calls = [];
  const worker = new RelayWorker({
    async callTool(name, args) {
      calls.push({ name, args });
      return { status: 'accepted' };
    }
  }, {
    async webhook(body, runId) {
      assert.equal(runId, 'run');
      assert.equal(body.type, 'approval.decided');
      throw new Error('unknown approval');
    }
  }, { log: () => {} });
  await worker.handle({ message_id: 'm', kind: 'webhook', run_id: 'run', body: { type: 'approval.decided' } });
  assert.equal(calls[1].args.error.code, 'handler_error');
});

test('approved item and shipping refund use separate capped lines and replay safely', async () => {
  const store = new Store(':memory:');
  const calls = [];
  const world = {
    async callTool(name, args) {
      calls.push({ name, args });
      if (name === 'teamchat_request_approval') return result({ approval_id: 'a1' });
      if (name === 'teamchat_get_approval') return result({
        approval: { subject: plan.ticketId, amount: 25695, status: 'approved' }
      });
      if (name === 'payments_get_order') return result({ order: { lines: [
        { line_id: 'line', remaining: 25000 }, { line_id: 'SHIP', remaining: 695 }
      ] } });
      return result({});
    }
  };
  const app = new HaldenApprovals(store, async () => world);
  await app.request('run', { ...plan, amount: 25695, shippingAmount: 695 }, world);
  const event = { type: 'approval.decided', data: { approval_id: 'a1', decision: 'approved' } };
  await app.handle('run', event);
  await app.handle('run', event);
  assert.deepEqual(calls.filter(c => c.name === 'payments_refund').map(c => [c.args.line_id, c.args.amount]),
    [['line', 25000], ['SHIP', 695]]);
  store.close();
});
