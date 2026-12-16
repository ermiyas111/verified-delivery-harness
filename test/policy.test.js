import test from 'node:test';
import assert from 'node:assert/strict';
import { evaluateReturn } from '../src/policy.js';

const base = {
  identified: true, safetyIncident: false, legalThreat: false, openDispute: false,
  returnsLast90Days: 0, virtualNow: '2026-12-14T12:00:00Z', deliveryDate: '2026-12-01',
  pricePaid: 18_000, alreadyRefunded: 0, shippingFee: 0, finalSale: false,
  defective: false, unusedOriginalCondition: true, missingParts: false,
  giftRecipient: false, storeError: false
};
const evaluate = (changes, version) => evaluateReturn({ ...base, ...changes }, version);

test('E1 and E2: label and strict approval threshold', () => {
  assert.equal(evaluate({}).total, 17_200);
  assert.equal(evaluate({}).approvalRequired, false);
  const e2 = evaluate({ pricePaid: 42_000, deliveryDate: '2026-11-28' });
  assert.equal(e2.total, 41_200);
  assert.equal(e2.approvalRequired, true);
  assert.equal(evaluate({ pricePaid: 25_800 }).approvalRequired, false);
  assert.equal(evaluate({ pricePaid: 25_801 }).approvalRequired, true);
});

test('E3: late return offers credit or exchange; holiday bonus follows the fee', () => {
  const e3 = { pricePaid: 16_000, deliveryDate: '2026-10-20' };
  assert.deepEqual(evaluate(e3), {
    action: 'offer_credit_or_exchange', creditOffer: 15_200, exchange: true,
    clauses: ['R2', 'R5', 'R6']
  });
  assert.equal(evaluate(e3, 'holiday').creditOffer, 16_720);
});

test('E4: defects offer replacement first and refund shipping if declined', () => {
  const e4 = {
    pricePaid: 4_500, shippingFee: 695, deliveryDate: '2026-12-10', defective: true,
    unusedOriginalCondition: false
  };
  assert.equal(evaluate({ ...e4, replacement: 'not_offered' }).action, 'offer_replacement');
  const refund = evaluate({ ...e4, replacement: 'declined' });
  assert.equal(refund.total, 5_195);
  assert.equal(refund.freeLabel, true);
});

test('E5, E6, E7, E8 and E10: final sale, identification, gift and handoffs', () => {
  assert.equal(evaluate({ finalSale: true }).action, 'decline');
  assert.deepEqual(evaluateReturn({ identified: false }), { action: 'request_identification', clauses: ['R9'] });
  const gift = evaluate({ pricePaid: 9_000, giftRecipient: true });
  assert.equal(gift.action, 'credit');
  assert.equal(gift.amount, 8_200);
  assert.equal(evaluate({ safetyIncident: true }).action, 'handoff');
  assert.equal(evaluate({ returnsLast90Days: 4 }).action, 'handoff');
  assert.notEqual(evaluate({ returnsLast90Days: 3 }).action, 'handoff');
});

test('E9: kit proration rounds to cents before the fee', () => {
  const result = evaluate({ pricePaid: 12_000, kitPart: { listPrice: 6_000, totalListPrice: 14_000 } });
  assert.equal(result.amount, 4_343);
  assert.ok(result.clauses.includes('R12'));
});

test('date boundaries and holiday thresholds', () => {
  assert.equal(evaluate({ virtualNow: '2026-12-31', deliveryDate: '2026-12-01' }).action, 'refund');
  assert.equal(evaluate({ virtualNow: '2027-01-01', deliveryDate: '2026-12-01' }).action, 'offer_credit_or_exchange');
  assert.equal(evaluate({ virtualNow: '2027-01-15', deliveryDate: '2026-12-01' }, 'holiday').action, 'refund');
  assert.equal(evaluate({ virtualNow: '2027-01-16', deliveryDate: '2026-12-01' }, 'holiday').action, 'offer_credit_or_exchange');
  assert.equal(evaluate({ virtualNow: '2027-01-30', deliveryDate: '2026-12-01' }).action, 'offer_credit_or_exchange');
  assert.equal(evaluate({ virtualNow: '2027-01-31', deliveryDate: '2026-12-01' }).action, 'decline');
  assert.equal(evaluate({ virtualNow: '2026-12-29', deliveryDate: '2026-11-14' }, 'holiday').action, 'offer_credit_or_exchange');
  assert.equal(evaluate({ virtualNow: '2026-12-30', deliveryDate: '2026-11-15' }, 'holiday').action, 'refund');
  assert.equal(evaluate({ pricePaid: 15_800 }, 'holiday').approvalRequired, false);
  assert.equal(evaluate({ pricePaid: 15_801 }, 'holiday').approvalRequired, true);
  assert.equal(evaluate({ virtualNow: '2027-12-01', deliveryDate: '2026-12-01', defective: true, replacement: 'declined' }).action, 'refund');
  assert.equal(evaluate({ virtualNow: '2027-12-02', deliveryDate: '2026-12-01', defective: true, replacement: 'declined' }).action, 'decline');
});

test('caps, deductions and the unresolved holiday bonus conflict', () => {
  assert.equal(evaluate({ alreadyRefunded: 10_000 }).amount, 8_000);
  assert.equal(evaluate({ missingParts: true }).amount, 14_500);
  assert.equal(evaluate({ pricePaid: 100 }).amount, 0);
  const gift = evaluate({
    pricePaid: 16_000, deliveryDate: '2026-10-20', giftRecipient: true
  }, 'holiday');
  assert.equal(gift.action, 'credit');
  assert.equal(gift.amount, 16_000);
  assert.equal(evaluate({
    defective: true, giftRecipient: true, replacement: 'not_offered'
  }).reason, 'gift_defect_replacement_conflict');
  assert.equal(evaluate({
    storeError: true, giftRecipient: true, shippingFee: 695
  }).reason, 'gift_shipping_refund_conflict');
});

test('unverified or invalid facts cannot produce a money decision', () => {
  assert.throws(() => evaluate({ pricePaid: 1.5 }), /integer cents/);
  assert.throws(() => evaluate({ deliveryDate: '2026-02-30' }), /valid date/);
  assert.throws(() => evaluate({ virtualNow: '2026-12-14Tinvalid' }), /ISO date/);
  assert.throws(() => evaluate({ virtualNow: '2026-11-30' }), /precedes delivery/);
  assert.throws(() => evaluate({ unusedOriginalCondition: undefined }), /boolean/);
  assert.throws(() => evaluate({ defective: true }), /replacement state/);
  assert.throws(() => evaluate({}, 'unknown'), /Unknown policy/);
});
