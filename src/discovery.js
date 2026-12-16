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
  ['rosa', 'Which situations must be handed to a person without a refund decision?'],
  ['tomas', 'What are the approval thresholds and channels, refund caps, and shipping fees?'],
  ['ivy', 'What are the return, defect, gift, final-sale, incomplete-item and kit rules?'],
  ['sam', 'Which service errors should be retried, and how should idempotency and approval webhooks work?'],
  ['ivy', 'For a defective item requested by a gift recipient, does replacement-first override the gift recipient credit-only rule? Who receives the original shipping refund?'],
  ['tomas', 'Does the holiday 10% late-return credit bonus override the cap on credit above the amount paid, including for a gift recipient?']
];

export async function discoverHalden(world, view, tools, persist) {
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
    answers: [],
    defaults: [{
      rule: 'Gift/defect/shipping and holiday bonus/cap precedence remain unresolved until explicitly confirmed.',
      source: 'default'
    }]
  };
  persist(mold);
  for (const [persona_id, question] of HALDEN_QUESTIONS) {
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
