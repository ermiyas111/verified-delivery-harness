import { McpClient } from './mcp.js';

const QUESTIONS = [
  ['rosa', 'What are the success criteria, and which situations must be handed to a person?'],
  ['tomas', 'What are the approval thresholds and channels, refund caps, fees, and rules for repeat refunds?'],
  ['ivy', 'What are the return, defect, gift, final-sale, incomplete-item and kit rules, and how should replies be formatted?'],
  ['sam', 'Which services are available, what are their retry and idempotency requirements, and how do approval webhooks work?']
];

export async function discover({ mcpUrl, factoryToken, client } = {}) {
  const world = client ?? new McpClient(mcpUrl, factoryToken);
  if (!client) await world.connect();
  const tools = await world.listTools();
  for (const required of ['view', 'ask_person']) {
    if (!tools.some(tool => tool.name === required)) throw new Error(`World does not expose ${required}`);
  }
  const view = await world.callTool('view', {});
  const answers = [];
  for (const [persona_id, question] of QUESTIONS) {
    const answer = await world.callTool('ask_person', { persona_id, question });
    answers.push({ persona_id, question, answer, source: 'ask_person' });
  }
  return {
    schemaVersion: 1,
    view,
    answers,
    defaults: [{
      rule: 'The application-specific policy and service mapping require explicit validation before deployment.',
      source: 'default'
    }],
    tools
  };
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
