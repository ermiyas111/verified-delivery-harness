import { chmodSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const scoped = (runId, id) => JSON.stringify([runId ?? '', id]);

export class Store {
  constructor(path) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(path);
    if (path !== ':memory:') chmodSync(path, 0o600);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS orders (
        order_id TEXT PRIMARY KEY, input TEXT NOT NULL, state TEXT NOT NULL,
        stage TEXT, note TEXT, release TEXT
      );
      CREATE TABLE IF NOT EXISTS products (
        product_id TEXT PRIMARY KEY, version TEXT NOT NULL, order_id TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS deliveries (
        request_id TEXT PRIMARY KEY, product_id TEXT NOT NULL, input TEXT NOT NULL, output TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS discovery (
        order_id TEXT PRIMARY KEY, mold TEXT NOT NULL
      );
    `);
  }

  createOrder(input, runId = '') {
    return this.db.prepare('INSERT OR IGNORE INTO orders (order_id,input,state) VALUES (?,?,?)')
      .run(scoped(runId, input.order_id), JSON.stringify(input), 'queued').changes === 1;
  }

  order(id, runId = '') {
    const row = this.db.prepare('SELECT * FROM orders WHERE order_id=?').get(scoped(runId, id));
    return row && { ...row, input: JSON.parse(row.input) };
  }

  pendingOrders() {
    return this.db.prepare("SELECT order_id FROM orders WHERE state NOT IN ('live','failed')").all()
      .map(row => JSON.parse(row.order_id));
  }

  updateOrder(id, state, stage, note, release = null, runId = '') {
    this.db.prepare('UPDATE orders SET state=?, stage=?, note=?, release=? WHERE order_id=?')
      .run(state, stage, note, release, scoped(runId, id));
  }

  product(id, runId = '') {
    return this.db.prepare('SELECT * FROM products WHERE product_id=?').get(scoped(runId, id));
  }

  activate(orderId, productId, version, runId = '') {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare(`INSERT INTO products (product_id,version,order_id) VALUES (?,?,?)
        ON CONFLICT(product_id) DO UPDATE SET version=excluded.version, order_id=excluded.order_id`)
        .run(scoped(runId, productId), version, scoped(runId, orderId));
      this.updateOrder(orderId, 'deploying', 'deploy', 'Release is starting', version, runId);
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  delivery(id, runId = '') {
    const row = this.db.prepare('SELECT * FROM deliveries WHERE request_id=?').get(scoped(runId, id));
    return row && { ...row, input: JSON.parse(row.input), output: JSON.parse(row.output) };
  }

  saveDelivery(input, output, runId = '') {
    this.db.prepare('INSERT INTO deliveries (request_id,product_id,input,output) VALUES (?,?,?,?)')
      .run(scoped(runId, input.request_id), input.product_id, JSON.stringify(input), JSON.stringify(output));
  }

  saveDiscovery(id, mold, runId = '') {
    this.db.prepare(`INSERT INTO discovery (order_id,mold) VALUES (?,?)
      ON CONFLICT(order_id) DO UPDATE SET mold=excluded.mold`)
      .run(scoped(runId, id), JSON.stringify(mold));
  }

  discovery(id, runId = '') {
    const row = this.db.prepare('SELECT mold FROM discovery WHERE order_id=?').get(scoped(runId, id));
    return row && JSON.parse(row.mold);
  }

  close() {
    this.db.close();
  }
}
