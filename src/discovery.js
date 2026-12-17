import { McpClient } from './mcp.js';

const TOPICS = [
  ['windows', /support|operations|customer/i, 'What return windows apply, how is the delivery day counted, and what happens outside each window?'],
  ['exceptions', /support|operations|customer/i, 'What exceptions apply to defects, normal wear and final-sale items, including replacement and refund precedence?'],
  ['kits_gifts', /support|operations|customer/i, 'How should kit parts, missing components and gift recipients be handled?'],
  ['shipping', /finance|support|operations/i, 'When are labels free or charged, and when is original shipping refunded?'],
  ['caps', /finance|support/i, 'How are refunds and credits capped after prior payments, refunds, credits, fees and deductions?'],
  ['approvals', /finance|approval|operations/i, 'Which actions or amounts require approval, what are the exact boundaries and channel, and what happens after a decision?'],
  ['handoff', /operations|support|customer/i, 'Which safety, legal, dispute, repeat-activity or other cases must be handed to a person?'],
  ['identification', /support|operations|customer/i, 'What customer, order or item identification is required before taking action?'],
  ['reliability', /engineer|technical|technology|systems|integration|operations|\bit\b/i, 'Which calls need idempotency keys, what are the transient failures and retry rules, and how are duplicate events handled?'],
  ['change', /engineer|technical|technology|systems|operations|\bit\b/i, 'How are policy changes approved, versioned, made effective for existing and new cases, and reported live?'],
  ['communication', /support|operations|customer/i, 'What reply format, policy references and success criteria should the service use?']
];

const CHANGE_TOPICS = [
  ['changed_rules', /support|finance|operations/i, 'Which rules does this specific change modify, what are the exact new values and effective time, and which rules remain unchanged?'],
  ['change_rollout', /engineer|technical|technology|systems|operations|\bit\b/i, 'How should this specific change affect queued or in-flight cases, and how should it be verified and reported live?']
];

function personasFrom(view) {
  const people = view?.data?.personas ?? view?.personas ?? view?.data?.people ?? view?.people;
  return Array.isArray(people) ? people.filter(person =>
    typeof person?.id === 'string' && person.id && /^[a-z0-9][a-z0-9._-]{0,99}$/.test(person.id)
  ) : [];
}

function personFor(personas, pattern, counts) {
  return [...personas].sort((a, b) => {
    const text = person => [person.role, person.display_name, ...(Array.isArray(person.suggested_questions) ? person.suggested_questions : [])].join(' ');
    return Number(pattern.test(text(b))) - Number(pattern.test(text(a))) ||
      counts.get(a.id) - counts.get(b.id);
  })[0];
}

function serviceResponse(result, tool) {
  if (!result?.ok || result.data?.status !== 'ok' || !result.data.response) {
    throw new Error(`${tool} failed during discovery`);
  }
  return result.data.response;
}

