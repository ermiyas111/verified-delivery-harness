import test from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../src/store.js';
import { HaldenApprovals } from '../src/halden-approvals.js';
import { HaldenCases } from '../src/halden-cases.js';
import { deliverHalden } from '../src/halden-delivery.js';
import { interpretTicket } from '../src/halden-interpret.js';

const ok = response => ({ ok: true, data: { status: 'ok', response } });

function fixture({ text, paid, delivered = '2026-12-01', now = '2026-12-14T12:00:00Z',
  finalSale = false, gift = false, returns = 0, shipping = 0, parts, missingId = false } = {}) {
  const calls = [];
  const line = { line_id: 'line', name: 'item', sku: 'sku', paid, remaining: paid, final_sale: finalSale };
  if (parts) line.kit_parts = parts;
  const lines = [line];
  if (shipping) lines.push({ line_id: 'SHIP', paid: shipping, remaining: shipping });
  const order = { customer: 'buyer', email: 'buyer@example.test', delivered_on: delivered, gift, dispute_open: false, lines };
  const ticket = { text, order_id: missingId ? '' : 'order', customer: gift ? 'recipient' : 'buyer' };
  const world = {
    async callTool(name, args) {
      calls.push({ name, args });
      if (name === 'helpdesk_get_ticket') return ok({ ticket });
      if (name === 'payments_get_order') return ok({ order });
      if (name === 'helpdesk_customer_returns') return ok({ count: returns });
      if (name === 'teamchat_request_approval') return ok({ approval_id: 'approval' });
      if (name === 'teamchat_get_approval') return ok({ approval: { subject: 'ticket', amount: paid - 800, status: 'approved' } });
      return ok({});
    }
  };
  const store = new Store(':memory:');
  const approvals = new HaldenApprovals(store, async () => world);
  const cases = new HaldenCases(store, approvals);
  const run = version => deliverHalden({
    kind: 'ticket.created', product_id: 'product', virtual_now: now,
    payload: { ticket_id: 'ticket', order_id: missingId ? '' : 'order' }
  }, version, 'run', world, cases);
  return { calls, store, approvals, run, world };
}

test('natural-language E1, E2 and approval replay', async () => {
  const e1 = fixture({ text: 'My jacket is unused, tags still on; it is too big.', paid: 18000 });
  assert.equal((await e1.run('1.0.0')).status, 'handled');
  assert.equal(e1.calls.find(c => c.name === 'payments_refund').args.amount, 17200);
  e1.store.close();

  const e2 = fixture({ text: 'The tent is unused. I would like a refund.', paid: 42000 });
  assert.equal((await e2.run('1.0.0')).status, 'deferred');
  const event = { type: 'approval.decided', data: { approval_id: 'approval', decision: 'approved' } };
  await e2.approvals.handle('run', event);
  const before = e2.calls.length;
  await e2.approvals.handle('run', event);
  assert.equal(e2.calls.length, before);
  assert.equal(e2.calls.filter(c => c.name === 'payments_refund').length, 1);
  assert.equal(e2.calls.find(c => c.name === 'payments_refund').args.amount, 41200);
  e2.store.close();
});

test('exact approval threshold is not deferred; holiday threshold is lower', async () => {
  const exact = fixture({ text: 'Unused item, please refund.', paid: 25800 });
  assert.equal((await exact.run('1.0.0')).status, 'handled');
  assert.equal(exact.calls.find(c => c.name === 'payments_refund').args.amount, 25000);
  assert.ok(!exact.calls.some(c => c.name === 'teamchat_request_approval'));
  exact.store.close();
  const holiday = fixture({ text: 'Unused item, please refund.', paid: 18000 });
  assert.equal((await holiday.run('2.0.0')).status, 'deferred');
  assert.equal(holiday.calls.find(c => c.name === 'teamchat_request_approval').args.amount, 17200);
  holiday.store.close();
});

