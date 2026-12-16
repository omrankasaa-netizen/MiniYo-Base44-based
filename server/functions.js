import { db, createRecord, getRecord, updateRecord, deleteRecord, queryRecords, bulkCreate, nowIso, kvGet, kvSet } from './db.js';
import { sendEmail } from './email.js';
import { expandBundleLines } from './bundles.js';
import { findPriceProblems } from './orderChecks.js';
import { returnOrder } from './orderReturns.js';
import { bulkImportProducts as runBulkImport, cleanupSeedProducts as runSeedCleanup } from './bulkImport.js';
import { getDashboardMetrics as computeDashboardMetrics, buildOrdersCsv, invalidateDashboardCache } from './dashboard.js';
import {
  buildProductsCsv,
  buildInventoryCsv,
  buildCustomersCsv,
  buildCustomerEmailsCsv,
  aggregateCustomers,
  getCustomerDetail as computeCustomerDetail,
} from './exports.js';

// ─── Resend Automation event constants ──────────────────────────────────────
// Public site base used for links inside automated emails.
const STORE_BASE_URL = 'https://miniyokids.com';
// STATIC values matching the user's Resend automation variable mapping.
const STORE_NAME = 'MiniYo Shop';
const SUPPORT_EMAIL = 'admin@miniyo.store';

// First token of a name; falls back to the provided default ("there", local-part…).
function firstName(name, fallback = 'there') {
  const tok = String(name || '').trim().split(/\s+/)[0];
  return tok || fallback;
}

// Format a date for the orderDate template variable, e.g. "June 17, 2026".
function formatOrderDate(value) {
  const d = value ? new Date(value) : new Date();
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric' });
}

// Pre-rendered <table> of order items, reusing the shape from the order emails.
function orderItemsTableHtml(items) {
  const td = 'padding:10px 8px;border-bottom:1px solid #f0e9e6;font-size:14px;';
  const tdR = td + 'text-align:right;white-space:nowrap;';
  const rows = items.map((it) =>
    `<tr><td style="${td}">${it.product_name}${[it.size, it.color].filter(Boolean).length ? ` <span style="color:#9a8f8b;font-size:12px;">${[it.size, it.color].filter(Boolean).join(' / ')}</span>` : ''}</td><td style="${tdR}">×${it.quantity}</td><td style="${tdR}">$${Number(it.unit_price_usd || 0).toFixed(2)}</td><td style="${tdR}">$${Number(it.line_total_usd || 0).toFixed(2)}</td></tr>`
  ).join('');
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="width:100%;border-collapse:collapse;margin:8px 0 4px;">`
    + `<thead><tr>`
    + `<th align="left" style="padding:8px;border-bottom:2px solid #f7c7c2;font-size:12px;color:#9a8f8b;text-transform:uppercase;letter-spacing:.4px;">Item</th>`
    + `<th align="right" style="padding:8px;border-bottom:2px solid #f7c7c2;font-size:12px;color:#9a8f8b;">Qty</th>`
    + `<th align="right" style="padding:8px;border-bottom:2px solid #f7c7c2;font-size:12px;color:#9a8f8b;">Price</th>`
    + `<th align="right" style="padding:8px;border-bottom:2px solid #f7c7c2;font-size:12px;color:#9a8f8b;">Total</th>`
    + `</tr></thead><tbody>${rows}</tbody></table>`;
}

// Shared branded HTML wrapper for direct customer emails. Brand pinks
// (#f7c7c2 header, #c2766e accent), inline styles only (email-safe).
function emailShell(headingHtml, bodyHtml) {
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
  <body style="margin:0;background:#faf7f5;font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;color:#3a3a3a;">
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#faf7f5;padding:24px 0;"><tr><td align="center">
      <table role="presentation" width="600" cellpadding="0" cellspacing="0" style="max-width:600px;width:100%;background:#ffffff;border-radius:14px;overflow:hidden;box-shadow:0 1px 4px rgba(0,0,0,.06);">
        <tr><td style="background:#f7c7c2;padding:22px 28px;"><span style="font-size:22px;font-weight:700;color:#7a4b46;letter-spacing:.3px;">MiniYo Shop</span></td></tr>
        <tr><td style="padding:28px;">${headingHtml}${bodyHtml}</td></tr>
        <tr><td style="padding:18px 28px;border-top:1px solid #f0e9e6;font-size:12px;color:#9a8f8b;">
          Need help? Email <a href="mailto:admin@miniyo.store" style="color:#c2766e;">admin@miniyo.store</a> · MiniYo Shop · miniyokids.com
        </td></tr>
      </table>
    </td></tr></table>
  </body></html>`;
}

function btn(href, label) {
  return `<p style="margin:24px 0;"><a href="${href}" style="display:inline-block;background:#c2766e;color:#fff;text-decoration:none;padding:12px 22px;border-radius:8px;font-weight:600;">${label}</a></p>`;
}

// All functions return a plain object. The HTTP layer wraps it as { data, status }.
// `user` is the authenticated user (or null for public-invokable functions).

// ─── Inventory Engine ───────────────────────────────────────────────────────
async function getProductById(productId) {
  const r = queryRecords('Product', { query: { id: productId }, limit: 1 });
  return r[0] || null;
}

async function getVariant(productId, size, color) {
  const all = queryRecords('ProductVariant', { query: { product_id: productId } });
  return all.find((v) =>
    (size ? v.size === size : true) && (color ? v.color === color : true)
  ) || null;
}

// True when a line item targets a specific variant (variant products only).
function isVariantLine(product, item) {
  return !!(product.has_variants && (item.size || item.color));
}

function findVariant(product_id, size, color) {
  return queryRecords('ProductVariant', { query: { product_id } })
    .find((v) => (size ? v.size === size : true) && (color ? v.color === color : true)) || null;
}

function productById(id) {
  return queryRecords('Product', { query: { id }, limit: 1 })[0] || null;
}

// Stock lines for a set of order items: gift bundles are expanded into their
// component products so stock is reserved / sold / released per component.
function stockLines(items) {
  return expandBundleLines(items, productById);
}

// Available = on-hand − reserved, for BOTH variant and simple products. The
// reserved counter (ProductVariant.qty_reserved / Product.qty_reserved) is what
// makes a placed-but-unconfirmed order's stock unavailable to everyone else.
function checkStock({ order_id }) {
  const items = stockLines(queryRecords('OrderItem', { query: { order_id } }));
  const shortages = [];
  for (const item of items) {
    const product = queryRecords('Product', { query: { id: item.product_id }, limit: 1 })[0];
    if (!product) continue;
    if (isVariantLine(product, item)) {
      const variant = findVariant(item.product_id, item.size, item.color);
      if (!variant) {
        shortages.push({ name: item.product_name, available: 0, needed: item.quantity, reason: 'Variant not found' });
        continue;
      }
      const available = (variant.qty_on_hand || 0) - (variant.qty_reserved || 0);
      if (available < item.quantity) {
        shortages.push({ name: `${item.product_name} (${[item.size, item.color].filter(Boolean).join(', ')})`, available, needed: item.quantity });
      }
    } else {
      const available = (product.stock_quantity || 0) - (product.qty_reserved || 0);
      if (available < item.quantity) {
        shortages.push({ name: item.product_name, available, needed: item.quantity });
      }
    }
  }
  return { ok: shortages.length === 0, shortages };
}

// ─── Reserve stock at order PLACEMENT (the race fix) ─────────────────────────
// Atomically re-checks availability AND holds inventory for every line in one
// critical section. Atomicity mechanism: better-sqlite3 is fully synchronous and
// this server is single-process, so the db.transaction() closure below runs to
// completion with no interleaving of other requests (Node never yields inside a
// synchronous callback). Every read of qty_on_hand/qty_reserved therefore sees a
// consistent snapshot, and if ANY line is short the whole transaction throws and
// rolls back — no partial reservations. Two concurrent placements for the last
// unit are serialized: the first reserves it, the second sees available=0 and is
// rejected. On shortage the order is marked Cancelled so no dangling unreserved
// order can later be confirmed and oversell.
function reserveStock({ order_id }, user) {
  const o = queryRecords('Order', { query: { id: order_id }, limit: 1 })[0];
  if (!o) return { _status: 404, error: 'Order not found' };
  if (o.stock_committed) return { ok: true, message: 'Stock already committed' };
  if (o.stock_reserved) return { ok: true, message: 'Stock already reserved' };

  const items = stockLines(queryRecords('OrderItem', { query: { order_id } }));
  const reason = `Order ${o.order_number || order_id} placed`;
  const by = user?.email || 'system';

  const runReservation = db.transaction(() => {
    // Pass 1: re-read fresh counts and validate EVERY line before mutating.
    // `planned` accumulates quantities earmarked by earlier lines targeting
    // the SAME variant/product, so duplicate lines can't validate against the
    // same pool twice and oversell.
    const plan = [];
    const shortages = [];
    const planned = new Map();
    const claimed = (key) => planned.get(key) || 0;
    const claim = (key, qty) => planned.set(key, claimed(key) + qty);
    for (const item of items) {
      const product = queryRecords('Product', { query: { id: item.product_id }, limit: 1 })[0];
      if (!product) {
        shortages.push({ name: item.product_name, available: 0, needed: item.quantity, reason: 'Product not found' });
        continue;
      }
      if (isVariantLine(product, item)) {
        const variant = findVariant(item.product_id, item.size, item.color);
        if (!variant) {
          shortages.push({ name: item.product_name, available: 0, needed: item.quantity, reason: 'Variant not found' });
          continue;
        }
        const reservedBefore = variant.qty_reserved || 0;
        const available = (variant.qty_on_hand || 0) - reservedBefore - claimed(`v:${variant.id}`);
        if (available < item.quantity) {
          shortages.push({ name: `${item.product_name} (${[item.size, item.color].filter(Boolean).join(', ')})`, available, needed: item.quantity });
        } else {
          claim(`v:${variant.id}`, item.quantity);
          plan.push({ kind: 'variant', id: variant.id, product_id: item.product_id, variant_sku: variant.variant_sku, qty: item.quantity, reservedBefore, available });
        }
      } else {
        const reservedBefore = product.qty_reserved || 0;
        const available = (product.stock_quantity || 0) - reservedBefore - claimed(`p:${product.id}`);
        if (available < item.quantity) {
          shortages.push({ name: item.product_name, available, needed: item.quantity });
        } else {
          claim(`p:${product.id}`, item.quantity);
          plan.push({ kind: 'product', id: item.product_id, product_id: item.product_id, qty: item.quantity, reservedBefore, available });
        }
      }
    }
    if (shortages.length) {
      const err = new Error('Insufficient stock');
      err._shortages = shortages;
      throw err; // rolls back the transaction — nothing reserved
    }

    // Pass 2: apply the holds. qty_on_hand is NOT touched — only qty_reserved.
    // Re-read inside the transaction: multiple lines can target the SAME
    // variant/product (e.g. bulk import rows), and pass-1 snapshots are stale
    // after the first update — using them loses earlier increments.
    const movements = [];
    for (const p of plan) {
      if (p.kind === 'variant') {
        const fresh = getRecord('ProductVariant', p.id);
        const prev = fresh?.qty_reserved || 0;
        const available = (fresh?.qty_on_hand || 0) - prev;
        updateRecord('ProductVariant', p.id, { qty_reserved: prev + p.qty });
        movements.push({ product_id: p.product_id, variant_sku: p.variant_sku, type: 'Reserved', quantity: -p.qty, previous_stock: available, new_stock: available - p.qty, reason, created_at: nowIso(), created_by: by });
      } else {
        const fresh = getRecord('Product', p.id);
        const prev = fresh?.qty_reserved || 0;
        const available = (fresh?.stock_quantity || 0) - prev;
        updateRecord('Product', p.id, { qty_reserved: prev + p.qty });
        movements.push({ product_id: p.product_id, type: 'Reserved', quantity: -p.qty, previous_stock: available, new_stock: available - p.qty, reason, created_at: nowIso(), created_by: by });
      }
    }
    if (movements.length) bulkCreate('InventoryMovement', movements);
    updateRecord('Order', order_id, { stock_reserved: true });
    return movements.length;
  });

  try {
    const created = runReservation();
    if (o.loyalty_pending && !isAdmin(user)) afterShopperPlacement(o);
    return { ok: true, movements_created: created };
  } catch (e) {
    if (e && e._shortages) {
      // Reject the placement: cancel the order so it can never be confirmed.
      try { updateRecord('Order', order_id, { order_status: 'Cancelled', stock_reserved: false }); } catch { /* order may be gone */ }
      return { _status: 409, ok: false, shortages: e._shortages };
    }
    throw e;
  }
}

