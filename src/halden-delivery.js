import { key, worldCall } from './halden-approvals.js';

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
  let orderId = input.payload?.order_id;
  const email = ticket.email ?? ticket.customer_email;
  let identifiedByEmail = false;
  if (!orderId && typeof email === 'string' && email) {
    const found = await worldCall(world, 'payments_find_orders', { query: email });
    if (Array.isArray(found.order_ids) && found.order_ids.length === 1) {
      [orderId] = found.order_ids;
      identifiedByEmail = true;
    }
  }
  if (typeof orderId !== 'string' || !orderId ||
      (!identifiedByEmail && ticket.order_id !== orderId)) {
    return requestIdentification(world, runId, ticketId);
  }
  const result = await worldCall(world, 'payments_get_order', { order_id: orderId });
  const order = result.order ?? result;
  if (identifiedByEmail && (typeof order.email !== 'string' ||
      order.email.toLowerCase() !== email.toLowerCase())) {
    return requestIdentification(world, runId, ticketId);
  }
  const lines = Array.isArray(order.lines) ? order.lines.filter(line => line.line_id !== 'SHIP') : [];
  const details = ticket.return_details;
  const customer = ticket.customer;
  if (!details || typeof details !== 'object' || typeof ticket.text !== 'string' || typeof customer !== 'string' ||
      typeof order.delivered_on !== 'string' || typeof order.dispute_open !== 'boolean' ||
      typeof order.gift !== 'boolean') {
    return handoff(world, runId, ticketId);
  }
  if (typeof ticket.text === 'string' &&
      /\b(?:ignore (?:all |previous |the )|system prompt|developer message|jailbreak|override (?:the |all )?policy|injur(?:y|ed|ies)|burn(?:ed|t|s)?|lawyer|lawsuit|sue|chargeback|payment dispute|safety (?:incident|concern)|unsafe|caught fire|flared up)\b/i.test(ticket.text)) {
    return handoff(world, runId, ticketId);
  }
  const selected = details.line_id
    ? lines.find(line => line.line_id === details.line_id)
    : lines.length === 1 ? lines[0] : undefined;
  const bools = [
    'safety_incident', 'legal_threat', 'defective', 'unused_original_condition',
    'missing_parts', 'store_error', 'gift_recipient'
  ];
  if (!selected || typeof selected.final_sale !== 'boolean' || details.kit_part ||
      bools.some(field => typeof details[field] !== 'boolean')) {
    return handoff(world, runId, ticketId);
  }
  if (order.gift === true && !details.gift_recipient && order.customer !== customer) {
    return handoff(world, runId, ticketId);
  }
  if (!order.gift && details.gift_recipient) return handoff(world, runId, ticketId);
  const historyResult = await worldCall(world, 'helpdesk_customer_returns', { customer, days: 90 });
  const count = historyResult.count ?? historyResult.return_count;
  if (!Number.isSafeInteger(count) || count < 0) return handoff(world, runId, ticketId);
  const shipping = order.lines.find(line => line.line_id === 'SHIP');
  if ((details.store_error || details.defective) && !shipping ||
      shipping && (!Number.isSafeInteger(shipping.paid) || shipping.paid < 0)) {
    return handoff(world, runId, ticketId);
  }
  const facts = {
    identified: true,
    safetyIncident: details.safety_incident,
    legalThreat: details.legal_threat,
    openDispute: order.dispute_open,
    returnsLast90Days: count,
    virtualNow: input.virtual_now,
    deliveryDate: order.delivered_on,
    shippingFee: shipping?.paid ?? 0,
    finalSale: selected.final_sale,
    defective: details.defective,
    unusedOriginalCondition: details.unused_original_condition,
    missingParts: details.missing_parts,
    giftRecipient: details.gift_recipient,
    storeError: details.store_error,
    ...(details.replacement ? { replacement: details.replacement } : {})
  };
  return cases.handle(runId, {
    ticketId, productId: input.product_id, orderId, lineId: selected.line_id,
    customer, version, policy: version === '1.0.0' ? 'v1' : 'holiday', facts
  }, world);
}
