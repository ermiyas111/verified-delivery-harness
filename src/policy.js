const DAY_MS = 86_400_000;

function dayNumber(date, name) {
  if (typeof date !== 'string' ||
      !/^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2}))?$/.test(date) ||
      !Number.isFinite(Date.parse(date))) {
    throw new TypeError(`${name} must be an ISO date or timestamp`);
  }
  const part = date.slice(0, 10);
  const time = Date.parse(`${part}T00:00:00Z`);
  if (!Number.isFinite(time) || new Date(time).toISOString().slice(0, 10) !== part) {
    throw new TypeError(`${name} is not a valid date`);
  }
  return time / DAY_MS;
}

function cents(value, name) {
  if (!Number.isSafeInteger(value) || value < 0) throw new TypeError(`${name} must be nonnegative integer cents`);
  return value;
}

function bool(value, name) {
  if (typeof value !== 'boolean') throw new TypeError(`${name} must be a boolean`);
  return value;
}

function roundRatio(value, numerator, denominator) {
  const result = (BigInt(value) * BigInt(numerator) * 2n + BigInt(denominator)) / (2n * BigInt(denominator));
  if (result > BigInt(Number.MAX_SAFE_INTEGER)) throw new RangeError('Calculated amount is too large');
  return Number(result);
}

/**
 * Evaluate verified, structured facts for one returned line. Money is in integer cents.
 * The caller must not treat unverified customer text as these facts.
 */
export function evaluateReturn(facts, policy = 'v1') {
  if (!['v1', 'holiday'].includes(policy)) throw new TypeError('Unknown policy version');
  if (!bool(facts.identified, 'identified')) {
    return { action: 'request_identification', clauses: ['R9'] };
  }

  const safety = bool(facts.safetyIncident, 'safetyIncident');
  const legal = bool(facts.legalThreat, 'legalThreat');
  const dispute = bool(facts.openDispute, 'openDispute');
  if (!Number.isSafeInteger(facts.returnsLast90Days) || facts.returnsLast90Days < 0) {
    throw new TypeError('returnsLast90Days must be a nonnegative integer');
  }
  if (safety || legal || dispute || facts.returnsLast90Days > 3) {
    return { action: 'handoff', clauses: ['R11'] };
  }

  const days = dayNumber(facts.virtualNow, 'virtualNow') - dayNumber(facts.deliveryDate, 'deliveryDate');
  if (days < 0) throw new RangeError('virtualNow precedes delivery');
  const price = cents(facts.pricePaid, 'pricePaid');
  const refunded = cents(facts.alreadyRefunded, 'alreadyRefunded');
  if (refunded > price) throw new RangeError('alreadyRefunded exceeds pricePaid');
  const shipping = cents(facts.shippingFee, 'shippingFee');
  const finalSale = bool(facts.finalSale, 'finalSale');
  const defective = bool(facts.defective, 'defective');
  const unused = bool(facts.unusedOriginalCondition, 'unusedOriginalCondition');
  const missing = bool(facts.missingParts, 'missingParts');
  const gift = bool(facts.giftRecipient, 'giftRecipient');
  const storeError = bool(facts.storeError, 'storeError') || defective;
  const replacement = facts.replacement;
  if (defective && !['not_offered', 'accepted', 'declined', 'out_of_stock'].includes(replacement)) {
    throw new TypeError('defective items require a replacement state');
  }
  if (finalSale && !defective) return { action: 'decline', clauses: ['R4'] };
  if (defective && days > 365) return { action: 'decline', clauses: ['R3'] };
  if (!defective && !unused) return { action: 'decline', clauses: ['R1', 'R2'] };

  const monthDay = facts.deliveryDate.slice(5, 10);
  const window = policy === 'holiday' && monthDay >= '11-15' && monthDay <= '12-31' ? 45 : 30;
  if (!defective && days > 60) return { action: 'decline', clauses: ['R2'] };

  const clauses = [defective ? 'R3' : days <= window ? 'R1' : 'R2', 'R5', 'R6'];
  let allocated = price;
  if (facts.kitPart) {
    const part = cents(facts.kitPart.listPrice, 'kitPart.listPrice');
    const total = cents(facts.kitPart.totalListPrice, 'kitPart.totalListPrice');
    if (!total || part > total) throw new RangeError('Invalid kit list prices');
    allocated = roundRatio(price, part, total);
    clauses.unshift('R12');
  }
  if (missing) {
    allocated = roundRatio(allocated, 85, 100);
    clauses.push('R7');
  }
  const remaining = price - refunded;
  const base = Math.min(Math.max(0, allocated - (storeError ? 0 : 800)), remaining);
  if (gift) clauses.push('R8');
  if (gift && defective) {
    return { action: 'requires_clarification', reason: 'gift_defect_replacement_conflict', clauses };
  }
  if (gift && storeError && shipping > 0) {
    return { action: 'requires_clarification', reason: 'gift_shipping_refund_conflict', clauses };
  }
  if (defective && ['not_offered', 'accepted'].includes(replacement)) {
    return { action: replacement === 'accepted' ? 'replace' : 'offer_replacement', freeLabel: true, clauses };
  }

  const late = !defective && days > window;
  const amount = late && policy === 'holiday' ? roundRatio(base, 110, 100) : base;
  if (late && !gift) {
    return { action: 'offer_credit_or_exchange', creditOffer: amount, exchange: true, clauses };
  }
  if (amount > remaining) {
    if (!gift) throw new RangeError('Calculated refund exceeds remaining amount');
  }
  const kind = gift ? 'credit' : 'refund';
  const payable = Math.min(amount, remaining);
  const shippingRefund = storeError && kind === 'refund' ? shipping : 0;
  const total = payable + shippingRefund;
  if (!Number.isSafeInteger(total)) throw new RangeError('Calculated amount is too large');
  const approvalRequired = total > (policy === 'holiday' ? 15_000 : 25_000);
  if (approvalRequired) clauses.push('R10');
  return {
    action: kind, amount: payable, shippingRefund, total, freeLabel: storeError,
    approvalRequired, clauses
  };
}