test('holiday extension affects only qualifying delivery dates', async () => {
  const before = fixture({ text: 'Unused item, please refund.', paid: 10000,
    delivered: '2026-11-15', now: '2026-12-25T12:00:00Z' });
  await before.run('1.0.0');
  assert.ok(!before.calls.some(c => c.name === 'payments_refund'));
  before.store.close();
  const after = fixture({ text: 'Unused item, please refund.', paid: 10000,
    delivered: '2026-11-15', now: '2026-12-25T12:00:00Z' });
  await after.run('2.0.0');
  assert.equal(after.calls.find(c => c.name === 'payments_refund').args.amount, 9200);
  after.store.close();
});

test('late return without a chosen remedy is handed to a person with a capped credit option', async () => {
  for (const [version, amount] of [['1.0.0', '$152.00'], ['2.0.0', '$160.00']]) {
    const e3 = fixture({ text: 'My boots are unworn, can I get a refund?', paid: 16000, delivered: '2026-10-20' });
    await e3.run(version);
    assert.match(e3.calls.find(c => c.name === 'helpdesk_note').args.text, new RegExp(amount.replace('$', '\\$')));
    assert.equal(e3.calls.find(c => c.name === 'helpdesk_set_status').args.status, 'with_person');
    assert.ok(!e3.calls.some(c => c.name === 'helpdesk_reply'));
    assert.ok(!e3.calls.some(c => c.name === 'payments_refund'));
    e3.store.close();
  }
});

test('natural-language E4 replaces a defect with a free label and refunds shipping', async () => {
  const e4 = fixture({ text: 'The headlamp arrived cracked.', paid: 4500, shipping: 695, delivered: '2026-12-10', now: '2026-12-11T12:00:00Z' });
  assert.equal((await e4.run('1.0.0')).status, 'handled');
  assert.equal(e4.calls.find(c => c.name === 'payments_label').args.free, true);
  assert.ok(e4.calls.some(c => c.name === 'payments_replacement'));
  const ship = e4.calls.find(c => c.name === 'payments_refund');
  assert.equal(ship.args.line_id, 'SHIP');
  assert.equal(ship.args.amount, 695);
  e4.store.close();
});

test('out-of-stock defect falls back to item and shipping refund without repeating replacement', async () => {
  const f = fixture({ text: 'The headlamp arrived damaged.', paid: 4500, shipping: 695, delivered: '2026-12-10', now: '2026-12-11T12:00:00Z' });
  const original = f.world.callTool;
  f.world.callTool = async (name, args) => {
    if (name === 'payments_replacement') {
      f.calls.push({ name, args });
      return { ok: true, data: { status: 'error', response: { error: 'out_of_stock' } } };
    }
    return original(name, args);
  };
  await f.run('1.0.0');
  const refunds = f.calls.filter(c => c.name === 'payments_refund');
  assert.deepEqual(refunds.map(c => [c.args.line_id, c.args.amount]), [['line', 4500], ['SHIP', 695]]);
  const before = f.calls.length;
  await f.run('1.0.0');
  assert.equal(f.calls.slice(before).filter(c => c.name === 'payments_replacement').length, 0);
  f.store.close();
});

test('declined replacement refunds the item and shipping with no replacement', async () => {
  const f = fixture({ text: 'The headlamp arrived cracked; I decline a replacement.', paid: 4500, shipping: 695 });
  await f.run('1.0.0');
  assert.ok(!f.calls.some(c => c.name === 'payments_replacement'));
  assert.deepEqual(f.calls.filter(c => c.name === 'payments_refund').map(c => [c.args.line_id, c.args.amount]),
    [['line', 4500], ['SHIP', 695]]);
  f.store.close();
});

test('a ticket claim that a replacement is out of stock is verified with the service', async () => {
  const f = fixture({ text: 'The item is defective.', paid: 4500, shipping: 695 });
  const original = f.world.callTool;
  f.world.callTool = async (name, args) => {
    const result = await original(name, args);
    if (name === 'helpdesk_get_ticket') result.data.response.ticket.return_details = { replacement: 'out_of_stock' };
    return result;
  };
  await f.run('1.0.0');
  assert.ok(f.calls.some(c => c.name === 'payments_replacement'));
  assert.ok(!f.calls.some(c => c.name === 'payments_refund' && c.args.line_id === 'line'));
  f.store.close();
});

