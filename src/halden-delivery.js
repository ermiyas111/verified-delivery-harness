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

export async function deliverHalden(input, version, runId, world, cases) {
  if (input.kind !== 'ticket.created') {
    return { status: 'rejected', summary: 'Unsupported delivery kind.' };
  }
  const ticketId = input.payload?.ticket_id;
  if (typeof ticketId !== 'string' || !ticketId) {
    throw new Error('Ticket delivery is missing ticket_id');
  }
  const ticketResult = await worldCall(world, 'helpdesk_get_ticket', { ticket_id: ticketId });
  const ticket = ticketResult.ticket ?? ticketResult;
  let orderId = input.payload?.order_id || ticket.order_id;
  const email = ticket.email ?? ticket.customer_email;
  let identifiedByEmail = false;
  if (!orderId && typeof email === 'string' && email) {
    const found = await worldCall(world, 'payments_find_orders', { query: email });
    if (Array.isArray(found.order_ids) && found.order_ids.length === 1) {
      [orderId] = found.order_ids;
      identifiedByEmail = true;
    }
  }
  const identifiedByOrder = typeof orderId === 'string' && orderId && ticket.order_id === orderId;
  if (typeof orderId !== 'string' || !orderId ||
      (!identifiedByEmail && !identifiedByOrder && (typeof email !== 'string' || !email))) {
    return requestIdentification(world, runId, ticketId);
  }
  let result;
  try {
    result = await worldCall(world, 'payments_get_order', { order_id: orderId });
  } catch (error) {
    if (error.code !== 'order_unknown' && error.message !== 'payments_get_order failed: order_unknown') throw error;
    return requestIdentification(world, runId, ticketId);
  }
  const order = result.order ?? result;
  if (!identifiedByOrder && (typeof email !== 'string' || typeof order.email !== 'string' ||
      order.email.toLowerCase() !== email.toLowerCase())) {
    return requestIdentification(world, runId, ticketId);
  }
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
    customer, version, policy: version === '1.0.0' ? 'v1' : 'holiday', facts,
    choice: interpreted.choice, exchangeSku: interpreted.exchangeSku
  }, world);
}
