// Loyalty spend comes from delivered orders only; shoppers cannot invent it. Runs the real server over HTTP against a temporary database.
import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmpDb = path.join(os.tmpdir(), `miniyo-loyalty-${process.pid}-${Date.now()}.db`);
process.env.MINIYO_DB_PATH = tmpDb;
process.env.MINIYO_JWT_SECRET = 'test-only-secret';

const db = await import('../server/db.js');
db.initSchema();
const { signToken } = await import('../server/auth.js');

const tokens = {};
const users = {};
for (const role of ['customer', 'staff']) {
  users[role] = db.createRecord('User', { email: `${role}@example.test`, role });
  tokens[role] = signToken(users[role].id);
}
const product = db.createRecord('Product', { name: 'Tee', price_usd: 60, stock_quantity: 50, status: 'Active' });

let server;
let base;

test.before(async () => {
  const port = await new Promise((resolve) => {
    const s = net.createServer().listen(0, '127.0.0.1', () => {
      const { port: p } = s.address();
      s.close(() => resolve(p));
    });
  });
  base = `http://127.0.0.1:${port}/api`;
  server = spawn(process.execPath, ['server/index.js'], {
    cwd: ROOT, env: { ...process.env, PORT: String(port) }, stdio: 'ignore',
  });
  for (let i = 0; i < 150; i += 1) {
    try { if ((await fetch(`http://127.0.0.1:${port}/api/health`)).ok) return; } catch { /* starting */ }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error('server did not start');
});

test.after(async () => {
  if (server && server.exitCode === null) {
    const exited = new Promise((r) => server.once('exit', r));
    server.kill();
    await exited;
  }
  db.db.close();
  fs.rmSync(tmpDb, { force: true });
});

async function post(url, body, role) {
  const headers = { 'Content-Type': 'application/json' };
  if (role) headers.Authorization = `Bearer ${tokens[role]}`;
  const res = await fetch(`${base}${url}`, { method: 'POST', headers, body: JSON.stringify(body) });
  return { status: res.status, body: await res.json() };
}
const member = (body, role) => post('/functions/membershipEngine', body, role);
const deliver = (order_id, role) => post('/functions/onOrderDelivered', { order_id }, role);
const spendOf = (id) => db.getRecord('Customer', id).lifetime_spend_usd || 0;
let n = 0;
const newCustomer = (email = `c${++n}@example.test`) => db.createRecord('Customer', { email, current_tier: 'Bronze', lifetime_spend_usd: 0 });

// The same calls checkout makes: order, line item, stock hold.
async function placeOrder(extra, role) {
  const { body: order } = await post('/entities/Order', {
    order_number: `MNY-${++n}`, order_status: 'New', grand_total_usd: 65, ...extra,
  }, role);
  await post('/entities/OrderItem', { order_id: order.id, product_id: product.id, quantity: 1, unit_price_usd: 60 }, role);
  const held = await post('/functions/inventoryEngine', { action: 'reserve_stock', order_id: order.id }, role);
  assert.equal(held.body.data.ok, true);
  return order;
}

test('reporting spend from the browser changes nothing', async () => {
  const c = newCustomer();
  for (const role of [null, 'customer']) {
    const r = await member({ action: 'accrue_spend', customer_id: c.id, amount_usd: 5000 }, role);
    assert.equal(r.status, 200); // checkout tabs opened before the change must not fail
    await member({ action: 'check_tier_upgrade', customer_id: c.id }, role);
  }
  assert.equal(spendOf(c.id), 0);
  assert.equal(db.getRecord('Customer', c.id).current_tier, 'Bronze');
  assert.equal(db.queryRecords('FreeDeliveryCredit', { query: { customer_id: c.id } }).length, 0);
});

test('only admin-panel roles can mark an order delivered', async () => {
  const c = newCustomer();
  const order = await placeOrder({ customer_id: c.id, grand_total_usd: 900 });
  assert.equal((await deliver(order.id, null)).status, 401);
  assert.equal((await deliver(order.id, 'customer')).status, 403);
  assert.equal(db.getRecord('Order', order.id).order_status, 'New');
  assert.equal(spendOf(c.id), 0);
});

test('signed-in order: counted once, on delivery, with the tier upgrade', async () => {
  const c = newCustomer('customer@example.test');
  const before = db.getRecord('Product', product.id).stock_quantity;
  // Checkout stores the User id, not the Customer id.
  const order = await placeOrder({ customer_id: users.customer.id, grand_total_usd: 120 }, 'customer');
  assert.equal(spendOf(c.id), 0);
  assert.equal((await deliver(order.id, 'staff')).status, 200);
  await deliver(order.id, 'staff');
  const after = db.getRecord('Customer', c.id);
  assert.equal(after.lifetime_spend_usd, 120);
  assert.equal(after.total_orders, 1);
  assert.equal(after.current_tier, 'Silver');
  assert.equal(db.getRecord('Order', order.id).order_status, 'Delivered');
  assert.equal(db.getRecord('Product', product.id).stock_quantity, before - 1);
});

test('the delivered total counts, including later edits to the order', async () => {
  const c = newCustomer();
  const order = await placeOrder({ customer_id: c.id, grand_total_usd: 80 });
  db.updateRecord('Order', order.id, { grand_total_usd: 40 });
  await deliver(order.id, 'staff');
  assert.equal(spendOf(c.id), 40);
});

test('orders placed before this change are not counted twice', async () => {
  const c = newCustomer();
  db.updateRecord('Customer', c.id, { lifetime_spend_usd: 50 });
  const old = db.createRecord('Order', { customer_id: c.id, grand_total_usd: 50, order_status: 'Out for Delivery', stock_committed: true });
  assert.equal((await deliver(old.id, 'staff')).status, 200);
  assert.equal(spendOf(c.id), 50);
});

test('guest order without an account still delivers', async () => {
  const order = await placeOrder({ customer_id: '' });
  assert.equal((await deliver(order.id, 'staff')).status, 200);
  assert.equal(db.getRecord('Order', order.id).order_status, 'Delivered');
});

test('sign-up cannot start with spend, credits or a tier', async () => {
  for (const role of [null, 'customer']) {
    const { body } = await post('/entities/Customer', {
      email: `fake${++n}@example.test`, name: 'Fake', phone: '70000000', current_tier: 'Gold',
      lifetime_spend_usd: 9999, total_spent_usd: 9999, free_delivery_credits_remaining: 50,
    }, role);
    const c = db.getRecord('Customer', body.id);
    assert.equal(c.name, 'Fake');
    assert.equal(c.phone, '70000000');
    assert.equal(c.current_tier, 'Bronze');
    assert.equal(c.lifetime_spend_usd, 0);
    assert.equal(c.free_delivery_credits_remaining, 0);
    assert.equal(c.total_spent_usd, undefined);
  }
  const { body } = await post('/entities/Customer', { email: 'vip@example.test', current_tier: 'Gold' }, 'staff');
  assert.equal(db.getRecord('Customer', body.id).current_tier, 'Gold');
});
