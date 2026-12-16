import 'dotenv/config';
import express from 'express';
import cookieParser from 'cookie-parser';
import path from 'node:path';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

import {
  initSchema, createRecord, getRecord, updateRecord, deleteRecord,
  queryRecords, ENTITIES, nowIso,
} from './db.js';
import {
  needsEmailVerification,
  registerUser, authenticate, signToken, setSessionCookie, clearSessionCookie,
  getUserFromRequest, publicUser, findUserByEmail, setPassword, changePassword, updateUser,
  issueOtp, verifyOtp as verifyOtpCode, signResetToken, verifyResetToken,
} from './auth.js';
import { invokeFunction, invalidateDashboardCache } from './functions.js';
import { sendEmail } from './email.js';
import { runSeed } from './seed.js';
import { repairDuplicateSlugs } from './repairSlugs.js';
import { runR2HostMigration } from './r2HostMigration.js';
import { getStorage } from './storage.js';
import { optimizeAndStore, bufferFromBase64 } from './imageOptimize.js';
import { getProductPagePayloadBySlug, injectProductMeta } from './productMeta.js';
import { resolvePageMeta, injectPageMeta } from './pageMeta.js';
import { buildFeedCsv } from './metaFeed.js';
import { buildTiktokFeedCsv } from './tiktokFeed.js';
import { aiProductDraft } from './aiDraft.js';
import { decorateBundle } from './bundles.js';
import {
  cleanShopperOrder, cleanShopperOrderItem, cleanShopperReview, cleanShopperCustomer,
} from './orderChecks.js';
import { stripAdminOnlyFields, usesAdminOnlyField } from './privateFields.js';
import { sendCapiEvent, buildUserData, mergeClientHashedUserData, firstValidMetaFbc } from './metaCapiClient.js';
import {
  derivePurchaseEventId, buildPurchaseCustomData, buildPurchaseUserData,
  purchaseConsentAllowed, isSendableValue,
} from './metaPurchase.js';
import { isTrackEvent, buildTrackCustomData } from './metaTrack.js';
import { sendTikTokEvent, buildUserData as buildTikTokUserData } from './tiktokEventsClient.js';
import {
  derivePurchaseEventId as deriveTikTokPurchaseEventId,
  buildPurchaseProperties as buildTikTokPurchaseProperties,
  buildPurchaseUserData as buildTikTokPurchaseUserData,
  purchaseConsentAllowed as tiktokPurchaseConsentAllowed,
  isSendableValue as isTikTokSendableValue,
} from './tiktokPurchase.js';
import {
  isTrackEvent as isTikTokTrackEvent,
  buildTrackProperties as buildTikTokTrackProperties,
} from './tiktokTrack.js';

// Build the verification-code email HTML.
function otpEmailHtml(code) {
  return `<!doctype html><html><body style="margin:0;background:#faf7f2;font-family:-apple-system,Segoe UI,Roboto,Arial,sans-serif;">
    <div style="max-width:480px;margin:0 auto;padding:32px 24px;">
      <h1 style="font-size:20px;color:#5a4a3f;margin:0 0 8px;">Verify your MiniYo email</h1>
      <p style="color:#6b5d52;font-size:14px;line-height:1.6;margin:0 0 24px;">Enter this code to confirm your email address. It expires in 10 minutes.</p>
      <div style="font-size:34px;font-weight:700;letter-spacing:8px;color:#3f342c;background:#fff;border:1px solid #ece4da;border-radius:12px;padding:18px;text-align:center;">${code}</div>
      <p style="color:#9a8d80;font-size:12px;margin:24px 0 0;">If you didn't create a MiniYo account, you can safely ignore this email.</p>
    </div></body></html>`;
}

// Build the password-reset email HTML. The link carries a short-lived,
// single-purpose signed token (see auth.js signResetToken).
function resetEmailHtml(resetUrl) {
  return `<!doctype html><html><body style="margin:0;background:#faf7f2;font-family:-apple-system,Segoe UI,Roboto,Arial,sans-serif;">
    <div style="max-width:480px;margin:0 auto;padding:32px 24px;">
      <h1 style="font-size:20px;color:#5a4a3f;margin:0 0 8px;">Reset your MiniYo password</h1>
      <p style="color:#6b5d52;font-size:14px;line-height:1.6;margin:0 0 24px;">Tap the button below to choose a new password. The link expires in 1 hour.</p>
      <p style="text-align:center;margin:0 0 24px;"><a href="${resetUrl}" style="display:inline-block;background:#3f342c;color:#fff;text-decoration:none;font-size:14px;font-weight:600;padding:12px 28px;border-radius:12px;">Reset password</a></p>
      <p style="color:#9a8d80;font-size:12px;margin:24px 0 0;">If you didn't request a password reset, you can safely ignore this email.</p>
    </div></body></html>`;
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, '..');
const DIST = path.join(ROOT, 'dist');
const UPLOAD_DIR = path.join(ROOT, 'uploads');
const PORT = process.env.PORT || 4000;
// Canonical public origin, used for email links + Meta/TikTok event URLs.
const SITE_BASE = process.env.MINIYO_SITE_BASE || 'https://miniyokids.com';

initSchema();
runSeed();
// Repair any pre-existing duplicate product slugs so each product page resolves
// to the correct item. Idempotent — a no-op once slugs are unique.
repairDuplicateSlugs();
// Rewrite any image URLs still pointing at the bucket's raw r2.dev host onto
// the runtime R2_PUBLIC_BASE_URL custom domain. Idempotent, never throws.
runR2HostMigration();

fs.mkdirSync(UPLOAD_DIR, { recursive: true });

// Initialize the storage backend at boot so the chosen backend (R2 vs local
// disk) is logged once and ready before the first upload.
getStorage().catch((e) => console.error('[storage] init error:', e.message));

// Log once at boot whether the server-side TikTok Events API is active. When the
// access token is unset every TikTok send silently no-ops (never throws, never
// hits the network) — this line makes that state visible without exposing the
// secret. Mirrors the Meta CAPI token pattern.
if (!process.env.MINIYO_TIKTOK_ACCESS_TOKEN) {
  console.warn('[tiktokEvents] TikTok Events API disabled: no access token');
}

const app = express();
app.disable('x-powered-by');
// Behind Railway's edge proxy: trust the first proxy hop so req.ip is the real
// client IP (rate limiting + Meta/TikTok client_ip_address depend on it).
app.set('trust proxy', 1);

// ─── Rate limiting (in-memory, per process) ─────────────────────────────────
// Fixed-window buckets keyed on route bucket + client IP. Protects credential
// endpoints (login/OTP/reset brute force) and the public tracking endpoints
// (CAPI spam would otherwise burn the Meta/TikTok event quotas).
const rateBuckets = new Map();
function rateLimit(bucket, { windowMs, max }) {
  return (req, res, next) => {
    const now = Date.now();
    const key = `${bucket}|${req.ip}`;
    let entry = rateBuckets.get(key);
    if (!entry || now > entry.reset) {
      entry = { count: 0, reset: now + windowMs };
      rateBuckets.set(key, entry);
    }
    entry.count += 1;
    if (entry.count > max) {
      res.set('Retry-After', String(Math.max(1, Math.ceil((entry.reset - now) / 1000))));
      return res.status(429).json({ error: 'Too many requests. Please try again later.' });
    }
    next();
  };
}
// Periodic sweep so the map doesn't grow unbounded.
const rateSweep = setInterval(() => {
  const now = Date.now();
  for (const [k, v] of rateBuckets) if (now > v.reset) rateBuckets.delete(k);
}, 60 * 1000);
rateSweep.unref?.();

