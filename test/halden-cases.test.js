import test from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../src/store.js';
import { HaldenApprovals } from '../src/halden-approvals.js';
import { HaldenCases } from '../src/halden-cases.js';

const ok = response => ({ ok: true, data: { status: 'ok', response } });
const base = {
  ticketId: 'ticket', productId: 'product', orderId: 'order', lineId: 'line',
  customer: 'customer', version: '1.0.0', policy: 'v1',
  facts: {
    identified: true, safetyIncident: false, legalThreat: false, openDispute: false,
    returnsLast90Days: 0, virtualNow: '2026-12-14T12:00:00Z', deliveryDate: '2026-12-01',
    shippingFee: 0, finalSale: false, defective: false, unusedOriginalCondition: true,
    missingParts: false, giftRecipient: false, storeError: false
  }
};

function fixture(paid = 18000) {
  const calls = [];
  const world = {
    async callTool(name, args) {
      calls.push({ name, args });
      if (name === 'payments_get_order') return ok({ order: { lines: [{ line_id: 'line', paid, remaining: paid }] } });
      if (name === 'teamchat_request_approval') return ok({ approval_id: 'approval' });
      return ok({});
    }
  };
  const store = new Store(':memory:');
  const cases = new HaldenCases(store, new HaldenApprovals(store, async () => world));
  return { calls, world, store, cases };
}

test('verified return uses remaining balance, issues one refund and replays the ticket', async () => {
  const { calls, world, store, cases } = fixture();
  const first = await cases.handle('run', base, world);
  assert.equal(first.status, 'handled');
  const refunded = calls.find(call => call.name === 'payments_refund');
  assert.equal(refunded.args.amount, 17200);
  assert.equal(calls.find(call => call.name === 'payments_label').args.free, false);
  const count = calls.length;
  assert.deepEqual(await cases.handle('run', base, world), first);
  assert.equal(calls.length, count);
  store.close();
});

test('large return is journaled and deferred without issuing a refund', async () => {
  const { calls, world, store, cases } = fixture(42000);
  const outcome = await cases.handle('run', base, world);
  assert.equal(outcome.status, 'deferred');
  assert.equal(store.approvalCase('ticket', 'run').approval_id, 'approval');
  assert.equal(calls.find(call => call.name === 'teamchat_request_approval').args.amount, 41200);
  assert.ok(!calls.some(call => call.name === 'payments_refund'));
  store.close();
});

test('holiday threshold defers a return that was below the old threshold', async () => {
  const { calls, world, store, cases } = fixture();
  const outcome = await cases.handle('run', { ...base, version: '2.0.0', policy: 'holiday' }, world);
  assert.equal(outcome.status, 'deferred');
  assert.equal(calls.find(call => call.name === 'teamchat_request_approval').args.amount, 17200);
  store.close();
});

test('unknown or excess amounts do not cause money movement', async () => {
  const { calls, world, store, cases } = fixture();
  const original = world.callTool;
  world.callTool = async (name, args) => name === 'payments_get_order'
    ? ok({ lines: [{ line_id: 'line', paid: 100, remaining: 200 }] })
    : original(name, args);
  await assert.rejects(cases.handle('run', base, world), /verify the returned line balance/);
  assert.ok(!calls.some(call => call.name === 'payments_refund'));
  store.close();
});

test('safety handoff does not issue money', async () => {
  const { calls, world, store, cases } = fixture();
  const outcome = await cases.handle('run', {
    ...base, facts: { ...base.facts, safetyIncident: true }
  }, world);
  assert.equal(outcome.status, 'handled');
  assert.equal(calls.find(call => call.name === 'helpdesk_set_status').args.status, 'with_person');
  assert.ok(!calls.some(call => call.name === 'payments_refund'));
  store.close();
});

test('partial completion resumes using original amount and world idempotency keys', async () => {
  const { calls, world, store, cases } = fixture();
  const original = world.callTool;
  let fail = true;
  world.callTool = async (name, args) => {
    if (name === 'helpdesk_reply' && fail) {
      fail = false;
      throw new Error('network failure');
    }
    return original(name, args);
  };
  await assert.rejects(cases.handle('run', base, world), /network failure/);
  await cases.handle('run', base, world);
  const refunds = calls.filter(call => call.name === 'payments_refund');
  assert.equal(refunds.length, 2);
  assert.equal(refunds[0].args.amount, refunds[1].args.amount);
  assert.equal(refunds[0].args.idempotency_key, refunds[1].args.idempotency_key);
  assert.equal(calls.filter(call => call.name === 'payments_get_order').length, 1);
  store.close();
});