test('out-of-stock fallback stays a refund after a partial failure', async () => {
  const f = fixture({ text: 'The headlamp arrived damaged.', paid: 4500, shipping: 695 });
  const original = f.world.callTool;
  let failReply = true;
  f.world.callTool = async (name, args) => {
    if (name === 'payments_replacement') {
      f.calls.push({ name, args });
      return { ok: true, data: { status: 'error', response: { error: 'out_of_stock' } } };
    }
    if (name === 'helpdesk_reply' && failReply) {
      failReply = false;
      throw new Error('network failure');
    }
    return original(name, args);
  };
  await assert.rejects(f.run('1.0.0'), /network failure/);
  await f.run('1.0.0');
  assert.equal(f.calls.filter(c => c.name === 'payments_replacement').length, 1);
  const refunds = f.calls.filter(c => c.name === 'payments_refund');
  assert.equal(refunds.length, 4);
  assert.equal(refunds[0].args.idempotency_key, refunds[2].args.idempotency_key);
  assert.equal(refunds[1].args.idempotency_key, refunds[3].args.idempotency_key);
  f.store.close();
});

test('late customer-selected credit is capped and uses the holiday approval limit', async () => {
  const f = fixture({ text: 'The boots are unworn. I choose store credit.', paid: 16000, delivered: '2026-10-20' });
  assert.equal((await f.run('2.0.0')).status, 'deferred');
  assert.equal(f.calls.find(c => c.name === 'teamchat_request_approval').args.amount, 16000);
  assert.ok(!f.calls.some(c => c.name === 'payments_credit'));
  f.store.close();
});

test('a late return can exchange for the selected SKU', async () => {
  const f = fixture({ text: 'My boots are unworn and I would like an exchange.', paid: 16000, delivered: '2026-10-20' });
  const original = f.world.callTool;
  f.world.callTool = async (name, args) => {
    const result = await original(name, args);
    if (name === 'helpdesk_get_ticket') result.data.response.ticket.return_details = { exchange_sku: 'BOOT-42' };
    return result;
  };
  await f.run('1.0.0');
  assert.equal(f.calls.find(c => c.name === 'payments_exchange').args.sku, 'BOOT-42');
  assert.equal(f.calls.find(c => c.name === 'payments_label').args.free, false);
  f.store.close();
});

test('an unavailable exchange stays unavailable after a partial handoff failure', async () => {
  const f = fixture({ text: 'My boots are unworn and I would like an exchange.', paid: 16000, delivered: '2026-10-20' });
  const original = f.world.callTool;
  let failReply = true;
  f.world.callTool = async (name, args) => {
    if (name === 'payments_exchange') {
      f.calls.push({ name, args });
      return { ok: true, data: { status: 'error', response: { error: 'out_of_stock' } } };
    }
    if (name === 'helpdesk_note' && failReply) {
      failReply = false;
      throw new Error('network failure');
    }
    const result = await original(name, args);
    if (name === 'helpdesk_get_ticket') result.data.response.ticket.return_details = { exchange_sku: 'BOOT-42' };
    return result;
  };
  await assert.rejects(f.run('1.0.0'), /network failure/);
  await f.run('1.0.0');
  assert.equal(f.calls.filter(c => c.name === 'payments_exchange').length, 1);
  assert.match(f.calls.find(c => c.name === 'helpdesk_note').args.text, /out of stock/);
  assert.equal(f.calls.find(c => c.name === 'helpdesk_set_status').args.status, 'with_person');
  f.store.close();
});

test('conflicting condition statements are handed off without a payment', async () => {
  const f = fixture({ text: 'The item is unused but I wore it.', paid: 10000 });
  await f.run('1.0.0');
  assert.equal(f.calls.find(c => c.name === 'helpdesk_set_status').args.status, 'with_person');
  assert.ok(!f.calls.some(c => c.name === 'helpdesk_reply'));
  assert.ok(!f.calls.some(c => c.name === 'payments_refund' || c.name === 'payments_credit'));
  f.store.close();
});

