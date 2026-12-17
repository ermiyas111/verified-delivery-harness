const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

export class RelayWorker {
  constructor(relay, frontDoor, { log = console.log, maxInFlight = 16 } = {}) {
    this.relay = relay;
    this.frontDoor = frontDoor;
    this.log = log;
    this.maxInFlight = maxInFlight;
    this.inFlight = new Set();
    this.stopping = false;
  }

  async handle(item) {
    const id = item.message_id;
    if (typeof id !== 'string' || !id) throw new Error('Relay item is missing message_id');
    this.log(`relay received id=${id} kind=${item.kind}`);
    await this.relay.callTool('endpoint_inbox_ack', { message_id: id });
    this.log(`relay acked id=${id}`);
    let response;
    try {
      let output;
      if (item.kind === 'health') {
        output = await this.frontDoor.call(item.tool ?? 'describe', item.args ?? {}, { runId: item.run_id ?? '' });
      } else if (item.kind === 'call') {
        output = await this.frontDoor.call(item.tool, item.args ?? {}, { runId: item.run_id ?? '' });
      } else if (item.kind === 'probe') {
        output = { status: 404, body: 'No probe endpoint is configured' };
      } else if (item.kind === 'webhook') {
        await this.frontDoor.webhook(item.body, item.run_id ?? '');
        output = {};
      } else {
        throw new Error('Unsupported relay item');
      }
      response = { message_id: id, output };
      const version = item.kind === 'call' && item.tool === 'deliver'
        ? ` version=${output?.served_by_version ?? 'unavailable'}` : '';
      this.log(`relay handled id=${id}${version}`);
    } catch (error) {
      const version = item.kind === 'call' && item.tool === 'deliver' ? ' version=unavailable' : '';
      this.log(`relay handler failed id=${id}${version}: ${error.message}`);
      response = { message_id: id, error: { code: 'handler_error', message: 'Relay handler failed' } };
    }
    let result;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        result = await this.relay.callTool('endpoint_reply', response);
        break;
      } catch (error) {
        if (attempt === 2) throw error;
        await delay(250 * 2 ** attempt);
      }
    }
    this.log(`relay replied id=${id} status=${result?.status ?? 'unknown'}`);
    if (['expired', 'unknown'].includes(result?.status)) {
      throw new Error(`Relay reply was ${result.status}`);
    }
  }

  async run() {
    let failures = 0;
    while (!this.stopping) {
      if (this.inFlight.size >= this.maxInFlight) await Promise.race(this.inFlight);
      if (this.stopping) break;
      try {
        const result = await this.relay.callTool('endpoint_inbox_next', { wait_s: 20 });
        failures = 0;
        if (!result?.item) continue;
        const task = this.handle(result.item)
          .catch(error => this.log(`relay processing failed id=${result.item.message_id}: ${error.message}`))
          .finally(() => this.inFlight.delete(task));
        this.inFlight.add(task);
      } catch (error) {
        failures++;
        this.log(`relay poll failed; retry=${failures}: ${error.message}`);
        await delay(Math.min(1000 * 2 ** Math.min(failures - 1, 5), 30_000));
      }
    }
    await Promise.all(this.inFlight);
  }

  stop() {
    this.stopping = true;
  }
}
