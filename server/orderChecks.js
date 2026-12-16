// Checks on orders placed by shoppers. The browser sends its own prices and
// totals, so the server recomputes what the order should cost. A mismatch never
// blocks the sale (prices can change while someone is checking out): it leaves
// a note on the order for staff to read before confirming.
import { getRecord, queryRecords } from './db.js';
import {
  getEffectiveUnitPrice, isDiscountLive, hasSitewideDiscount, validatePromoCode, calcPromoDiscount,
} from '../src/lib/discounts.js';

const TOLERANCE = 0.05;
const money = (n) => `$${Number(n || 0).toFixed(2)}`;
const pick = (body, fields) => {
  const out = {};
  for (const k of fields) {
    const v = body?.[k];
    if (typeof v === 'string') out[k] = v.slice(0, 2000);
    else if (typeof v === 'number' || typeof v === 'boolean') out[k] = v;
  }
  return out;
};

const ORDER_FIELDS = [
  'customer_id', 'meta_event_id', 'meta_consent', 'customer_name', 'customer_phone', 'phone_country',
  'phone_has_whatsapp', 'alt_lebanese_phone', 'customer_email', 'city', 'district', 'street', 'building',
  'floor', 'apartment', 'landmark', 'shipping_zone_id', 'payment_method', 'notes', 'order_number',
  'order_date', 'currency', 'subtotal_usd', 'discount_usd', 'delivery_fee_usd', 'grand_total_usd',
  'promo_code', 'channel', 'utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'utm_term',
  'utm_landing_path', 'utm_landing_url', 'utm_captured_at', 'is_gift', 'gift_wrapping', 'gift_box',
  'gift_box_fee_usd', 'recipient_name', 'recipient_phone', 'hide_invoice_price', 'gift_message',
];
const MONEY_FIELDS = ['subtotal_usd', 'discount_usd', 'delivery_fee_usd', 'grand_total_usd', 'gift_box_fee_usd'];

function badRequest(message) {
  const err = new Error(message);
  err.status = 400;
  return err;
}

function uniqueOrderNumber(wanted) {
  const taken = (n) => queryRecords('Order', { query: { order_number: n }, limit: 1 }).length > 0;
  if (/^MNY-\d{5,6}$/.test(String(wanted || '')) && !taken(wanted)) return wanted;
  let n;
  do { n = `MNY-${Math.floor(Math.random() * 900000) + 100000}`; } while (taken(n));
  return n;
}

/** A shopper's new order: known fields only, always New, with a unique number. */
export function cleanShopperOrder(body) {
  const order = pick(body, ORDER_FIELDS);
  for (const k of MONEY_FIELDS) {
    const n = Number(order[k] ?? 0);
    if (!Number.isFinite(n) || n < 0) throw badRequest(`Invalid ${k}`);
    order[k] = n;
  }
  const prepaid = ['whish', 'card payment link'].includes(String(order.payment_method || '').toLowerCase());
  return {
    ...order,
    order_number: uniqueOrderNumber(order.order_number),
    order_status: 'New',
    stock_committed: false,
    stock_reserved: false,
    // Only staff can confirm a prepaid (Whish / card link) payment.
    payment_status: prepaid ? 'pending' : '',
    // Cleared once the order holds its stock and its prices add up.
    price_alert: 'Checkout did not finish, so prices were not checked',
    // Loyalty spend is counted by the server once staff mark it Delivered.
    loyalty_pending: true,
  };
}

const ITEM_WINDOW_MS = 60 * 60 * 1000;

/** A line on an order the shopper is placing right now. */
export function cleanShopperOrderItem(body) {
  const item = pick(body, ['order_id', 'product_id', 'size', 'color', 'quantity', 'unit_price_usd']);
  const order = item.order_id ? getRecord('Order', item.order_id) : null;
  const open = order && order.loyalty_pending && order.order_status === 'New'
    && !order.stock_reserved && !order.stock_committed
    && Date.now() - Date.parse(order.created_date) < ITEM_WINDOW_MS;
  if (!open) throw badRequest('This order can no longer be changed');
  const product = item.product_id ? getRecord('Product', item.product_id) : null;
  if (!product || (product.status && product.status !== 'Active')) throw badRequest('This product is no longer available');
  const quantity = Number(item.quantity);
  if (!Number.isInteger(quantity) || quantity < 1 || quantity > 99) throw badRequest('Invalid quantity');
  const unit = Number(item.unit_price_usd);
  if (!Number.isFinite(unit) || unit < 0) throw badRequest('Invalid price');
  return {
    ...item,
    product_name: product.name || '',
    sku: product.sku || '',
    quantity,
    unit_price_usd: unit,
    line_total_usd: Number((unit * quantity).toFixed(2)),
  };
}