const authRateLimit = rateLimit('auth', { windowMs: 10 * 60 * 1000, max: 30 });
const trackRateLimit = rateLimit('track', { windowMs: 60 * 1000, max: 120 });
// Entity writes: generous enough for admin bulk edits (~1 request per product)
// and checkout bursts, tight enough to blunt origin-bypass write floods that
// slip past the Cloudflare edge. Reads stay unlimited (public catalog).
const writeRateLimit = rateLimit('write', { windowMs: 60 * 1000, max: 300 });
const reportRateLimit = rateLimit('report', { windowMs: 60 * 1000, max: 30 });

// Baseline security headers. The CSP runs in REPORT-ONLY mode: the storefront
// loads Meta/TikTok pixels and Google Fonts, so an enforced CSP risks breaking
// tracking. Reports flow to /api/security/csp-report; tighten to an enforced
// policy only after the observed violations look clean.
const CSP_REPORT_ONLY = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline' https://connect.facebook.net https://analytics.tiktok.com https://www.googletagmanager.com https://www.google-analytics.com",
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
  "font-src 'self' https://fonts.gstatic.com data:",
  "img-src 'self' data: blob: https:",
  "connect-src 'self' https://www.facebook.com https://graph.facebook.com https://analytics.tiktok.com https://www.google-analytics.com https://*.analytics.google.com https://stats.g.doubleclick.net",
  "frame-ancestors 'self'",
  "base-uri 'self'",
  "form-action 'self'",
  "report-uri /api/security/csp-report",
].join('; ');
app.use((req, res, next) => {
  res.set('X-Content-Type-Options', 'nosniff');
  res.set('X-Frame-Options', 'SAMEORIGIN');
  res.set('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.set('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  // HTTPS is terminated at Cloudflare (full-strict); tell browsers to never
  // retry plain HTTP for the next ~6 months.
  res.set('Strict-Transport-Security', 'max-age=15552000; includeSubDomains');
  res.set('Content-Security-Policy-Report-Only', CSP_REPORT_ONLY);
  next();
});
app.use(cookieParser());
// Only signed-in staff send large bodies (image uploads, and bulk import with a
// base64 spreadsheet plus an images zip). Everyone else gets a small limit, so
// a stranger cannot fill the server's memory.
const LARGE_BODY_PATHS = new Set([
  '/api/upload', '/api/functions/bulkImportProducts', '/api/functions/aiProductDraft',
  '/api/functions/bulkCreateOrders',
]);
const largeJson = express.json({ limit: '150mb' });
const smallJson = express.json({ limit: '1mb' });
app.use((req, res, next) => {
  const large = LARGE_BODY_PATHS.has(req.path) && isAdmin(getUserFromRequest(req));
  return (large ? largeJson : smallJson)(req, res, next);
});

// CSP violation reports (report-only policy above). Browsers POST these as
// application/csp-report which the global JSON parser ignores, so parse the
// body here with a tiny limit. Never log the raw report — only the directive
// and the HOST of the blocked URI, both length-capped (log-injection safe).
app.post('/api/security/csp-report', reportRateLimit, express.json({ type: ['application/csp-report', 'application/reports+json'], limit: '8kb' }), (req, res) => {
  try {
    const report = req.body?.['csp-report'] || {};
    let host = '';
    try { host = new URL(String(report['blocked-uri'] || '')).host.slice(0, 100); } catch { /* not a URL */ }
    const directive = String(report['violated-directive'] || '').slice(0, 80).replace(/[\r\n]/g, ' ');
    console.log(`[csp-report] directive=${directive} blocked_host=${host}`);
  } catch { /* malformed report — ignore */ }
  res.status(204).end();
});

// ─── helpers ────────────────────────────────────────────────────────────────
function asInt(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

// Parse list()/filter() args from query string.
//   list: ?sort=-created_date&limit=50
//   filter: ?q=<json>&sort=...&limit=...
function parseListParams(req) {
  let query = {};
  if (req.query.q) {
    try { query = JSON.parse(req.query.q); } catch { query = {}; }
  }
  const sort = req.query.sort || null;
  const limit = req.query.limit != null ? asInt(req.query.limit) : null;
  return { query, sort, limit };
}

function handleError(res, e) {
  const status = e?.status || 500;
  if (status >= 500) {
    // Internal details belong in the log, not in the visitor's browser.
    console.error('[server] request failed:', e?.stack || e);
    return res.status(status).json({ error: 'Something went wrong. Please try again.' });
  }
  return res.status(status).json({ error: e?.message || 'Request failed' });
}

// Trivial health probe for uptime/synthetic monitors.
app.get('/api/health', (_req, res) => {
  res.json({ status: 'ok' });
});

// ─── Auth routes ──────────────────────────────────────────────────────────────
app.get('/api/auth/me', (req, res) => {
  const user = getUserFromRequest(req);
  // Guests are the normal case on a public storefront. Return 200 with a null
  // body instead of 401 so the client's session probe on every page load does
  // not surface a red console error. Protected routes still enforce auth (401).
  if (!user) return res.json(null);
  res.json(publicUser(user));
});

function sendVerificationCode(user, trigger) {
  const code = issueOtp(user.id);
  if (process.env.MINIYO_OTP_DEBUG === '1') console.log(`[otp:${trigger}] ${user.email} -> ${code}`);
  sendEmail({
    to: user.email,
    subject: 'Your MiniYo verification code',
    html: otpEmailHtml(code),
    email_type: 'otp_verification',
    customer_id: user.id,
    trigger_event: trigger,
  }).catch(() => {});
}

app.post('/api/auth/login', authRateLimit, (req, res) => {
  try {
    const { email, password } = req.body || {};
    const user = authenticate(email, password);
    if (needsEmailVerification(user)) {
      // Right password, but the address was never proven to be theirs. Without
      // this, signing up with someone else's email opened that person's orders.
      sendVerificationCode(user, 'login');
      return res.status(403).json({ error: 'Please verify your email to log in', requires_otp: true });
    }
    const token = signToken(user.id);
    setSessionCookie(res, token);
    res.json({ access_token: token, user: publicUser(user) });
  } catch (e) { handleError(res, e); }
});

app.post('/api/auth/register', authRateLimit, (req, res) => {
  try {
    const { email, password, full_name, phone } = req.body || {};
    if (!email || !password) return res.status(400).json({ error: 'email and password required' });
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(email))) {
      return res.status(400).json({ error: 'Please enter a valid email address' });
    }
    if (String(password).length < 8) {
      return res.status(400).json({ error: 'Password must be at least 8 characters' });
    }
    const user = registerUser({ email, password, full_name, phone, role: 'customer' });
    // Issue a real verification code and email it. Email send is best-effort
    // (never blocks signup), but the code is required to obtain a session.
    sendVerificationCode(user, 'register');
    res.json({ ok: true, email: user.email, requires_otp: true });
  } catch (e) { handleError(res, e); }
});

// Verify the emailed OTP code. Only issues a session on a correct, unexpired code.
app.post('/api/auth/verify-otp', authRateLimit, (req, res) => {
  try {
    const { email, otpCode } = req.body || {};
    const user = findUserByEmail(email);
    if (!user) return res.status(404).json({ error: 'Account not found' });
    const result = verifyOtpCode(user.id, otpCode);
    if (!result.ok) return res.status(result.status || 400).json({ error: result.error });
    const fresh = getRecord('User', user.id);
    const token = signToken(user.id);
    setSessionCookie(res, token);
    res.json({ access_token: token, user: publicUser(fresh) });
  } catch (e) { handleError(res, e); }
});

// Regenerate and re-email a verification code.
app.post('/api/auth/resend-otp', authRateLimit, (req, res) => {
  try {
    const { email } = req.body || {};
    const user = findUserByEmail(email);
    // Do not reveal whether the account exists.
    if (user && !user.email_verified) sendVerificationCode(user, 'resend_otp');
    res.json({ ok: true });
  } catch (e) { handleError(res, e); }
});