// Runs once per website order, right after its stock is held (stock_reserved
// stops a second run). Never fails the order: the customer has already placed it.
function afterShopperPlacement(order) {
  try {
    const promo = order.promo_code
      ? queryRecords('PromoCode', { query: { code: order.promo_code }, limit: 1 })[0] : null;
    const problems = findPriceProblems(order, queryRecords('OrderItem', { query: { order_id: order.id } }));
    if (promo) updateRecord('PromoCode', promo.id, { times_used: (Number(promo.times_used) || 0) + 1 });
    updateRecord('Order', order.id, { price_alert: problems.join(' · ') });
  } catch (e) {
    console.error('[orders] placement checks failed:', e?.message);
  }
}

// ─── Commit stock at CONFIRMATION (reservation → sale) ───────────────────────
// Converts a held reservation into a sale: qty_on_hand -= qty AND qty_reserved
// -= qty, so net availability is unchanged (the unit was already unavailable).
// Legacy fallback: an order placed before reservations existed has no
// stock_reserved flag — for those we run the OLD behavior (validate then just
// decrement qty_on_hand) so historical/in-flight orders are never double-counted.
function commitStock({ order_id }, user) {
  const o = queryRecords('Order', { query: { id: order_id }, limit: 1 })[0];
  if (!o) return { _status: 404, error: 'Order not found' };
  if (o.stock_committed) return { ok: true, message: 'Stock already committed' };

  const wasReserved = !!o.stock_reserved;
  // Only re-validate for legacy (unreserved) orders. A reserved order's own hold
  // is already counted in qty_reserved, so checkStock would falsely report it as
  // short against itself.
  if (!wasReserved) {
    const check = checkStock({ order_id });
    if (!check.ok) return { _status: 409, ok: false, shortages: check.shortages };
  }

  const items = stockLines(queryRecords('OrderItem', { query: { order_id } }));
  const reason = `Order ${o.order_number || order_id} confirmed`;
  const by = user?.email || 'system';

  const runCommit = db.transaction(() => {
    const movements = [];
    for (const item of items) {
      const product = queryRecords('Product', { query: { id: item.product_id }, limit: 1 })[0];
      if (!product) continue;
      if (isVariantLine(product, item)) {
        const variant = findVariant(item.product_id, item.size, item.color);
        if (!variant) continue;
        const prev = variant.qty_on_hand || 0;
        const next = Math.max(0, prev - item.quantity);
        if (prev - item.quantity < 0) console.warn(`[inventory] commit would drive variant ${variant.variant_sku} on-hand negative; clamped to 0`);
        const patch = { qty_on_hand: next };
        if (wasReserved) patch.qty_reserved = Math.max(0, (variant.qty_reserved || 0) - item.quantity);
        updateRecord('ProductVariant', variant.id, patch);
        movements.push({ product_id: item.product_id, variant_sku: variant.variant_sku, type: 'Sold', quantity: -item.quantity, previous_stock: prev, new_stock: next, reason, created_at: nowIso(), created_by: by });
      } else {
        const prev = product.stock_quantity || 0;
        const next = Math.max(0, prev - item.quantity);
        if (prev - item.quantity < 0) console.warn(`[inventory] commit would drive product ${item.product_id} stock negative; clamped to 0`);
        const patch = { stock_quantity: next };
        if (wasReserved) patch.qty_reserved = Math.max(0, (product.qty_reserved || 0) - item.quantity);
        updateRecord('Product', item.product_id, patch);
        movements.push({ product_id: item.product_id, type: 'Sold', quantity: -item.quantity, previous_stock: prev, new_stock: next, reason, created_at: nowIso(), created_by: by });
      }
    }
    if (movements.length) bulkCreate('InventoryMovement', movements);
    updateRecord('Order', order_id, { stock_committed: true, stock_reserved: false });
    return movements.length;
  });

  return { ok: true, movements_created: runCommit() };
}

// ─── Release stock at CANCELLATION (the only path that frees stock) ───────────
// Three cases:
//   • committed → cancelled: restore qty_on_hand (unchanged legacy behavior).
//   • reserved (not yet committed) → cancelled: drop the hold (qty_reserved -=).
//   • legacy order never reserved/committed: nothing to release.
function releaseStock({ order_id }, user) {
  const o = queryRecords('Order', { query: { id: order_id }, limit: 1 })[0];
  if (!o) return { _status: 404, error: 'Order not found' };
  if (!o.stock_committed && !o.stock_reserved) {
    return { ok: true, message: 'Stock was never reserved or committed, nothing to release' };
  }

  const committed = !!o.stock_committed;
  const items = stockLines(queryRecords('OrderItem', { query: { order_id } }));
  const reason = `Order ${o.order_number || order_id} cancelled`;
  const by = user?.email || 'system';

  const runRelease = db.transaction(() => {
    const movements = [];
    for (const item of items) {
      const product = queryRecords('Product', { query: { id: item.product_id }, limit: 1 })[0];
      if (!product) continue;
      const isVariant = isVariantLine(product, item);
      const target = isVariant ? findVariant(item.product_id, item.size, item.color) : product;
      if (!target) continue;
      if (committed) {
        // Return sold units to on-hand.
        const prev = isVariant ? (target.qty_on_hand || 0) : (target.stock_quantity || 0);
        const next = prev + item.quantity;
        const patch = isVariant ? { qty_on_hand: next } : { stock_quantity: next };
        updateRecord(isVariant ? 'ProductVariant' : 'Product', target.id, patch);
        movements.push({ product_id: item.product_id, variant_sku: isVariant ? target.variant_sku : undefined, type: 'Returned', quantity: item.quantity, previous_stock: prev, new_stock: next, reason, created_at: nowIso(), created_by: by });
      } else {
        // Drop the reservation hold; on-hand never changed.
        const reservedPrev = target.qty_reserved || 0;
        const reservedNext = Math.max(0, reservedPrev - item.quantity);
        if (reservedPrev - item.quantity < 0) console.warn(`[inventory] release would drive reserved negative for ${item.product_id}; clamped to 0`);
        updateRecord(isVariant ? 'ProductVariant' : 'Product', target.id, { qty_reserved: reservedNext });
        const availPrev = (isVariant ? (target.qty_on_hand || 0) : (target.stock_quantity || 0)) - reservedPrev;
        movements.push({ product_id: item.product_id, variant_sku: isVariant ? target.variant_sku : undefined, type: 'Released', quantity: item.quantity, previous_stock: availPrev, new_stock: availPrev + item.quantity, reason, created_at: nowIso(), created_by: by });
      }
    }
    if (movements.length) bulkCreate('InventoryMovement', movements);
    updateRecord('Order', order_id, { stock_committed: false, stock_reserved: false });
    return movements.length;
  });

  return { ok: true, movements_created: runRelease() };
}

// ─── Edit order items (admin) ────────────────────────────────────────────────
// Replaces an order's line items after placement (size/variant swaps, quantity
// changes, removals, additions) and moves inventory atomically to match.
// Mode depends on how far the order's stock has progressed:
//   • stock_reserved (New, held)      → drop old holds, hold the new lines.
//   • stock_committed (Confirmed+)    → return old units, sell the new lines.
//   • neither (legacy in-flight)      → validate only; confirm commits later.
// Everything runs inside ONE db.transaction: the release of current lines and
// the availability check + application of the new lines see one consistent
// snapshot, and ANY shortage throws — rolling back the release too, so an edit
// either fully applies or leaves the order completely untouched (never half).
// Order docs (OrderItem rows + Order totals) are updated in the same
// transaction; discount and delivery fee are preserved as originally set.
const ORDER_EDIT_LOCKED_STATUSES = ['Out for Delivery', 'Delivered', 'Cancelled'];

