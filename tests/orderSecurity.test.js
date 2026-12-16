// What a shopper's browser may put into the shop's records.
import test from 'node:test';
import assert from 'node:assert/strict';
import { db, auth, api, start, stop } from './helpers/testServer.mjs';

const tokenFor = (email, role) => auth.signToken(auth.registerUser({ email, password: 'correct-horse', role }).id);
const staff = tokenFor('staff@example.test', 'staff');
const admin = tokenFor('admin@example.test', 'admin');
const memberUser = auth.registerUser({ email: 'member@example.test', password: 'correct-horse' });
const member = auth.signToken(memberUser.id);
const memberCustomer = db.createRecord('Customer', {
  email: 'member@example.test', current_tier: 'Bronze', free_delivery_credits_remaining: 1,
});
db.createRecord('FreeDeliveryCredit', { customer_id: memberCustomer.id, status: 'available' });

const product = db.createRecord('Product', { name: 'Tee', sku: 'TEE', price_usd: 20, stock_quantity: 50, status: 'Active' });
const hidden = db.createRecord('Product', { name: 'Secret', slug: 'secret', price_usd: 20, stock_quantity: 50, status: 'Hidden' });
const promo = db.createRecord('PromoCode', { code: 'TEN', type: 'percentage', value: 10, is_active: true, times_used: 3 });
db.createRecord('ShippingZone', { name: 'A', fee_usd: 3, is_active: true });

test.before(start);
test.after(stop);

const create = (entity, body, token) => api('POST', `/entities/${entity}`, { body, token });
const call = (name, body, token) => api('POST', `/functions/${name}`, { body, token });

async function place(order = {}, item = {}, token) {
  const o = await create('Order', {
    customer_name: 'A', order_number: 'MNY-00001', payment_method: 'Cash on Delivery',
    subtotal_usd: 20, discount_usd: 0, delivery_fee_usd: 3, grand_total_usd: 23, ...order,
  }, token);
  assert.equal(o.status, 200);
  const i = await create('OrderItem', { order_id: o.body.id, product_id: product.id, quantity: 1, unit_price_usd: 20, ...item }, token);
  assert.equal(i.status, 200, i.body?.error);
  const r = await call('inventoryEngine', { action: 'reserve_stock', order_id: o.body.id }, token);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return db.getRecord('Order', o.body.id);
}

test('a correct order goes through without a warning', async () => {
  const o = await place();
  assert.equal(o.stock_reserved, true);
  assert.equal(o.price_alert, '');
});

test('a shopper cannot set status, payment, stock or unknown fields', async () => {
  const o = await place({
    id: 'mine', order_status: 'Delivered', stock_committed: true, payment_status: 'paid', cost: 1, payment_method: 'Whish',
  });
  assert.notEqual(o.id, 'mine');
  assert.equal(o.order_status, 'New');
  assert.equal(o.stock_committed, false);
  assert.equal(o.payment_status, 'pending');
  assert.equal('cost' in o, false);
});

test('order numbers are never shared', async () => {
  const a = await place({ order_number: 'MNY-77777' });
  const b = await place({ order_number: 'MNY-77777' });
  assert.equal(a.order_number, 'MNY-77777');
  assert.notEqual(b.order_number, a.order_number);
});

test('wrong prices, totals, discounts and delivery are flagged, not blocked', async () => {
  assert.match((await place({}, { unit_price_usd: 0.01 })).price_alert, /shop price \$20\.00/);
  assert.match((await place({ grand_total_usd: 0.01 })).price_alert, /Total/);
  assert.match((await place({ discount_usd: 15, grand_total_usd: 8 })).price_alert, /Discount/);
  assert.match((await place({ delivery_fee_usd: 0, grand_total_usd: 20 })).price_alert, /Delivery/);
});

test('an order that never reserved stock stays flagged', async () => {
  const o = await create('Order', { customer_name: 'A' });
  assert.match(db.getRecord('Order', o.body.id).price_alert, /not checked/);
});

test('a valid promo code is accepted and counted once by the server', async () => {
  const o = await place({ promo_code: 'TEN', discount_usd: 2, grand_total_usd: 21 });
  assert.equal(o.price_alert, '');
  assert.equal(db.getRecord('PromoCode', promo.id).times_used, 4);
  await call('inventoryEngine', { action: 'reserve_stock', order_id: o.id });
  assert.equal(db.getRecord('PromoCode', promo.id).times_used, 4);
});