app.post('/api/auth/logout', (req, res) => {
  clearSessionCookie(res);
  res.json({ ok: true });
});

app.post('/api/auth/update-me', (req, res) => {
  try {
    const user = getUserFromRequest(req);
    if (!user) return res.status(401).json({ error: 'Not authenticated' });
    const updated = updateUser(user.id, req.body || {});
    res.json(publicUser(updated));
  } catch (e) { handleError(res, e); }
});

app.post('/api/auth/change-password', authRateLimit, (req, res) => {
  try {
    const user = getUserFromRequest(req);
    if (!user) return res.status(401).json({ error: 'Not authenticated' });
    const { currentPassword, newPassword } = req.body || {};
    if (!currentPassword || !newPassword) {
      return res.status(400).json({ error: 'currentPassword and newPassword are required' });
    }
    changePassword(user.id, currentPassword, newPassword);
    // Every older session just ended; keep this one signed in.
    const token = signToken(user.id);
    setSessionCookie(res, token);
    res.json({ ok: true, access_token: token });
  } catch (e) { handleError(res, e); }
});

app.post('/api/auth/reset-password-request', authRateLimit, (req, res) => {
  // Always succeed — never reveal whether the account exists. CRITICAL: the
  // reset token is a bearer credential and must ONLY travel over email. (The
  // previous implementation returned it in the JSON response, which let anyone
  // take over any account — including super_admin — knowing just its email.)
  try {
    const { email } = req.body || {};
    const user = email ? findUserByEmail(email) : null;
    if (user) {
      const token = signResetToken(user.id);
      const resetUrl = `${SITE_BASE}/reset-password?token=${encodeURIComponent(token)}`;
      sendEmail({
        to: user.email,
        subject: 'Reset your MiniYo password',
        html: resetEmailHtml(resetUrl),
        email_type: 'password_reset',
        customer_id: user.id,
        trigger_event: 'reset_password',
      }).catch(() => {});
    }
    res.json({ ok: true });
  } catch (e) { handleError(res, e); }
});

app.post('/api/auth/reset-password', authRateLimit, (req, res) => {
  try {
    const { resetToken, newPassword } = req.body || {};
    // Verify the SIGNATURE and the single-purpose claim (the old code merely
    // base64-decoded the payload, so a forged token could reset any account).
    const payload = resetToken ? verifyResetToken(resetToken) : null;
    if (!payload?.sub) return res.status(400).json({ error: 'Invalid or expired reset token' });
    if (!newPassword || String(newPassword).length < 8) {
      return res.status(400).json({ error: 'New password must be at least 8 characters' });
    }
    setPassword(payload.sub, newPassword);
    res.json({ ok: true });
  } catch (e) { handleError(res, e); }
});

// ─── User invite (admin) ────────────────────────────────────────────────────
app.post('/api/users/invite', (req, res) => {
  try {
    const actor = getUserFromRequest(req);
    if (!actor || !['admin', 'super_admin'].includes(actor.role)) {
      return res.status(403).json({ error: 'Forbidden' });
    }
    const { email, role = 'staff' } = req.body || {};
    if (!email) return res.status(400).json({ error: 'email required' });
    if (!['staff', 'admin', 'super_admin'].includes(role)) {
      return res.status(400).json({ error: 'Invalid role' });
    }
    // Only a super admin may grant elevated (admin/super_admin) roles; a regular
    // admin can invite staff only. Prevents privilege escalation via invite.
    if (['admin', 'super_admin'].includes(role) && actor.role !== 'super_admin') {
      return res.status(403).json({ error: 'Forbidden: super admin required to assign admin roles' });
    }
    let user = findUserByEmail(email);
    if (!user) {
      const tempPassword = crypto.randomUUID();
      user = registerUser({ email, password: tempPassword, role });
    } else if (user.role === 'super_admin' || (user.role === 'admin' && actor.role !== 'super_admin')) {
      // Inviting an existing owner or admin must not demote them.
      return res.status(403).json({ error: 'This person already has admin access. Change roles on the Team page.' });
    } else {
      user = updateRecord('User', user.id, { role });
    }
    res.json({ ok: true, user: publicUser(user) });
  } catch (e) { handleError(res, e); }
});

// ─── Functions ────────────────────────────────────────────────────────────────
// Dedicated route for the AI product-draft endpoint, registered BEFORE the
// generic dispatcher so it wins. (Registered here rather than in functions.js
// only to keep the change surgical; the guard mirrors GUARDS 'admin' —
// admin/super_admin — and the response shape mirrors the generic route.)
app.post('/api/functions/aiProductDraft', async (req, res) => {
  try {
    const user = getUserFromRequest(req);
    if (!user || !['admin', 'super_admin'].includes(user.role)) {
      return res.status(user ? 403 : 401).json({
        error: user ? 'Forbidden: admin access required' : 'Authentication required',
      });
    }
    const result = await aiProductDraft(req.body || {});
    if (result && typeof result === 'object' && result._status) {
      const { _status, ...rest } = result;
      return res.status(_status).json({ data: rest });
    }
    res.json({ data: result });
  } catch (e) { handleError(res, e); }
});

app.post('/api/functions/:name', writeRateLimit, async (req, res) => {
  try {
    const user = getUserFromRequest(req);
    const result = await invokeFunction(req.params.name, req.body || {}, user);
    if (result && typeof result === 'object' && result._status) {
      const { _status, ...rest } = result;
      return res.status(_status).json({ data: rest });
    }
    res.json({ data: result });
  } catch (e) { handleError(res, e); }
});

// ─── File upload (base64 JSON or raw) ──────────────────────────────────────────
// Uploaded images are optimized (sharp → WebP derivatives) and written through
// the storage adapter (R2 when configured, else local disk). The response keeps
// the legacy `file_url` key (now the canonical/card derivative) for backward
// compatibility, and ADDS `variants` (large/card/thumb URLs) + `base_key` so the
// frontend and ProductForm can persist size-aware sources.
app.post('/api/upload', async (req, res) => {
  try {
    const user = getUserFromRequest(req);
    if (!user) return res.status(401).json({ error: 'Not authenticated' });
    if (!isAdmin(user)) return res.status(403).json({ error: 'Forbidden' });
    const { filename, content_base64 } = req.body || {};
    if (!content_base64) return res.status(400).json({ error: 'content_base64 required' });
    const buffer = bufferFromBase64(content_base64);
    const result = await optimizeAndStore(buffer, filename || 'upload');
    res.json({
      file_url: result.url,
      url: result.url,
      variants: result.variants,
      base_key: result.base,
      optimized: result.optimized,
      width: result.width,
      height: result.height,
    });
  } catch (e) { handleError(res, e); }
});

// ─── Entity CRUD ────────────────────────────────────────────────────────────
function ensureEntity(req, res, next) {
  if (!ENTITIES.includes(req.params.entity)) {
    return res.status(404).json({ error: `Unknown entity: ${req.params.entity}` });
  }
  next();
}

// Write authorization for the generic entity CRUD surface.
//
// Reads stay public (the storefront is a public catalog). Writes are admin-only
// by default; without this gate ANY anonymous client could create/modify/delete
// products, prices, discounts, orders, etc. directly against the API.
//
// The storefront legitimately performs a small set of writes as an
// unauthenticated guest (checkout, account self-service). Those — and only
// those — are allowed per (entity, operation) below. Everything else requires
// an authenticated admin-panel role.
//
// NOTE: frontend admin permissions allow staff to edit products/orders/CMS.
// Keep server role-gating aligned so those saves are persisted.
const isAdmin = (user) => !!user && ['super_admin', 'admin', 'staff'].includes(user.role);

