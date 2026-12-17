import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmdirSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store.js';
import { FrontDoor, inspectWorld, parseHaldenChange } from '../src/front-door.js';
import { RelayWorker } from '../src/relay.js';

test('relay acknowledges and replies to health and calls; handler failures are explicit', async () => {
  const calls = [];
  const relay = {
    async callTool(name, args) {
      calls.push({ name, args });
      return name === 'endpoint_reply' ? { status: 'accepted' } : {};
    }
  };
  const logs = [];
  const store = new Store(':memory:');
  const worker = new RelayWorker(relay, new FrontDoor(store), { log: line => logs.push(line) });
  await worker.handle({ message_id: 'm1', kind: 'health' });
  assert.deepEqual(calls.map(call => call.name), ['endpoint_inbox_ack', 'endpoint_reply']);
  assert.equal(calls[1].args.output.contract_version, '1');
  assert.equal(logs.length, 4);
  calls.length = 0;
  await worker.handle({ message_id: 'm2', kind: 'call', tool: 'unrecognized', args: {} });
  assert.equal(calls[1].args.error.code, 'handler_error');
  store.close();
});

test('worker polls, acknowledges, dispatches and replies', async () => {
  const calls = [];
  let releasePoll;
  const waiting = new Promise(resolve => { releasePoll = resolve; });
  let polls = 0;
  let worker;
  const relay = {
    async callTool(name, args) {
      calls.push({ name, args });
      if (name === 'endpoint_inbox_next') {
        if (polls++ === 0) return { item: { message_id: 'm1', kind: 'call', tool: 'describe' } };
        await waiting;
        return { item: null };
      }
      if (name === 'endpoint_reply') {
        worker.stop();
        releasePoll();
        return { status: 'accepted' };
      }
      return {};
    }
  };
  const store = new Store(':memory:');
  worker = new RelayWorker(relay, new FrontDoor(store), { log: () => {} });
  await worker.run();
  assert.ok(calls.find(call => call.name === 'endpoint_inbox_next'));
  assert.ok(calls.find(call => call.name === 'endpoint_inbox_ack'));
  assert.equal(calls.find(call => call.name === 'endpoint_reply').args.output.contract_version, '1');
  store.close();
});

test('relay traces identify the serving version, or explicitly say it is unavailable', async () => {
  const logs = [];
  const relay = { async callTool(name) { return name === 'endpoint_reply' ? { status: 'accepted' } : {}; } };
  const front = { async call(_tool, args) {
    return args.ok ? { status: 'handled', served_by_version: '2.0.0' } : { status: 'rejected' };
  } };
  const worker = new RelayWorker(relay, front, { log: line => logs.push(line) });
  await worker.handle({ message_id: 'm1', kind: 'call', tool: 'deliver', args: { ok: true } });
  await worker.handle({ message_id: 'm2', kind: 'call', tool: 'deliver', args: {} });
  assert.ok(logs.some(line => line.includes('handled id=m1 version=2.0.0')));
  assert.ok(logs.some(line => line.includes('handled id=m2 version=unavailable')));
});

test('orders are deduplicated and deliveries replay one result, including concurrently', async () => {
  const store = new Store(':memory:');
  let builds = 0;
  let deliveries = 0;
  const front = new FrontDoor(store, {
    prepare: async () => { builds++; return { version: '1.0.0' }; },
    deliver: async () => { deliveries++; await new Promise(resolve => setTimeout(resolve, 5)); return { status: 'handled', summary: 'Test action completed' }; }
  });
  const order = { order_id: 'o1', kind: 'new_product' };
  assert.deepEqual(front.submitOrder(order), { accepted: true, product_id: 'o1' });
  front.submitOrder(order);
  await front.jobs.get(JSON.stringify(['', 'o1']));
  assert.equal(builds, 1);
  assert.equal(front.orderStatus({ order_id: 'o1' }).state, 'live');
  const delivery = { request_id: 'r1', product_id: 'o1', kind: 'schedule.daily' };
  const [first, second] = await Promise.all([front.deliver(delivery), front.deliver(delivery)]);
  assert.deepEqual(first, second);
  assert.equal(first.served_by_version, '1.0.0');
  assert.deepEqual(await front.deliver(delivery), first);
  assert.equal(deliveries, 1);
  store.close();
});

