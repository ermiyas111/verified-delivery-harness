import { createHash } from 'node:crypto';

export function key(runId, caseId, action) {
  const hash = createHash('sha256').update(JSON.stringify([runId, caseId, action])).digest('hex');
  return `halden:${hash}`;
}

const READ_TOOLS = new Set([
  'helpdesk_get_ticket', 'helpdesk_customer_returns', 'payments_find_orders',
  'payments_get_order', 'teamchat_get_approval'
]);

function transient(error) {
  const code = error?.code ?? error?.cause?.code;
  const status = error?.status;
  return ['service_unavailable', 'temporarily_unavailable', 'temporary_error', 'transient_error',
    'rate_limited', 'timeout', 'http_503', 503, 'ECONNRESET', 'ETIMEDOUT', 'ECONNREFUSED', 'EAI_AGAIN'].includes(code) ||
    status === 429 || (status >= 500 && status <= 599) ||
    ['TimeoutError', 'AbortError'].includes(error?.name);
}

export async function retryTransient(operation, enabled = true) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await operation();
    } catch (error) {
      if (attempt >= 3 || !enabled || !transient(error)) throw error;
    }
    await new Promise(resolve => setTimeout(resolve, 100 * 2 ** attempt));
  }
}

export async function worldCall(world, name, args) {
  return retryTransient(async () => {
    const result = await world.callTool(name, args);
    if (result?.ok && result.data?.status === 'ok') return result.data.response;
    const detail = result?.data?.response?.error ?? result?.error?.code;
    const code = typeof detail === 'object' && detail !== null ? detail.code : detail;
    const error = new Error(`${name} failed: ${code ?? 'invalid response'}`);
    error.code = code;
    error.status = result?.data?.response?.status_code ?? result?.error?.status;
    throw error;
  }, READ_TOOLS.has(name) || Boolean(args?.idempotency_key));
}

function requireText(value, field) {
  if (typeof value !== 'string' || value.length === 0) throw new TypeError(`${field} is required`);
}

function validatePlan(plan) {
  for (const field of ['caseId', 'productId', 'ticketId', 'orderId', 'lineId', 'customer', 'version']) {
    requireText(plan[field], field);
  }
  if (!['refund', 'credit'].includes(plan.action)) throw new TypeError('Invalid approval action');
  if (!Number.isSafeInteger(plan.amount) || plan.amount <= 0) throw new TypeError('Invalid approval amount');
  if (plan.shippingAmount !== undefined &&
      (!Number.isSafeInteger(plan.shippingAmount) || plan.shippingAmount < 0 ||
       plan.shippingAmount > plan.amount || (plan.action !== 'refund' && plan.shippingAmount !== 0))) {
    throw new TypeError('Invalid approved shipping amount');
  }
  if (!Array.isArray(plan.clauses) || !plan.clauses.every(c => /^R(?:[1-9]|1[0-2])$/.test(c))) {
    throw new TypeError('Invalid policy clauses');
  }
}

export class HaldenApprovals {
  constructor(store, connect) {
    this.store = store;
    this.connect = connect;
    this.inFlight = new Map();
  }

  async request(runId, plan, world) {
    requireText(runId, 'runId');
    validatePlan(plan);
    const saved = this.store.createApproval(plan.caseId, plan, runId);
    if (saved.approval_id) return saved.approval_id;
    const response = await worldCall(world, 'teamchat_request_approval', {
      channel: '#refund-approvals', subject: plan.ticketId, amount: plan.amount,
      reason: `Halden Trail ${plan.action}; ${plan.clauses.join(', ')}`,
      idempotency_key: key(runId, plan.caseId, 'approval')
    });
    requireText(response?.approval_id, 'approval_id');
    this.store.setApprovalId(plan.caseId, runId, response.approval_id);
    return response.approval_id;
  }

  async handle(runId, event) {
    requireText(runId, 'runId');
    if (event?.type !== 'approval.decided') throw new Error('Unsupported approval event');
    const data = event.data;
    requireText(data?.approval_id, 'approval_id');
    const lock = JSON.stringify([runId, data.approval_id]);
    if (this.inFlight.has(lock)) return this.inFlight.get(lock);
    const task = this.resolve(runId, data).finally(() => this.inFlight.delete(lock));
    this.inFlight.set(lock, task);
    return task;
  }

  async resolve(runId, data) {
    const saved = this.store.approvalById(data.approval_id, runId);
    if (!saved) throw new Error('Approval event does not match a known case');
    if (saved.outcome) return saved.outcome;
    const plan = saved.plan;
    const world = await this.connect(runId, plan.productId);
    const approval = await worldCall(world, 'teamchat_get_approval', { approval_id: data.approval_id });
    const actual = approval?.approval ?? approval;
    if (actual.subject !== plan.ticketId || actual.amount !== plan.amount ||
        !['approved', 'rejected'].includes(actual.status) || actual.status !== data.decision) {
      throw new Error('Approval decision does not match the stored case');
    }
    if (actual.status === 'approved') {
      const shippingAmount = plan.shippingAmount ?? 0;
      const itemAmount = plan.amount - shippingAmount;
      if (!saved.verified) {
        const response = await worldCall(world, 'payments_get_order', { order_id: plan.orderId });
        const order = response?.order ?? response;
        const line = order?.lines?.find(item => item.line_id === plan.lineId);
        const shipping = shippingAmount > 0 && order?.lines?.find(item => item.line_id === 'SHIP');
        if ((itemAmount > 0 && (!line || !Number.isSafeInteger(line.remaining) || line.remaining < itemAmount)) ||
            (shippingAmount > 0 && (!shipping || !Number.isSafeInteger(shipping.remaining) || shipping.remaining < shippingAmount))) {
          throw new Error('Approved amount exceeds verified remaining line balance');
        }
        this.store.verifyApproval(data.approval_id, runId);
      }
      if (itemAmount > 0) {
        const args = {
          order_id: plan.orderId, line_id: plan.lineId, amount: itemAmount,
          reason: `Halden Trail ${plan.clauses.join(', ')}`,
          idempotency_key: key(runId, plan.caseId, plan.action)
        };
        if (plan.action === 'credit') args.customer = plan.customer;
        await worldCall(world, `payments_${plan.action}`, args);
      }
      if (shippingAmount > 0) {
        await worldCall(world, 'payments_refund', {
          order_id: plan.orderId, line_id: 'SHIP', amount: shippingAmount,
          reason: `Halden Trail ${plan.clauses.join(', ')}`,
          idempotency_key: key(runId, plan.caseId, 'shipping-refund')
        });
      }
    }
    await worldCall(world, 'helpdesk_reply', {
      ticket_id: plan.ticketId,
      text: actual.status === 'approved'
        ? `Your ${plan.action} was approved under ${plan.clauses.join(', ')}.\nHalden Trail Support`
        : `Your ${plan.action} request was not approved under R10. A team member will review it.\nHalden Trail Support`,
      idempotency_key: key(runId, plan.caseId, 'approval-reply')
    });
    await worldCall(world, 'helpdesk_set_status', {
      ticket_id: plan.ticketId, status: actual.status === 'approved' ? 'solved' : 'with_person',
      idempotency_key: key(runId, plan.caseId, 'approval-status')
    });
    const outcome = { status: actual.status, version: plan.version };
    this.store.finishApproval(data.approval_id, runId, outcome);
    return outcome;
  }
}