// Entity → operations that a non-admin (guest/customer) may perform.
// Guest writes are limited to what checkout genuinely needs; everything
// self-scoped (wishlist, addresses, profile) requires authentication and is
// enforced per-record in authorizeWrite below.
const PUBLIC_WRITES = {
  Order: ['create'],
  OrderItem: ['create'],
  Customer: ['create'],
  Review: ['create'],
  PromoCode: ['update'], // accepted but ignored, see the PUT route
};

// Fields a non-admin may never write on a Customer record (CRM/loyalty state).
// Spend + tier accrual happens server-side when an order is delivered.
const CUSTOMER_WRITE_BLOCKLIST = new Set([
  'is_blocked', 'tags', 'notes', 'current_tier', 'lifetime_spend_usd',
  'total_orders', 'total_spent_usd', 'free_delivery_credits_remaining',
  'silver_granted', 'gold_granted', 'user_id', 'role',
]);

// Ids of Customer records owned by this account (matched by account email).
function customerIdsForUser(user) {
  if (!user?.email) return new Set();
  const email = String(user.email).toLowerCase();
  return new Set(
    queryRecords('Customer', { limit: 5000 })
      .filter((c) => (c.email || '').toLowerCase() === email)
      .map((c) => c.id),
  );
}

function authorizeWrite(op) {
  return (req, res, next) => {
    const user = getUserFromRequest(req);
    // Accounts and roles change only through the auth, invite and setUserRole
    // endpoints; here any staff member could make themselves super admin. The
    // audit log is append-only.
    if (req.params.entity === 'User' || (req.params.entity === 'AuditLog' && op !== 'create')) {
      return res.status(user ? 403 : 401).json({ error: user ? 'Forbidden' : 'Authentication required' });
    }
    if (isAdmin(user)) return next();
    const entity = req.params.entity;
    const forbid = () => res.status(user ? 403 : 401).json({
      error: user ? 'Forbidden: admin access required' : 'Authentication required',
    });

    // Self-scoped writes for authenticated customers.
    if (user) {
      const ownCustomers = customerIdsForUser(user);
      if (entity === 'WishlistItem') {
        if (op === 'create' && req.body?.user_id === user.id) return next();
        if ((op === 'update' || op === 'delete')) {
          const rec = getRecord('WishlistItem', req.params.id);
          if (rec && rec.user_id === user.id) return next();
        }
        return res.status(403).json({ error: 'Forbidden' });
      }
      if (entity === 'CustomerAddress') {
        const ownsCustomer = (cid) => ownCustomers.has(cid);
        if (op === 'create' && ownsCustomer(req.body?.customer_id)) return next();
        if (op === 'update' || op === 'delete') {
          const rec = getRecord('CustomerAddress', req.params.id);
          if (rec && ownsCustomer(rec.customer_id)) return next();
        }
        return res.status(403).json({ error: 'Forbidden' });
      }
      if (entity === 'Customer' && op === 'update') {
        // Own record only, and never the CRM/loyalty blocklist fields.
        if (ownCustomers.has(req.params.id)
            && !Object.keys(req.body || {}).some((k) => CUSTOMER_WRITE_BLOCKLIST.has(k))) {
          return next();
        }
        return res.status(403).json({ error: 'Forbidden' });
      }
    }

    if (PUBLIC_WRITES[entity]?.includes(op)) {
      return next();
    }
    return forbid();
  };
}

// Entities whose writes change dashboard aggregates — bust the metrics cache so
// the next poll recomputes fresh (never serves stale data longer than the TTL).
const DASHBOARD_ENTITIES = new Set([
  'Order', 'OrderItem', 'Product', 'ProductVariant', 'Category', 'Customer',
]);
function maybeInvalidateDashboard(entity) {
  if (DASHBOARD_ENTITIES.has(entity)) invalidateDashboardCache();
}

// Never expose User credential-bearing fields through generic CRUD.
// Gift bundles have no stock of their own: expose how many complete bundles
// the component stock can still make, so the storefront, cart and catalog
// feeds treat a bundle like any simple product.
function bundleFindVariant(productId, size, color) {
  return queryRecords('ProductVariant', { query: { product_id: productId } })
    .find((v) => (size ? v.size === size : true) && (color ? v.color === color : true)) || null;
}
function withBundleStock(product) {
  return decorateBundle(product, (id) => getRecord('Product', id), bundleFindVariant);
}

// Hidden products are unreleased or withdrawn: admin roles only.
const isOnSale = (product) => !product.status || product.status === 'Active';

function sanitize(entity, record, user) {
  if (entity === 'Product' && record) {
    const product = withBundleStock(record);
    return isAdmin(user) ? product : stripAdminOnlyFields(entity, product);
  }
  if (entity === 'User' && record) {
    const { password_hash, otp_hash, otp_expires_at, otp_attempts, ...rest } = record;
    return rest;
  }
  return record;
}

// Storefront content entities are public, change rarely (admin edits), and are
// fetched by every visitor on every landing. A short shared cache lifetime
// lets the browser (and any CDN in front) reuse them across the react-query
// staleTime window instead of revalidating on every page view — this is the
// same-origin chunk of Lighthouse's "efficient cache lifetimes" finding.
// 60s max-age matches the storefront's react-query staleTime; SWR keeps repeat
// views instant while a fresh copy streams in. Admin screens always revalidate
// on mutation via invalidateDashboardCache + query invalidation, so a ≤60s
// staleness window is operationally invisible.
// Non-content entities (Order, Customer, User, EmailLog, …) stay uncached.
const CACHEABLE_CONTENT_ENTITIES = new Set([
  'Product', 'ProductImage', 'ProductVariant', 'Category', 'Collection',
  'CmsSection', 'Campaign', 'Review', 'Faq', 'MediaAsset', 'SiteSetting',
  'Discount', 'MembershipSettings', 'ShippingZone',
]);

// ─── Read authorization for PII-bearing entities ────────────────────────────
// The generic entity API used to be world-readable: anyone could GET
// /api/entities/Order (or Customer / User / EmailLog ...) and dump every
// customer's name, phone, address and order history. These entities now
// require either an admin session or a strictly self-scoped customer query.
const SENSITIVE_READ_ENTITIES = new Set([
  'Order', 'OrderItem', 'OrderStatusHistory', 'Customer', 'CustomerAddress',
  'User', 'EmailLog', 'AuditLog', 'WishlistItem',
  // Back-office and loyalty records. Only PromoCode (exact code lookup at
  // checkout) and MembershipHistory (own account page) have a shopper read.
  'Purchase', 'Overhead', 'InventoryMovement', 'FreeDeliveryCredit',
  'MembershipHistory', 'PromoCode',
]);

// Checkout validates a typed promo code by looking up that exact code. Anything
// broader (no filter, other fields, a list of codes) would enumerate them all.
function isPromoCodeLookup(req) {
  if (req.params.id) return false;
  const q = parseListParams(req).query || {};
  return Object.keys(q).length === 1 && typeof q.code === 'string' && q.code !== '';
}

// Fields a GUEST may see when probing a Customer by exact email (checkout
// prefill / tier display). Phone, notes, tags and CRM internals stay hidden.
const GUEST_CUSTOMER_FIELDS = [
  'id', 'email', 'name', 'full_name', 'current_tier',
  'lifetime_spend_usd', 'free_delivery_credits_remaining',
];
function redactCustomer(record) {
  if (!record) return record;
  const out = {};
  for (const k of GUEST_CUSTOMER_FIELDS) if (record[k] !== undefined) out[k] = record[k];
  return out;
}

