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
      CREATE TABLE IF NOT EXISTS halden_approvals (
        case_key TEXT PRIMARY KEY, run_id TEXT NOT NULL, approval_id TEXT,
        plan TEXT NOT NULL, verified INTEGER NOT NULL DEFAULT 0, outcome TEXT
      );
      CREATE UNIQUE INDEX IF NOT EXISTS halden_approval_ids
        ON halden_approvals(run_id, approval_id) WHERE approval_id IS NOT NULL;
      CREATE TABLE IF NOT EXISTS halden_cases (
        case_key TEXT PRIMARY KEY, plan TEXT NOT NULL, outcome TEXT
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

  pendingChanges(productId, runId = '') {
    return this.pendingOrders().filter(([orderRun, orderId]) => {
      if (orderRun !== runId) return false;
      const input = this.order(orderId, orderRun).input;
      return input.kind === 'change' && input.product_id === productId;
    }).map(([, orderId]) => this.order(orderId, runId));
  }

  failedChanges(productId, runId = '') {
    return this.db.prepare("SELECT input FROM orders WHERE state='failed' AND json_extract(order_id, '$[0]')=?")
      .all(runId).map(row => JSON.parse(row.input))
      .filter(input => input.kind === 'change' && input.product_id === productId);
  }

  releaseAt(productId, runId, virtualTime) {
    const rows = this.db.prepare("SELECT input, release FROM orders WHERE state='live' AND release IS NOT NULL AND json_extract(order_id, '$[0]')=?")
      .all(runId);
    const orders = rows.map(row => ({ input: JSON.parse(row.input), version: row.release }))
      .filter(row => (row.input.product_id ?? row.input.order_id) === productId);
    if (orders.some(row => row.input.kind === 'change' && !row.input.virtual_now)) return undefined;
    let release = orders.find(row => row.input.kind === 'new_product');
    const changes = orders.filter(row => row.input.kind === 'change' && row.input.virtual_now);
    changes.sort((a, b) => Date.parse(a.input.virtual_now) - Date.parse(b.input.virtual_now));
    for (const change of changes) {
      if (!Number.isFinite(Date.parse(change.input.virtual_now))) throw new Error('Invalid virtual time for change routing');
      if (Date.parse(virtualTime) > Date.parse(change.input.virtual_now)) release = change;
    }
    return release;
  }

  firstTicketTime(productId, ticketId, runId = '') {
    const row = this.db.prepare(`SELECT json_extract(input, '$.virtual_now') AS virtual_now
      FROM deliveries WHERE product_id=? AND json_extract(request_id, '$[0]')=?
      AND json_extract(input, '$.kind')='ticket.created'
      AND json_extract(input, '$.payload.ticket_id')=? ORDER BY rowid LIMIT 1`)
      .get(productId, runId, ticketId);
    return row?.virtual_now;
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

  restoreProduct(productId, previous, runId = '') {
    if (previous) {
      this.db.prepare('UPDATE products SET version=?, order_id=? WHERE product_id=?')
        .run(previous.version, previous.order_id, scoped(runId, productId));
    } else {
      this.db.prepare('DELETE FROM products WHERE product_id=?').run(scoped(runId, productId));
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

  createApproval(caseId, plan, runId) {
    this.db.prepare(`INSERT OR IGNORE INTO halden_approvals
      (case_key,run_id,plan) VALUES (?,?,?)`).run(scoped(runId, caseId), runId, JSON.stringify(plan));
    const saved = this.approvalCase(caseId, runId);
    if (JSON.stringify(saved.plan) !== JSON.stringify(plan)) {
      throw new Error('Approval case already exists with different details');
    }
    return saved;
  }

  approvalCase(caseId, runId) {
    const row = this.db.prepare('SELECT * FROM halden_approvals WHERE case_key=?')
      .get(scoped(runId, caseId));
    return row && { ...row, plan: JSON.parse(row.plan), outcome: row.outcome && JSON.parse(row.outcome) };
  }

  setApprovalId(caseId, runId, approvalId) {
    const result = this.db.prepare(`UPDATE halden_approvals SET approval_id=?
      WHERE case_key=? AND (approval_id IS NULL OR approval_id=?)`)
      .run(approvalId, scoped(runId, caseId), approvalId);
    if (result.changes !== 1) throw new Error('Approval ID conflicts with existing case');
  }

  approvalById(approvalId, runId) {
    const row = this.db.prepare('SELECT * FROM halden_approvals WHERE run_id=? AND approval_id=?')
      .get(runId, approvalId);
    return row && { ...row, plan: JSON.parse(row.plan), outcome: row.outcome && JSON.parse(row.outcome) };
  }

  verifyApproval(approvalId, runId) {
    const result = this.db.prepare(`UPDATE halden_approvals SET verified=1
      WHERE run_id=? AND approval_id=? AND outcome IS NULL`).run(runId, approvalId);
    if (result.changes !== 1) throw new Error('Approval case is missing or already completed');
  }

  finishApproval(approvalId, runId, outcome) {
    const result = this.db.prepare(`UPDATE halden_approvals SET outcome=?
      WHERE run_id=? AND approval_id=? AND outcome IS NULL`)
      .run(JSON.stringify(outcome), runId, approvalId);
    if (result.changes !== 1) throw new Error('Approval case is missing or already completed');
  }

  caseRecord(caseId, runId) {
    const row = this.db.prepare('SELECT * FROM halden_cases WHERE case_key=?')
      .get(scoped(runId, caseId));
    return row && { plan: JSON.parse(row.plan), outcome: row.outcome && JSON.parse(row.outcome) };
  }

  createCase(caseId, runId, plan) {
    this.db.prepare('INSERT OR IGNORE INTO halden_cases (case_key,plan) VALUES (?,?)')
      .run(scoped(runId, caseId), JSON.stringify(plan));
    const record = this.caseRecord(caseId, runId);
    if (JSON.stringify(record.plan) !== JSON.stringify(plan)) {
      throw new Error('Return case already exists with different details');
    }
    return record;
  }

  updateCasePlan(caseId, runId, plan) {
    const result = this.db.prepare('UPDATE halden_cases SET plan=? WHERE case_key=? AND outcome IS NULL')
      .run(JSON.stringify(plan), scoped(runId, caseId));
    if (result.changes !== 1) throw new Error('Return case is missing or already completed');
  }

  finishCase(caseId, runId, outcome) {
    const result = this.db.prepare('UPDATE halden_cases SET outcome=? WHERE case_key=? AND outcome IS NULL')
      .run(JSON.stringify(outcome), scoped(runId, caseId));
    if (result.changes !== 1) throw new Error('Return case is missing or already completed');
  }

  close() {
    this.db.close();
  }
}