function editOrderItems({ order_id, items: newItems, note, delivery_fee_usd, discount_usd, grand_total_usd, total_overridden }, user) {
  const o = queryRecords('Order', { query: { id: order_id }, limit: 1 })[0];
  if (!o) return { _status: 404, error: 'Order not found' };
  if (ORDER_EDIT_LOCKED_STATUSES.includes(o.order_status)) {
    return { _status: 409, ok: false, error: `Orders that are ${o.order_status} can no longer be edited` };
  }
  if (!Array.isArray(newItems) || newItems.length === 0) {
    return { _status: 400, error: 'items must be a non-empty array (use Cancel Order to remove everything)' };
  }
  for (const it of newItems) {
    if (!it.product_id) return { _status: 400, error: 'Every item needs a product_id' };
    const q = Number(it.quantity);
    if (!Number.isInteger(q) || q < 1 || q > 99) {
      return { _status: 400, error: 'Every item needs an integer quantity between 1 and 99' };
    }
  }

  const orderLabel = o.order_number || order_id;
  const reason = `Order ${orderLabel} edited`;
  const by = user?.email || 'system';
  const mode = o.stock_committed ? 'commit' : o.stock_reserved ? 'reserve' : 'none';
  const currentItems = queryRecords('OrderItem', { query: { order_id } });

  const runEdit = db.transaction(() => {
    const movements = [];

    // Pass 1 — release every current line (undo its stock effect).
    for (const item of stockLines(currentItems)) {
      const product = queryRecords('Product', { query: { id: item.product_id }, limit: 1 })[0];
      if (!product) continue;
      const isVariant = isVariantLine(product, item);
      const target = isVariant ? findVariant(item.product_id, item.size, item.color) : product;
      if (!target) continue;
      if (mode === 'commit') {
        const prev = isVariant ? (target.qty_on_hand || 0) : (target.stock_quantity || 0);
        const next = prev + item.quantity;
        updateRecord(isVariant ? 'ProductVariant' : 'Product', target.id, isVariant ? { qty_on_hand: next } : { stock_quantity: next });
        movements.push({ product_id: item.product_id, variant_sku: isVariant ? target.variant_sku : undefined, type: 'Returned', quantity: item.quantity, previous_stock: prev, new_stock: next, reason, created_at: nowIso(), created_by: by });
      } else if (mode === 'reserve') {
        const reservedPrev = target.qty_reserved || 0;
        const reservedNext = Math.max(0, reservedPrev - item.quantity);
        updateRecord(isVariant ? 'ProductVariant' : 'Product', target.id, { qty_reserved: reservedNext });
        const availPrev = (isVariant ? (target.qty_on_hand || 0) : (target.stock_quantity || 0)) - reservedPrev;
        movements.push({ product_id: item.product_id, variant_sku: isVariant ? target.variant_sku : undefined, type: 'Released', quantity: item.quantity, previous_stock: availPrev, new_stock: availPrev + item.quantity, reason, created_at: nowIso(), created_by: by });
      }
    }

    // Pass 2 — validate every NEW line against post-release availability.
    // Quantities accumulate per variant/product (claimed) so duplicate lines
    // can't jointly oversell what each would pass individually.
    const plan = [];
    const shortages = [];
    const claimed = new Map();
    for (const it of stockLines(newItems)) {
      const qty = Number(it.quantity);
      const product = queryRecords('Product', { query: { id: it.product_id }, limit: 1 })[0];
      if (!product) {
        shortages.push({ name: it.product_name || it.product_id, available: 0, needed: qty, reason: 'Product not found' });
        continue;
      }
      const line = { size: it.size || '', color: it.color || '' };
      if (isVariantLine(product, line)) {
        const variant = findVariant(it.product_id, line.size, line.color);
        if (!variant) {
          shortages.push({ name: product.name, available: 0, needed: qty, reason: `Variant not found (${[line.size, line.color].filter(Boolean).join(', ')})` });
          continue;
        }
        const claimKey = `v:${variant.id}`;
        const available = (variant.qty_on_hand || 0) - (variant.qty_reserved || 0) - (claimed.get(claimKey) || 0);
        if (available < qty) {
          shortages.push({ name: `${product.name} (${[line.size, line.color].filter(Boolean).join(', ')})`, available: Math.max(0, available), needed: qty });
        } else {
          claimed.set(claimKey, (claimed.get(claimKey) || 0) + qty);
          plan.push({ kind: 'variant', target: variant, product, line, qty, available });
        }
      } else {
        const claimKey = `p:${product.id}`;
        const available = (product.stock_quantity || 0) - (product.qty_reserved || 0) - (claimed.get(claimKey) || 0);
        if (available < qty) {
          shortages.push({ name: product.name, available: Math.max(0, available), needed: qty });
        } else {
          claimed.set(claimKey, (claimed.get(claimKey) || 0) + qty);
          plan.push({ kind: 'product', target: product, product, line, qty, available });
        }
      }
    }
    if (shortages.length) {
      const err = new Error('Insufficient stock for edited order');
      err._shortages = shortages;
      throw err; // rolls back — original order + stock fully intact
    }

    // Pass 3 — apply the new lines' stock effect (mirror-image of pass 1).
    for (const p of plan) {
      const isVariant = p.kind === 'variant';
      if (mode === 'commit') {
        const prev = isVariant ? (p.target.qty_on_hand || 0) : (p.target.stock_quantity || 0);
        const next = prev - p.qty; // availability was validated, so prev >= qty
        updateRecord(isVariant ? 'ProductVariant' : 'Product', p.target.id, isVariant ? { qty_on_hand: next } : { stock_quantity: next });
        movements.push({ product_id: p.product.id, variant_sku: isVariant ? p.target.variant_sku : undefined, type: 'Sold', quantity: -p.qty, previous_stock: prev, new_stock: next, reason, created_at: nowIso(), created_by: by });
      } else if (mode === 'reserve') {
        const reservedPrev = p.target.qty_reserved || 0;
        updateRecord(isVariant ? 'ProductVariant' : 'Product', p.target.id, { qty_reserved: reservedPrev + p.qty });
        movements.push({ product_id: p.product.id, variant_sku: isVariant ? p.target.variant_sku : undefined, type: 'Reserved', quantity: -p.qty, previous_stock: p.available, new_stock: p.available - p.qty, reason, created_at: nowIso(), created_by: by });
      }
    }
    if (movements.length) bulkCreate('InventoryMovement', movements);

    // Replace the OrderItem docs (snapshot fields, same shape as checkout).
    for (const old of currentItems) deleteRecord('OrderItem', old.id);
    const itemDocs = newItems.map((it) => {
      // Look the product up directly: for a gift bundle the stock plan only
      // holds its components, but the order line keeps the bundle itself.
      const p = { product: productById(it.product_id) || {} };
      const unit = Number.isFinite(Number(it.unit_price_usd)) && Number(it.unit_price_usd) >= 0
        ? Number(it.unit_price_usd)
        : Number(p.product.price_usd || 0);
      const qty = Number(it.quantity);
      return {
        order_id,
        product_id: it.product_id,
        product_name: p.product.name || it.product_name || '',
        sku: p.product.sku || it.sku || '',
        size: it.size || '',
        color: it.color || '',
        quantity: qty,
        unit_price_usd: unit,
        line_total_usd: unit * qty,
      };
    });
    bulkCreate('OrderItem', itemDocs);

    // Recalculate totals. Delivery fee / discount can be overridden by the
    // admin (e.g. free delivery, rounding); otherwise they stay as agreed.
    const subtotal = itemDocs.reduce((s, d) => s + d.line_total_usd, 0);
    const validMoney = (v) => Number.isFinite(Number(v)) && Number(v) >= 0;
    const discount = validMoney(discount_usd) ? Number(discount_usd) : Number(o.discount_usd || 0);
    const delivery = validMoney(delivery_fee_usd) ? Number(delivery_fee_usd) : Number(o.delivery_fee_usd || 0);
    const overridden = !!total_overridden && validMoney(grand_total_usd);
    const giftBox = Number(o.gift_box_fee_usd || 0);
    const grand = overridden ? Number(grand_total_usd) : Math.max(0, subtotal - discount) + delivery + giftBox;
    updateRecord('Order', order_id, {
      subtotal_usd: subtotal,
      discount_usd: discount,
      delivery_fee_usd: delivery,
      grand_total_usd: grand,
      total_overridden: overridden ? true : false,
    });

    return { movements: movements.length, items: itemDocs.length, subtotal_usd: subtotal, grand_total_usd: grand, delivery_fee_usd: delivery };
  });

  try {
    const result = runEdit();
    invalidateDashboardCache();
    try {
      createRecord('AuditLog', {
        action: 'order_items_edited',
        entity: 'Order',
        entity_id: order_id,
        details: `${orderLabel}: ${currentItems.length} → ${result.items} line(s), total $${Number(o.grand_total_usd || 0).toFixed(2)} → $${result.grand_total_usd.toFixed(2)}${note ? ` · ${String(note).slice(0, 200)}` : ''}`,
        user_name: by,
        created_at: nowIso(),
      });
    } catch (auditErr) {
      console.error('[audit] order edit log failed:', auditErr?.message);
    }
    return { ok: true, ...result };
  } catch (e) {
    if (e && e._shortages) return { _status: 409, ok: false, shortages: e._shortages };
    throw e;
  }
}

function manualAdjust({ product_id, variant_sku, new_qty, movement_type, reason }, user) {
  if (!['Received', 'Correction', 'Damaged'].includes(movement_type)) {
    return { _status: 400, error: 'Invalid movement_type. Use Received, Correction, or Damaged.' };
  }
  let prev, delta;
  if (variant_sku) {
    const v = queryRecords('ProductVariant', { query: { variant_sku }, limit: 1 })[0];
    if (!v) return { _status: 404, error: 'Variant not found' };
    prev = v.qty_on_hand || 0;
    delta = new_qty - prev;
    updateRecord('ProductVariant', v.id, { qty_on_hand: new_qty });
  } else {
    const p = queryRecords('Product', { query: { id: product_id }, limit: 1 })[0];
    if (!p) return { _status: 404, error: 'Product not found' };
    prev = p.stock_quantity || 0;
    delta = new_qty - prev;
    updateRecord('Product', product_id, { stock_quantity: new_qty });
  }
  createRecord('InventoryMovement', {
    product_id,
    variant_sku: variant_sku || null,
    type: movement_type,
    quantity: delta,
    previous_stock: prev,
    new_stock: new_qty,
    reason: reason || `Manual ${movement_type.toLowerCase()} adjustment`,
    created_at: nowIso(),
    created_by: user?.email || 'system',
  });
  return { ok: true, previous_stock: prev, new_stock: new_qty, delta };
}

// The engine itself is registered as 'public' (guest checkout must reserve at
// placement without a login), so per-action authorization is enforced here:
//   check_stock / reserve_stock : public (read + placement-time hold)
//   commit_stock / release_stock / manual_adjust / edit_order_items : admin only
// This is STRICTER than before for the mutating actions (they were previously
// reachable by any authenticated customer under the 'auth' guard).
function inventoryEngine(body, user) {
  const { action } = body;
  if (action === 'check_stock') return checkStock(body);
  if (action === 'reserve_stock') return reserveStock(body, user);
  if (action === 'commit_stock' || action === 'release_stock' || action === 'manual_adjust' || action === 'edit_order_items') {
    if (!isAdmin(user)) {
      return { _status: user ? 403 : 401, error: user ? 'Forbidden: admin access required' : 'Authentication required' };
    }
    if (action === 'commit_stock') return commitStock(body, user);
    if (action === 'release_stock') return releaseStock(body, user);
    if (action === 'edit_order_items') return editOrderItems(body, user);
    return manualAdjust(body, user);
  }
  return { _status: 400, error: 'Unknown action' };
}