function authorizeRead(req, res, next) {
  const entity = req.params.entity;
  if (!SENSITIVE_READ_ENTITIES.has(entity)) return next();
  const user = getUserFromRequest(req);
  if (isAdmin(user)) return next();
  const isList = !req.params.id;
  if (entity === 'PromoCode' && isPromoCodeLookup(req)) return next();

  if (!user) {
    // Guests get exactly one read: a REDACTED customer-by-email probe used by
    // checkout prefill / registration. (Guest order tracking goes through the
    // dedicated phone-verified /api/orders/track endpoint instead.)
    if (entity === 'Customer' && isList) {
      const q = parseListParams(req).query;
      if (q && typeof q.email === 'string' && q.email && Object.keys(q).length === 1) {
        req.redactCustomer = true;
        return next();
      }
    }
    return res.status(401).json({ error: 'Authentication required' });
  }

  // Authenticated customers: strictly self-scoped reads.
  const email = String(user.email || '').toLowerCase();
  const q = parseListParams(req).query || {};
  const ownCustomers = customerIdsForUser(user);
  const ownsOrder = (orderId) => {
    const o = getRecord('Order', orderId);
    if (!o) return false;
    return (o.customer_email || '').toLowerCase() === email
      || o.customer_id === user.id
      || ownCustomers.has(o.customer_id);
  };

  let ok = false;
  switch (entity) {
    case 'User':
      ok = !isList && req.params.id === user.id;
      break;
    case 'Customer':
      ok = isList
        ? (String(q.email || '').toLowerCase() === email || q.user_id === user.id)
        : ownCustomers.has(req.params.id);
      break;
    case 'CustomerAddress':
      ok = isList
        ? ownCustomers.has(q.customer_id)
        : ownCustomers.has(getRecord('CustomerAddress', req.params.id)?.customer_id);
      break;
    case 'Order':
      ok = isList
        ? (String(q.customer_email || '').toLowerCase() === email
          || q.customer_id === user.id || ownCustomers.has(q.customer_id))
        : ownsOrder(req.params.id);
      break;
    case 'OrderItem':
    case 'OrderStatusHistory':
      ok = isList && !!q.order_id && ownsOrder(q.order_id);
      break;
    case 'MembershipHistory':
      ok = isList
        ? typeof q.customer_id === 'string' && ownCustomers.has(q.customer_id)
        : ownCustomers.has(getRecord('MembershipHistory', req.params.id)?.customer_id);
      break;
    case 'WishlistItem':
      ok = isList
        ? q.user_id === user.id
        : getRecord('WishlistItem', req.params.id)?.user_id === user.id;
      break;
    default:
      ok = false; // EmailLog, AuditLog, Purchase, Overhead, … are admin-only
  }
  if (!ok) return res.status(403).json({ error: 'Forbidden' });
  next();
}

app.get('/api/entities/:entity', ensureEntity, authorizeRead, (req, res) => {
  try {
    const { query, sort, limit } = parseListParams(req);
    const user = getUserFromRequest(req);
    if (!isAdmin(user) && usesAdminOnlyField(req.params.entity, { query, sort })) {
      return res.status(403).json({ error: 'Forbidden' });
    }
    // Shoppers only ever see reviews an admin has published.
    const scoped = req.params.entity === 'Review' && !isAdmin(user)
      ? { ...query, is_published: true } : query;
    const hideInactive = req.params.entity === 'Product' && !isAdmin(user);
    let found = queryRecords(req.params.entity, { query: scoped, sort, limit: hideInactive ? null : limit });
    if (hideInactive) {
      found = found.filter(isOnSale);
      if (limit != null) found = found.slice(0, limit);
    }
    let records = found
      .map((r) => sanitize(req.params.entity, r, user));
    if (req.redactCustomer) records = records.map(redactCustomer);
    // Admin reads must never be edge-cached; otherwise recently-saved settings
    // (e.g. ShippingZone/SiteSetting) can appear "not persisted" for minutes.
    if (CACHEABLE_CONTENT_ENTITIES.has(req.params.entity) && !isAdmin(user)) {
      res.set('Cache-Control', 'public, max-age=60, stale-while-revalidate=300');
    } else if (isAdmin(user)) {
      res.set('Cache-Control', 'no-store');
    }
    res.json(records);
  } catch (e) { handleError(res, e); }
});

app.get('/api/entities/:entity/:id', ensureEntity, authorizeRead, (req, res) => {
  try {
    const record = getRecord(req.params.entity, req.params.id);
    if (!record) return res.status(404).json({ error: 'Not found' });
    const user = getUserFromRequest(req);
    if (!isAdmin(user) && ((req.params.entity === 'Review' && !record.is_published)
      || (req.params.entity === 'Product' && !isOnSale(record)))) {
      return res.status(404).json({ error: 'Not found' });
    }
    if (CACHEABLE_CONTENT_ENTITIES.has(req.params.entity) && !isAdmin(user)) {
      res.set('Cache-Control', 'public, max-age=60, stale-while-revalidate=300');
    } else if (isAdmin(user)) {
      res.set('Cache-Control', 'no-store');
    }
    res.json(sanitize(req.params.entity, record, user));
  } catch (e) { handleError(res, e); }
});

// Reject order creation from a customer that an admin has blocked. Matches by
// customer_id, falling back to a case-insensitive email match for guests.
function blockedCustomerFor(body) {
  const id = body?.customer_id;
  if (id) {
    const c = getRecord('Customer', id);
    if (c?.is_blocked) return c;
  }
  const email = (body?.customer_email || '').toLowerCase();
  if (email) {
    const match = queryRecords('Customer', { limit: 5000 })
      .find((c) => (c.email || '').toLowerCase() === email && c.is_blocked);
    if (match) return match;
  }
  return null;
}

app.post('/api/entities/:entity', ensureEntity, writeRateLimit, authorizeWrite('create'), (req, res) => {
  try {
    if (req.params.entity === 'Order' && blockedCustomerFor(req.body || {})) {
      return res.status(403).json({ error: 'This account is blocked from placing orders. Please contact support.' });
    }
    const shopper = !isAdmin(getUserFromRequest(req));
    let body = { ...(req.body || {}) };
    if (shopper) {
      // The server, not the browser, sets ids and dates.
      for (const k of ['id', '_id', 'created_date', 'updated_date']) delete body[k];
      const clean = {
        Order: cleanShopperOrder,
        OrderItem: cleanShopperOrderItem,
        Review: cleanShopperReview,
        Customer: cleanShopperCustomer,
      }[req.params.entity];
      if (clean) body = clean(body);
    }
    const record = createRecord(req.params.entity, body);
    maybeInvalidateDashboard(req.params.entity);
    res.json(sanitize(req.params.entity, record, getUserFromRequest(req)));
  } catch (e) { handleError(res, e); }
});

app.put('/api/entities/:entity/:id', ensureEntity, writeRateLimit, authorizeWrite('update'), (req, res) => {
  try {
    if (req.params.entity === 'PromoCode' && !isAdmin(getUserFromRequest(req))) {
      // Uses are counted when the order reserves its stock. Checkout tabs opened
      // before that change still send this, so answer without changing anything.
      return getRecord('PromoCode', req.params.id)
        ? res.json({ id: req.params.id }) : res.status(404).json({ error: 'Not found' });
    }
    const record = updateRecord(req.params.entity, req.params.id, req.body || {});
    maybeInvalidateDashboard(req.params.entity);
    res.json(sanitize(req.params.entity, record, getUserFromRequest(req)));
  } catch (e) { handleError(res, e); }
});

app.delete('/api/entities/:entity/:id', ensureEntity, writeRateLimit, authorizeWrite('delete'), (req, res) => {
  try {
    const result = deleteRecord(req.params.entity, req.params.id);
    maybeInvalidateDashboard(req.params.entity);
    res.json(result);
  } catch (e) { handleError(res, e); }
});

// Variant rows grouped by product_id, for real feed availability (a variant
// product is out of stock only when ALL its variants are unavailable).
function variantsByProductId() {
  const map = new Map();
  for (const v of queryRecords('ProductVariant', { limit: 100000 })) {
    if (!map.has(v.product_id)) map.set(v.product_id, []);
    map.get(v.product_id).push(v);
  }
  return map;
}