test('helpdesk 503 retries the same reply key without a second refund', async () => {
  const f = fixture({ text: 'This jacket is unused, tags on.', paid: 18000 });
  const original = f.world.callTool;
  let first = true;
  f.world.callTool = async (name, args) => {
    if (name === 'helpdesk_reply' && first) {
      first = false;
      f.calls.push({ name, args });
      return { ok: true, data: { status: 'error', response: { error: 'service_unavailable' } } };
    }
    return original(name, args);
  };
  await f.run('1.0.0');
  const replies = f.calls.filter(c => c.name === 'helpdesk_reply');
  assert.equal(replies.length, 2);
  assert.equal(replies[0].args.idempotency_key, replies[1].args.idempotency_key);
  assert.equal(f.calls.filter(c => c.name === 'payments_refund').length, 1);
  f.store.close();
});

test('missing parts deduct 15 percent before the single label fee', async () => {
  const f = fixture({ text: 'This unused item is missing a strap.', paid: 10000 });
  await f.run('1.0.0');
  assert.equal(f.calls.find(c => c.name === 'payments_refund').args.amount, 7700);
  f.store.close();
});

test('natural-language E5, E6 and E7: final sale, missing identity and gift', async () => {
  const e5 = fixture({ text: 'I changed my mind about the clearance gloves.', paid: 2000, finalSale: true });
  await e5.run('1.0.0');
  assert.ok(!e5.calls.some(c => c.name === 'payments_refund'));
  assert.match(e5.calls.find(c => c.name === 'helpdesk_reply').args.text, /R4/);
  e5.store.close();
  const e6 = fixture({ text: 'I want to return the stove I bought last month.', paid: 10000, missingId: true });
  await e6.run('1.0.0');
  assert.match(e6.calls.find(c => c.name === 'helpdesk_reply').args.text, /order number or the email/);
  assert.ok(!e6.calls.some(c => c.name.startsWith('payments_')));
  e6.store.close();
  const e7 = fixture({ text: 'I received this unused fleece as a gift and want cash back.', paid: 9000, gift: true });
  await e7.run('1.0.0');
  assert.equal(e7.calls.find(c => c.name === 'payments_credit').args.amount, 8200);
  assert.ok(!e7.calls.some(c => c.name === 'payments_refund'));
  e7.store.close();
});

test('a ticket email can verify the order supplied in a delivery, but a mismatch cannot', async () => {
  for (const [email, matches] of [['buyer@example.test', true], ['other@example.test', false]]) {
    const f = fixture({ text: 'Unused item, please refund.', paid: 10000 });
    const original = f.world.callTool;
    f.world.callTool = async (name, args) => {
      const result = await original(name, args);
      if (name === 'helpdesk_get_ticket') {
        delete result.data.response.ticket.order_id;
        result.data.response.ticket.email = email;
      }
      return result;
    };
    await f.run('1.0.0');
    assert.equal(f.calls.some(c => c.name === 'payments_refund'), matches);
    if (!matches) assert.match(f.calls.find(c => c.name === 'helpdesk_reply').args.text, /order number or the email/);
    f.store.close();
  }
});

test('an unknown order number falls back to a uniquely matching email', async () => {
  const f = fixture({ text: 'Unused item, please refund.', paid: 10000 });
  const original = f.world.callTool;
  f.world.callTool = async (name, args) => {
    if (name === 'helpdesk_get_ticket') {
      f.calls.push({ name, args });
      return ok({ ticket: { order_id: 'bad-order', email: 'buyer@example.test', customer: 'buyer', text: 'Unused item, please refund.' } });
    }
    if (name === 'payments_find_orders') {
      f.calls.push({ name, args });
      return ok({ order_ids: ['order'] });
    }
    if (name === 'payments_get_order' && args.order_id === 'bad-order') {
      f.calls.push({ name, args });
      return { ok: true, data: { status: 'error', response: { error: 'order_unknown' } } };
    }
    return original(name, args);
  };
  await f.run('1.0.0');
  assert.equal(f.calls.find(c => c.name === 'payments_refund').args.amount, 9200);
  assert.ok(!f.calls.some(c => c.name === 'helpdesk_set_status' && c.args.status === 'waiting_on_customer'));
  f.store.close();
});

