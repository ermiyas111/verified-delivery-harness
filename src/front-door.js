import { McpClient } from './mcp.js';
import { discoverHalden } from './discovery.js';
import { HaldenApprovals, retryTransient } from './halden-approvals.js';
import { HaldenCases } from './halden-cases.js';
import { deliverHalden } from './halden-delivery.js';

function requiredString(value, name) {
  if (typeof value !== 'string' || value.length === 0) throw new Error(`${name} is required`);
}

export class FrontDoor {
  constructor(store, { prepare, deliver, connect = connectWorld } = {}) {
    this.store = store;
    this.connect = (url, token) => retryTransient(() => connect(url, token));
    this.prepare = prepare ?? ((order, current, options) => inspectWorld(order, current, {
      ...options,
      connect: this.connect,
      persistDiscovery: mold => store.saveDiscovery(order.order_id, mold, options.runId)
    }));
    this.deliverApp = deliver;
    this.approvals = new HaldenApprovals(store, async (runId, productId) => {
      const product = store.product(productId, runId);
      if (!product) throw new Error('Approval product is not available');
      const [orderRun, orderId] = JSON.parse(product.order_id);
      const order = store.order(orderId, orderRun)?.input;
      if (!order?.world?.mcp_url || !order.world.app_token) {
        throw new Error('Approval product has no app credentials');
      }
      return this.connect(order.world.mcp_url, order.world.app_token);
    });
    this.haldenCases = new HaldenCases(store, this.approvals);
    this.jobs = new Map();
    this.deliveries = new Map();
  }

  start() {
    for (const [runId, id] of this.store.pendingOrders()) this.startOrder(id, runId);
  }

  describe() {
    return { contract_version: '1', name: 'Verified Delivery Harness', version: '0.1.0' };
  }

  submitOrder(input, runId = input.run_id ?? '') {
    requiredString(input.order_id, 'order_id');
    if (!['new_product', 'change'].includes(input.kind)) throw new Error('Unsupported order kind');
    if (input.kind === 'change') requiredString(input.product_id, 'product_id');
    if (input.run_id && runId && input.run_id !== runId) throw new Error('run_id does not match relay item');
    const created = this.store.createOrder(input, runId);
    if (created) this.startOrder(input.order_id, runId);
    return { accepted: true, product_id: this.store.order(input.order_id, runId).input.product_id ?? input.order_id };
  }

  startOrder(id, runId = '') {
    const key = JSON.stringify([runId, id]);
    if (this.jobs.has(key)) return;
    const job = Promise.resolve().then(() => this.runOrder(id, runId)).finally(() => this.jobs.delete(key));
    this.jobs.set(key, job);
  }

  async runOrder(id, runId = '') {
    const saved = this.store.order(id, runId);
    const order = saved.input;
    try {
      this.store.updateOrder(id, 'discovering', 'analyse', 'Inspecting the world', saved.release, runId);
      const current = order.kind === 'change' ? this.store.product(order.product_id, runId) : undefined;
      if (order.kind === 'change' && !current) throw new Error('Change product is not live');
      const previousOrder = current && JSON.parse(current.order_id);
      const previousMold = previousOrder && this.store.discovery(previousOrder[1], previousOrder[0]);
      const release = await this.prepare(order, current, { version: saved.release, runId, previousMold });
      if (!release || typeof release.version !== 'string' || !release.version) {
        throw new Error('No verified app release is available');
      }
      const productId = order.product_id ?? order.order_id;
      this.store.updateOrder(id, 'building', 'implement', 'Preparing release', release.version, runId);
      this.store.activate(id, productId, release.version, runId);
      if (release.report) await release.report();
      this.store.updateOrder(id, 'live', 'live', 'Release is active', release.version, runId);
    } catch (error) {
      this.store.updateOrder(id, 'failed', 'analyse', String(error.message).slice(0, 400), null, runId);
      console.error(`order ${id} failed: ${error.message}`);
    }
  }

  orderStatus({ order_id }, runId = '') {
    requiredString(order_id, 'order_id');
    const row = this.store.order(order_id, runId);
    if (!row) throw new Error('Unknown order_id');
    return Object.fromEntries(Object.entries({
      state: row.state, stage: row.stage, note: row.note, release: row.release
    }).filter(([, value]) => value !== null));
  }

  async deliver(input, runId = '') {
    requiredString(input.request_id, 'request_id');
    requiredString(input.product_id, 'product_id');
    requiredString(input.kind, 'kind');
    const key = JSON.stringify([runId, input.request_id]);
    const previous = this.store.delivery(input.request_id, runId);
    if (previous) {
      if (previous.product_id !== input.product_id) throw new Error('request_id belongs to another product');
      return previous.output;
    }
    if (this.deliveries.has(key)) {
      const current = this.deliveries.get(key);
      if (current.productId !== input.product_id) throw new Error('request_id belongs to another product');
      return current.task;
    }
    const task = this.executeDelivery(input, runId).finally(() => this.deliveries.delete(key));
    this.deliveries.set(key, { productId: input.product_id, task });
    return task;
  }