// ─── Meta catalog feed ────────────────────────────────────────────────────────
// Meta-supported CSV product feed. `id` == Product.sku so catalog entries match
// content_ids in Pixel/CAPI events + product:retailer_item_id in the JSON-LD.
// Generated fresh from SQLite on EVERY request (cheap queries) — no-store so
// Cloudflare can never serve Meta a stale cached copy (a 4h edge cache here
// previously kept sold-out products "in stock" in the catalog).
app.get('/meta-feed.csv', (req, res) => {
  try {
    const products = queryRecords('Product', { limit: 100000 }).map(withBundleStock);
    const csv = buildFeedCsv(products, variantsByProductId());
    res.set('Content-Type', 'text/csv; charset=utf-8');
    res.set('Content-Disposition', 'inline; filename="meta-feed.csv"');
    res.set('Cache-Control', 'private, no-cache, no-store, must-revalidate');
    res.set('CDN-Cache-Control', 'no-store');
    res.send(csv);
  } catch (e) {
    console.error('[metaFeed] generation failed:', e?.message);
    res.status(500).type('text/plain').send('feed generation error');
  }
});

// ─── TikTok catalog feed ──────────────────────────────────────────────────────
// TikTok Catalog CSV product feed. Mirrors the Meta feed (same product query,
// price/availability logic, image URL, and CSV escaping) but uses TikTok's column
// names and populates google_product_category/product_type from the DB category.
// `sku_id` == Product.sku so catalog entries match the same identifier used
// everywhere else. Generated fresh per request; no-store (see Meta feed above).
app.get('/tiktok-feed.csv', (req, res) => {
  try {
    const products = queryRecords('Product', { limit: 100000 }).map(withBundleStock);
    const categoriesById = new Map(
      queryRecords('Category', { limit: 100000 }).map((c) => [c.id, c]),
    );
    const csv = buildTiktokFeedCsv(products, categoriesById, variantsByProductId());
    res.set('Content-Type', 'text/csv; charset=utf-8');
    res.set('Content-Disposition', 'inline; filename="tiktok-feed.csv"');
    res.set('Cache-Control', 'private, no-cache, no-store, must-revalidate');
    res.set('CDN-Cache-Control', 'no-store');
    res.send(csv);
  } catch (e) {
    console.error('[tiktokFeed] generation failed:', e?.message);
    res.status(500).type('text/plain').send('feed generation error');
  }
});

