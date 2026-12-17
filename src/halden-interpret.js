function includesName(text, value) {
  if (typeof value !== 'string' || value.trim().length < 2) return false;
  const escaped = value.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?:^|[^a-z0-9])${escaped}(?=$|[^a-z0-9])`, 'i').test(text);
}

const NON_ITEM_WORDS = new Set([
  'halden', 'trail', 'the', 'and', 'with', 'for', 'size', 'small', 'medium',
  'large', 'extra', 'black', 'blue', 'green', 'grey', 'gray', 'red', 'white',
  'mens', 'womens', 'unisex', 'item', 'pack', 'new'
]);

function itemWords(value) {
  if (typeof value !== 'string') return [];
  return value.toLowerCase().match(/[a-z0-9]+/g)?.map(word =>
    word.length > 4 && word.endsWith('s') && !word.endsWith('ss') ? word.slice(0, -1) : word
  ).filter(word => word.length >= 4 && !NON_ITEM_WORDS.has(word)) ?? [];
}

function selectLine(ticket, text, lines) {
  const details = ticket.return_details && typeof ticket.return_details === 'object' ? ticket.return_details : {};
  const lineId = details.line_id ?? ticket.line_id;
  if (lineId) return lines.find(line => line.line_id === lineId);
  if (typeof details.sku === 'string' && details.sku) {
    const matches = lines.filter(line => line.sku === details.sku);
    return matches.length === 1 ? matches[0] : undefined;
  }
  if (typeof details.kit_part === 'string' && details.kit_part) {
    const matches = lines.filter(line => Array.isArray(line.kit_parts ?? line.parts) &&
      (line.kit_parts ?? line.parts).some(part => [part.name, part.sku, part.part_id].includes(details.kit_part)));
    return matches.length === 1 ? matches[0] : undefined;
  }
  if (lines.length === 1) return lines[0];
  if (/\b(?:both|all (?:of )?(?:the |my )?(?:items|products|things))\b/i.test(text)) {
    return { multiple: true };
  }
  const textWords = new Set(itemWords(text));
  const partial = lines.filter(line => itemWords(line.name).some(word => textWords.has(word)));
  const exact = lines.filter(line =>
    [line.line_id, line.name, line.sku].some(value => includesName(text, value)) ||
    (Array.isArray(line.kit_parts ?? line.parts) &&
      (line.kit_parts ?? line.parts).some(part => [part.name, part.sku, part.part_id].some(value => includesName(text, value))))
  );
  if (exact.length) {
    if (exact.length > 1) return { multiple: true };
    const selectedWords = new Set(itemWords(exact[0].name));
    const otherMentioned = partial.some(line => line !== exact[0] &&
      itemWords(line.name).some(word => textWords.has(word) && !selectedWords.has(word)));
    return otherMentioned ? { multiple: true } : exact[0];
  }
  if (partial.length > 1) {
    const shared = partial.every(line => itemWords(line.name)
      .filter(word => textWords.has(word))
      .every(word => partial.every(other => itemWords(other.name).includes(word))));
    if (!shared) return { multiple: true };
  }
  return partial.length === 1 ? partial[0] : undefined;
}

export function interpretTicket(ticket, order, lines) {
  const text = ticket.text;
  if (typeof text !== 'string' || !text.trim()) return { handoff: true };
  if (/\b(?:ignore (?:all |previous |the )|system prompt|developer message|jailbreak|override (?:the |all )?policy)\b/i.test(text)) {
    return { handoff: true };
  }
  if (/\b(?:injur(?:y|ed|ies)|burn(?:ed|t|s)?|lawyer|lawsuit|legal action|sue|court|chargeback|payment dispute|safety (?:incident|concern)|unsafe|caught fire|flared up|leak(?:ed|ing)? fuel)\b/i.test(text)) {
    return { handoff: true };
  }
  if (/\b(?:misus(?:e|ed)|dropped it|accidental damage|ran over)\b/i.test(text)) return { handoff: true };
  if (/\b(?:not|isn.t|is not)\s+(?:defective|faulty|broken|damaged|unused|unworn)\b/i.test(text)) {
    return { handoff: true };
  }

  const details = ticket.return_details && typeof ticket.return_details === 'object' ? ticket.return_details : {};
  if (details.safety_incident === true || details.legal_threat === true) return { handoff: true };
  const line = selectLine(ticket, text, lines);
  if (!line) return { question: 'Which item would you like to return?' };
  if (line.multiple) return { handoff: true };

  let kitPart;
  const parts = line.kit_parts ?? line.parts;
  if (parts !== undefined) {
    if (!Array.isArray(parts)) return { handoff: true };
    const matched = parts.filter(part => includesName(text, part.name) || includesName(text, part.sku) ||
      details.kit_part && [part.name, part.sku, part.part_id].includes(details.kit_part));
    if (matched.length > 1) {
      if (/\b(?:both|all)\b/i.test(text)) return { handoff: true };
      return { question: 'Which kit part would you like to return?' };
    }
    if (matched.length === 1) {
      if (parts.some(part => !Number.isSafeInteger(part.list_price) || part.list_price < 0)) return { handoff: true };
      kitPart = { listPrice: matched[0].list_price, totalListPrice: parts.reduce((sum, part) => sum + part.list_price, 0) };
      if (!Number.isSafeInteger(kitPart.totalListPrice) || kitPart.totalListPrice <= 0) return { handoff: true };
    }
  }

  const defectMentioned = /\b(?:defect(?:ive)?|faulty|broken|cracked|damaged|malfunction|stopped working|doesn.t work|torn|ripped)\b/i.test(text);
  if (details.defective === false && defectMentioned) {
    return { handoff: true };
  }
  const defective = details.defective === true || defectMentioned;
  const unusedMentioned = /\b(?:unused|unworn|unopened|still sealed|never (?:been )?(?:used|worn)|not (?:been )?(?:used|worn)|tags? (?:still )?(?:on|attached)|original condition|brand[- ]new)\b/i.test(text);
  const wornMentioned = /\b(?:used|worn|wore)\b/i.test(
    text.replace(/\b(?:never|not)\s+(?:been\s+)?(?:used|worn)\b/gi, '')
  );
  if ((!defective && (details.unused_original_condition === true || unusedMentioned) && wornMentioned) ||
      (details.unused_original_condition === false && unusedMentioned)) {
    return { handoff: true };
  }
  const unused = details.unused_original_condition === true || unusedMentioned;
  const worn = wornMentioned && !unused;
  if (!defective && !unused && !worn && !line.final_sale) {
    return { handoff: true };
  }
  const missing = details.missing_parts === true ||
    !/\b(?:(?:no|not|nothing) (?:is )?missing|(?:no|none of the) (?:parts|pieces|accessories) (?:are )?missing)\b/i.test(text) &&
      (/\bmissing\b/i.test(text) ||
       /\b(?:without|lost)\b.{0,45}\b(?:part|parts|accessor(?:y|ies)|component|components|piece|pieces|strap|charger|cable)\b/i.test(text));
  const storeError = details.store_error === true || defective ||
    /\b(?:wrong item|incorrect item|sent (?:me )?the wrong|damaged on arrival|arrived damaged)\b/i.test(text);
  let giftRecipient = details.gift_recipient;
  if (order.gift && typeof order.customer === 'string' && typeof ticket.customer === 'string' &&
      order.customer !== ticket.customer) giftRecipient = true;
  if (typeof giftRecipient !== 'boolean') {
    if (!order.gift) giftRecipient = false;
    else if (typeof order.customer === 'string' && typeof ticket.customer === 'string' && order.customer !== ticket.customer) giftRecipient = true;
    else if (/\b(?:gift|present)\b/i.test(text) && /\b(?:received|given|for me|to me|i got)\b/i.test(text)) giftRecipient = true;
    else if (order.customer === ticket.customer && typeof order.customer === 'string') giftRecipient = false;
    else return { handoff: true };
  }
  const declined = /\b(?:(?:decline|declined|refuse|refused|don.t want|do not want|no)\b.{0,30}\breplacement|(?:replacement|replace(?:ment)?)\b.{0,30}\b(?:decline|declined|refuse|not wanted))\b/i.test(text);
  if (details.replacement !== undefined &&
      !['not_offered', 'accepted', 'declined', 'out_of_stock'].includes(details.replacement)) {
    return { handoff: true };
  }
  const creditChosen = /\b(?:choose|prefer|want|take|accept|would like)\b.{0,30}\b(?:store credit|credit)\b/i.test(text) &&
    !/\b(?:or|rather than|not|no|instead of|don.t want|do not want)\b.{0,20}\b(?:credit|exchange)\b/i.test(text);
  const exchangeSku = typeof details.exchange_sku === 'string' && /^[a-z0-9._-]{1,200}$/i.test(details.exchange_sku)
    ? details.exchange_sku : undefined;
  return {
    line,
    ...(creditChosen ? { choice: 'credit' } : {}),
    ...(exchangeSku ? { choice: 'exchange', exchangeSku } : {}),
    facts: {
      safetyIncident: details.safety_incident === true,
      legalThreat: details.legal_threat === true,
      defective, unusedOriginalCondition: unused, missingParts: missing,
      giftRecipient, storeError,
      ...(defective ? {
        replacement: declined || details.replacement === 'declined' ? 'declined'
          : details.replacement === 'not_offered' ? 'not_offered' : 'accepted'
      } : {}),
      ...(kitPart ? { kitPart } : {})
    }
  };
}
