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