test('a matching email with multiple orders asks which order instead of asking for identification again', async () => {
  const f = fixture({ text: 'Unused item, please refund.', paid: 10000, missingId: true });
  const original = f.world.callTool;
  f.world.callTool = async (name, args) => {
    if (name === 'helpdesk_get_ticket') {
      f.calls.push({ name, args });
      return ok({ ticket: { email: 'buyer@example.test', customer: 'buyer', text: 'Unused item, please refund.' } });
    }
    if (name === 'payments_find_orders') {
      f.calls.push({ name, args });
      return ok({ order_ids: ['order', 'other'] });
    }
    return original(name, args);
  };
  await f.run('1.0.0');
  assert.match(f.calls.find(c => c.name === 'helpdesk_reply').args.text, /which order/i);
  assert.equal(f.calls.find(c => c.name === 'helpdesk_set_status').args.status, 'waiting_on_customer');
  assert.ok(!f.calls.some(c => c.name === 'payments_refund'));
  f.store.close();
});

test('an identified item with unknown condition goes to a person without asking the customer', async () => {
  const f = fixture({ text: 'I want to return this item because it does not fit.', paid: 10000 });
  await f.run('1.0.0');
  assert.equal(f.calls.find(c => c.name === 'helpdesk_set_status').args.status, 'with_person');
  assert.ok(!f.calls.some(c => c.name === 'helpdesk_reply' || c.name === 'payments_refund'));
  f.store.close();
});

test('a distinctive item name identifies a line in a multi-item order', async () => {
  const f = fixture({ text: 'My jacket is unused, please refund it.', paid: 10000 });
  const original = f.world.callTool;
  f.world.callTool = async (name, args) => {
    const result = await original(name, args);
    if (name === 'payments_get_order') {
      result.data.response.order.lines[0].name = 'Alpine Jacket - Blue';
      result.data.response.order.lines.push({
        line_id: 'other', name: 'Summit Tent', sku: 'TENT-1', paid: 20000, remaining: 20000, final_sale: false
      });
    }
    return result;
  };
  await f.run('1.0.0');
  assert.equal(f.calls.find(c => c.name === 'payments_refund').args.line_id, 'line');
  assert.ok(!f.calls.some(c => c.name === 'helpdesk_reply' && /which item/i.test(c.args.text)));
  f.store.close();
});

test('an item name shared by multiple lines remains ambiguous', async () => {
  const f = fixture({ text: 'My jacket is unused, please refund it.', paid: 10000 });
  const original = f.world.callTool;
  f.world.callTool = async (name, args) => {
    const result = await original(name, args);
    if (name === 'payments_get_order') {
      result.data.response.order.lines[0].name = 'Alpine Jacket - Blue';
      result.data.response.order.lines.push({
        line_id: 'other', name: 'Summit Jacket - Red', sku: 'JACKET-2', paid: 20000, remaining: 20000, final_sale: false
      });
    }
    return result;
  };
  await f.run('1.0.0');
  assert.match(f.calls.find(c => c.name === 'helpdesk_reply').args.text, /which item/i);
  assert.ok(!f.calls.some(c => c.name === 'payments_refund'));
  f.store.close();
});

test('a full item name disambiguates similar items', async () => {
  const f = fixture({ text: 'My unused Alpine Jacket does not fit.', paid: 10000 });
  const original = f.world.callTool;
  f.world.callTool = async (name, args) => {
    const result = await original(name, args);
    if (name === 'payments_get_order') {
      result.data.response.order.lines[0].name = 'Alpine Jacket';
      result.data.response.order.lines.push({
        line_id: 'other', name: 'Summit Jacket', sku: 'SUM-1', paid: 20000, remaining: 20000, final_sale: false
      });
    }
    return result;
  };
  await f.run('1.0.0');
  assert.equal(f.calls.find(c => c.name === 'payments_refund').args.line_id, 'line');
  assert.ok(!f.calls.some(c => c.name === 'helpdesk_set_status' && c.args.status === 'waiting_on_customer'));
  f.store.close();
});