// ─── Sitemap ────────────────────────────────────────────────────────────────
// Dynamic XML sitemap for search crawlers (robots.txt points here). Registered
// before the SPA fallback. Reuses SITE_BASE so absolute URLs stay consistent
// with the OG/meta-feed base URL (MINIYO_SITE_BASE env override).
function xmlEscape(v) {
  return String(v)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

// Public, indexable storefront pages (from src/App.jsx). Excludes cart,
// checkout, account, admin, and auth-utility pages (register/reset-password).
const SITEMAP_STATIC_PAGES = [
  { loc: '/', priority: '1.0' },
  { loc: '/shop', priority: '0.9' },
  { loc: '/gifts', priority: '0.8' },
  { loc: '/faq', priority: '0.5' },
  { loc: '/about', priority: '0.5' },
  { loc: '/track', priority: '0.5' },
  { loc: '/legal/contact', priority: '0.5' },
  { loc: '/legal/shipping', priority: '0.5' },
  { loc: '/legal/returns', priority: '0.5' },
  { loc: '/legal/privacy', priority: '0.5' },
  { loc: '/legal/terms', priority: '0.5' },
];

function isoDate(v) {
  const t = Date.parse(v || '');
  return Number.isFinite(t) ? new Date(t).toISOString().slice(0, 10) : null;
}

app.get('/sitemap.xml', (req, res) => {
  try {
    const products = queryRecords('Product', { limit: 100000 })
      .filter((p) => p && p.slug && p.status === 'Active');
    const urls = [];
    for (const page of SITEMAP_STATIC_PAGES) {
      urls.push(
        `  <url><loc>${xmlEscape(SITE_BASE + page.loc)}</loc>`
        + `<changefreq>weekly</changefreq><priority>${page.priority}</priority></url>`,
      );
    }
    // Category listing pages that actually contain active products.
    const usedCats = new Set(products.flatMap((p) => [p.category_id, p.subcategory_id]).filter(Boolean));
    for (const c of queryRecords('Category', { limit: 1000 })) {
      if (!c || !usedCats.has(c.id)) continue;
      const key = c.slug || c.id;
      urls.push(
        `  <url><loc>${xmlEscape(`${SITE_BASE}/shop?category=${encodeURIComponent(key)}`)}</loc>`
        + '<changefreq>weekly</changefreq><priority>0.7</priority></url>',
      );
    }
    for (const p of products) {
      const lastmod = isoDate(p.updated_date);
      urls.push(
        `  <url><loc>${xmlEscape(`${SITE_BASE}/product/${p.slug}`)}</loc>`
        + (lastmod ? `<lastmod>${lastmod}</lastmod>` : '')
        + '<changefreq>weekly</changefreq><priority>0.8</priority></url>',
      );
    }
    const xml = '<?xml version="1.0" encoding="UTF-8"?>\n'
      + '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n'
      + urls.join('\n')
      + '\n</urlset>\n';
    res.set('Content-Type', 'application/xml; charset=utf-8');
    res.set('Cache-Control', 'public, max-age=3600');
    res.send(xml);
  } catch (e) {
    console.error('[sitemap] generation failed:', e?.message);
    res.status(500).type('text/plain').send('sitemap generation error');
  }
});

// ─── Guest order tracking (phone-verified) ──────────────────────────────────
// Replaces the old flow where the browser filtered the PUBLIC Order entity by
// order_number and compared the phone client-side — which exposed every order's
// full PII to anyone. Now the server verifies order number + phone and returns
// only the fields the tracking UI needs.
app.post('/api/orders/track', trackRateLimit, (req, res) => {
  try {
    const orderNumber = String(req.body?.order_number || '').trim().toUpperCase();
    const phoneRaw = String(req.body?.phone || '');
    if (!orderNumber || !phoneRaw) {
      return res.status(400).json({ error: 'order_number and phone required' });
    }
    const order = queryRecords('Order', { query: { order_number: orderNumber }, limit: 1 })[0];
    const digits = (v) => String(v || '').replace(/\D/g, '');
    const orderPhone = digits(order?.customer_phone);
    const givenPhone = digits(phoneRaw);
    // Match on the trailing 8 digits (local LB subscriber number) so country
    // code / leading-zero formatting differences don't lock out real customers.
    const matches = order && orderPhone && givenPhone
      && orderPhone.slice(-8) === givenPhone.slice(-8);
    if (!matches) return res.status(404).json({ error: 'Order not found' });

    const items = queryRecords('OrderItem', { query: { order_id: order.id }, limit: 200 })
      .map((i) => ({
        id: i.id,
        product_name: i.product_name,
        quantity: i.quantity,
        line_total_usd: i.line_total_usd,
      }));
    res.json({
      order: {
        id: order.id,
        order_number: order.order_number,
        order_status: order.order_status,
        order_date: order.order_date,
        customer_name: order.customer_name,
        grand_total_usd: order.grand_total_usd,
      },
      items,
    });
  } catch (e) { handleError(res, e); }
});

// ─── Meta Conversions API: Purchase ─────────────────────────────────────────
// Fires the server-side Purchase event from TRUSTED order data. The client only
// passes an order_id; all money/contact values are read from the DB (never from
// the request body) so the event can't be spoofed. Idempotent + consent-gated.
function metaClientSignals(req) {
  const xff = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  return {
    fbp: req.cookies?._fbp,
    // Prefer the request cookie, but accept the browser's validated in-memory
    // fallback for FB/IG WebViews that block cookie writes. fbc is not PII.
    fbc: firstValidMetaFbc(req.cookies?._fbc, req.body?.fbc),
    clientIp: req.headers['cf-connecting-ip'] || xff || req.socket?.remoteAddress,
    userAgent: req.headers['user-agent'],
  };
}

app.post('/api/meta/purchase', trackRateLimit, async (req, res) => {
  try {
    const orderId = req.body?.order_id;
    if (!orderId) return res.status(400).json({ error: 'order_id required' });
    const order = getRecord('Order', orderId);
    if (!order) return res.status(404).json({ error: 'Order not found' });

    // Idempotent: never fire twice for the same order.
    if (order.meta_purchase_sent) return res.json({ ok: true, deduped: true });

    // Consent gate: skip when the buyer declined marketing.
    if (!purchaseConsentAllowed(order)) return res.json({ ok: true, skipped: 'no_consent' });

    const items = queryRecords('OrderItem', { query: { order_id: orderId }, limit: 5000 });
    const { customData, value } = buildPurchaseCustomData(order, items);

    // Only send for a real sale (value > 0).
    if (!isSendableValue(value)) return res.json({ ok: true, skipped: 'invalid_value' });

    // The browser may pass its hashed (SHA-256) external_id — the anonymous
    // visitor id it already sends to the Pixel — so the CAPI Purchase carries
    // the SAME external_id and Meta can stitch the two. Validated 64-hex only.
    const clientExtId = /^[0-9a-f]{64}$/.test(String(req.body?.external_id || ''))
      ? String(req.body.external_id)
      : undefined;
    const userData = buildPurchaseUserData(order, metaClientSignals(req), { externalIdHash: clientExtId });
    const eventId = derivePurchaseEventId(order);

    // Build event_time from the order's creation timestamp.
    // DB convention: nowIso() = new Date().toISOString() — always UTC with 'Z'.
    // Defensive: append 'Z' when the stored string has no timezone marker so
    // Date.parse() never silently interprets it as local time (Node/V8 treats
    // ISO strings without a tz marker as local on some platforms; Lebanon is
    // UTC+3, which would push event_time 3 hours into the future vs Meta UTC).
    const nowSec = Math.floor(Date.now() / 1000);
    let eventTime = nowSec;
    if (order.created_date) {
      const raw = String(order.created_date);
      // If the string already has a tz marker (Z / +HH:MM / -HH:MM), use it
      // as-is; otherwise force UTC by appending 'Z'.
      const utcStr = /[Zz]|[+-]\d{2}:?\d{2}$/.test(raw) ? raw : `${raw}Z`;
      const parsed = Math.floor(Date.parse(utcStr) / 1000);
      if (Number.isFinite(parsed)) eventTime = parsed;
    }
    // Clamp: Meta rejects events >7 days in the past or >60s in the future.
    // If the stored timestamp is out of that window (e.g. a stale retry for an
    // order whose CAPI send failed long ago), fall back to now and log a warning
    // so we can investigate. The stable event_id still prevents double-counting.
    const SEVEN_DAYS_SEC = 7 * 24 * 60 * 60;
    if (eventTime < nowSec - SEVEN_DAYS_SEC || eventTime > nowSec + 60) {
      console.warn('[metaCapi] Purchase event_time outside Meta window — using now', {
        order_id: order.id,
        stored_event_time: eventTime,
        stored_event_time_iso: new Date(eventTime * 1000).toISOString(),
        now_sec: nowSec,
      });
      eventTime = nowSec;
    }

    const result = await sendCapiEvent({
      eventName: 'Purchase',
      eventId,
      eventTime,
      eventSourceUrl: `${SITE_BASE}/checkout`,
      actionSource: 'website',
      userData,
      customData,
    });

    // Mark as sent only on a confirmed send so a transient failure (or a
    // not-yet-configured token) can retry with the SAME deterministic event_id.
    if (result.ok) {
      updateRecord('Order', orderId, { meta_purchase_sent: nowIso() });
    }
    res.json({ ok: result.ok, skipped: result.skipped });
  } catch (e) {
    // Tracking must never surface as a checkout error.
    console.error('[metaCapi] purchase route error:', e?.message);
    res.json({ ok: false, error: 'purchase_capi_failed' });
  }
});

// ─── Meta Conversions API: client-originated events ─────────────────────────
// Server-side twin for the browser Pixel's ViewContent / AddToCart /
// InitiateCheckout. The storefront posts the SAME event_id it passed to fbq so
// Meta dedups the two. Only NON-PII custom_data is accepted from the client,
// plus PRE-HASHED (SHA-256) identity fields for EMQ; raw PII is never accepted.
// ip/ua/fbp come from the request; fbc uses the cookie or a validated browser
// fallback for cookie-blocked WebViews. Purchase is NOT accepted
// here — it fires only from the trusted order flow above. Fire-and-forget: the
// response never waits on Meta and tracking can never break a page load.
app.post('/api/meta/track', trackRateLimit, (req, res) => {
  try {
    const body = req.body || {};
    const eventName = body.event_name;
    if (!isTrackEvent(eventName)) {
      return res.status(400).json({ error: 'unsupported_event' });
    }

    const customData = buildTrackCustomData(body);
    // Raw PII is never trusted from the client — only request-derived signals
    // plus PRE-HASHED identity fields (validated 64-hex) the browser persisted
    // from a previous checkout, merged via mergeClientHashedUserData.
    const userData = mergeClientHashedUserData(buildUserData(metaClientSignals(req)), body.user_data);

    sendCapiEvent({
      eventName,
      eventId: body.event_id ? String(body.event_id) : undefined,
      // Always use server time for browser-origin track events — never trust
      // a client-supplied timestamp, and the event is processed right now.
      eventTime: Math.floor(Date.now() / 1000),
      eventSourceUrl: typeof body.event_source_url === 'string' ? body.event_source_url : undefined,
      actionSource: 'website',
      userData,
      customData,
    }).catch((e) => console.error('[metaCapi] track send error:', e?.message));

    res.json({ ok: true });
  } catch (e) {
    console.error('[metaCapi] track route error:', e?.message);
    res.json({ ok: false });
  }
});

// ─── TikTok Events API: CompletePayment ─────────────────────────────────────
// The TikTok twin of /api/meta/purchase. Fires the server-side CompletePayment
// from TRUSTED order data. The client only passes an order_id; all money/contact
// values are read from the DB (never from the request body) so the event can't
// be spoofed. Idempotent (tiktok_purchase_sent) + consent-gated. Reuses the same
// deterministic event_id per order as Meta so the two platforms dedup cleanly.
function tiktokClientSignals(req) {
  const xff = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  return {
    ttp: req.cookies?._ttp,
    ttclid: req.cookies?.ttclid,
    clientIp: req.headers['cf-connecting-ip'] || xff || req.socket?.remoteAddress,
    userAgent: req.headers['user-agent'],
  };
}

app.post('/api/tiktok/purchase', trackRateLimit, async (req, res) => {
  try {
    const orderId = req.body?.order_id;
    if (!orderId) return res.status(400).json({ error: 'order_id required' });
    const order = getRecord('Order', orderId);
    if (!order) return res.status(404).json({ error: 'Order not found' });

    // Idempotent: never fire twice for the same order.
    if (order.tiktok_purchase_sent) return res.json({ ok: true, deduped: true });

    // Consent gate: skip when the buyer declined marketing.
    if (!tiktokPurchaseConsentAllowed(order)) return res.json({ ok: true, skipped: 'no_consent' });

    const items = queryRecords('OrderItem', { query: { order_id: orderId }, limit: 5000 });
    const { properties, value } = buildTikTokPurchaseProperties(order, items);

    // Only send for a real sale (value > 0).
    if (!isTikTokSendableValue(value)) return res.json({ ok: true, skipped: 'invalid_value' });

    const userData = buildTikTokPurchaseUserData(order, tiktokClientSignals(req));
    const eventId = deriveTikTokPurchaseEventId(order);
    const eventTime = order.created_date
      ? Math.floor(Date.parse(order.created_date) / 1000) || Math.floor(Date.now() / 1000)
      : Math.floor(Date.now() / 1000);

    const result = await sendTikTokEvent({
      eventName: 'CompletePayment',
      eventId,
      eventTime,
      pageUrl: `${SITE_BASE}/checkout`,
      userData,
      properties,
    });

    // Mark as sent only on a confirmed send so a transient failure (or a
    // not-yet-configured token) can retry with the SAME deterministic event_id.
    if (result.ok) {
      updateRecord('Order', orderId, { tiktok_purchase_sent: nowIso() });
    }
    res.json({ ok: result.ok, skipped: result.skipped });
  } catch (e) {
    // Tracking must never surface as a checkout error.
    console.error('[tiktokEvents] purchase route error:', e?.message);
    res.json({ ok: false, error: 'purchase_tiktok_failed' });
  }
});

// ─── TikTok Events API: client-originated events ─────────────────────────────
// Server-side twin for the browser Pixel's ViewContent / AddToCart /
// InitiateCheckout. The storefront posts the SAME event_id it passed to ttq so
// TikTok dedups the two. Only NON-PII properties are accepted from the client;
// user (ip/ua/ttp/ttclid) is derived server-side. CompletePayment is NOT accepted
// here — it fires only from the trusted order flow above. Fire-and-forget: the
// response never waits on TikTok and tracking can never break a page load.
app.post('/api/tiktok/track', trackRateLimit, (req, res) => {
  try {
    const body = req.body || {};
    const eventName = body.event_name;
    if (!isTikTokTrackEvent(eventName)) {
      return res.status(400).json({ error: 'unsupported_event' });
    }

    const properties = buildTikTokTrackProperties(body);
    // PII is never trusted from the client; only request-derived signals.
    const userData = buildTikTokUserData(tiktokClientSignals(req));

    sendTikTokEvent({
      eventName,
      eventId: body.event_id ? String(body.event_id) : undefined,
      pageUrl: typeof body.event_source_url === 'string' ? body.event_source_url : undefined,
      userData,
      properties,
    }).catch((e) => console.error('[tiktokEvents] track send error:', e?.message));

    res.json({ ok: true });
  } catch (e) {
    console.error('[tiktokEvents] track route error:', e?.message);
    res.json({ ok: false });
  }
});

// Uploaded files are stored under content-random filenames (uuid), so they can
// be cached hard at the edge/browser.
app.use('/uploads', express.static(UPLOAD_DIR, { maxAge: '30d', immutable: true }));

// ─── Serve SPA with history fallback ──────────────────────────────────────────
if (fs.existsSync(DIST)) {
  // Cache policy (Lighthouse "use efficient cache lifetimes"):
  //  • /assets/* — Vite content-hashed bundles: cache for a year, immutable.
  //  • index.html — never cached, so deploys take effect immediately.
  //  • everything else (logo, manifest, share image) — 1 day.
  const setStaticCacheHeaders = (res, filePath) => {
    const p = filePath.replace(/\\/g, '/');
    if (p.includes('/assets/')) {
      res.set('Cache-Control', 'public, max-age=31536000, immutable');
    } else if (p.endsWith('/index.html')) {
      res.set('Cache-Control', 'no-cache');
    } else {
      res.set('Cache-Control', 'public, max-age=86400');
    }
  };

  // Serve the PWA manifest, robots.txt and llms.txt with their correct content
  // types, ahead of both express.static and the SPA history fallback. Without
  // these, they fall through to the catch-all and return the index.html shell
  // as text/html — an invalid manifest that some in-app WebViews (e.g.
  // Facebook) choke on.
  app.get('/manifest.json', (req, res) => {
    res.type('application/manifest+json');
    res.sendFile(path.join(DIST, 'manifest.json'));
  });
  app.get('/robots.txt', (req, res) => {
    res.type('text/plain');
    res.sendFile(path.join(DIST, 'robots.txt'));
  });
  app.get('/llms.txt', (req, res) => {
    res.type('text/plain');
    res.sendFile(path.join(DIST, 'llms.txt'));
  });

  // index:false so "/" reaches the per-page SEO handler below instead of the raw shell.
  app.use(express.static(DIST, { setHeaders: setStaticCacheHeaders, index: false }));

  // Server-inject per-product structured data for product detail pages so
  // Meta's non-JS crawler / Pixel catalog scanner sees per-product OG product
  // tags + JSON-LD (id, price, availability). Registered before the SPA
  // fallback; unknown slugs fall through to the plain shell (the SPA renders
  // its own not-found state). Best-effort — any read/inject error degrades to
  // serving the untouched shell so the page always loads.
  const INDEX_HTML = path.join(DIST, 'index.html');
  app.get('/product/:slug', async (req, res, next) => {
    try {
      const found = await getProductPagePayloadBySlug(req.params.slug);
      const payload = found && isOnSale(found.product) ? found : null;
      const template = fs.readFileSync(INDEX_HTML, 'utf8');
      res.set('Cache-Control', 'no-cache');
      // Unknown slug: serve the SPA shell (the client renders its own NotFound
      // UI) but with a real HTTP 404 so crawlers stop indexing dead URLs.
      if (!payload) return res.status(404).type('html').send(template);
      res.type('html').send(injectProductMeta(template, payload.product, payload.preloaded));
    } catch (e) {
      console.error('[productMeta] inject failed:', e?.message);
      next();
    }
  });

  // Every other storefront page: per-page title/description/canonical (and
  // noindex for cart/checkout/account) so they stop presenting as the homepage.
  function readSeoSettings() {
    const out = {};
    for (const r of queryRecords('SiteSetting', { limit: 500 })) {
      if (['whatsapp_number', 'instagram_url', 'facebook_url', 'tiktok_url'].includes(r?.setting_key)) {
        out[r.setting_key] = r.setting_value;
      }
    }
    return out;
  }
  app.get(/^(?!\/api\/).*/, (req, res) => {
    res.set('Cache-Control', 'no-cache');
    try {
      let category = null;
      const catParam = typeof req.query.category === 'string' ? req.query.category : '';
      if (req.path === '/shop' && catParam) {
        category = queryRecords('Category', { query: { slug: catParam }, limit: 1 })[0]
          || queryRecords('Category', { query: { id: catParam }, limit: 1 })[0]
          || null;
      }
      const meta = resolvePageMeta(req.path, { category });
      if (!meta) return res.sendFile(INDEX_HTML);
      const template = fs.readFileSync(INDEX_HTML, 'utf8');
      return res.type('html').send(injectPageMeta(template, meta, meta.isHome ? readSeoSettings() : {}));
    } catch (e) {
      console.error('[pageMeta] inject failed:', e?.message);
      return res.sendFile(INDEX_HTML);
    }
  });
} else {
  app.get('/', (req, res) => {
    res.status(200).send('Backend running. Build the frontend with `npm run build` to serve the SPA.');
  });
}

// Errors raised before a route runs (malformed or oversized bodies).
// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => handleError(res, err));

// Bind to 0.0.0.0 so the platform router (Railway/Render/etc.) can reach the app.
// Binding to the default (localhost) causes the proxy to 502 even though the
// server logs that it is "listening".
app.listen(PORT, '0.0.0.0', () => {
  console.log(`MiniYo server listening on 0.0.0.0:${PORT}`);
});
