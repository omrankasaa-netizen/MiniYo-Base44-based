// The generic entity API must keep back-office data (supplier cost, purchases,
// overheads, promo lists, …) away from shoppers. Runs the real server over HTTP against a temporary database.
import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmpDb = path.join(os.tmpdir(), `miniyo-private-${process.pid}-${Date.now()}.db`);
process.env.MINIYO_DB_PATH = tmpDb;
process.env.MINIYO_JWT_SECRET = 'test-only-secret';

const db = await import('../server/db.js');
db.initSchema();
const { signToken } = await import('../server/auth.js');

const tokens = {};
for (const role of ['customer', 'staff', 'admin', 'super_admin']) {
  tokens[role] = signToken(db.createRecord('User', { email: `${role}@example.test`, role }).id);
}
const product = db.createRecord('Product', {
  slug: 'cost-test', sku: 'COST-1', name: 'Tee', price_usd: 20, cost_usd: 8.25, cost: 8.25,
  stock_quantity: 5, status: 'Active',
});
const bundle = db.createRecord('Product', {
  slug: 'cost-bundle', sku: 'COST-2', name: 'Box', price_usd: 40, cost_usd: 16.5, status: 'Active',
  is_bundle: true, bundle_items: [{ product_id: product.id, quantity: 1 }],
});

const mine = db.createRecord('Customer', { email: 'customer@example.test', name: 'Mine' });
const other = db.createRecord('Customer', { email: 'other@example.test', name: 'Other' });
const promo = db.createRecord('PromoCode', { code: 'SAVE10', is_active: true, times_used: 0 });
const draft = db.createRecord('Review', { product_id: product.id, rating: 1, is_published: false });
const live = db.createRecord('Review', { product_id: product.id, rating: 5, is_published: true });
const backOffice = Object.fromEntries(['Purchase', 'Overhead', 'InventoryMovement', 'FreeDeliveryCredit']
  .map((e) => [e, db.createRecord(e, { customer_id: other.id, notes: 'private' }).id]));
for (const c of [mine, other]) db.createRecord('MembershipHistory', { customer_id: c.id, new_tier: 'Silver' });

let server;
let base;