// ─── Membership Engine ──────────────────────────────────────────────────────
function membershipEngine(body) {
  const { action, customer_id } = body;
  const settings = queryRecords('MembershipSettings', {})[0] || {};

  const expiresAt = settings.credit_expiry_days && settings.credit_expiry_days > 0
    ? new Date(Date.now() + settings.credit_expiry_days * 86400000).toISOString()
    : null;

  if (action === 'grant_bronze_credits') {
    // Reachable by guests (sign-up at checkout), so it must be a one-time
    // welcome grant: real customer, and no credit ever issued to them before.
    if (!customer_id || typeof customer_id !== 'string' || !getRecord('Customer', customer_id)) {
      return { _status: 404, error: 'Customer not found' };
    }
    if (queryRecords('FreeDeliveryCredit', { query: { customer_id }, limit: 1 }).length > 0) {
      return { success: true, creditsGranted: 0 };
    }
    const bronzeCredits = settings.bronze_credits ?? 2;
    for (let i = 0; i < bronzeCredits; i++) {
      createRecord('FreeDeliveryCredit', {
        customer_id, source_tier: 'Bronze', granted_at: nowIso(), expires_at: expiresAt, status: 'available',
      });
    }
    updateRecord('Customer', customer_id, {
      current_tier: 'Bronze', free_delivery_credits_remaining: bronzeCredits,
    });
    return { success: true, creditsGranted: bronzeCredits };
  }

  if (action === 'accrue_spend') {
    // Retired: the amount and customer came from the browser, so anyone could
    // invent spend and unlock tier credits. Spend is now counted from the order
    // itself when staff mark it Delivered (accrueDeliveredSpend). Still answers
    // OK because checkout tabs opened before the change call it mid-checkout.
    return { success: true, deferred_until: 'Delivered' };
  }

  if (action === 'check_tier_upgrade') {
    const customer = getRecord('Customer', customer_id);
    if (!customer) return { _status: 404, error: 'Customer not found' };
    const silverThreshold = settings.silver_threshold_usd ?? 100;
    const silverCredits = settings.silver_credits ?? 4;
    const goldThreshold = settings.gold_threshold_usd ?? 250;
    const goldCredits = settings.gold_credits ?? 6;
    const spend = customer.lifetime_spend_usd || 0;
    const currentTier = customer.current_tier || 'Bronze';
    const oldTier = currentTier; // captured before any upgrade for the event payload
    let upgraded = false;
    let newTier = currentTier;

    if (currentTier !== 'Gold' && spend >= silverThreshold && !customer.silver_granted) {
      for (let i = 0; i < silverCredits; i++) {
        createRecord('FreeDeliveryCredit', { customer_id, source_tier: 'Silver', granted_at: nowIso(), expires_at: expiresAt, status: 'available' });
      }
      updateRecord('Customer', customer_id, {
        current_tier: 'Silver', silver_granted: true,
        free_delivery_credits_remaining: (customer.free_delivery_credits_remaining || 0) + silverCredits,
      });
      newTier = 'Silver';
      upgraded = true;
    }
    if (spend >= goldThreshold && !customer.gold_granted) {
      const fresh = getRecord('Customer', customer_id);
      for (let i = 0; i < goldCredits; i++) {
        createRecord('FreeDeliveryCredit', { customer_id, source_tier: 'Gold', granted_at: nowIso(), expires_at: expiresAt, status: 'available' });
      }
      updateRecord('Customer', customer_id, {
        current_tier: 'Gold', gold_granted: true,
        free_delivery_credits_remaining: (fresh.free_delivery_credits_remaining || 0) + goldCredits,
      });
      newTier = 'Gold';
      upgraded = true;
    }
    // Send a branded tier-upgrade email when the tier actually changed.
    // Best-effort and non-blocking (sendEmail never throws and always writes an
    // EmailLog row; the .catch keeps tier logic unblocked). Idempotency is
    // provided by the silver_granted/gold_granted flags above, so it sends only
    // once per tier.
    if (upgraded && newTier !== oldTier) {
      // Customer email: prefer the Customer record; fall back to a User by email.
      const recipient = customer.email
        || queryRecords('User', { query: { id: customer_id }, limit: 1 })[0]?.email
        || '';
      if (recipient) {
        const subject = `You've reached ${newTier} status at MiniYo Shop! 🎉`;
        const heading = `<h2 style="margin:0 0 12px;font-size:20px;color:#7a4b46;">Congratulations — you're now ${escapeHtml(newTier)}!</h2>`;
        const bodyHtml = `<p style="margin:0 0 16px;">You've been upgraded from ${escapeHtml(oldTier)} to ${escapeHtml(newTier)}. Enjoy your new member benefits.</p>
          ${btn(`${STORE_BASE_URL}/account/membership`, 'See your benefits')}`;
        sendEmail({
          to: recipient,
          subject,
          html: emailShell(heading, bodyHtml),
          email_type: 'membership_tier_updated',
          customer_id,
          trigger_event: 'membership.tier.updated',
        }).catch(() => {});
      }
    }
    return { upgraded, newTier };
  }

  if (action === 'consume_credit') {
    // Public, so it is tied to a real order: one credit per placed order, taken
    // from the customer who placed it.
    const order = body.order_id ? getRecord('Order', body.order_id) : null;
    if (!order || !order.stock_reserved || order.credit_consumed || loyaltyCustomerFor(order)?.id !== customer_id) {
      return { consumed: false, reason: 'No matching order' };
    }
    const credits = queryRecords('FreeDeliveryCredit', {
      query: { customer_id, status: 'available' }, sort: 'granted_at', limit: 1,
    });
    if (credits.length === 0) return { consumed: false, reason: 'No available credits' };
    const credit = credits[0];
    updateRecord('FreeDeliveryCredit', credit.id, { status: 'used', used_at: nowIso(), used_on_order: order.id });
    updateRecord('Order', order.id, { credit_consumed: true });
    const customer = getRecord('Customer', customer_id);
    const remaining = Math.max(0, (customer?.free_delivery_credits_remaining || 1) - 1);
    if (customer) updateRecord('Customer', customer_id, { free_delivery_credits_remaining: remaining });
    return { consumed: true, creditsRemaining: remaining };
  }

  if (action === 'expire_old_credits') {
    if (!settings.credit_expiry_days || settings.credit_expiry_days <= 0) return { expired: 0 };
    const credits = queryRecords('FreeDeliveryCredit', { query: { status: 'available' }, sort: '-granted_at', limit: 1000 });
    let expiredCount = 0;
    const now = new Date();
    for (const credit of credits) {
      if (credit.expires_at && new Date(credit.expires_at) < now) {
        updateRecord('FreeDeliveryCredit', credit.id, { status: 'expired' });
        const customer = getRecord('Customer', credit.customer_id);
        if (customer && customer.free_delivery_credits_remaining > 0) {
          updateRecord('Customer', credit.customer_id, { free_delivery_credits_remaining: customer.free_delivery_credits_remaining - 1 });
        }
        expiredCount++;
      }
    }
    return { expired: expiredCount };
  }

  return { _status: 400, error: 'Unknown action' };
}

// ─── Seed Shipping Zones ──────────────────────────────────────────────────────
export const DEFAULT_SHIPPING_ZONES = [
  { area_name: 'Tripoli', area_name_ar: 'طرابلس', fee_usd: 4, is_active: true, is_catchall: false, sort_order: 0 },
  { area_name: 'Koura', area_name_ar: 'الكورة', fee_usd: 4, is_active: true, is_catchall: false, sort_order: 1 },
  { area_name: 'Beirut', area_name_ar: 'بيروت', fee_usd: 5, is_active: true, is_catchall: false, sort_order: 2 },
  { area_name: 'Akkar', area_name_ar: 'عكار', fee_usd: 5, is_active: true, is_catchall: false, sort_order: 3 },
  { area_name: 'All other areas / districts', area_name_ar: 'جميع المناطق الأخرى', fee_usd: 6, is_active: true, is_catchall: true, sort_order: 99 },
];

function seedShippingZones(body, user) {
  const existing = queryRecords('ShippingZone', { sort: 'sort_order', limit: 100 });
  if (existing.length > 0) return { message: 'Zones already exist', count: existing.length };
  const created = bulkCreate('ShippingZone', DEFAULT_SHIPPING_ZONES);
  return { message: 'Default zones seeded', count: created.length };
}

// ─── Email functions ──────────────────────────────────────────────────────────
// Customer order confirmation. Switched to a Resend Automation event
// (`order.submitted`) instead of a direct customer email to avoid duplicate
// sends — the `order.submitted` automation owns the customer-facing email now.
// The EmailLog idempotency guard is preserved.
async function sendOrderConfirmation(body) {
  const { order_id } = body;
  if (!order_id) return { _status: 400, error: 'order_id required' };
  const order = getRecord('Order', order_id);
  if (!order) return { _status: 404, error: 'Order not found' };

  const already = queryRecords('EmailLog', {
    query: { email_type: 'order_confirmation', order_id, status: 'sent' }, sort: 'sent_at', limit: 1,
  });
  if (already.length > 0) return { status: 'already_sent', message: 'Confirmation email already sent for this order' };

  const items = queryRecords('OrderItem', { query: { order_id } });
  const orderDate = formatOrderDate(order.order_date || order.created_date);
  const orderTotal = `$${Number(order.grand_total_usd || 0).toFixed(2)}`;
  const subject = `We received your order #${order.order_number}`;
  const heading = `<h2 style="margin:0 0 12px;font-size:20px;color:#7a4b46;">Thanks, ${escapeHtml(firstName(order.customer_name))}! 🎀</h2>`;
  const bodyHtml = `<p style="margin:0 0 16px;">We've received your order and will confirm it shortly.</p>
    <p style="margin:0 0 16px;">Order <strong>#${escapeHtml(order.order_number)}</strong><br/>
    Date: ${escapeHtml(orderDate)}<br/>
    Total: <strong>${orderTotal}</strong></p>
    ${orderItemsTableHtml(items)}
    ${btn(`${STORE_BASE_URL}/account/orders/${order_id}`, 'View your order')}`;
  const result = await sendEmail({
    to: order.customer_email,
    subject,
    html: emailShell(heading, bodyHtml),
    email_type: 'order_confirmation',
    order_id,
    customer_id: order.customer_id || '',
    trigger_event: 'order.submitted',
  });
  return { status: result.status, log_id: result.log_id };
}