test('unsupported deployments and deliveries fail closed', async () => {
  const store = new Store(':memory:');
  const front = new FrontDoor(store);
  front.submitOrder({ order_id: 'o1', kind: 'new_product' });
  await front.jobs.get(JSON.stringify(['', 'o1']));
  assert.equal(front.orderStatus({ order_id: 'o1' }).state, 'failed');
  const result = await front.deliver({ product_id: 'o1', request_id: 'r1', kind: 'ticket.created' });
  assert.equal(result.status, 'rejected');
  store.close();
});

test('change routes new deliveries to the new version without changing in-flight versions', async () => {
  const store = new Store(':memory:');
  let complete;
  const blocked = new Promise(resolve => { complete = resolve; });
  const front = new FrontDoor(store, {
    prepare: async order => ({ version: order.kind === 'change' ? '2' : '1' }),
    deliver: async input => {
      if (input.request_id === 'old') await blocked;
      return { status: 'handled' };
    }
  });
  front.submitOrder({ order_id: 'initial', kind: 'new_product' });
  await front.jobs.get(JSON.stringify(['', 'initial']));
  const old = front.deliver({ request_id: 'old', product_id: 'initial', kind: 'ticket.created' });
  front.submitOrder({ order_id: 'change', product_id: 'initial', kind: 'change' });
  await front.jobs.get(JSON.stringify(['', 'change']));
  const current = await front.deliver({ request_id: 'new', product_id: 'initial', kind: 'schedule.daily' });
  complete();
  assert.equal((await old).served_by_version, '1');
  assert.equal(current.served_by_version, '2');
  store.close();
});

test('a post-change delivery waits for the pending release and report', async () => {
  const store = new Store(':memory:');
  let finishReport;
  const report = new Promise(resolve => { finishReport = resolve; });
  let reportStarted;
  const started = new Promise(resolve => { reportStarted = resolve; });
  const front = new FrontDoor(store, {
    prepare: async order => order.kind === 'change'
      ? { version: '2.0.0', report: async () => { reportStarted(); await report; } }
      : { version: '1.0.0' },
    deliver: async () => ({ status: 'handled' })
  });
  front.submitOrder({ order_id: 'p', kind: 'new_product' }, 'run');
  await front.jobs.get(JSON.stringify(['run', 'p']));
  front.submitOrder({
    order_id: 'change', product_id: 'p', kind: 'change', virtual_now: '2026-12-14T20:00:00Z'
  }, 'run');
  await started;
  let finished = false;
  const delivery = front.deliver({
    request_id: 'post', product_id: 'p', kind: 'ticket.created', virtual_now: '2026-12-14T21:00:00Z',
    payload: { ticket_id: 'ticket' }
  }, 'run').then(result => { finished = true; return result; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(finished, false);
  finishReport();
  assert.equal((await delivery).served_by_version, '2.0.0');
  store.close();
});

test('a failed release report restores the previous version and defers post-change traffic', async () => {
  const store = new Store(':memory:');
  let delivered = 0;
  const front = new FrontDoor(store, {
    prepare: async order => order.kind === 'change'
      ? { version: '2.0.0', report: async () => { throw new Error('report failed'); } }
      : { version: '1.0.0' },
    deliver: async () => { delivered++; return { status: 'handled' }; }
  });
  front.submitOrder({ order_id: 'p', kind: 'new_product' }, 'run');
  await front.jobs.get(JSON.stringify(['run', 'p']));
  front.submitOrder({
    order_id: 'change', product_id: 'p', kind: 'change', virtual_now: '2026-12-14T20:00:00Z'
  }, 'run');
  await front.jobs.get(JSON.stringify(['run', 'change']));
  assert.equal(front.orderStatus({ order_id: 'change' }, 'run').state, 'failed');
  assert.equal(store.product('p', 'run').version, '1.0.0');
  const post = { request_id: 'post', product_id: 'p', kind: 'ticket.created', virtual_now: '2026-12-14T21:00:00Z' };
  const result = await front.deliver(post, 'run');
  assert.equal(result.status, 'deferred');
  assert.equal(result.served_by_version, '1.0.0');
  assert.deepEqual(await front.deliver(post, 'run'), result);
  assert.equal(delivered, 0);
  const pre = await front.deliver({ ...post, request_id: 'pre', virtual_now: '2026-12-14T19:00:00Z' }, 'run');
  assert.equal(pre.status, 'handled');
  assert.equal(pre.served_by_version, '1.0.0');
  assert.equal(delivered, 1);
  store.close();
});

test('simultaneous changes to a product build and activate in order', async () => {
  const store = new Store(':memory:');
  let releaseFirst;
  const blocked = new Promise(resolve => { releaseFirst = resolve; });
  let started;
  const firstStarted = new Promise(resolve => { started = resolve; });
  const seen = [];
  const front = new FrontDoor(store, {
    prepare: async (order, current) => {
      seen.push([order.order_id, current?.version]);
      if (order.order_id === 'c1') { started(); await blocked; }
      return { version: order.order_id === 'p' ? '1' : order.order_id === 'c1' ? '2' : '3' };
    }
  });
  front.submitOrder({ order_id: 'p', kind: 'new_product' }, 'run');
  await front.jobs.get(JSON.stringify(['run', 'p']));
  front.submitOrder({ order_id: 'c1', kind: 'change', product_id: 'p' }, 'run');
  await firstStarted;
  front.submitOrder({ order_id: 'c2', kind: 'change', product_id: 'p' }, 'run');
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(seen.map(item => item[0]), ['p', 'c1']);
  releaseFirst();
  await Promise.all([...front.jobs.values()]);
  assert.deepEqual(seen, [['p', undefined], ['c1', '1'], ['c2', '2']]);
  assert.equal(store.product('p', 'run').version, '3');
  store.close();
});

test('only the supported holiday change is interpreted as the holiday policy', () => {
  const actual = 'Our holiday returns policy starts now. Orders delivered from November 15 to December 31 get 45 days for a full refund; other orders keep 30. Store credit for late returns gets a 10% bonus on the credit amount, after the label fee. And finance wants to see more of the refunds: the approval limit drops to $150. Everything else stays the same.';
  assert.equal(parseHaldenChange(actual), 'holiday');
  assert.throws(() => parseHaldenChange(actual.replace('45 days', '60 days')), /Unsupported/);
  assert.throws(() => parseHaldenChange(actual.replace('drops to $150', 'drops to $150 but rises to $300 later')), /Unsupported/);
  assert.throws(() => parseHaldenChange(`Do not apply this: ${actual}`), /Unsupported/);
});

test('change reporting retries a transient service error with the same order and version', async () => {
  const calls = [];
  const world = {
    async listTools() { return [{ name: 'view' }]; },
    async callTool(name, args) {
      if (name === 'view') return { ok: true, data: { scenario: { id: 'factory-contract-check' } } };
      calls.push({ name, args });
      if (calls.length === 1) return { ok: true, data: { status: 'error', response: { error: 'service_unavailable' } } };
      return { ok: true, data: {} };
    }
  };
  const release = await inspectWorld({
    order_id: 'change', kind: 'change', product_id: 'p',
    world: { mcp_url: 'https://world.test', factory_token: 'test' }
  }, { version: '1.0.0' }, { connect: async () => world });
  await release.report();
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0], calls[1]);
});

