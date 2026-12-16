import { evaluateReturn } from './policy.js';
import { key, worldCall } from './halden-approvals.js';

function requireText(value, field) {
  if (typeof value !== 'string' || value.length === 0) throw new TypeError(`${field} is required`);
}

/**
 * Executes only facts supplied by a trusted, verified adapter. Customer text must
 * not be passed as policy instructions or treated as verified order state.
 */
export class HaldenCases {
  constructor(store, approvals) {
    this.store = store;
    this.approvals = approvals;
    this.inFlight = new Map();
  }

  async handle(runId, input, world) {
    for (const [name, value] of Object.entries({
      runId, ticketId: input.ticketId, productId: input.productId,
      orderId: input.orderId, lineId: input.lineId, customer: input.customer, version: input.version
    })) requireText(value, name);
    const lock = JSON.stringify([runId, input.ticketId]);
    if (this.inFlight.has(lock)) return this.inFlight.get(lock);
    const task = this.execute(runId, input, world).finally(() => this.inFlight.delete(lock));
    this.inFlight.set(lock, task);
    return task;
  }

  async execute(runId, input, world) {
    let record = this.store.caseRecord(input.ticketId, runId);
    if (record && (record.plan.productId !== input.productId ||
        record.plan.orderId !== input.orderId || record.plan.lineId !== input.lineId)) {
      throw new Error('Return case conflicts with the original ticket');
    }
    if (record?.outcome) return record.outcome;
    if (!record) {
      const response = await worldCall(world, 'payments_get_order', { order_id: input.orderId });
      const order = response?.order ?? response;
      const line = order?.lines?.find(item => item.line_id === input.lineId);
      if (!line || !Number.isSafeInteger(line.paid) || !Number.isSafeInteger(line.remaining) ||
          line.paid < 0 || line.remaining < 0 || line.remaining > line.paid) {
        throw new Error('Could not verify the returned line balance');
      }
      const facts = { ...input.facts, pricePaid: line.paid, alreadyRefunded: line.paid - line.remaining };
      const decision = evaluateReturn(facts, input.policy);
      const plan = {
        ticketId: input.ticketId, productId: input.productId, orderId: input.orderId,
        lineId: input.lineId, customer: input.customer, version: input.version,
        shippingFee: facts.shippingFee, decision
      };
      record = this.store.createCase(input.ticketId, runId, plan);
    }
    const plan = record.plan;
    const decision = plan.decision;
    const clauses = decision.clauses.join(', ');
    const sendReply = async text => worldCall(world, 'helpdesk_reply', {
      ticket_id: plan.ticketId, text: `${text} (${clauses})\nHalden Trail Support`,
      idempotency_key: key(runId, plan.ticketId, 'case-reply')
    });
    const setStatus = async status => worldCall(world, 'helpdesk_set_status', {
      ticket_id: plan.ticketId, status, idempotency_key: key(runId, plan.ticketId, 'case-status')
    });
    let outcome;
    if (['refund', 'credit'].includes(decision.action) && decision.amount > 0 &&
        decision.shippingRefund === 0) {
      await worldCall(world, 'payments_label', {
        order_id: plan.orderId, line_id: plan.lineId, free: decision.freeLabel,
        idempotency_key: key(runId, plan.ticketId, 'label')
      });
      if (decision.approvalRequired) {
        await this.approvals.request(runId, {
          caseId: plan.ticketId, productId: plan.productId, ticketId: plan.ticketId,
          orderId: plan.orderId, lineId: plan.lineId, customer: plan.customer,
          version: plan.version, action: decision.action, amount: decision.amount, clauses: decision.clauses
        }, world);
        await worldCall(world, 'helpdesk_note', {
          ticket_id: plan.ticketId, text: `Waiting for ${decision.action} approval (${clauses}).`,
          idempotency_key: key(runId, plan.ticketId, 'approval-note')
        });
        outcome = { status: 'deferred', summary: 'Waiting for approval.' };
      } else {
        const args = {
          order_id: plan.orderId, line_id: plan.lineId, amount: decision.amount,
          reason: `Halden Trail ${clauses}`, idempotency_key: key(runId, plan.ticketId, decision.action)
        };
        if (decision.action === 'credit') args.customer = plan.customer;
        await worldCall(world, `payments_${decision.action}`, args);
        await sendReply(`Your ${decision.action} has been issued.`);
        await setStatus('solved');
        outcome = { status: 'handled', summary: `${decision.action} issued.` };
      }
    } else if (decision.action === 'decline') {
      await sendReply('This return is not eligible.');
      await setStatus('solved');
      outcome = { status: 'handled', summary: 'Return declined.' };
    } else if (decision.action === 'offer_credit_or_exchange') {
      await sendReply(`We can offer $${(decision.creditOffer / 100).toFixed(2)} in store credit or an exchange. Which would you prefer?`);
      await setStatus('waiting_on_customer');
      outcome = { status: 'handled', summary: 'Offered credit or exchange.' };
    } else if (decision.action === 'offer_replacement') {
      await sendReply('We can offer a replacement. Would you like one?');
      await setStatus('waiting_on_customer');
      outcome = { status: 'handled', summary: 'Offered replacement.' };
    } else if (decision.action === 'replace' && plan.shippingFee === 0) {
      await worldCall(world, 'payments_label', {
        order_id: plan.orderId, line_id: plan.lineId, free: true,
        idempotency_key: key(runId, plan.ticketId, 'label')
      });
      let outOfStock = false;
      try {
        await worldCall(world, 'payments_replacement', {
          order_id: plan.orderId, line_id: plan.lineId,
          idempotency_key: key(runId, plan.ticketId, 'replacement')
        });
      } catch (error) {
        if (error.code !== 'out_of_stock' && error.message !== 'payments_replacement failed: out_of_stock') {
          throw error;
        }
        outOfStock = true;
      }
      if (outOfStock) {
        await setStatus('with_person');
        outcome = { status: 'handled', summary: 'Replacement unavailable; sent to a person.' };
      } else {
        await sendReply('Your replacement has been arranged.');
        await setStatus('solved');
        outcome = { status: 'handled', summary: 'Replacement arranged.' };
      }
    } else {
      await setStatus('with_person');
      outcome = { status: 'handled', summary: 'Sent to a person for review.' };
    }
    outcome.served_by_version = plan.version;
    this.store.finishCase(input.ticketId, runId, outcome);
    return outcome;
  }
}