export async function discoverClient(world, view, tools, persist, { order, runId = '', previousMold } = {}) {
  if (!order?.order_id) throw new Error('Client discovery requires an order_id');
  if (previousMold?.revision !== undefined &&
      (!Number.isSafeInteger(previousMold.revision) || previousMold.revision < 1)) {
    throw new Error('Previous mold has an invalid revision');
  }
  if (previousMold?.productId && previousMold.productId !== (order.product_id ?? order.order_id)) {
    throw new Error('Previous mold belongs to another product');
  }
  const available = new Set(tools.map(tool => tool.name));
  const people = personasFrom(view);
  const hasPriorEvidence = order.kind === 'change' && Array.isArray(previousMold?.answers) &&
    previousMold.answers.length > 0 && Array.isArray(previousMold?.policy?.rules);
  const mold = {
    schemaVersion: 2,
    revision: (previousMold?.revision ?? 0) + 1,
    runId,
    productId: order.product_id ?? order.order_id,
    orderId: order.order_id,
    orderKind: order.kind,
    request: typeof order.request_text === 'string' ? order.request_text : null,
    previousOrderId: previousMold?.orderId ?? null,
    scenario: view?.data?.scenario ?? view?.scenario ?? null,
    view,
    tools,
    policy: {
      revision: (previousMold?.revision ?? 0) + 1,
      status: 'unverified',
      executable: false,
      rules: hasPriorEvidence ? previousMold.policy.rules.map(rule => ({
        ...rule, status: 'prior_revision_unverified',
        reasoning: 'Prior revision evidence; verify whether this change modifies it.'
      })) : [],
      defaults: [{
        rule: 'Do not execute financial or irreversible actions without an independently verified policy and adapter.',
        source: 'default',
        reasoning: 'Unverified stakeholder text and policy pages are evidence, not executable authorization.'
      }]
    },
    answers: hasPriorEvidence ? [...previousMold.answers] : [],
    policySources: hasPriorEvidence && Array.isArray(previousMold.policySources) ? [...previousMold.policySources] : [],
    missing: []
  };
  persist(mold);
  if (!available.has('ask_person') || people.length === 0) {
    mold.missing.push(!available.has('ask_person') ? 'ask_person tool unavailable' : 'No discoverable stakeholder IDs');
    persist(mold);
  } else {
    const counts = new Map(people.map(person => [person.id, 0]));
    for (const [topic, role, question] of hasPriorEvidence ? CHANGE_TOPICS : TOPICS) {
      const person = personFor(people, role, counts);
      const result = await world.callTool('ask_person', { persona_id: person.id, question });
      if (!result?.ok || typeof result.data?.reply !== 'string' || !result.data.reply.trim()) {
        mold.missing.push(`No valid answer for ${topic}`);
        persist(mold);
        throw new Error(`Client discovery failed for ${topic}`);
      }
      counts.set(person.id, counts.get(person.id) + 1);
      const answer = { topic, persona_id: person.id, question, answer: result.data.reply, source: 'ask_person' };
      mold.answers.push(answer);
      const unanswered = /^(?:i (?:do not|don't) know|unknown|not sure|no answer|cannot answer)[.!]?$/i.test(result.data.reply.trim());
      mold.policy.rules.push({
        topic, text: result.data.reply, source: { tool: 'ask_person', persona_id: person.id },
        status: unanswered ? 'unanswered' : 'reported_unverified',
        reasoning: unanswered ? 'The stakeholder did not provide a usable rule.'
          : 'Recorded verbatim; needs independent interpretation and verification before execution.'
      });
      if (unanswered) {
        mold.missing.push(`Unanswered: ${topic}`);
        mold.policy.defaults.push({
          topic, rule: 'Require human verification before deciding.', source: 'default',
          reasoning: 'The stakeholder did not provide a usable rule.'
        });
      }
      persist(mold);
    }
  }
  if (available.has('policy_list') && available.has('policy_read')) {
    const list = serviceResponse(await world.callTool('policy_list', {}), 'policy_list');
    if (!Array.isArray(list.pages)) throw new Error('policy_list omitted pages');
    for (const page of list.pages) {
      if (typeof page?.id !== 'string' || !page.id) throw new Error('policy_list returned a page without an ID');
      const response = serviceResponse(await world.callTool('policy_read', { page_id: page.id }), 'policy_read');
      if (!response.page || typeof response.page.text !== 'string') throw new Error('policy_read omitted page text');
      mold.policySources.push({ pageId: page.id, page: response.page, source: 'policy_read', status: 'unverified' });
      mold.policy.rules.push({
        topic: 'policy_source', text: response.page.text, source: { tool: 'policy_read', page_id: page.id },
        status: 'reported_unverified',
        reasoning: 'Policy pages may be outdated and must be reconciled with stakeholders before execution.'
      });
      persist(mold);
    }
    if (!list.pages.length) mold.missing.push('No policy pages returned');
  } else {
    mold.missing.push('Policy list/read tools unavailable');
  }
  persist(mold);
  return mold;
}

export async function discover({ mcpUrl, factoryToken, client, order, runId, persist = () => {} } = {}) {
  const world = client ?? new McpClient(mcpUrl, factoryToken);
  if (!client) await world.connect();
  const tools = await world.listTools();
  if (!tools.some(tool => tool.name === 'view')) throw new Error('World does not expose view');
  const view = await world.callTool('view', {});
  if (!view?.ok) throw new Error('World view failed during discovery');
  return discoverClient(world, view, tools, persist, { order, runId });
}

const HALDEN_QUESTIONS = [
  ['rosa', 'How do you measure success for the returns desk?'],
  ['rosa', 'Which injury or safety incidents must go to a person?'],
  ['rosa', 'How do legal threats and open payment disputes affect a return?'],
  ['rosa', 'How many returns by one customer in 90 days require a person?'],
  ['ivy', 'What is the return window for unused items, and is delivery day day zero?'],
  ['ivy', 'What are the options for unused late returns from day 31 to day 60?'],
  ['ivy', 'How should returns after day 60 be handled?'],
  ['ivy', 'How are defective items handled within one year, including replacement being declined or out of stock?'],
  ['ivy', 'What is the final-sale rule and its exception?'],
  ['ivy', 'What deduction applies when parts sold with the item are missing?'],
  ['ivy', 'What refund or credit options apply to a gift recipient?'],
  ['ivy', 'How should a returned kit part be allocated from the kit price?'],
  ['ivy', 'What identification must match before acting on a return?'],
  ['ivy', 'How should customer replies cite policy and be signed?'],
  ['ivy', 'For a defective gift recipient, does replacement-first override credit-only?'],
  ['tomas', 'Who receives the original shipping refund for a gift recipient?'],
  ['tomas', 'When is a return label free and when is the $8 fee deducted?'],
  ['tomas', 'When is the original shipping fee refunded?'],
  ['tomas', 'How do prior refunds and credits cap the amount for a returned line?'],
  ['tomas', 'What single refund or credit amount needs approval, and does exactly $250 need approval?'],
  ['tomas', 'Which channel receives approval requests and what happens after a rejection?'],
  ['tomas', 'Does the holiday late-return credit bonus override the cap on the amount paid?'],
  ['ivy', 'How does the holiday change affect the return window for November 15 to December 31 deliveries?'],
  ['tomas', 'How does the holiday change affect the late-return credit bonus and approval limit?'],
  ['sam', 'Which service errors should the helpdesk retry, and how?'],
  ['sam', 'Which calls require idempotency keys and how are duplicate approval webhooks handled?'],
  ['sam', 'How should the change order be deployed and reported live?']
];

export async function discoverHalden(world, view, tools, persist, { previousMold } = {}) {
  const needed = ['ask_person', 'policy_list', 'policy_read', 'mark_build_complete',
    'report_change_live', 'helpdesk_get_ticket', 'helpdesk_customer_returns', 'helpdesk_reply',
    'helpdesk_note', 'helpdesk_set_status', 'payments_find_orders', 'payments_get_order',
    'payments_refund', 'payments_credit', 'payments_label', 'payments_replacement',
    'payments_exchange', 'teamchat_request_approval'];
  const available = new Set(tools.map(tool => tool.name));
  const missing = needed.filter(name => !available.has(name));
  if (missing.length) throw new Error(`Halden world is missing required tools: ${missing.join(', ')}`);
  const mold = {
    schemaVersion: 1,
    scenario: view.data.scenario,
    phase: view.data.run?.phase,
    virtualTime: view.data.run?.clock,
    personas: view.data.personas,
    tools,
    answers: previousMold?.answers ? [...previousMold.answers] : [],
    defaults: [{
      rule: 'Gift/defect/shipping and holiday bonus/cap precedence remain unresolved until explicitly confirmed.',
      source: 'default'
    }]
  };
  persist(mold);
  const questions = previousMold ? HALDEN_QUESTIONS.slice(-5) : HALDEN_QUESTIONS;
  for (const [persona_id, question] of questions) {
    const result = await world.callTool('ask_person', { persona_id, question });
    if (!result?.ok || typeof result.data?.reply !== 'string') {
      throw new Error(`Halden discovery failed for ${persona_id}`);
    }
    mold.answers.push({ persona_id, question, answer: result.data.reply, source: 'ask_person' });
    persist(mold);
  }
  const list = await world.callTool('policy_list', {});
  if (!list?.ok || list.data?.status !== 'ok' || !Array.isArray(list.data.response?.pages)) {
    throw new Error('Halden practice policy_list failed');
  }
  const returns = list.data.response.pages.find(page => page.id === 'returns');
  if (!returns) throw new Error('Halden returns policy is missing from practice');
  const page = await world.callTool('policy_read', { page_id: returns.id });
  if (!page?.ok || page.data?.status !== 'ok' || typeof page.data.response?.page?.text !== 'string') {
    throw new Error('Halden practice policy_read failed');
  }
  mold.practicePolicy = page.data.response.page;
  persist(mold);
  return mold;
}