test('contract-check release omits webhook URL and reports change', async () => {
  const calls = [];
  const world = {
    async listTools() { return [{ name: 'view' }]; },
    async callTool(name, args) {
      calls.push({ name, args });
      if (name === 'view') return { ok: true, data: { scenario: { id: 'factory-contract-check' } } };
      return { ok: true, data: {} };
    }
  };
  const connect = async () => world;
  const order = { order_id: 'o', kind: 'new_product', world: { mcp_url: 'https://world.test', factory_token: 'test' } };
  const initial = await inspectWorld(order, undefined, { connect });
  await initial.report();
  const mark = calls.find(call => call.name === 'mark_build_complete');
  assert.equal(mark.args.release.version, '1.0.0');
  assert.equal(Object.hasOwn(mark.args.release, 'webhook_url'), false);
  const changed = await inspectWorld({ ...order, kind: 'change', order_id: 'c', product_id: 'o' }, { version: '1.0.0' }, { connect });
  await changed.report();
  assert.deepEqual(calls.find(call => call.name === 'report_change_live').args, { order_id: 'c', version: '2.0.0' });
});

test('non-contract scenarios cannot start the stub', async () => {
  const world = {
    async listTools() { return []; },
    async callTool() { return { ok: true, data: { scenario: { id: 'halden-trail' } } }; }
  };
  await assert.rejects(inspectWorld({
    order_id: 'o', kind: 'new_product', world: { mcp_url: 'https://world.test', factory_token: 'test' }
  }, undefined, { connect: async () => world }), /Halden discovery requires durable storage/);
});