// Admin notification email with full order details (incl. gift flags).
async function sendOrderNotification(body) {
  const { order_id } = body;
  if (!order_id) return { _status: 400, error: 'order_id required' };
  const order = getRecord('Order', order_id);
  if (!order) return { _status: 404, error: 'Order not found' };

  // Order-alert recipients. The store owner's Gmail always gets a copy so new
  // orders are never missed; any MINIYO_ADMIN_EMAIL / MINIYO_ORDER_ALERT_EMAILS
  // (comma-separated) are merged in. De-duped, case-insensitive.
  const recipients = [
    'Miniyo.store.lb@gmail.com',
    process.env.MINIYO_ADMIN_EMAIL,
    process.env.MINIYO_ORDER_ALERT_EMAILS,
  ]
    .filter(Boolean)
    .flatMap((v) => String(v).split(','))
    .map((e) => e.trim())
    .filter(Boolean);
  const seen = new Set();
  const adminEmail = recipients
    .filter((e) => {
      const k = e.toLowerCase();
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    })
    .join(', ');
  const already = queryRecords('EmailLog', {
    query: { email_type: 'order_notification', order_id, status: 'sent' }, sort: 'sent_at', limit: 1,
  });
  if (already.length > 0) return { status: 'already_sent', message: 'Admin notification already sent for this order' };

  const items = queryRecords('OrderItem', { query: { order_id } });
  const itemsHtml = items.map((it) =>
    `<tr><td>${escapeHtml(it.product_name)} ${escapeHtml([it.size, it.color].filter(Boolean).join(' / '))}</td><td>×${Number(it.quantity) || 0}</td><td>$${Number(it.line_total_usd || 0).toFixed(2)}</td></tr>`
  ).join('');
  const giftHtml = order.is_gift
    ? `<p><strong>🎁 GIFT ORDER</strong>${order.gift_box ? ' · PREMIUM GIFT BOX' : order.gift_wrapping ? ' · wrapping requested' : ''}${order.hide_invoice_price ? ' · hide prices on slip' : ''}</p>
       ${order.recipient_name ? `<p>Deliver to recipient: ${escapeHtml(order.recipient_name)} · ${escapeHtml(order.recipient_phone || '')}</p>` : ''}
       ${order.gift_message ? `<p>Gift message: "${escapeHtml(order.gift_message)}"</p>` : ''}`
    : '';
  const whishHtml = String(order.payment_method || '') === 'Card payment link'
    ? `<p><strong>💳 CARD PAYMENT LINK</strong> — send the customer a $${Number(order.grand_total_usd || 0).toFixed(2)} payment link on WhatsApp; dispatch only after it's paid, then mark it paid in the order.</p>`
    : String(order.payment_method || '').toLowerCase() === 'whish'
    ? `<p><strong>💳 WHISH</strong> — wait for $${Number(order.grand_total_usd || 0).toFixed(2)} (payment proof on WhatsApp, order ${order.order_number}) before dispatching, then mark it paid in the order.</p>`
    : '';
  const alertHtml = order.price_alert
    ? `<p><strong>⚠ CHECK THE PRICE before confirming</strong>: ${escapeHtml(order.price_alert)}</p>` : '';
  const html = `<!DOCTYPE html><html><body><h2>New Order: ${escapeHtml(order.order_number)}</h2>
    ${alertHtml}
    ${whishHtml}
    ${giftHtml}
    <p>Customer: ${escapeHtml(order.customer_name || '')} · ${escapeHtml(order.customer_phone || '')}<br/>
    Email: ${escapeHtml(order.customer_email || '')}<br/>
    Address: ${escapeHtml([order.building, order.street, order.district, order.city].filter(Boolean).join(', '))}</p>
    <table border="1" cellpadding="6"><tbody>${itemsHtml}</tbody></table>
    <p>Delivery: $${Number(order.delivery_fee_usd || 0).toFixed(2)}<br/>
    <strong>Total: $${Number(order.grand_total_usd || 0).toFixed(2)}</strong><br/>
    Payment: ${escapeHtml(order.payment_method)}</p></body></html>`;

  const result = await sendEmail({
    to: adminEmail, subject: `New Order ${order.order_number}`, html,
    email_type: 'order_notification', order_id, trigger_event: 'order_created',
  });
  return { status: result.status, log_id: result.log_id };
}