test('member discount and free delivery credit: accepted, credit used once', async () => {
  const o = await place({
    customer_id: memberUser.id, discount_usd: 1, delivery_fee_usd: 0, grand_total_usd: 19,
  }, {}, member);
  assert.equal(o.price_alert, '');
  const use = (order_id) => call('membershipEngine', { action: 'consume_credit', customer_id: memberCustomer.id, order_id });
  const left = () => db.getRecord('Customer', memberCustomer.id).free_delivery_credits_remaining;
  await use(undefined);
  await use((await place()).id);
  assert.equal(left(), 1);
  await use(o.id);
  await use(o.id);
  assert.equal(left(), 0);
});

test('bad order lines are refused', async () => {
  const o = await create('Order', { customer_name: 'A' });
  const line = { order_id: o.body.id, product_id: product.id, quantity: 1, unit_price_usd: 20 };
  for (const bad of [{ quantity: -50 }, { quantity: 0 }, { quantity: 1.5 }, { quantity: 1000 }, { unit_price_usd: -1 },
    { product_id: hidden.id }, { product_id: 'none' }, { order_id: 'none' }]) {
    assert.equal((await create('OrderItem', { ...line, ...bad })).status, 400, JSON.stringify(bad));
  }
  assert.equal((await create('Order', { grand_total_usd: -5 })).status, 400);
});

test('nobody can add lines to an order that is already placed', async () => {
  const o = await place();
  assert.equal((await create('OrderItem', { order_id: o.id, product_id: product.id, quantity: 1, unit_price_usd: 1 })).status, 400);
  assert.equal((await create('OrderStatusHistory', { order_id: o.id, status: 'Delivered' })).status, 401);
});

test('staff orders keep the values staff enter', async () => {
  const o = await create('Order', { customer_name: 'A', order_status: 'Confirmed', grand_total_usd: 1, order_number: 'X-1' }, staff);
  assert.equal(o.body.order_status, 'Confirmed');
  assert.equal(o.body.order_number, 'X-1');
});

test('hidden products are visible to staff only', async () => {
  const list = async (token) => (await api('GET', '/entities/Product', { token })).body.map((p) => p.name);
  assert.deepEqual(await list(), ['Tee']);
  assert.equal((await list(staff)).length, 2);
  assert.equal((await api('GET', `/entities/Product/${hidden.id}`)).status, 404);
  assert.equal((await api('GET', `/entities/Product/${hidden.id}`, { token: staff })).status, 200);
});

test('reviews wait for approval and need a real rating', async () => {
  const r = await create('Review', { product_id: product.id, rating: 5, title: 'x', is_published: true, is_verified: true });
  assert.equal(r.status, 200);
  const saved = db.getRecord('Review', r.body.id);
  assert.equal(saved.is_published, false);
  assert.equal(saved.is_verified, false);
  assert.equal((await create('Review', { product_id: product.id, rating: 50 })).status, 400);
});

test('emails cannot be aimed at any address', async () => {
  assert.equal((await call('sendWelcomeEmailNew', { customer_id: 'x', email: 'anyone@example.test' })).status, 404);
  assert.equal((await call('sendOrderStatusUpdate', { order_id: 'x', new_status: 'Cancelled' })).status, 401);
});

test('uploads are for staff, and strangers cannot send huge bodies', async () => {
  const body = { filename: 'a.html', content_base64: 'PGI+' };
  assert.equal((await api('POST', '/upload', { body })).status, 401);
  assert.equal((await api('POST', '/upload', { body, token: member })).status, 403);
  const big = { filename: 'a.png', content_base64: 'A'.repeat(2 * 1024 * 1024) };
  assert.equal((await api('POST', '/upload', { body: big })).status, 413);
});

test('a returned order puts its stock back', async () => {
  const before = db.getRecord('Product', product.id);
  const o = await place();
  db.updateRecord('Order', o.id, { order_status: 'Delivered', stock_committed: true, stock_reserved: false });
  assert.equal((await call('returnOrder', { order_id: o.id })).status, 401);
  assert.equal((await call('returnOrder', { order_id: o.id }, admin)).status, 200);
  assert.equal(db.getRecord('Order', o.id).order_status, 'Returned');
  assert.equal(db.getRecord('Product', product.id).stock_quantity, before.stock_quantity + 1);
});
