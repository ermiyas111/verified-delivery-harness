import { McpClient } from './mcp.js';

try {
  const base = process.env.SIM_HOURS_URL;
  if (!base) throw new Error('Set SIM_HOURS_URL to the Sim Hours base URL');
  const client = new McpClient(new URL('/api/mcp/relay', base), process.env.SIM_HOURS_RELAY_KEY);
  const server = await client.connect();
  const tools = await client.listTools();
  console.log(JSON.stringify({ server: server.serverInfo, tools }, null, 2));
} catch (error) {
  console.error(`Relay inspection failed: ${error.message}`);
  process.exitCode = 1;
}