function escapeHtml(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

const STATUS_TEMPLATES = {
  Confirmed: { subject: 'Order Confirmed', message: "Your order has been confirmed and we're preparing it for shipment." },
  Packed: { subject: 'Order Packed', message: 'Your order has been packed and is ready to ship.' },
  'Out for Delivery': { subject: 'Out for Delivery', message: 'Your order is on its way to you.' },
  Delivered: { subject: 'Order Delivered', message: 'Your order has been delivered. We hope you enjoy!' },
  Cancelled: { subject: 'Order Cancelled', message: 'Your order has been cancelled. If you have any questions, please contact us.' },
};

async function sendOrderStatusUpdate(body) {
  const { order_id, new_status } = body;
  if (!order_id || !new_status) return { _status: 400, error: 'order_id and new_status required' };
  if (!STATUS_TEMPLATES[new_status]) return { _status: 400, error: 'Invalid status' };
  const order = getRecord('Order', order_id);
  if (!order) return { _status: 404, error: 'Order not found' };

  const trigger = `status_changed_to_${new_status}`;
  const already = queryRecords('EmailLog', {
    query: { email_type: 'order_status_update', order_id, status: 'sent', trigger_event: trigger }, sort: 'sent_at', limit: 1,
  });
  if (already.length > 0) return { status: 'already_sent', message: `${new_status} email already sent` };

  // Confirmed-only: send a branded confirmation email directly. All other
  // statuses keep their direct status emails below — unchanged.
  if (new_status === 'Confirmed') {
    const items = queryRecords('OrderItem', { query: { order_id } });
    const orderDate = formatOrderDate(order.order_date || order.created_date);
    const orderTotal = `$${Number(order.grand_total_usd || 0).toFixed(2)}`;
    const subject = `Your order #${order.order_number} is confirmed ✅`;
    const heading = `<h2 style="margin:0 0 12px;font-size:20px;color:#7a4b46;">Your order is confirmed</h2>`;
    const bodyHtml = `<p style="margin:0 0 16px;">Good news ${escapeHtml(firstName(order.customer_name))} — your order is confirmed and we're preparing it.</p>
      <p style="margin:0 0 16px;">Order <strong>#${escapeHtml(order.order_number)}</strong><br/>
      Date: ${escapeHtml(orderDate)}<br/>
      Total: <strong>${orderTotal}</strong></p>
      ${orderItemsTableHtml(items)}
      ${btn(`${STORE_BASE_URL}/account/orders/${order_id}`, 'View your order')}`;
    const result = await sendEmail({
      to: order.customer_email,
      subject,
      html: emailShell(heading, bodyHtml),
      email_type: 'order_status_update',
      order_id,
      customer_id: order.customer_id || '',
      trigger_event: trigger,
    });
    return { status: result.status, log_id: result.log_id };
  }

  const tpl = STATUS_TEMPLATES[new_status];
  const html = `<!DOCTYPE html><html><body><h2>${tpl.subject}</h2><p>${tpl.message}</p>
    <p>Order #: <strong>${order.order_number}</strong><br/>Status: ${new_status}<br/>
    Total: $${Number(order.grand_total_usd || 0).toFixed(2)}</p></body></html>`;

  const result = await sendEmail({
    to: order.customer_email, subject: tpl.subject, html,
    email_type: 'order_status_update', order_id, trigger_event: trigger,
  });
  return { status: result.status, log_id: result.log_id };
}

// Welcome / registration email. Switched to the `user.registered` Resend
// Automation event (events-only) instead of a direct customer email. The OTP
// verification email sent at /api/auth/register is separate and untouched.
async function sendWelcomeEmailNew(body) {
  // Public, so the address comes from the customer record: the request must not
  // be able to send MiniYo email to whoever it likes.
  const { customer_id } = body;
  const customer = typeof customer_id === 'string' ? getRecord('Customer', customer_id) : null;
  if (!customer?.email) return { _status: 404, error: 'Customer not found' };
  const { email, name, full_name } = customer;
  const already = queryRecords('EmailLog', {
    query: { email_type: 'welcome', customer_id, status: 'sent' }, sort: 'sent_at', limit: 1,
  });
  if (already.length > 0) return { status: 'already_sent', message: 'Welcome email already sent' };

  const localPart = String(email).split('@')[0] || 'there';
  const fname = firstName(full_name || name, localPart);
  const subject = `Welcome to MiniYo Shop, ${fname} 🐰`;
  const heading = `<h2 style="margin:0 0 12px;font-size:20px;color:#7a4b46;">Welcome, ${escapeHtml(fname)}!</h2>`;
  const bodyHtml = `<p style="margin:0 0 16px;">Thanks for creating your MiniYo account. Discover adorable, comfy clothing for your little ones.</p>
    ${btn(`${STORE_BASE_URL}/account`, 'Go to your account')}`;
  const result = await sendEmail({
    to: email,
    subject,
    html: emailShell(heading, bodyHtml),
    email_type: 'welcome',
    customer_id,
    trigger_event: 'user.registered',
  });
  return { status: result.status, log_id: result.log_id };
}

// ─── Loyalty spend ──────────────────────────────────────────────────────────
// The Customer behind an order. Signed-in checkouts store the User id in
// order.customer_id, so fall back to that account's email.
function loyaltyCustomerFor(order) {
  if (!order.customer_id) return null;
  const direct = getRecord('Customer', order.customer_id);
  if (direct) return direct;
  const email = String(getRecord('User', order.customer_id)?.email || '').toLowerCase();
  if (!email) return null;
  return queryRecords('Customer', { sort: '-created_date', limit: 5000 })
    .find((c) => (c.email || '').toLowerCase() === email) || null;
}

// Adds a delivered order's total to its customer, once. Only orders stamped
// loyalty_pending by the server at placement count: orders placed before that
// stamp existed already had their spend added at checkout.
function accrueDeliveredSpend(order, customer) {
  const amount = Number(order.grand_total_usd);
  if (!customer || !order.loyalty_pending || !Number.isFinite(amount) || amount <= 0) return 0;
  db.transaction(() => {
    updateRecord('Customer', customer.id, {
      lifetime_spend_usd: (customer.lifetime_spend_usd || 0) + amount,
      total_orders: (customer.total_orders || 0) + 1,
      total_spent_usd: (customer.total_spent_usd || 0) + amount,
    });
    updateRecord('Order', order.id, { loyalty_pending: false, loyalty_spend_usd: amount });
  })();
  return amount;
}

// ─── Order delivered handler ────────────────────────────────────────────────
// On delivery: ensure stock is committed, recompute the customer's lifetime
// spend / tier, and notify the customer. Idempotent via order.delivered_processed.
async function onOrderDelivered(body, user) {
  const { order_id } = body;
  if (!order_id) return { _status: 400, error: 'order_id required' };
  const order = getRecord('Order', order_id);
  if (!order) return { _status: 404, error: 'Order not found' };
  if (order.delivered_processed) {
    return { ok: true, message: 'Order already processed for delivery' };
  }

  // Commit stock if it was never committed (e.g. order jumped straight to Delivered).
  let stock_result = { ok: true, message: 'Stock already committed' };
  if (!order.stock_committed) {
    stock_result = commitStock({ order_id }, user || { email: 'system' });
  }

  // Count the order towards lifetime spend, then recompute the tier.
  let tier_result = { upgraded: false };
  const customer = loyaltyCustomerFor(order);
  if (customer) {
    accrueDeliveredSpend(order, customer);
    tier_result = membershipEngine({ action: 'check_tier_upgrade', customer_id: customer.id });
  }

  updateRecord('Order', order_id, {
    order_status: 'Delivered',
    delivered_processed: true,
    delivered_at: nowIso(),
  });

  // Customer-facing delivered email (best effort).
  let email_result = { status: 'skipped' };
  try {
    email_result = await sendOrderStatusUpdate({ order_id, new_status: 'Delivered' });
  } catch (e) {
    email_result = { status: 'failed', error: e?.message };
  }

  return { ok: true, stock: stock_result, tier: tier_result, email: email_result };
}

// ─── Bulk product import / seed cleanup (admin-only) ────────────────────────
function isAdmin(user) {
  return !!user && (user.role === 'admin' || user.role === 'super_admin');
}

// Finance/profit data is owner-only — restricted to the super_admin role.
function isSuperAdmin(user) {
  return !!user && user.role === 'super_admin';
}

function bulkImportProducts(body) {
  return runBulkImport(body);
}

function cleanupSeedProducts(body) {
  return runSeedCleanup(body);
}

// ─── Cleanup: remove orphan / duplicate ProductVariant rows ─────────────────
// Over time, re-imports could leave stale variants behind (the importer used to
// keep variants not present in the sheet). Those inflate a product's stock
// total (e.g. a leftover blank-size variant adding +1). This scans every
// product and removes:
//   1. exact duplicate variants (same size+color)  → keep the first, delete rest
//   2. "phantom" blank variants (no size AND no color) when the product also
//      has at least one real, named variant
// Runs as a DRY RUN by default — pass { apply: true } to actually delete.
// Returns a per-product report of what was (or would be) removed.
async function cleanupOrphanVariants(body = {}) {
  const apply = body.apply === true;
  const norm = (s) => String(s == null ? '' : s).trim().toLowerCase();

  const products = queryRecords('Product', {});
  const report = [];
  let totalRemoved = 0;

  for (const p of products) {
    const variants = queryRecords('ProductVariant', { query: { product_id: p.id } });
    if (variants.length === 0) continue;

    const toDelete = [];
    const seen = new Map(); // size|color -> first variant kept
    const hasNamed = variants.some((v) => norm(v.size) !== '' || norm(v.color) !== '');

    for (const v of variants) {
      const blank = norm(v.size) === '' && norm(v.color) === '';
      // Rule 2: phantom blank variant alongside real ones.
      if (blank && hasNamed) {
        toDelete.push({ id: v.id, reason: 'blank phantom', qty: v.qty_on_hand || 0, size: v.size, color: v.color });
        continue;
      }
      // Rule 1: exact duplicate (size+color already seen).
      const key = `${norm(v.size)}|${norm(v.color)}`;
      if (seen.has(key)) {
        toDelete.push({ id: v.id, reason: 'duplicate', qty: v.qty_on_hand || 0, size: v.size, color: v.color });
      } else {
        seen.set(key, v);
      }
    }

    if (toDelete.length > 0) {
      const before = variants.reduce((s, v) => s + (v.qty_on_hand || 0), 0);
      const removedQty = toDelete.reduce((s, d) => s + (d.qty || 0), 0);
      report.push({
        product_id: p.id, sku: p.sku, name: p.name,
        stock_before: before, stock_after: before - removedQty,
        removed: toDelete,
      });
      if (apply) {
        for (const d of toDelete) deleteRecord('ProductVariant', d.id);
      }
      totalRemoved += toDelete.length;
    }
  }

  return {
    mode: apply ? 'applied' : 'dry-run',
    products_affected: report.length,
    variants_removed: totalRemoved,
    note: apply ? 'Orphan/duplicate variants deleted.' : 'No changes made. Re-run with { "apply": true } to delete.',
    report,
  };
}

// ─── Cleanup: normalize & de-duplicate Category records ─────────────────────
// Categories are auto-created from product imports (matched by name), so over
// time the list accumulates casing/whitespace/punctuation variants of the same
// category (" TRIKO " / "triko" / "Triko") plus orphans left behind by deleted
// products. This derives the clean canonical list from the products that exist
// now and proposes a mapping old -> canonical:
//   1. Group categories by a normalized key (trimmed, collapsed whitespace,
//      lowercased, punctuation stripped). Each group collapses to ONE canonical
//      record — the one with an icon, else the most products, else the oldest.
//   2. Remap every product.category_id / subcategory_id from a merged-away
//      category to its canonical id.
//   3. Flag categories referenced by NO product and parenting NO other category
//      as orphans to remove (skip with { removeOrphans: false }).
// Optional body.merges:[{from,to}] (category ids OR names) force-merges
// near-duplicates the admin spotted in the preview.
// DRY RUN by default — pass { apply: true } to actually apply.
async function cleanupCategories(body = {}) {
  const apply = body.apply === true;
  const removeOrphans = body.removeOrphans !== false;
  const tidy = (s) => String(s == null ? '' : s).trim().replace(/\s+/g, ' ');
  const normKey = (s) => tidy(s).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').replace(/\s+/g, ' ').trim();

  const categories = queryRecords('Category', {});
  const products = queryRecords('Product', {});

  const byId = new Map(categories.map((c) => [c.id, c]));
  const byNameLower = new Map();
  for (const c of categories) if (c.name) byNameLower.set(tidy(c.name).toLowerCase(), c);
  const parentIds = new Set(categories.map((c) => c.parent_id).filter(Boolean));

  // Raw product counts per category id (category + subcategory references).
  const counts = {};
  for (const p of products) {
    if (p.category_id) counts[p.category_id] = (counts[p.category_id] || 0) + 1;
    if (p.subcategory_id) counts[p.subcategory_id] = (counts[p.subcategory_id] || 0) + 1;
  }

  const remap = {}; // oldId -> canonicalId
  const mergeReport = [];

  const pickCanonical = (list) => [...list].sort((a, b) => {
    const ai = a.image_url ? 1 : 0; const bi = b.image_url ? 1 : 0;
    if (ai !== bi) return bi - ai;
    const ac = counts[a.id] || 0; const bc = counts[b.id] || 0;
    if (ac !== bc) return bc - ac;
    return String(a.created_date || '').localeCompare(String(b.created_date || ''));
  })[0];

  // 1. Auto-group by normalized key.
  const groups = new Map();
  for (const c of categories) {
    const key = normKey(c.name);
    if (!key) continue;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(c);
  }
  for (const list of groups.values()) {
    if (list.length < 2) continue;
    const canonical = pickCanonical(list);
    const merged = list.filter((c) => c.id !== canonical.id);
    for (const m of merged) remap[m.id] = canonical.id;
    mergeReport.push({
      canonical: { id: canonical.id, name: tidy(canonical.name), slug: canonical.slug },
      merged: merged.map((m) => ({ id: m.id, name: m.name, slug: m.slug, products: counts[m.id] || 0 })),
    });
  }

  // 2. Explicit admin merges (by id or name).
  const resolveRef = (ref) => (ref && byId.has(ref) ? byId.get(ref) : byNameLower.get(tidy(ref).toLowerCase()) || null);
  for (const m of Array.isArray(body.merges) ? body.merges : []) {
    const from = resolveRef(m.from); const to = resolveRef(m.to);
    if (!from || !to || from.id === to.id) continue;
    remap[from.id] = to.id;
    for (const k of Object.keys(remap)) if (remap[k] === from.id) remap[k] = to.id;
    mergeReport.push({
      canonical: { id: to.id, name: tidy(to.name), slug: to.slug },
      merged: [{ id: from.id, name: from.name, slug: from.slug, products: counts[from.id] || 0 }],
      manual: true,
    });
  }

  const finalTarget = (id) => { let t = id; let g = 0; while (remap[t] && g++ < 50) t = remap[t]; return t; };

  // Product remaps required to point at canonical ids.
  const productUpdates = [];
  for (const p of products) {
    const patch = {};
    if (p.category_id && remap[p.category_id]) patch.category_id = finalTarget(p.category_id);
    if (p.subcategory_id && remap[p.subcategory_id]) patch.subcategory_id = finalTarget(p.subcategory_id);
    if (Object.keys(patch).length) productUpdates.push({ id: p.id, patch });
  }

  // Post-remap counts (merged children's products now count toward canonical).
  const finalCounts = {};
  for (const p of products) {
    const cat = p.category_id ? finalTarget(p.category_id) : null;
    const sub = p.subcategory_id ? finalTarget(p.subcategory_id) : null;
    if (cat) finalCounts[cat] = (finalCounts[cat] || 0) + 1;
    if (sub) finalCounts[sub] = (finalCounts[sub] || 0) + 1;
  }

  // 3. Orphans: 0 products, parents nothing, and not already being merged away.
  const removedIds = new Set(Object.keys(remap));
  const orphans = [];
  for (const c of categories) {
    if (removedIds.has(c.id)) continue;
    if ((finalCounts[c.id] || 0) === 0 && !parentIds.has(c.id)) {
      orphans.push({ id: c.id, name: c.name, slug: c.slug });
    }
  }

  // Carry the owner's uploaded icon (and AR name) onto the survivor when the
  // survivor itself lacks one but a merged-away duplicate has it. Guarantees an
  // admin's uploaded category image is never lost to a merge — even when the
  // canonical pick, or a forced manual { from, to } merge, landed on the record
  // without the icon (e.g. merging the icon-bearing manual 'Socks' INTO the
  // import-created 'Socks' that holds the products).
  const inherit = {}; // survivorId -> { image_url?, name_ar? }
  for (const oldId of removedIds) {
    const survivor = byId.get(finalTarget(oldId));
    const src = byId.get(oldId);
    if (!survivor || !src) continue;
    const slot = inherit[survivor.id] || (inherit[survivor.id] = {});
    if (!survivor.image_url && !slot.image_url && src.image_url) slot.image_url = src.image_url;
    if (!survivor.name_ar && !slot.name_ar && src.name_ar) slot.name_ar = src.name_ar;
  }
  let icons_preserved = 0;
  for (const m of mergeReport) {
    const survivor = byId.get(m.canonical.id);
    const willHaveIcon = !!((survivor && survivor.image_url) || inherit[m.canonical.id]?.image_url);
    m.canonical.has_icon = willHaveIcon;
    if (willHaveIcon && !(survivor && survivor.image_url)) icons_preserved += 1;
  }

  // Clean canonical list that survives the cleanup.
  const surviving = new Set(categories.map((c) => c.id));
  for (const id of removedIds) surviving.delete(id);
  if (removeOrphans) for (const o of orphans) surviving.delete(o.id);
  const canonicalList = [...surviving].map((id) => {
    const c = byId.get(id);
    const image_url = c.image_url || inherit[id]?.image_url || null;
    return { id, name: tidy(c.name), slug: c.slug, products: finalCounts[id] || 0, parent_id: c.parent_id || null, has_icon: !!image_url };
  }).sort((a, b) => a.name.localeCompare(b.name));

  if (apply) {
    for (const u of productUpdates) updateRecord('Product', u.id, u.patch);
    // Tidy surviving canonical display names + inherit icon/AR name when missing.
    for (const id of surviving) {
      const c = byId.get(id);
      const patch = {};
      const clean = tidy(c.name);
      if (c.name !== clean) patch.name = clean;
      if (!c.image_url && inherit[id]?.image_url) patch.image_url = inherit[id].image_url;
      if (!c.name_ar && inherit[id]?.name_ar) patch.name_ar = inherit[id].name_ar;
      if (Object.keys(patch).length) updateRecord('Category', id, patch);
    }
    for (const id of removedIds) deleteRecord('Category', id);
    if (removeOrphans) for (const o of orphans) deleteRecord('Category', o.id);
  }

  return {
    mode: apply ? 'applied' : 'dry-run',
    groups_merged: mergeReport.length,
    categories_removed: removedIds.size + (removeOrphans ? orphans.length : 0),
    products_remapped: productUpdates.length,
    icons_preserved,
    merges: mergeReport,
    orphans,
    canonical_categories: canonicalList,
    note: apply
      ? 'Categories normalized, duplicates merged, and orphans removed.'
      : 'No changes made. Review the proposed mapping, then re-run with { "apply": true }.',
  };
}

// ─── Financials: Projected Revenue overhead config (admin-only) ─────────────
// Persists the editable overhead line items + currency label for the Finances
// "Projected Revenue" tab. Stored as a single JSON blob in the kv table so it
// survives reloads/redeploys without a new entity/table.
const FIN_CONFIG_KEY = 'financials_projection_config';

const DEFAULT_OVERHEAD_ROWS = [
  { label: 'Printing — cards', qty: 0, unit_price: 0 },
  { label: 'Printing — stickers', qty: 0, unit_price: 0 },
  { label: 'Printing — labels/tags', qty: 0, unit_price: 0 },
  { label: 'Shopping bags', qty: 0, unit_price: 0 },
  { label: 'Packaging / boxes / tissue', qty: 0, unit_price: 0 },
  { label: 'Tape / fillers / misc packaging', qty: 0, unit_price: 0 },
  { label: 'Marketing / ads', qty: 1, unit_price: 0 },
  { label: 'Shipping/delivery overhead', qty: 1, unit_price: 0 },
  { label: 'Platform / hosting / software', qty: 1, unit_price: 0 },
  { label: 'Other', qty: 1, unit_price: 0 },
];

function defaultFinancialsConfig() {
  return { currency_label: 'USD', overhead_rows: DEFAULT_OVERHEAD_ROWS };
}

function getFinancialsConfig() {
  const raw = kvGet(FIN_CONFIG_KEY);
  if (!raw) return defaultFinancialsConfig();
  try {
    const parsed = JSON.parse(raw);
    return {
      currency_label: parsed.currency_label || 'USD',
      overhead_rows: Array.isArray(parsed.overhead_rows) ? parsed.overhead_rows : DEFAULT_OVERHEAD_ROWS,
    };
  } catch {
    return defaultFinancialsConfig();
  }
}

function saveFinancialsConfig(body) {
  const rows = Array.isArray(body?.overhead_rows) ? body.overhead_rows : [];
  const clean = {
    currency_label: String(body?.currency_label || 'USD').slice(0, 16) || 'USD',
    overhead_rows: rows.map((r) => ({
      label: String(r?.label ?? '').slice(0, 120),
      qty: Number(r?.qty) || 0,
      unit_price: Number(r?.unit_price) || 0,
    })),
  };
  kvSet(FIN_CONFIG_KEY, JSON.stringify(clean));
  return { ok: true, ...clean };
}

// ─── User & role management (super-admin only via central guard) ─────────────
const VALID_ROLES = ['customer', 'staff', 'admin', 'super_admin'];

// Strip credential-bearing fields before returning a user over the API.
function publicUserRecord(u) {
  if (!u) return null;
  const { password_hash, otp_hash, otp_expires_at, otp_attempts, ...rest } = u;
  return rest;
}

function listUsers() {
  const users = queryRecords('User', { sort: '-created_date', limit: 2000 });
  return { users: users.map(publicUserRecord) };
}

// Write an AuditLog row for a sensitive admin action. Reuses the existing
// AuditLog entity shape used by the storefront audit helper (action, entity,
// entity_id, user_name, created_at, details).
function writeAudit({ action, entity, entityId, actor, details }) {
  try {
    createRecord('AuditLog', {
      action,
      entity,
      entity_id: entityId || '',
      user_name: actor || 'system',
      created_at: nowIso(),
      details: details || '',
    });
  } catch (e) {
    console.error('[audit] failed to write entry:', e?.message);
  }
}

// Promote/demote a user's role. Super-admin only (central guard). Validates the
// target role, refuses to remove the LAST super admin (so the store always has
// at least one owner), and records an AuditLog entry capturing old → new role.
function setUserRole(body, user) {
  const { user_id, role } = body || {};
  if (!user_id || !role) return { _status: 400, error: 'user_id and role are required' };
  if (!VALID_ROLES.includes(role)) {
    return { _status: 400, error: `Invalid role. Must be one of: ${VALID_ROLES.join(', ')}` };
  }
  const target = getRecord('User', user_id);
  if (!target) return { _status: 404, error: 'User not found' };

  const oldRole = target.role;
  if (oldRole === role) {
    return { ok: true, unchanged: true, user: publicUserRecord(target) };
  }

  // Guard the last super admin: never let the count drop to zero.
  if (oldRole === 'super_admin' && role !== 'super_admin') {
    const superCount = queryRecords('User', { query: { role: 'super_admin' } }).length;
    if (superCount <= 1) {
      return { _status: 409, error: 'Cannot remove the last super admin. Promote another user to super admin first.' };
    }
  }

  const updated = updateRecord('User', user_id, { role });
  writeAudit({
    action: 'role_changed',
    entity: 'User',
    entityId: user_id,
    actor: user?.full_name || user?.email || 'unknown',
    details: `${target.email || user_id}: ${oldRole || 'none'} → ${role}`,
  });
  return { ok: true, user: publicUserRecord(updated), old_role: oldRole, new_role: role };
}

// ─── Dashboard metrics + CSV export (admin via central guard) ────────────────
// Financial fields are stripped server-side for non-super-admins inside
// dashboard.js, so money never reaches a non-super-admin browser.
function getDashboardMetrics(body, user) {
  return computeDashboardMetrics(user, body || {});
}

function exportOrdersCsv(body, user) {
  return buildOrdersCsv(user, body || {});
}

// ─── Products / Inventory CSV exports (admin via central guard) ───────────────
// All money columns (cost, stock value, unit price in inventory) are stripped
// server-side for non-super-admins inside exports.js.
function exportProductsCsv(body, user) {
  return buildProductsCsv(user, body || {});
}

function exportInventoryCsv(body, user) {
  return buildInventoryCsv(user, body || {});
}

// ─── Customers: list / detail / exports (admin via central guard) ────────────
// Money fields (total_spent, aov, per-order totals) are omitted server-side for
// non-super-admins in exports.js so a regular admin's browser never sees them.
function listCustomers(body, user) {
  return aggregateCustomers(user);
}

function getCustomerDetail(body, user) {
  const id = body?.customer_id || body?.id;
  if (!id) return { _status: 400, error: 'customer_id is required' };
  return computeCustomerDetail(user, id);
}

function exportCustomersCsv(body, user) {
  return buildCustomersCsv(user, body || {});
}

function exportCustomerEmailsCsv(body, user) {
  return buildCustomerEmailsCsv(user, body || {});
}

// ─── Customer mutations: tags, notes, block/flag, add/edit (admin) ───────────
// Each writes an AuditLog entry. Tags/notes/block are operational (no money).
function setCustomerTags(body, user) {
  const { customer_id, tags } = body || {};
  if (!customer_id) return { _status: 400, error: 'customer_id is required' };
  if (!Array.isArray(tags)) return { _status: 400, error: 'tags must be an array' };
  const customer = getRecord('Customer', customer_id);
  if (!customer) return { _status: 404, error: 'Customer not found' };
  const clean = [...new Set(tags.map((t) => String(t || '').trim()).filter(Boolean))];
  const updated = updateRecord('Customer', customer_id, { tags: clean });
  writeAudit({
    action: 'customer_tags_updated',
    entity: 'Customer',
    entityId: customer_id,
    actor: user?.full_name || user?.email || 'unknown',
    details: `${customer.email || customer_id}: tags = [${clean.join(', ')}]`,
  });
  return { ok: true, tags: updated.tags || clean };
}

function setCustomerNotes(body, user) {
  const { customer_id, notes } = body || {};
  if (!customer_id) return { _status: 400, error: 'customer_id is required' };
  const customer = getRecord('Customer', customer_id);
  if (!customer) return { _status: 404, error: 'Customer not found' };
  const text = String(notes == null ? '' : notes);
  updateRecord('Customer', customer_id, { notes: text });
  writeAudit({
    action: 'customer_notes_updated',
    entity: 'Customer',
    entityId: customer_id,
    actor: user?.full_name || user?.email || 'unknown',
    details: `${customer.email || customer_id}: notes updated`,
  });
  return { ok: true };
}

function setCustomerBlock(body, user) {
  const { customer_id, blocked, reason } = body || {};
  if (!customer_id) return { _status: 400, error: 'customer_id is required' };
  const customer = getRecord('Customer', customer_id);
  if (!customer) return { _status: 404, error: 'Customer not found' };
  const isBlocked = !!blocked;
  const updated = updateRecord('Customer', customer_id, {
    is_blocked: isBlocked,
    block_reason: isBlocked ? String(reason || '') : '',
  });
  writeAudit({
    action: isBlocked ? 'customer_blocked' : 'customer_unblocked',
    entity: 'Customer',
    entityId: customer_id,
    actor: user?.full_name || user?.email || 'unknown',
    details: `${customer.email || customer_id}${isBlocked && reason ? `: ${reason}` : ''}`,
  });
  return { ok: true, is_blocked: updated.is_blocked, block_reason: updated.block_reason || '' };
}

// Manual add / edit of a customer record. Pass customer_id to edit, omit to add.
function upsertCustomer(body, user) {
  const { customer_id, ...fields } = body || {};
  const allowed = ['name', 'email', 'phone', 'membership_tier', 'current_tier', 'tags', 'notes'];
  const patch = {};
  for (const k of allowed) if (k in fields) patch[k] = fields[k];
  if (patch.tags && !Array.isArray(patch.tags)) {
    return { _status: 400, error: 'tags must be an array' };
  }

  if (customer_id) {
    const existing = getRecord('Customer', customer_id);
    if (!existing) return { _status: 404, error: 'Customer not found' };
    const updated = updateRecord('Customer', customer_id, patch);
    writeAudit({
      action: 'customer_updated',
      entity: 'Customer',
      entityId: customer_id,
      actor: user?.full_name || user?.email || 'unknown',
      details: `${updated.email || customer_id} edited`,
    });
    return { ok: true, customer: updated };
  }

  if (!patch.name && !patch.email) {
    return { _status: 400, error: 'name or email is required to create a customer' };
  }
  const created = createRecord('Customer', patch);
  writeAudit({
    action: 'customer_created',
    entity: 'Customer',
    entityId: created.id,
    actor: user?.full_name || user?.email || 'unknown',
    details: `${created.email || created.name || created.id} created`,
  });
  return { ok: true, customer: created };
}

// ─── Bulk CSV order import (admin) ───────────────────────────────────────────
// Rows are grouped by phone number: one order per unique customer_phone, one
// line per row. Orders are ALWAYS created: unresolvable products/variants,
// missing fields, or stock shortages flag the order needs_review +
// import_errors and skip reservation, so staff fix it with Edit Items (stock
// is reserved on save once the lines are valid).
// Row shape: { customer_name, customer_phone, city, address, product, size,
//   color, quantity, unit_price, delivery_fee, discount, notes }
// `product` matches by SKU first (case-insensitive), then exact name.
function bulkCreateOrders({ rows }, user) {
  if (!Array.isArray(rows) || !rows.length) return { _status: 400, error: 'rows array is required' };
  if (rows.length > 500) return { _status: 400, error: 'Max 500 rows per import' };

  const clean = (v) => (typeof v === 'string' ? v.trim() : v == null ? '' : String(v).trim());
  const num = (v, dflt = 0) => {
    const n = Number(clean(v).replace(/[$,]/g, ''));
    return Number.isFinite(n) && n >= 0 ? n : dflt;
  };

  const groups = new Map();
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i] || {};
    const phone = clean(r.customer_phone).replace(/[\s\-/]/g, '');
    const key = phone || `__norphone_${i}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push({ ...r, _row: i + 1, _phone: phone });
  }

  const by = user?.email || 'admin';
  const results = [];
  let created = 0;

  for (const groupRows of groups.values()) {
    const first = groupRows[0];
    const label = clean(first.customer_name) || first._phone || `row ${first._row}`;
    try {
      // Never reject a group: the order is ALWAYS created. Unresolvable
      // lines / missing fields become `import_errors` on a needs_review order
      // the admin completes via Edit Items; stock is only reserved once every
      // line resolves and suffices.
      const issues = [];
      if (!clean(first.customer_name)) issues.push(`row ${first._row}: customer_name is missing`);
      if (!first._phone) issues.push(`row ${first._row}: customer_phone is missing`);

      const lines = [];
      for (const r of groupRows) {
        const ref = clean(r.product);
        const qty = Math.max(1, Math.round(num(r.quantity, 1)));
        const size = clean(r.size);
        const color = clean(r.color);
        if (!ref) {
          issues.push(`row ${r._row}: product (SKU or name) is missing`);
          lines.push({ product: null, qty, size, color, unit: 0, ref: '(missing product)', row: r._row });
          continue;
        }
        const low = ref.toLowerCase();
        const product = queryRecords('Product', { limit: 1000 })
          .find((p) => (p.sku && p.sku.toLowerCase() === low) || p.name.toLowerCase() === low);
        if (!product) {
          issues.push(`row ${r._row}: product "${ref}" not found`);
          lines.push({ product: null, qty, size, color, unit: clean(r.unit_price) ? num(r.unit_price) : 0, ref, row: r._row });
          continue;
        }
        if (product.has_variants && !findVariant(product.id, size, color)) {
          issues.push(`row ${r._row}: variant ${[size, color].filter(Boolean).join('/') || '(none given)'} not found for "${ref}"`);
          lines.push({ product, qty, size, color, unit: clean(r.unit_price) ? num(r.unit_price) : (Number(product.price_usd) || 0), ref, variantBroken: true, row: r._row });
          continue;
        }
        const unit = clean(r.unit_price) ? num(r.unit_price) : (Number(product.price_usd) || 0);
        lines.push({ product, qty, size, color, unit, ref, row: r._row });
      }

      const subtotal = lines.reduce((s, l) => s + l.unit * l.qty, 0);
      const discount = num(first.discount, 0);
      const delivery = num(first.delivery_fee, 0);
      const grand = Math.max(0, subtotal - discount) + delivery;

      let order_number;
      do {
        order_number = `MNY-${Math.floor(Math.random() * 90000) + 10000}`;
      } while (queryRecords('Order', { query: { order_number }, limit: 1 }).length);

      const order = createRecord('Order', {
        order_number,
        order_date: nowIso(),
        customer_name: clean(first.customer_name),
        customer_phone: first._phone,
        city: clean(first.city),
        street: clean(first.address),
        delivery_fee_usd: delivery,
        channel: clean(first.channel) || 'bulk_import',
        payment_method: clean(first.payment_method) || 'Cash on Delivery',
        subtotal_usd: subtotal,
        discount_usd: discount,
        grand_total_usd: grand,
        order_status: 'New',
        stock_committed: false,
        notes: clean(first.notes),
      });

      for (const l of lines) {
        createRecord('OrderItem', {
          order_id: order.id,
          product_id: l.product ? l.product.id : null,
          product_name: l.product ? l.product.name : l.ref,
          sku: l.product ? (l.product.sku || '') : '',
          size: l.size,
          color: l.color,
          quantity: l.qty,
          unit_price_usd: l.unit,
          line_total_usd: l.unit * l.qty,
          import_unresolved: !l.product || !!l.variantBroken || undefined,
        });
      }

      // Reserve only when every line resolved cleanly; on shortage keep the
      // order (nothing was held — reserve is all-or-nothing) and flag it.
      if (issues.length) {
        updateRecord('Order', order.id, { needs_review: true, import_errors: issues.join(' · ') });
      } else {
        const reservation = reserveStock({ order_id: order.id }, user);
        if (!reservation?.ok) {
          const names = (reservation?.shortages || []).map((x) => x.name).filter(Boolean).join(', ');
          issues.push(`insufficient stock (not reserved): ${names || 'unavailable'}`);
          updateRecord('Order', order.id, { needs_review: true, import_errors: issues.join(' · ') });
        }
      }

      createRecord('OrderStatusHistory', {
        order_id: order.id,
        status: 'New',
        note: 'Order created via bulk CSV import',
        changed_by: by,
        changed_at: nowIso(),
      });
      try {
        createRecord('AuditLog', {
          action: 'created',
          entity: 'Order',
          entity_id: order.id,
          details: `${order_number} (bulk import)`,
          user_name: by,
          created_at: nowIso(),
        });
      } catch { /* audit is best-effort */ }
      created++;
      results.push({ customer: label, ok: true, order_number, grand_total_usd: grand, warnings: issues.length ? issues : undefined });
    } catch (e) {
      results.push({ customer: label, ok: false, error: e.message });
    }
  }

  return { ok: true, created, failed: results.length - created, results };
}


// ─── Delete a cancelled order (admin) ────────────────────────────────────────
// Hard-deletes the order plus its items and status history. Restricted to
// Cancelled orders: anything live holds reservations/commit history that must
// go through the normal cancel flow instead of disappearing.
function deleteOrder({ order_id }, user) {
  if (!order_id) return { _status: 400, error: 'order_id is required' };
  const o = queryRecords('Order', { query: { id: order_id }, limit: 1 })[0];
  if (!o) return { _status: 404, error: 'Order not found' };
  if (o.order_status !== 'Cancelled') return { _status: 409, error: 'Only Cancelled orders can be deleted' };
  for (const it of queryRecords('OrderItem', { query: { order_id } })) deleteRecord('OrderItem', it.id);
  for (const h of queryRecords('OrderStatusHistory', { query: { order_id } })) deleteRecord('OrderStatusHistory', h.id);
  deleteRecord('Order', order_id);
  try {
    createRecord('AuditLog', {
      action: 'deleted',
      entity: 'Order',
      entity_id: order_id,
      details: `${o.order_number || order_id} (cancelled order deleted)`,
      user_name: user?.email || 'admin',
      created_at: nowIso(),
    });
  } catch { /* audit is best-effort */ }
  return { ok: true };
}

const REGISTRY = {
  inventoryEngine,
  getFinancialsConfig,
  saveFinancialsConfig,
  cleanupOrphanVariants,
  cleanupCategories,
  membershipEngine,
  seedShippingZones,
  sendOrderConfirmation,
  sendOrderNotification,
  sendOrderStatusUpdate,
  sendWelcomeEmailNew,
  onOrderDelivered,
  returnOrder,
  bulkImportProducts,
  cleanupSeedProducts,
  listUsers,
  setUserRole,
  getDashboardMetrics,
  exportOrdersCsv,
  exportProductsCsv,
  exportInventoryCsv,
  listCustomers,
  getCustomerDetail,
  exportCustomersCsv,
  exportCustomerEmailsCsv,
  setCustomerTags,
  setCustomerNotes,
  setCustomerBlock,
  upsertCustomer,
  bulkCreateOrders,
  deleteOrder,
};

// ─── Centralized authorization ───────────────────────────────────────────────
// Every admin function declares its required access level in ONE place instead
// of repeating inline role checks. Levels:
//   'public'      — no auth required (storefront/checkout-triggered flows)
//   'auth'        — any authenticated user
//   'staff'       — any admin-panel role (staff, admin, super_admin)
//   'admin'       — admin or super_admin
//   'super_admin' — super_admin only (finance + user management)
// Unknown/unlisted functions default to 'admin' (fail-safe, never 'public').
const GUARDS = {
  inventoryEngine: 'public',
  membershipEngine: 'public',
  sendOrderConfirmation: 'public',
  sendOrderNotification: 'public',
  sendOrderStatusUpdate: 'staff',
  sendWelcomeEmailNew: 'public',
  onOrderDelivered: 'staff',
  returnOrder: 'staff',
  seedShippingZones: 'admin',
  cleanupOrphanVariants: 'admin',
  cleanupCategories: 'admin',
  bulkImportProducts: 'admin',
  cleanupSeedProducts: 'admin',
  getDashboardMetrics: 'admin',
  exportOrdersCsv: 'admin',
  exportProductsCsv: 'admin',
  exportInventoryCsv: 'admin',
  listCustomers: 'admin',
  getCustomerDetail: 'admin',
  exportCustomersCsv: 'admin',
  exportCustomerEmailsCsv: 'admin',
  setCustomerTags: 'admin',
  setCustomerNotes: 'admin',
  setCustomerBlock: 'admin',
  upsertCustomer: 'admin',
  bulkCreateOrders: 'admin',
  deleteOrder: 'admin',
  getFinancialsConfig: 'super_admin',
  saveFinancialsConfig: 'super_admin',
  listUsers: 'super_admin',
  setUserRole: 'super_admin',
};

// Returns a 401/403 error object when the user fails the level, else null.
export function authorizeFunction(level, user) {
  if (level === 'public') return null;
  if (!user) return { _status: 401, error: 'Authentication required' };
  if (level === 'auth') return null;
  if (level === 'staff') {
    return isAdmin(user) || user.role === 'staff' ? null : { _status: 403, error: 'Forbidden: staff access required' };
  }
  if (level === 'admin') {
    return isAdmin(user) ? null : { _status: 403, error: 'Forbidden: admin access required' };
  }
  if (level === 'super_admin') {
    return isSuperAdmin(user) ? null : { _status: 403, error: 'Forbidden: super admin access required' };
  }
  return { _status: 403, error: 'Forbidden' };
}

export { invalidateDashboardCache };

export async function invokeFunction(name, body, user) {
  const fn = REGISTRY[name];
  if (!fn) {
    const err = new Error(`Unknown function: ${name}`);
    err.status = 404;
    throw err;
  }
  const denied = authorizeFunction(GUARDS[name] || 'admin', user);
  if (denied) return denied;
  return await fn(body || {}, user);
}