  async executeDelivery(input, runId) {
    const ticketTime = input.kind === 'ticket.created' && typeof input.payload?.ticket_id === 'string'
      ? this.store.firstTicketTime(input.product_id, input.payload.ticket_id, runId) ?? input.virtual_now
      : input.virtual_now;
    for (const change of this.store.pendingChanges(input.product_id, runId)) {
      const effectiveTime = change.input.virtual_now;
      if (effectiveTime && ticketTime && Date.parse(ticketTime) <= Date.parse(effectiveTime)) continue;
      this.startOrder(change.input.order_id, runId);
      await this.jobs.get(JSON.stringify([runId, change.input.order_id]));
      if (this.store.order(change.input.order_id, runId).state !== 'live') {
        throw new Error('Pending change could not be activated');
      }
    }
    const product = this.store.product(input.product_id, runId);
    let output;
    if (!product) {
      output = {
        request_id: input.request_id, status: 'rejected',
        ...(product ? { served_by_version: product.version } : {}),
        summary: 'No verified handler is available for this product.'
      };
    } else {
      const [orderRun, orderId] = JSON.parse(product.order_id);
      const order = this.store.order(orderId, orderRun)?.input;
      const mold = this.store.discovery(orderId, orderRun);
      if (this.deliverApp) {
        output = await this.deliverApp(input, product.version);
      } else if (mold?.scenario?.id === 'halden-trail') {
        if (!order?.world?.mcp_url || !order.world.app_token) throw new Error('Missing app credentials');
        let version = product.version;
        if (order.kind === 'change' && order.virtual_now && ticketTime) {
          const changeTime = Date.parse(order.virtual_now);
          const deliveryTime = Date.parse(ticketTime);
          if (!Number.isFinite(changeTime) || !Number.isFinite(deliveryTime)) {
            throw new Error('Invalid virtual time for change routing');
          }
          if (deliveryTime <= changeTime) {
            const previousMajor = Number.parseInt(product.version, 10) - 1;
            if (previousMajor < 1) throw new Error('Missing previous release for change routing');
            version = `${previousMajor}.0.0`;
          }
        }
        const world = await this.connect(order.world.mcp_url, order.world.app_token);
        output = await deliverHalden({ ...input, virtual_now: ticketTime }, version, runId, world, this.haldenCases);
        output = { ...output, served_by_version: output.served_by_version ?? version };
      } else {
        output = await contractCheckDelivery(input);
      }
      if (!output || !['handled', 'deferred', 'rejected'].includes(output.status)) {
        throw new Error('App returned an invalid delivery status');
      }
      output = { ...output, request_id: input.request_id, served_by_version: output.served_by_version ?? product.version };
    }
    this.store.saveDelivery(input, output, runId);
    return output;
  }

  async call(name, args, { runId = '' } = {}) {
    switch (name) {
      case 'describe': return this.describe();
      case 'submit_order': return this.submitOrder(args, runId);
      case 'order_status': return this.orderStatus(args, runId);
      case 'deliver': return this.deliver(args, runId);
      default: throw new Error('Unknown factory tool');
    }
  }

  async webhook(body, runId) {
    return this.approvals.handle(runId, body);
  }
}

async function connectWorld(url, token) {
  const world = new McpClient(url, token, { timeoutMs: 15_000 });
  await world.connect();
  return world;
}

export async function inspectWorld(order, current, {
  connect = connectWorld, version: savedVersion = null, persistDiscovery, previousMold
} = {}) {
  if (!order.world?.mcp_url || !order.world?.factory_token) {
    throw new Error('Order has no world MCP URL or factory token');
  }
  const world = await connect(order.world.mcp_url, order.world.factory_token);
  const tools = await world.listTools();
  console.log(`world tools: ${tools.map(tool => tool.name).join(', ')}`);
  const view = await world.callTool('view', {});
  if (view?.ok && view.data?.scenario?.id === 'halden-trail') {
    if (!persistDiscovery) throw new Error('Halden discovery requires durable storage');
    await discoverHalden(world, view, tools, persistDiscovery, { previousMold });
  }
  const scenario = view?.data?.scenario?.id;
  if (!view?.ok || !['factory-contract-check', 'halden-trail'].includes(scenario)) {
    throw new Error('No verified app adapter is implemented for this world');
  }
  if (scenario === 'halden-trail' && order.kind === 'change') {
    const text = order.request_text ?? '';
    const rules = [/holiday/i, /\b45\s+days?\b/i, /\b10\s*(?:%|percent)/i,
      /\b150\b/, /\bnov(?:ember)?\s+15\b/i, /\bdec(?:ember)?\s+31\b/i];
    if (!rules.every(rule => rule.test(text))) throw new Error('Unsupported Halden change order');
  }
  const version = savedVersion ?? (order.kind === 'change'
    ? `${Number.parseInt(current.version, 10) + 1}.0.0`
    : '1.0.0');
  return {
    version,
    report: async () => {
      const name = order.kind === 'change' ? 'report_change_live' : 'mark_build_complete';
      const args = order.kind === 'change'
        ? { order_id: order.order_id, version }
        : { order_id: order.order_id, release: {
          product_id: order.product_id ?? order.order_id, version,
          notes: scenario === 'halden-trail'
            ? 'Halden returns desk with conservative handoff for uncertain cases.'
            : 'Contract-check stub: records deliveries; does not execute shop actions.'
        } };
      const result = await world.callTool(name, args);
      if (!result?.ok) throw new Error(`${name} was rejected by the world`);
    }
  };
}

async function contractCheckDelivery(input) {
  if (input.kind !== 'ticket.created' && !input.kind.startsWith('schedule.')) {
    return { status: 'rejected', summary: 'Unsupported contract-check delivery kind.' };
  }
  return { status: 'handled', summary: 'Contract-check stub recorded the delivery; no shop action was performed.' };
}