/** A shopper's review: never published or marked verified by its author. */
export function cleanShopperReview(body) {
  const review = pick(body, ['product_id', 'customer_name', 'rating', 'title', 'body']);
  const rating = Number(review.rating);
  if (!Number.isInteger(rating) || rating < 1 || rating > 5) throw badRequest('Invalid rating');
  if (!review.product_id || !getRecord('Product', review.product_id)) throw badRequest('Unknown product');
  return { ...review, rating, is_published: false, is_verified: false };
}

/** A shopper's customer record always starts from zero. */
export function cleanShopperCustomer(body) {
  const customer = pick(body, ['email', 'name', 'full_name', 'phone']);
  const email = String(customer.email || '').trim().toLowerCase();
  if (email && queryRecords('Customer', { limit: 100000 }).some((c) => String(c.email || '').toLowerCase() === email)) {
    const err = new Error('This customer already exists');
    err.status = 409;
    throw err;
  }
  return { ...customer, current_tier: 'Bronze', lifetime_spend_usd: 0, free_delivery_credits_remaining: 0 };
}

function setting(key, fallback) {
  const rows = queryRecords('SiteSetting', { query: { setting_key: key }, sort: '-updated_date', limit: 1 });
  const n = Number.parseFloat(rows[0]?.setting_value);
  return Number.isFinite(n) ? n : fallback;
}

// Signed-in checkouts store the account id; only they get member prices.
function memberFor(order) {
  const email = String(getRecord('User', order.customer_id)?.email || '').toLowerCase();
  if (!email) return null;
  return queryRecords('Customer', { sort: '-created_date', limit: 100000 })
    .find((c) => String(c.email || '').toLowerCase() === email) || null;
}

/** Same rules as CheckoutPage. Returns a list of problems, empty when it adds up. */
export function findPriceProblems(order, items) {
  const problems = [];
  const discounts = queryRecords('Discount', {}).filter(isDiscountLive);

  let subtotal = 0;
  for (const item of items) {
    const product = getRecord('Product', item.product_id);
    if (!product) continue;
    const variant = product.has_variants && (item.size || item.color)
      ? queryRecords('ProductVariant', { query: { product_id: product.id } })
        .find((v) => (!item.size || v.size === item.size) && (!item.color || v.color === item.color))
      : null;
    const unit = getEffectiveUnitPrice(discounts, product, variant?.price_usd || product.price_usd);
    subtotal += unit * item.quantity;
    if (item.unit_price_usd < unit - TOLERANCE) {
      problems.push(`${product.name}: charged ${money(item.unit_price_usd)}, shop price ${money(unit)}`);
    }
  }

  const member = memberFor(order);
  const tiers = queryRecords('MembershipSettings', {})[0];
  const memberPct = member && tiers ? {
    Bronze: tiers.bronze_discount_pct || 5,
    Silver: tiers.silver_discount_pct || 10,
    Gold: tiers.gold_discount_pct || 15,
  }[member.current_tier || 'Bronze'] || 0 : 0;
  const memberOff = (subtotal * memberPct) / 100;

  const found = order.promo_code && !hasSitewideDiscount(discounts)
    ? queryRecords('PromoCode', { query: { code: order.promo_code }, limit: 1 })[0] : null;
  const promo = found && validatePromoCode(found, items, subtotal).valid ? found : null;
  const promoOff = promo ? calcPromoDiscount(promo, items, subtotal) : 0;
  const discount = promo?.stackable_with_membership ? memberOff + promoOff : Math.max(memberOff, promoOff);
  if (order.discount_usd > discount + TOLERANCE) {
    problems.push(`Discount ${money(order.discount_usd)}, expected at most ${money(discount)}`);
  }

  const afterDiscount = subtotal - discount;
  const freeDelivery = promo?.type === 'free_shipping'
    || afterDiscount >= setting('free_shipping_threshold', 50) - TOLERANCE
    || (member?.free_delivery_credits_remaining || 0) > 0;
  const fees = queryRecords('ShippingZone', { query: { is_active: true } })
    .map((z) => Number(z.fee_usd)).filter((n) => n > 0);
  if (!freeDelivery && fees.length && order.delivery_fee_usd < Math.min(...fees) - TOLERANCE) {
    problems.push(`Delivery ${money(order.delivery_fee_usd)}, lowest fee is ${money(Math.min(...fees))}`);
  }

  const expected = afterDiscount + order.delivery_fee_usd;
  if (order.grand_total_usd < expected - TOLERANCE) {
    problems.push(`Total ${money(order.grand_total_usd)}, expected ${money(expected)}`);
  }
  return problems;
}
