function parseResponse(text, contentType) {
  if (!contentType?.includes('text/event-stream')) return JSON.parse(text);
  const events = text.split(/\r?\n\r?\n/);
  for (const event of events) {
    const data = event.split(/\r?\n/)
      .filter(line => line.startsWith('data:'))
      .map(line => line.slice(5).trimStart()).join('\n');
    if (data) {
      const message = JSON.parse(data);
      if (message.id !== undefined) return message;
    }
  }
  throw new Error('MCP stream did not contain a response');
}

export class McpToolError extends Error {
  constructor(name, message, code) {
    super(`MCP tool ${name} failed${message ? `: ${message}` : ''}`);
    this.name = 'McpToolError';
    this.code = code;
  }
}

export class McpClient {
  constructor(url, token, { fetchImpl = fetch, timeoutMs = 35_000 } = {}) {
    const parsed = new URL(url);
    if (parsed.protocol !== 'https:' &&
        !(parsed.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname))) {
      throw new Error('MCP endpoint must use HTTPS, except on loopback');
    }
    if (!token) throw new Error('MCP bearer token is required');
    this.url = parsed.href;
    this.token = token;
    this.fetch = fetchImpl;
    this.timeoutMs = timeoutMs;
    this.id = 0;
  }

  async request(method, params, notification = false) {
    const id = notification ? undefined : ++this.id;
    const headers = {
      authorization: `Bearer ${this.token}`,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream'
    };
    if (this.sessionId) headers['mcp-session-id'] = this.sessionId;
    if (this.protocolVersion) headers['mcp-protocol-version'] = this.protocolVersion;
    const response = await this.fetch(this.url, {
      method: 'POST',
      headers,
      redirect: 'error',
      signal: AbortSignal.timeout(this.timeoutMs),
      body: JSON.stringify({ jsonrpc: '2.0', ...(notification ? {} : { id }), method, params })
    });
    if (!response.ok) {
      const error = new Error(`MCP ${method} failed with HTTP ${response.status}`);
      error.status = response.status;
      throw error;
    }
    const sessionId = response.headers.get('mcp-session-id');
    if (sessionId) this.sessionId = sessionId;
    const text = await response.text();
    if (notification && !text) return;
    const message = parseResponse(text, response.headers.get('content-type'));
    if (message.jsonrpc !== '2.0' || message.id !== id) {
      throw new Error(`MCP ${method} returned an invalid response`);
    }
    if (message.error) {
      const error = new Error(`MCP ${method} failed: ${message.error.message}`);
      error.code = message.error.data?.code ?? message.error.code;
      error.status = message.error.data?.status ?? message.error.data?.status_code;
      if (/\b(?:service_unavailable|temporarily unavailable|HTTP 503)\b/i.test(message.error.message ?? '')) {
        error.code = 'service_unavailable';
      }
      throw error;
    }
    if (!Object.hasOwn(message, 'result')) throw new Error(`MCP ${method} omitted its result`);
    return message.result;
  }

  async connect() {
    const result = await this.request('initialize', {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'verified-delivery-harness', version: '0.1.0' }
    });
    this.protocolVersion = result.protocolVersion;
    await this.request('notifications/initialized', {}, true);
    return result;
  }

  async listTools() {
    const tools = [];
    let cursor;
    do {
      const result = await this.request('tools/list', cursor ? { cursor } : {});
      if (!Array.isArray(result.tools)) throw new Error('MCP tools/list omitted tools');
      tools.push(...result.tools);
      cursor = result.nextCursor;
    } while (cursor);
    return tools;
  }

  async callTool(name, args) {
    const result = await this.request('tools/call', { name, arguments: args });
    if (result.isError) {
      const message = result.content?.find(item => item.type === 'text')?.text;
      let code;
      if (message) {
        try {
          const parsed = JSON.parse(message);
          code = parsed?.error?.code ?? parsed?.data?.response?.error;
        } catch (error) {
          if (!(error instanceof SyntaxError)) throw error;
        }
        if (/\b(?:service_unavailable|temporarily unavailable|HTTP 503)\b/i.test(message)) code = 'service_unavailable';
      }
      throw new McpToolError(name, message, code);
    }
    if (result.structuredContent !== undefined) return result.structuredContent;
    const content = result.content?.find(item => item.type === 'text')?.text;
    if (content === undefined) throw new Error(`MCP tool ${name} returned no structured or text result`);
    try {
      return JSON.parse(content);
    } catch {
      return content;
    }
  }
}