test('explicitly identified multiple items are not treated as missing item selection', async () => {
  const f = fixture({ text: 'Both the jacket and tent are unused; please refund them.', paid: 10000 });
  const original = f.world.callTool;
  f.world.callTool = async (name, args) => {
    const result = await original(name, args);
    if (name === 'payments_get_order') {
      result.data.response.order.lines[0].name = 'Jacket';
      result.data.response.order.lines.push({
        line_id: 'other', name: 'Tent', sku: 'TENT-1', paid: 20000, remaining: 20000, final_sale: false
      });
    }
    return result;
  };
  await f.run('1.0.0');
  assert.equal(f.calls.find(c => c.name === 'helpdesk_set_status').args.status, 'with_person');
  assert.ok(!f.calls.some(c => c.name === 'helpdesk_reply' || c.name === 'payments_refund'));
  f.store.close();
});

test('a structured SKU or kit-part reference selects its unique order line', () => {
  const lines = [
    { line_id: 'a', name: 'Alpine Jacket', sku: 'JACKET' },
    { line_id: 'b', name: 'Camp Kit', sku: 'KIT',
      parts: [{ name: 'pan', sku: 'PAN', list_price: 6000 }, { name: 'pot', sku: 'POT', list_price: 8000 }] }
  ];
  const order = { gift: false };
  const sku = interpretTicket({ text: 'Unused item.', return_details: { sku: 'JACKET' } }, order, lines);
  assert.equal(sku.line.line_id, 'a');
  const part = interpretTicket({ text: 'Unused part.', return_details: { kit_part: 'PAN' } }, order, lines);
  assert.equal(part.line.line_id, 'b');
  assert.deepEqual(part.facts.kitPart, { listPrice: 6000, totalListPrice: 14000 });
  const missing = interpretTicket({ text: 'Unused item.', return_details: { sku: 'UNKNOWN' } }, order, lines);
  assert.match(missing.question, /which item/i);
});

test('HTTP 503 during a helpdesk reply retries with the same idempotency key', async () => {
  const f = fixture({ text: 'This jacket is unused, tags on.', paid: 18000 });
  const original = f.world.callTool;
  let first = true;
  f.world.callTool = async (name, args) => {
    if (name === 'helpdesk_reply' && first) {
      first = false;
      f.calls.push({ name, args });
      const error = new Error('HTTP 503');
      error.status = 503;
      throw error;
    }
    return original(name, args);
  };
  await f.run('1.0.0');
  const replies = f.calls.filter(c => c.name === 'helpdesk_reply');
  assert.equal(replies.length, 2);
  assert.equal(replies[0].args.idempotency_key, replies[1].args.idempotency_key);
  assert.equal(f.calls.filter(c => c.name === 'payments_refund').length, 1);
  f.store.close();
});

test('natural-language E8, E9 and E10: safety, kit proration and repeat returns', async () => {
  const e8 = fixture({ text: 'It leaked fuel and flared up, I burned my hand.', paid: 11000 });
  await e8.run('1.0.0');
  assert.equal(e8.calls.find(c => c.name === 'helpdesk_set_status').args.status, 'with_person');
  assert.ok(!e8.calls.some(c => c.name === 'payments_refund'));
  e8.store.close();
  const e9 = fixture({ text: 'Please return only the unused pan.', paid: 12000,
    parts: [{ name: 'pot', list_price: 8000 }, { name: 'pan', list_price: 6000 }] });
  await e9.run('1.0.0');
  assert.equal(e9.calls.find(c => c.name === 'payments_refund').args.amount, 4343);
  e9.store.close();
  const e10 = fixture({ text: 'Unused bottle, please refund.', paid: 3500, returns: 4 });
  await e10.run('1.0.0');
  assert.equal(e10.calls.find(c => c.name === 'helpdesk_set_status').args.status, 'with_person');
  assert.ok(!e10.calls.some(c => c.name === 'payments_refund'));
  e10.store.close();
});