test('an unknown client is discovered and stored but cannot create or activate a product', async () => {
  const calls = [];
  const world = {
    async listTools() { return [{ name: 'view' }, { name: 'ask_person' }]; },
    async callTool(name, args) {
      calls.push({ name, args });
      if (name === 'view') return { ok: true, data: {
        scenario: { id: 'unknown-client' }, personas: [{ id: 'person-a', role: 'support lead' }]
      } };
      if (name === 'ask_person') return { ok: true, data: { reply: 'Further review is required.' } };
      throw new Error(`unexpected tool ${name}`);
    }
  };
  const store = new Store(':memory:');
  const front = new FrontDoor(store, { connect: async () => world });
  front.submitOrder({
    order_id: 'unknown-order', kind: 'new_product', request_text: 'Create a returns desk.',
    world: { mcp_url: 'https://world.test', factory_token: 'test' }
  }, 'run');
  await front.jobs.get(JSON.stringify(['run', 'unknown-order']));
  const mold = store.discovery('unknown-order', 'run');
  assert.equal(front.orderStatus({ order_id: 'unknown-order' }, 'run').state, 'failed');
  assert.equal(mold.productId, 'unknown-order');
  assert.equal(mold.runId, 'run');
  assert.equal(mold.policy.executable, false);
  assert.equal(mold.policy.rules.length, 11);
  assert.equal(store.product('unknown-order', 'run'), undefined);
  assert.ok(calls.every(call => ['view', 'ask_person'].includes(call.name)));
  store.close();
});

test('resuming a change preserves the version already activated before a crash', async () => {
  const store = new Store(':memory:');
  store.createOrder({ order_id: 'change', kind: 'change', product_id: 'product' });
  store.activate('change', 'product', '2.0.0');
  let version;
  const front = new FrontDoor(store, {
    prepare: async (_order, _current, saved) => {
      version = saved.version;
      return { version };
    }
  });
  front.start();
  await Promise.all([...front.jobs.values()]);
  assert.equal(version, '2.0.0');
  assert.equal(front.orderStatus({ order_id: 'change' }).release, '2.0.0');
  store.close();
});

test('a resumed legacy release restores the last live version if reporting fails', async () => {
  const store = new Store(':memory:');
  store.createOrder({ order_id: 'p', kind: 'new_product' }, 'run');
  store.activate('p', 'p', '1.0.0', 'run');
  store.updateOrder('p', 'live', 'live', 'active', '1.0.0', 'run');
  store.createOrder({ order_id: 'change', kind: 'change', product_id: 'p' }, 'run');
  store.activate('change', 'p', '2.0.0', 'run');
  const front = new FrontDoor(store, {
    prepare: async (_order, _current, saved) => ({
      version: saved.version, report: async () => { throw new Error('report failed'); }
    })
  });
  front.start();
  await Promise.all([...front.jobs.values()]);
  assert.equal(front.orderStatus({ order_id: 'change' }, 'run').state, 'failed');
  assert.equal(store.product('p', 'run').version, '1.0.0');
  store.close();
});

test('identifiers are scoped to a run', async () => {
  const store = new Store(':memory:');
  const front = new FrontDoor(store, { prepare: async () => ({ version: '1' }) });
  front.submitOrder({ order_id: 'same', kind: 'new_product' }, 'run-a');
  front.submitOrder({ order_id: 'same', kind: 'new_product' }, 'run-b');
  await Promise.all([...front.jobs.values()]);
  assert.equal(front.orderStatus({ order_id: 'same' }, 'run-a').state, 'live');
  assert.equal(front.orderStatus({ order_id: 'same' }, 'run-b').state, 'live');
  const input = { request_id: 'same', product_id: 'same', kind: 'ticket.created' };
  await front.deliver(input, 'run-a');
  await front.deliver(input, 'run-b');
  assert.ok(store.delivery('same', 'run-a'));
  assert.ok(store.delivery('same', 'run-b'));
  store.close();
});

test('a saved delivery is replayed after reopening the database', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'relay-test-'));
  const path = join(dir, 'state.sqlite');
  const input = { request_id: 'r', product_id: 'p', kind: 'schedule.daily' };
  try {
    let store = new Store(path);
    store.saveDelivery(input, { request_id: 'r', status: 'handled', served_by_version: '1' }, 'run');
    store.close();
    store = new Store(path);
    const front = new FrontDoor(store, { deliver: async () => { throw new Error('must not run'); } });
    assert.deepEqual(await front.deliver(input, 'run'), {
      request_id: 'r', status: 'handled', served_by_version: '1'
    });
    store.close();
  } finally {
    unlinkSync(path);
    rmdirSync(dir);
  }
});
