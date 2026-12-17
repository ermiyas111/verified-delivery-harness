import { key, worldCall } from './halden-approvals.js';
import { interpretTicket } from './halden-interpret.js';

async function setStatus(world, runId, ticketId, status) {
  await worldCall(world, 'helpdesk_set_status', {
    ticket_id: ticketId, status,
    idempotency_key: key(runId, ticketId, `delivery-status:${status}`)
  });
}

async function handoff(world, runId, ticketId) {
  await setStatus(world, runId, ticketId, 'with_person');
  return { status: 'handled', summary: 'Sent to a person for review.' };
}

async function requestIdentification(world, runId, ticketId) {
  await worldCall(world, 'helpdesk_reply', {
    ticket_id: ticketId,
    text: 'Please provide your order number or the email on the order. (R9)\nHalden Trail Support',
    idempotency_key: key(runId, ticketId, 'identification-reply')
  });
  await setStatus(world, runId, ticketId, 'waiting_on_customer');
  return { status: 'handled', summary: 'Requested order identification.' };
}

async function askCustomer(world, runId, ticketId, question) {
  await worldCall(world, 'helpdesk_reply', {
    ticket_id: ticketId, text: `${question}\nHalden Trail Support`,
    idempotency_key: key(runId, ticketId, 'clarification-reply')
  });
  await setStatus(world, runId, ticketId, 'waiting_on_customer');
  return { status: 'handled', summary: 'Requested clarification from customer.' };
}

export async function deliverHalden(input, version, runId, world, cases, policy = version === '1.0.0' ? 'v1' : 'holiday') {
  if (input.kind !== 'ticket.created') {
    return { status: 'rejected', summary: 'Unsupported delivery kind.' };
  }
  const ticketId = input.payload?.ticket_id;
  if (typeof ticketId !== 'string' || !ticketId) {
    throw new Error('Ticket delivery is missing ticket_id');
  }
  const ticketResult = await worldCall(world, 'helpdesk_get_ticket', { ticket_id: ticketId });
  const ticket = ticketResult.ticket ?? ticketResult;
  let orderId = ticket.order_id || input.payload?.order_id;
  const email = ticket.email ?? ticket.customer_email;
  const getOrder = async id => {
    try {
      const result = await worldCall(world, 'payments_get_order', { order_id: id });
      return result.order ?? result;
    } catch (error) {
      if (error.code !== 'order_unknown' && error.message !== 'payments_get_order failed: order_unknown') throw error;
    }
  };
  let order;
  if (typeof orderId === 'string' && orderId &&
      (ticket.order_id === orderId || typeof email === 'string' && email)) {
    const candidate = await getOrder(orderId);
    if (candidate && (ticket.order_id === orderId ||
        typeof candidate.email === 'string' && candidate.email.toLowerCase() === email.toLowerCase())) {
      order = candidate;
    }
  }
  if (!order && typeof email === 'string' && email) {
    const found = await worldCall(world, 'payments_find_orders', { query: email });
    if (Array.isArray(found.order_ids)) {
      const ids = [...new Set(found.order_ids.filter(id => typeof id === 'string' && id))];
      const candidates = await Promise.all(ids.map(async id => ({ id, order: await getOrder(id) })));
      const matches = candidates.filter(candidate => typeof candidate.order?.email === 'string' &&
        candidate.order.email.toLowerCase() === email.toLowerCase());
      if (matches.length === 1) {
        orderId = matches[0].id;
        order = matches[0].order;
      } else if (matches.length > 1) {
        return askCustomer(world, runId, ticketId, 'Which order contains the item you want to return? (R9)');
      }
    }
  }
  if (!order) return requestIdentification(world, runId, ticketId);
  const lines = Array.isArray(order.lines) ? order.lines.filter(line => line.line_id !== 'SHIP') : [];
  const customer = ticket.customer;
  if (typeof ticket.text !== 'string' || typeof customer !== 'string' ||
      typeof order.delivered_on !== 'string' || typeof order.dispute_open !== 'boolean' ||
      typeof order.gift !== 'boolean') {
    return handoff(world, runId, ticketId);
  }
  const historyResult = await worldCall(world, 'helpdesk_customer_returns', { customer, days: 90 });
  const count = historyResult.count ?? historyResult.return_count ??
    (Array.isArray(historyResult.returns) ? historyResult.returns.length : undefined);
  if (!Number.isSafeInteger(count) || count < 0) return handoff(world, runId, ticketId);
  if (order.dispute_open || count > 3) return handoff(world, runId, ticketId);
  const interpreted = interpretTicket(ticket, order, lines);
  if (interpreted.handoff) return handoff(world, runId, ticketId);
  if (interpreted.question) return askCustomer(world, runId, ticketId, interpreted.question);
  const selected = interpreted.line;
  if (typeof selected.final_sale !== 'boolean') return handoff(world, runId, ticketId);
  const shipping = order.lines.find(line => line.line_id === 'SHIP');
  const shippingRemaining = shipping?.remaining ?? order.shipping_fee;
  if ((interpreted.facts.storeError || interpreted.facts.defective) &&
      (!Number.isSafeInteger(shippingRemaining) || shippingRemaining < 0)) {
    return handoff(world, runId, ticketId);
  }
  const facts = {
    identified: true,
    ...interpreted.facts,
    openDispute: order.dispute_open,
    returnsLast90Days: count,
    virtualNow: input.virtual_now,
    deliveryDate: order.delivered_on,
    shippingFee: shippingRemaining ?? 0,
    finalSale: selected.final_sale
  };
  return cases.handle(runId, {
    ticketId, productId: input.product_id, orderId, lineId: selected.line_id,
    customer, version, policy, facts,
    choice: interpreted.choice, exchangeSku: interpreted.exchangeSku
  }, world);
}
