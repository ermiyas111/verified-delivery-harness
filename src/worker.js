import { McpClient } from './mcp.js';
import { Store } from './store.js';
import { FrontDoor } from './front-door.js';
import { RelayWorker } from './relay.js';

try {
  if (!process.env.SIM_HOURS_URL) throw new Error('Set SIM_HOURS_URL');
  const relay = new McpClient(
    new URL('/api/mcp/relay', process.env.SIM_HOURS_URL),
    process.env.SIM_HOURS_RELAY_KEY
  );
  await relay.connect();
  const store = new Store(process.env.HARNESS_DB_PATH ?? '.data/factory-relay.sqlite');
  const frontDoor = new FrontDoor(store);
  frontDoor.start();
  const worker = new RelayWorker(relay, frontDoor);
  const stop = () => {
    console.log('relay stopping');
    worker.stop();
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  console.log('relay connected; waiting for messages');
  await worker.run();
  store.close();
} catch (error) {
  console.error(`relay startup failed: ${error.message}`);
  process.exitCode = 1;
}