test.before(async () => {
  const port = await new Promise((resolve) => {
    const s = net.createServer().listen(0, '127.0.0.1', () => {
      const { port: p } = s.address();
      s.close(() => resolve(p));
    });
  });
  base = `http://127.0.0.1:${port}/api/entities/Product`;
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

async function call(url, role, opts = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (role) headers.Authorization = `Bearer ${tokens[role]}`;
  const res = await fetch(base + url, { ...opts, headers });
  return { status: res.status, cache: res.headers.get('cache-control'), body: await res.json() };
}
const q = (o) => `?q=${encodeURIComponent(JSON.stringify(o))}`;

for (const role of [null, 'customer']) {
  const who = role || 'guest';
  test(`${who}: no cost in list, filter, single or bundle reads`, async () => {
    for (const url of ['', q({ slug: 'cost-test' }), q({ slug: 'cost-bundle' })]) {
      const { status, body } = await call(url, role);
      assert.equal(status, 200);
      assert.ok(body.length > 0);
      for (const p of body) {
        assert.equal('cost_usd' in p, false);
        assert.equal('cost' in p, false);
        assert.ok('price_usd' in p);
      }
    }
    for (const id of [product.id, bundle.id]) {
      const { status, body } = await call(`/${id}`, role);
      assert.equal(status, 200);
      assert.equal('cost_usd' in body, false);
      assert.ok(body.stock_quantity > 0);
    }
  });

  test(`${who}: cannot filter or sort by cost`, async () => {
    for (const url of [q({ cost_usd: 8.25 }), q({ cost: 8.25 }), q({ slug: 'cost-test', cost_usd: 1 }),
      '?sort=cost_usd', '?sort=-cost_usd']) {
      assert.equal((await call(url, role)).status, 403, url);
    }
  });
}

test('guest: a forged token does not unlock cost', async () => {
  const res = await fetch(`${base}/${product.id}`, { headers: { Authorization: 'Bearer forged' } });
  assert.equal('cost_usd' in (await res.json()), false);
});

for (const role of ['staff', 'admin', 'super_admin']) {
  test(`${role}: cost is returned, uncached, and survives an edit`, async () => {
    const list = await call(q({ slug: 'cost-test' }), role);
    assert.equal(list.body[0].cost_usd, 8.25);
    assert.equal(list.cache, 'no-store');
    assert.equal((await call(`/${product.id}`, role)).body.cost_usd, 8.25);
    assert.equal((await call('?sort=-cost_usd', role)).status, 200);
    const put = await call(`/${product.id}`, role, { method: 'PUT', body: JSON.stringify({ name: `Tee ${role}` }) });
    assert.equal(put.body.cost_usd, 8.25);
  });
}

async function read(entity, role, url = '') {
  const headers = role ? { Authorization: `Bearer ${tokens[role]}` } : {};
  const res = await fetch(`${base.replace('/Product', '')}/${entity}${url}`, { headers });
  return { status: res.status, body: await res.json() };
}

for (const [entity, id] of Object.entries(backOffice)) {
  test(`${entity}: admin roles only`, async () => {
    for (const url of ['', `/${id}`, q({ customer_id: other.id })]) {
      assert.equal((await read(entity, null, url)).status, 401);
      assert.equal((await read(entity, 'customer', url)).status, 403);
      assert.equal((await read(entity, 'staff', url)).status, 200);
    }
  });
}

test('PromoCode: shoppers can look up one exact code, never list them', async () => {
  for (const role of [null, 'customer']) {
    const hit = await read('PromoCode', role, q({ code: 'SAVE10' }));
    assert.equal(hit.status, 200);
    assert.equal(hit.body[0].id, promo.id);
    for (const url of ['', `/${promo.id}`, q({ is_active: true }), q({ code: ['SAVE10', 'X'] }), q({ code: '' }),
      q({ code: 'SAVE10', is_active: true })]) {
      assert.equal((await read('PromoCode', role, url)).status, role ? 403 : 401, url);
    }
  }
  assert.equal((await read('PromoCode', 'admin')).body.length, 1);
});

test('MembershipHistory: own records only', async () => {
  assert.equal((await read('MembershipHistory', null)).status, 401);
  assert.equal((await read('MembershipHistory', 'customer')).status, 403);
  assert.equal((await read('MembershipHistory', 'customer', q({ customer_id: other.id }))).status, 403);
  assert.equal((await read('MembershipHistory', 'customer', q({ customer_id: mine.id }))).body.length, 1);
  assert.equal((await read('MembershipHistory', 'admin')).body.length, 2);
});

test('Review: unpublished reviews are visible to admin roles only', async () => {
  for (const url of ['', q({ product_id: product.id }), q({ is_published: false })]) {
    assert.deepEqual((await read('Review', null, url)).body.map((r) => r.id), [live.id], url);
  }
  assert.equal((await read('Review', null, `/${draft.id}`)).status, 404);
  assert.equal((await read('Review', null, `/${live.id}`)).status, 200);
  assert.equal((await read('Review', 'staff')).body.length, 2);
});

test('welcome credits are granted once, to a real customer', async () => {
  const grant = async (customer_id) => {
    const res = await fetch(base.replace('/entities/Product', '/functions/membershipEngine'), {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'grant_bronze_credits', customer_id }),
    });
    return { status: res.status, body: await res.json() };
  };
  assert.equal((await grant(mine.id)).body.data.creditsGranted, 2);
  assert.equal((await grant(mine.id)).body.data.creditsGranted, 0);
  assert.equal((await read('FreeDeliveryCredit', 'staff', q({ customer_id: mine.id }))).body.length, 2);
  assert.equal((await grant('nobody')).status, 404);
  assert.equal((await grant([mine.id])).status, 404);
});

test('PromoCode: shoppers may only count one use, never edit a code', async () => {
  const put = async (role, body) => {
    const headers = { 'Content-Type': 'application/json' };
    if (role) headers.Authorization = `Bearer ${tokens[role]}`;
    const res = await fetch(`${base.replace('/Product', '/PromoCode')}/${promo.id}`, {
      method: 'PUT', headers, body: JSON.stringify(body),
    });
    return res.status;
  };
  let used = 0;
  for (const role of [null, 'customer']) {
    assert.equal(await put(role, { discount_value: 100 }), 403);
    assert.equal(await put(role, { times_used: used + 1, is_active: false }), 403);
    assert.equal(await put(role, { times_used: used + 5 }), 403);
    assert.equal(await put(role, { times_used: used + 1 }), 200);
    used += 1;
  }
  assert.equal(await put('staff', { discount_value: 15 }), 200);
});
