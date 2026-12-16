// Who can obtain a session, and what an account may change about itself.
import test from 'node:test';
import assert from 'node:assert/strict';
import { db, auth, api, start, stop } from './helpers/testServer.mjs';

const make = (email, role, extra) => {
  const u = auth.registerUser({ email, password: 'correct-horse', role });
  return extra ? db.updateRecord('User', u.id, extra) : u;
};
const owner = make('owner@example.test', 'super_admin', { email_verified: true });
const admin = make('admin@example.test', 'admin');
const staff = make('staff@example.test', 'staff');
const shopper = make('shopper@example.test', 'customer', { email_verified: true });
const token = (u) => auth.signToken(u.id);

test.before(start);
test.after(stop);

test('verify-otp never signs in an already verified account', async () => {
  for (const otpCode of ['000000', '', undefined]) {
    const r = await api('POST', '/auth/verify-otp', { body: { email: owner.email, otpCode } });
    assert.equal(r.status, 400);
    assert.equal(r.body.access_token, undefined);
  }
});

test('signing up with an email gives no access until the code is entered', async () => {
  const body = { email: 'new@example.test', password: 'correct-horse' };
  assert.equal((await api('POST', '/auth/register', { body })).status, 200);
  const login = await api('POST', '/auth/login', { body });
  assert.equal(login.status, 403);
  assert.equal(login.body.requires_otp, true);
  assert.equal(login.body.access_token, undefined);

  const user = auth.findUserByEmail(body.email);
  assert.equal((await api('GET', '/auth/me', { token: token(user) })).body, null);

  const otpCode = auth.issueOtp(user.id);
  const wrong = otpCode === '111111' ? '222222' : '111111';
  assert.equal((await api('POST', '/auth/verify-otp', { body: { ...body, otpCode: wrong } })).status, 400);
  assert.equal((await api('POST', '/auth/verify-otp', { body: { ...body, otpCode } })).status, 200);
  assert.equal((await api('POST', '/auth/login', { body })).status, 200);
});

test('accounts older than email codes still log in', async () => {
  const r = await api('POST', '/auth/login', { body: { email: staff.email, password: 'correct-horse' } });
  assert.equal(r.status, 200);
});

test('an account can edit its name and phone, not its email, role or flags', async () => {
  const r = await api('POST', '/auth/update-me', {
    token: token(shopper),
    body: { full_name: 'New Name', phone: '70123456', email: owner.email, role: 'super_admin', email_verified: false },
  });
  assert.equal(r.status, 200);
  const saved = db.getRecord('User', shopper.id);
  assert.equal(saved.full_name, 'New Name');
  assert.equal(saved.email, 'shopper@example.test');
  assert.equal(saved.role, 'customer');
  assert.equal(saved.email_verified, true);
});

test('a session whose email no longer matches its login is refused', async () => {
  const u = make('moved@example.test', 'customer');
  db.updateRecord('User', u.id, { email: 'victim@example.test' });
  assert.equal((await api('GET', '/auth/me', { token: token(u) })).body, null);
});

test('staff and admins cannot change accounts through the entity API', async () => {
  for (const u of [staff, admin, owner]) {
    const opts = { token: token(u), body: { role: 'super_admin' } };
    assert.equal((await api('PUT', `/entities/User/${staff.id}`, opts)).status, 403);
    assert.equal((await api('POST', '/entities/User', opts)).status, 403);
    assert.equal((await api('DELETE', `/entities/User/${shopper.id}`, opts)).status, 403);
  }
  assert.equal(db.getRecord('User', staff.id).role, 'staff');
});

test('audit log: staff can add, nobody can alter, shoppers cannot write', async () => {
  const body = { action: 'x' };
  assert.equal((await api('POST', '/entities/AuditLog', { token: token(shopper), body })).status, 403);
  const row = await api('POST', '/entities/AuditLog', { token: token(staff), body });
  assert.equal(row.status, 200);
  assert.equal((await api('PUT', `/entities/AuditLog/${row.body.id}`, { token: token(owner), body })).status, 403);
  assert.equal((await api('DELETE', `/entities/AuditLog/${row.body.id}`, { token: token(owner) })).status, 403);
});

test('an invite cannot demote an owner or admin', async () => {
  const invite = (u, body) => api('POST', '/users/invite', { token: token(u), body });
  assert.equal((await invite(admin, { email: owner.email, role: 'staff' })).status, 403);
  assert.equal((await invite(staff, { email: 'a@example.test' })).status, 403);
  assert.equal((await invite(admin, { email: 'a@example.test', role: 'customer' })).status, 400);
  assert.equal((await invite(admin, { email: 'a@example.test', role: 'staff' })).status, 200);
  assert.equal(db.getRecord('User', owner.id).role, 'super_admin');
});

test('a reset token is not a session, works once, and ends old sessions', async () => {
  const u = make('reset@example.test', 'customer');
  const old = token(u);
  const resetToken = auth.signResetToken(u.id);
  assert.equal((await api('GET', '/auth/me', { token: resetToken })).body, null);
  await new Promise((r) => setTimeout(r, 1100)); // token times have 1s resolution
  const body = { resetToken, newPassword: 'brand-new-pass' };
  assert.equal((await api('POST', '/auth/reset-password', { body })).status, 200);
  assert.equal((await api('POST', '/auth/reset-password', { body })).status, 400);
  assert.equal((await api('GET', '/auth/me', { token: old })).body, null);
  const login = await api('POST', '/auth/login', { body: { email: u.email, password: 'brand-new-pass' } });
  assert.equal((await api('GET', '/auth/me', { token: login.body.access_token })).body.id, u.id);
});

test('changing the password keeps this session and ends the others', async () => {
  const u = make('change@example.test', 'customer');
  const old = token(u);
  await new Promise((r) => setTimeout(r, 1100));
  const r = await api('POST', '/auth/change-password', {
    token: old, body: { currentPassword: 'correct-horse', newPassword: 'another-pass-1' },
  });
  assert.equal(r.status, 200);
  assert.equal((await api('GET', '/auth/me', { token: old })).body, null);
  assert.equal((await api('GET', '/auth/me', { token: r.body.access_token })).body.id, u.id);
});
