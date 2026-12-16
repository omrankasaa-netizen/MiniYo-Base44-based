import React, { useState } from 'react';
import { base44 } from '@/api/base44Client';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { X, Printer, MessageCircle, ChevronRight, Gift, Star, TicketPercent, Copy, Pencil, Plus, Minus, Trash2 } from 'lucide-react';
import { collectionStatus, isPrepaid, isWhish } from '@/lib/giftOptions';
import { logAction } from '@/lib/auditLog';
import { commitStock, releaseStock, editOrderItems, reserveOrderStock } from '@/lib/inventory';
import { whatsappLink } from '@/lib/adminExport';
import { isDiscountLive, getEffectiveUnitPrice } from '@/lib/discounts';
import { availableQty } from '@/lib/availableQty';
import { normalizeImage, imageSrc, IMAGE_PLACEHOLDER, handleImageError } from '@/lib/imageFraming';

// Resolve a small thumbnail URL for a product using the app's canonical image
// helper (Cloudflare-resized `thumb` derivative). Prefers the product's legacy
// single `image_url` (kept in sync with the primary image), then any images[]
// entry. Returns '' when nothing usable so callers render the placeholder.
function productThumbSrc(product) {
  if (!product) return '';
  const raw = product.image_url
    || (Array.isArray(product.images) ? product.images[0] : null)
    || product.primaryImage;
  const n = normalizeImage(raw);
  return n ? imageSrc(n, 'thumb') : '';
}

const STATUS_FLOW = ['New', 'Confirmed', 'Packed', 'Out for Delivery', 'Delivered'];
const STATUS_COLORS = {
  New: 'bg-blue-50 text-blue-700',
  Confirmed: 'bg-indigo-50 text-indigo-700',
  Packed: 'bg-violet-50 text-violet-700',
  'Out for Delivery': 'bg-amber-50 text-amber-700',
  Delivered: 'bg-green-50 text-green-700',
  Returned: 'bg-orange-50 text-orange-700',
  Cancelled: 'bg-destructive/10 text-destructive',
};

export default function OrderDetailModal({ order, onClose, onUpdated, currentUser }) {
  const queryClient = useQueryClient();
  const [updating, setUpdating] = useState(false);
  const [err, setErr] = useState('');
  const [reviewToast, setReviewToast] = useState(false);
  const [thanksCode, setThanksCode] = useState('');
  const [thanksErr, setThanksErr] = useState('');
  const [creatingCode, setCreatingCode] = useState(false);

  // ── Edit-items mode ──────────────────────────────────────────────────────
  // Editable while the order is New / Confirmed / Packed. Locked from
  // 'Out for Delivery' on (goods physically moving) and when Cancelled.
  const canEdit = ['New', 'Confirmed', 'Packed'].includes(order.order_status);
  const [editing, setEditing] = useState(false);
  const [editItems, setEditItems] = useState([]);
  const [editSaving, setEditSaving] = useState(false);
  const [editErr, setEditErr] = useState('');
  const [reserveErr, setReserveErr] = useState('');
  const [editShortages, setEditShortages] = useState([]);
  const [addSearch, setAddSearch] = useState('');
  // Admin money controls in edit mode: custom delivery fee (0 removes it),
  // total override, and a round-up helper.
  const [editDelivery, setEditDelivery] = useState('0');
  const [editTotalInput, setEditTotalInput] = useState('0.00');
  const [editTotalOverridden, setEditTotalOverridden] = useState(false);

  const { data: items = [] } = useQuery({
    queryKey: ['order-items', order.id],
    queryFn: () => base44.entities.OrderItem.filter({ order_id: order.id }),
  });

  const { data: history = [] } = useQuery({
    queryKey: ['order-history', order.id],
    queryFn: () => base44.entities.OrderStatusHistory.filter({ order_id: order.id }, '-changed_at'),
  });

  // Line items don't snapshot a product image, so resolve the referenced
  // products (by id, only those in this order) to show a mini thumbnail. Fetched
  // by id so inactive/hidden products still resolve. SKU stays sourced from the
  // line-item snapshot; the product is a fallback when a legacy item lacks one.
  const productIds = [...new Set(items.map(i => i.product_id).filter(Boolean))];
  const { data: productsById = {} } = useQuery({
    queryKey: ['order-item-products', productIds.slice().sort().join(',')],
    enabled: productIds.length > 0,
    queryFn: async () => {
      const results = await Promise.all(
        productIds.map(id => base44.entities.Product.get(id).catch(() => null)),
      );
      const map = {};
      for (const p of results) if (p) map[p.id] = p;
      return map;
    },
  });

  const currentIdx = STATUS_FLOW.indexOf(order.order_status);
  const nextStatus = currentIdx >= 0 && currentIdx < STATUS_FLOW.length - 1 ? STATUS_FLOW[currentIdx + 1] : null;

  // ── Edit-mode data (products + variants + live discounts, only when editing) ──
  const { data: allProducts = [] } = useQuery({
    queryKey: ['order-edit-products'],
    queryFn: () => base44.entities.Product.filter({ status: 'Active' }, 'name', 500),
    enabled: editing,
  });
  const { data: allVariants = [] } = useQuery({
    queryKey: ['order-edit-variants'],
    queryFn: () => base44.entities.ProductVariant.list('-created_date', 2000),
    enabled: editing,
  });
  const { data: editDiscounts = [] } = useQuery({
    queryKey: ['active-discounts'],
    queryFn: () => base44.entities.Discount.filter({ is_active: true }, '-created_date', 100),
    enabled: editing,
    staleTime: 60_000,
  });

  const editVariantsByProduct = {};
  for (const v of allVariants) {
    if (!editVariantsByProduct[v.product_id]) editVariantsByProduct[v.product_id] = [];
    editVariantsByProduct[v.product_id].push(v);
  }
  const editProductsById = {};
  for (const p of allProducts) editProductsById[p.id] = p;

  function startEditing() {
    setEditItems(items.map(it => ({
      key: it.id,
      product_id: it.product_id,
      product_name: it.product_name,
      sku: it.sku || '',
      size: it.size || '',
      color: it.color || '',
      quantity: it.quantity,
      unit_price_usd: Number(it.unit_price_usd || 0),
    })));
    setEditErr('');
    setEditShortages([]);
    setAddSearch('');
    setEditDelivery(String(Number(order.delivery_fee_usd || 0)));
    setEditTotalOverridden(!!order.total_overridden);
    setEditTotalInput(Number(order.grand_total_usd || 0).toFixed(2));
    setEditing(true);
  }

  function patchEditItem(key, patch) {
    setEditItems(prev => prev.map(it => {
      if (it.key !== key) return it;
      const next = { ...it, ...patch };
      // Switching variant resets nothing else; price stays as agreed on the order.
      return next;
    }));
  }

  function addProductToEdit(product) {
    const pvs = editVariantsByProduct[product.id] || [];
    const basePrice = parseFloat(pvs[0]?.price_usd || product.price_usd) || 0;
    const effective = getEffectiveUnitPrice(editDiscounts.filter(isDiscountLive), product, basePrice);
    const first = pvs[0];
    setEditItems(prev => [...prev, {
      key: `new-${Date.now()}-${Math.random()}`,
      product_id: product.id,
      product_name: product.name,
      sku: product.sku || '',
      size: first?.size || '',
      color: first?.color || '',
      quantity: 1,
      unit_price_usd: effective,
    }]);
    setAddSearch('');
  }

  const editSubtotal = editItems.reduce((s, it) => s + it.unit_price_usd * it.quantity, 0);
  const editAutoGrand = Math.max(0, editSubtotal - Number(order.discount_usd || 0)) + (parseFloat(editDelivery) || 0) + Number(order.gift_box_fee_usd || 0);
  const editGrand = editTotalOverridden ? (parseFloat(editTotalInput) || 0) : editAutoGrand;

  async function saveEdit() {
    setEditErr('');
    setEditShortages([]);
    if (editItems.length === 0) {
      setEditErr('An order needs at least one item — use Cancel Order instead.');
      return;
    }
    for (const it of editItems) {
      if (!it.product_id) {
        setEditErr(`"${it.product_name}" is an unresolved import line — remove it and add the real product instead.`);
        return;
      }
      const product = editProductsById[it.product_id] || productsById[it.product_id];
      const pvs = editVariantsByProduct[it.product_id] || [];
      if (product?.has_variants && pvs.length > 0 && !pvs.some(v => (v.size || '') === (it.size || '') && (v.color || '') === (it.color || ''))) {
        setEditErr(`Pick a valid variant for "${it.product_name}".`);
        return;
      }
      if (!Number.isInteger(it.quantity) || it.quantity < 1) {
        setEditErr(`Quantity for "${it.product_name}" must be at least 1.`);
        return;
      }
    }
    setEditSaving(true);
    try {
      const res = await editOrderItems(order.id, editItems.map(it => ({
        product_id: it.product_id,
        size: it.size || '',
        color: it.color || '',
        quantity: it.quantity,
        unit_price_usd: it.unit_price_usd,
      })), '', {
        delivery_fee_usd: parseFloat(editDelivery) || 0,
        ...(editTotalOverridden ? { grand_total_usd: parseFloat(editTotalInput) || 0, total_overridden: true } : {}),
      });
      if (!res || res.ok !== true) {
        setEditShortages(res?.shortages || []);
        setEditErr(res?.error || 'Not enough stock for this edit — nothing was changed.');
        return;
      }
      await logAction({ action: 'order_items_edited', entity: 'Order', entityId: order.id, userName: currentUser?.email });
      // Needs-review imports are unreserved: now that the lines are valid,
      // hold the stock. On shortage the EDIT STAYS but the order keeps its
      // needs_review flag so staff adjust quantities and retry.
      let extra = {};
      if (!order.stock_reserved && !order.stock_committed) {
        const reservation = await reserveOrderStock(order.id);
        if (reservation?.ok) {
          await base44.entities.Order.update(order.id, { needs_review: false, import_errors: null });
          extra = { stock_reserved: true, needs_review: false, import_errors: null };
          setReserveErr('');
        } else {
          const names = (reservation?.shortages || []).map(x => x.name).filter(Boolean).join(', ');
          setReserveErr(`Items saved, but stock could not be reserved${names ? `: ${names}` : ' — insufficient stock'}. Adjust quantities and Edit Items again.`);
        }
      }
      queryClient.invalidateQueries({ queryKey: ['order-items', order.id] });
      queryClient.invalidateQueries({ queryKey: ['orders'] });
      setEditing(false);
      onUpdated({ ...order, subtotal_usd: res.subtotal_usd, grand_total_usd: res.grand_total_usd, delivery_fee_usd: res.delivery_fee_usd, total_overridden: editTotalOverridden, ...extra });
    } catch (e) {
      const data = e?.data?.data || e?.data || {};
      setEditShortages(data.shortages || []);
      setEditErr(data.error || e.message || 'Edit failed — nothing was changed.');
    } finally {
      setEditSaving(false);
    }
  }

  async function changeStatus(newStatus) {
    setUpdating(true);
    setErr('');
    try {
      // Inventory logic. Confirming converts the placement-time reservation into
      // a sale (or, for legacy unreserved orders, deducts on-hand directly).
      // Cancelling frees stock whether it is merely reserved (New order) or has
      // already been committed (Confirmed → Cancelled).
      if (newStatus === 'Confirmed' && !order.stock_committed) {
        await commitStock({ orderId: order.id, items });
      }
      if (newStatus === 'Cancelled' && (order.stock_committed || order.stock_reserved)) {
        await releaseStock({ orderId: order.id, items });
      }

      // Returned: the dedicated server flow restocks every line (or drops
      // holds) atomically and sets the status itself — no separate Order.update.
      if (newStatus === 'Returned') {
        await base44.functions.invoke('returnOrder', { order_id: order.id });
        await base44.entities.OrderStatusHistory.create({
          order_id: order.id,
          status: 'Returned',
          changed_by: currentUser?.email || 'admin',
          changed_at: new Date().toISOString(),
        });
        await logAction({ action: 'status_changed', entity: 'Order', entityId: order.id, details: '→ Returned', userName: currentUser?.email });
        onUpdated({ ...order, order_status: 'Returned', stock_committed: false, stock_reserved: false });
        return;
      }

      // Delivery triggers the consolidated backend handler (commit stock if
      // needed + recompute membership tier + customer email). Other statuses
      // update the order then notify the customer.
      if (newStatus === 'Delivered') {
        try {
          await base44.functions.invoke('onOrderDelivered', { order_id: order.id });
        } catch (e) {
          console.error('onOrderDelivered failed:', e);
        }
      } else {
        await base44.entities.Order.update(order.id, {
          order_status: newStatus,
          ...(newStatus === 'Confirmed' ? { stock_committed: true } : {}),
          ...(newStatus === 'Cancelled' && order.stock_committed ? { stock_committed: false } : {}),
        });
        try {
          await base44.functions.invoke('sendOrderStatusUpdate', { order_id: order.id, new_status: newStatus });
        } catch (e) {
          console.error('sendOrderStatusUpdate failed:', e);
        }
      }

      await base44.entities.OrderStatusHistory.create({
        order_id: order.id,
        status: newStatus,
        changed_by: currentUser?.email || 'admin',
        changed_at: new Date().toISOString(),
      });

      await logAction({ action: 'status_changed', entity: 'Order', entityId: order.id, details: `→ ${newStatus}`, userName: currentUser?.email });
      onUpdated({ ...order, order_status: newStatus, stock_committed: newStatus === 'Confirmed' || newStatus === 'Delivered' ? true : (newStatus === 'Cancelled' ? false : order.stock_committed) });
    } catch (e) {
      // Surface actionable detail instead of a bare "Request failed": stock
      // shortages (409 from commit/release) come back as data.shortages.
      const data = e?.data?.data || e?.data || {};
      const shortages = Array.isArray(data.shortages) ? data.shortages : [];
      if (shortages.length) {
        setErr('Not enough stock: ' + shortages
          .map((s) => `${s.name} — available ${s.available}, needed ${s.needed}${s.reason ? ` (${s.reason})` : ''}`)
          .join(' · '));
      } else {
        setErr(data.error || e.message);
      }
    } finally {
      setUpdating(false);
    }
  }

  function handlePrint() {
    const win = window.open('', '_blank', 'width=600,height=800');
    win.document.write(buildPrintHTML(order, items));
    win.document.close();
    win.focus();
    win.print();
  }

  function handleWhatsApp() {
    const msg = buildWhatsAppMsg(order, items);
    window.open(`https://wa.me/?text=${encodeURIComponent(msg)}`, '_blank');
  }

  // Post-delivery review nudge: open a WhatsApp chat with a friendly ask that
  // deep-links to the first product's reviews section (#reviews anchor).
  function handleAskReview() {
    const firstItem = items[0];
    const product = firstItem ? productsById[firstItem.product_id] : null;
    const firstName = (order.customer_name || '').trim().split(/\s+/)[0] || 'there';
    const productName = firstItem?.product_name || 'order';
    const more = items.length > 1 ? ` (+${items.length - 1} more)` : '';
    const link = product?.slug
      ? `${window.location.origin}/product/${product.slug}#reviews`
      : window.location.origin;
    const msg = `Hi ${firstName} 🤍 This is MiniYo! How is the ${productName}${more} fitting your little one? If you have 30 seconds, we'd love your honest review — it means the world to a small Lebanese brand: ${link}`;
    const url = whatsappLink(order.customer_phone, msg);
    if (!url) return;
    window.open(url, '_blank');
    setReviewToast(true);
    setTimeout(() => setReviewToast(false), 3000);
  }

  // One-time 10% thank-you code the admin can paste into the WhatsApp chat.
  async function handleThanksCode() {
    setCreatingCode(true);
    setThanksErr('');
    setThanksCode('');
    try {
      const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
      const code = 'THANKS-' + Array.from({ length: 6 }, () => alphabet[Math.floor(Math.random() * alphabet.length)]).join('');
      const validUntil = new Date(Date.now() + 60 * 864e5).toISOString().slice(0, 10);
      await base44.entities.PromoCode.create({
        code,
        name: 'Review thank-you',
        type: 'percentage',
        value: 10,
        scope: 'entire_order',
        usage_limit: 1,
        times_used: 0,
        is_active: true,
        valid_until: validUntil,
      });
      setThanksCode(code);
    } catch (e) {
      setThanksErr(e.message || 'Failed to create code');
    } finally {
      setCreatingCode(false);
    }
  }

  const codAmount = order.payment_method === 'Cash on Delivery' ? order.grand_total_usd : null;
  const whishStatus = isPrepaid(order) ? collectionStatus(order).kind : null;
  const prepaidLabel = isWhish(order) ? 'Whish' : 'card link';

  async function markWhishPaid(paid) {
    const patch = paid
      ? { payment_status: 'paid', payment_confirmed_at: new Date().toISOString() }
      : { payment_status: 'pending', payment_confirmed_at: null };
    await base44.entities.Order.update(order.id, patch);
    onUpdated?.({ ...order, ...patch });
  }

  return (
    <div className="fixed inset-0 bg-black/50 z-50 flex items-center justify-center p-4">
      <div className="bg-card border border-border rounded-2xl w-full max-w-2xl max-h-[92vh] flex flex-col shadow-2xl">
        {/* Header */}
        <div className="flex items-center justify-between px-6 py-4 border-b border-border">
          <div>
            <h3 className="font-heading font-semibold text-foreground">Order {order.order_number || order.id.slice(0,8)}</h3>
            <div className="flex items-center gap-2 mt-1">
              <span className={`text-xs px-2 py-0.5 rounded-full font-medium ${STATUS_COLORS[order.order_status] || 'bg-muted text-muted-foreground'}`}>
                {order.order_status}
              </span>
              <span className="text-xs text-muted-foreground">{order.channel}</span>
            </div>
          </div>
          <div className="flex items-center gap-2">
            <button onClick={handlePrint} className="flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-muted text-xs font-medium hover:bg-muted/80">
              <Printer className="w-3.5 h-3.5" /> Print
            </button>
            <button onClick={handleWhatsApp} className="flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-green-50 text-green-700 text-xs font-medium hover:bg-green-100">
              <MessageCircle className="w-3.5 h-3.5" /> WhatsApp
            </button>
            <button onClick={onClose} className="p-1.5 rounded-lg hover:bg-muted text-muted-foreground"><X className="w-4 h-4" /></button>
          </div>
        </div>

        <div className="flex-1 overflow-y-auto p-6 space-y-5">
          {/* Website order whose prices do not match the shop (server/orderChecks.js) */}
          {order.price_alert && order.order_status === 'New' && (
            <div className="bg-destructive/5 border border-destructive/25 rounded-xl px-4 py-3 space-y-1">
              <p className="text-sm font-semibold text-destructive">⚠ Check the price before confirming</p>
              <p className="text-xs text-destructive/90">{order.price_alert}</p>
              <p className="text-xs text-muted-foreground">A price or sale may have changed while the customer was checking out.</p>
            </div>
          )}
          {/* Needs-review import banner */}
          {(order.needs_review || reserveErr) && (
            <div className="bg-destructive/5 border border-destructive/25 rounded-xl px-4 py-3 space-y-1">
              <p className="text-sm font-semibold text-destructive">⚠ Needs review before this order can ship</p>
              {order.import_errors && <p className="text-xs text-destructive/90">{order.import_errors}</p>}
              {reserveErr && <p className="text-xs text-destructive/90">{reserveErr}</p>}
              <p className="text-xs text-muted-foreground">Fix the lines with <b>Edit Items</b> — stock is reserved automatically once everything resolves.</p>
            </div>
          )}

          {/* COD highlight */}
          {whishStatus && (
            <div className={`mx-6 mt-4 rounded-xl border px-4 py-3 flex items-center justify-between gap-3 ${whishStatus === 'paid' ? 'bg-green-50 border-green-200' : 'bg-red-50 border-red-200'}`}>
              <div>
                <p className={`text-sm font-semibold ${whishStatus === 'paid' ? 'text-green-800' : 'text-red-800'}`}>
                  {whishStatus === 'paid' ? `✅ Paid by ${prepaidLabel} — driver collects $0` : `⏳ ${isWhish(order) ? 'Whish payment' : 'Card payment (send the link on WhatsApp)'} not received yet — do not dispatch`}
                </p>
                <p className="text-xs text-muted-foreground">Expected ${Number(order.grand_total_usd || 0).toFixed(2)} — check the payment proof on WhatsApp for {order.order_number}</p>
              </div>
              <button type="button" onClick={() => markWhishPaid(whishStatus !== 'paid')}
                className={`shrink-0 px-3 py-1.5 rounded-xl text-xs font-semibold ${whishStatus === 'paid' ? 'bg-muted text-foreground' : 'bg-green-600 text-white'}`}>
                {whishStatus === 'paid' ? 'Undo' : 'Mark as paid'}
              </button>
            </div>
          )}
          {codAmount && (
            <div className="bg-amber-50 border border-amber-200 rounded-xl px-4 py-3 flex items-center justify-between">
              <span className="text-sm font-semibold text-amber-800">💵 Cash to Collect (COD)</span>
              <span className="text-xl font-bold text-amber-900">${codAmount.toFixed(2)}</span>
            </div>
          )}

          {/* Status stepper */}
          <div>
            <h4 className="text-xs font-semibold text-muted-foreground uppercase tracking-wide mb-3">Status</h4>
            <div className="flex items-center gap-1 overflow-x-auto pb-1">
              {STATUS_FLOW.map((s, i) => (
                <React.Fragment key={s}>
                  <span className={`text-xs px-2.5 py-1 rounded-full font-medium whitespace-nowrap ${
                    s === order.order_status ? STATUS_COLORS[s] :
                    i < currentIdx ? 'bg-green-50 text-green-600' : 'bg-muted text-muted-foreground'
                  }`}>{s}</span>
                  {i < STATUS_FLOW.length - 1 && <ChevronRight className="w-3 h-3 text-muted-foreground shrink-0" />}
                </React.Fragment>
              ))}
            </div>
            <div className="flex gap-2 mt-3">
              {nextStatus && order.order_status !== 'Cancelled' && (
                <button onClick={() => changeStatus(nextStatus)} disabled={updating || editing}
                  className="px-4 py-2 rounded-xl bg-primary text-primary-foreground text-sm font-semibold disabled:opacity-50 hover:bg-primary/90">
                  {updating ? '…' : `Mark as ${nextStatus}`}
                </button>
              )}
              {['Out for Delivery', 'Delivered'].includes(order.order_status) && (
                <button onClick={() => changeStatus('Returned')} disabled={updating || editing}
                  className="px-4 py-2 rounded-xl border border-orange-300 text-orange-700 text-sm font-medium disabled:opacity-50 hover:bg-orange-50">
                  {updating ? '…' : 'Mark as Returned'}
                </button>
              )}
              {order.order_status !== 'Cancelled' && order.order_status !== 'Delivered' && order.order_status !== 'Returned' && (
                <button onClick={() => changeStatus('Cancelled')} disabled={updating || editing}
                  className="px-4 py-2 rounded-xl border border-destructive text-destructive text-sm font-medium disabled:opacity-50 hover:bg-destructive/10">
                  Cancel Order
                </button>
              )}
            </div>
            {err && <p className="text-xs text-destructive mt-2">{err}</p>}
          </div>

          {/* Post-delivery: review ask + thank-you code */}
          {order.order_status === 'Delivered' && order.customer_phone && (
            <div className="bg-muted/30 rounded-xl p-4 space-y-3">
              <h4 className="text-xs font-semibold text-muted-foreground uppercase tracking-wide">Review Follow-up</h4>
              <div className="flex gap-2 flex-wrap">
                <button onClick={handleAskReview}
                  className="flex items-center gap-1.5 px-3 py-2 rounded-xl bg-green-50 text-green-700 text-xs font-medium hover:bg-green-100">
                  <Star className="w-3.5 h-3.5" /> Ask for Review (WhatsApp)
                </button>
                <button onClick={handleThanksCode} disabled={creatingCode}
                  className="flex items-center gap-1.5 px-3 py-2 rounded-xl bg-primary/10 text-primary text-xs font-medium hover:bg-primary/15 disabled:opacity-50">
                  <TicketPercent className="w-3.5 h-3.5" /> {creatingCode ? 'Creating…' : 'Create 10% thank-you code'}
                </button>
              </div>
              {reviewToast && <p className="text-xs text-green-700">Review request opened in WhatsApp</p>}
              {thanksCode && (
                <div className="flex items-center gap-2 bg-card border border-border rounded-xl px-3 py-2">
                  <span className="font-mono font-bold text-foreground tracking-widest text-sm">{thanksCode}</span>
                  <button onClick={() => navigator.clipboard.writeText(thanksCode)} title="Copy"
                    className="text-muted-foreground hover:text-foreground">
                    <Copy className="w-3.5 h-3.5" />
                  </button>
                  <span className="text-xs text-muted-foreground">10% off · single use · valid 60 days</span>
                </div>
              )}
              {thanksErr && <p className="text-xs text-destructive">{thanksErr}</p>}
            </div>
          )}

          {/* Items */}
          <div>
            <div className="flex items-center justify-between mb-3">
              <h4 className="text-xs font-semibold text-muted-foreground uppercase tracking-wide">Items</h4>
              {canEdit && !editing && (
                <button onClick={startEditing}
                  className="flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-muted text-xs font-medium hover:bg-muted/80 text-foreground">
                  <Pencil className="w-3.5 h-3.5" /> Edit Items
                </button>
              )}
            </div>

            {!editing && (
            <div className="bg-muted/30 rounded-xl overflow-hidden">
              {items.map((item, i) => {
                const product = productsById[item.product_id];
                const thumb = productThumbSrc(product);
                const sku = item.sku || product?.sku || '';
                return (
                <div key={item.id} className={`flex items-center gap-3 px-4 py-3 ${i > 0 ? 'border-t border-border' : ''}`}>
                  <img
                    src={thumb || IMAGE_PLACEHOLDER}
                    onError={handleImageError}
                    alt={item.product_name || ''}
                    className="w-11 h-11 rounded-lg object-cover bg-muted border border-border shrink-0"
                    />
                  <div className="flex-1 min-w-0">
                    <p className="text-sm font-medium text-foreground">{item.product_name}</p>
                    <p className="text-xs text-muted-foreground">{[item.size, item.color].filter(Boolean).join(' / ')} {sku && `· ${sku}`}</p>
                  </div>
                  <span className="text-xs text-muted-foreground">×{item.quantity}</span>
                  <span className="text-sm font-semibold text-foreground">${(item.line_total_usd || item.unit_price_usd * item.quantity).toFixed(2)}</span>
                </div>
                );
              })}
            </div>
            )}

            {editing && (
              <div className="space-y-3">
                <div className="bg-muted/30 rounded-xl overflow-hidden divide-y divide-border">
                  {editItems.map((it) => {
                    const product = editProductsById[it.product_id] || productsById[it.product_id];
                    const pvs = editVariantsByProduct[it.product_id] || [];
                    const hasVariants = pvs.length > 0;
                    const selVariant = pvs.find(v => (v.size || '') === (it.size || '') && (v.color || '') === (it.color || ''));
                    // Variants already picked by other lines of the same product —
                    // disabled in the dropdown so each line is a distinct variant.
                    const takenByOthers = new Set(
                      editItems.filter(x => x.product_id === it.product_id && x.key !== it.key)
                        .map(x => `${x.size || ''}|||${x.color || ''}`)
                    );
                    return (
                      <div key={it.key} className="px-4 py-3 space-y-2">
                        <div className="flex items-center gap-3">
                          <img src={productThumbSrc(product) || IMAGE_PLACEHOLDER} onError={handleImageError} alt=""
                            className="w-10 h-10 rounded-lg object-cover bg-muted border border-border shrink-0" />
                          <div className="flex-1 min-w-0">
                            <p className="text-sm font-medium text-foreground truncate">{it.product_name}</p>
                            <p className="text-xs text-muted-foreground">${it.unit_price_usd.toFixed(2)} each</p>
                          </div>
                          <div className="flex items-center gap-1.5">
                            <button onClick={() => patchEditItem(it.key, { quantity: Math.max(1, it.quantity - 1) })}
                              className="p-1 rounded-lg bg-muted hover:bg-muted/80"><Minus className="w-3.5 h-3.5" /></button>
                            <span className="w-7 text-center text-sm font-semibold">{it.quantity}</span>
                            <button onClick={() => patchEditItem(it.key, { quantity: Math.min(99, it.quantity + 1) })}
                              className="p-1 rounded-lg bg-muted hover:bg-muted/80"><Plus className="w-3.5 h-3.5" /></button>
                          </div>
                          <span className="text-sm font-semibold w-16 text-right">${(it.unit_price_usd * it.quantity).toFixed(2)}</span>
                          <button onClick={() => setEditItems(prev => prev.filter(x => x.key !== it.key))}
                            className="p-1.5 rounded-lg text-destructive hover:bg-destructive/10"><Trash2 className="w-4 h-4" /></button>
                        </div>
                        {hasVariants && (
                          <div className="flex items-center gap-2 pl-1">
                            <select
                              value={`${it.size}|||${it.color}`}
                              onChange={e => {
                                const [size, color] = e.target.value.split('|||');
                                patchEditItem(it.key, { size, color });
                              }}
                              className="text-xs border border-border rounded-lg px-2 py-1.5 bg-card text-foreground max-w-full">
                              {pvs.map(v => (
                                <option key={v.id} value={`${v.size || ''}|||${v.color || ''}`}
                                  disabled={takenByOthers.has(`${v.size || ''}|||${v.color || ''}`)}>
                                  {[v.size, v.color].filter(Boolean).join(' / ') || 'Default'} — {availableQty(v) + (selVariant && v.id === selVariant.id ? it.quantity : 0)} available{takenByOthers.has(`${v.size || ''}|||${v.color || ''}`) ? ' (on another line)' : ''}
                                </option>
                              ))}
                            </select>
                            {selVariant && availableQty(selVariant) === 0 && it.quantity > 0 && (
                              <span className="text-xs text-amber-600">only the {it.quantity} on this order in stock</span>
                            )}
                          </div>
                        )}
                      </div>
                    );
                  })}
                  {editItems.length === 0 && (
                    <p className="px-4 py-6 text-sm text-muted-foreground text-center">All items removed — add one below, or cancel the order instead.</p>
                  )}
                </div>

                {/* Add item */}
                <div className="relative">
                  <input
                    value={addSearch}
                    onChange={e => setAddSearch(e.target.value)}
                    placeholder="Search products to add…"
                    className="w-full text-sm border border-border rounded-xl px-3 py-2 bg-card text-foreground"
                  />
                  {addSearch.trim() && (
                    <div className="absolute z-10 left-0 right-0 mt-1 bg-card border border-border rounded-xl shadow-lg max-h-48 overflow-y-auto">
                      {allProducts
                        .filter(p => p.name?.toLowerCase().includes(addSearch.trim().toLowerCase()) || (p.sku || '').toLowerCase().includes(addSearch.trim().toLowerCase()))
                        .filter(p => p.has_variants || !editItems.some(it => it.product_id === p.id))
                        .slice(0, 8)
                        .map(p => (
                          <button key={p.id} onClick={() => addProductToEdit(p)}
                            className="w-full flex items-center gap-2 px-3 py-2 text-left hover:bg-muted/50 text-sm">
                            <img src={productThumbSrc(p) || IMAGE_PLACEHOLDER} onError={handleImageError} alt=""
                              className="w-7 h-7 rounded object-cover bg-muted border border-border" />
                            <span className="flex-1 truncate">{p.name}</span>
                            <span className="text-xs text-muted-foreground">${Number(p.price_usd || 0).toFixed(2)}</span>
                          </button>
                        ))}
                    </div>
                  )}
                </div>

                {/* Live totals preview */}
                <div className="bg-primary/5 border border-primary/20 rounded-xl p-3 space-y-2 text-sm">
                  <div className="flex justify-between"><span className="text-muted-foreground">New subtotal</span><span>${editSubtotal.toFixed(2)}</span></div>
                  {order.discount_usd > 0 && <div className="flex justify-between text-green-700"><span>Discount (kept)</span><span>-${Number(order.discount_usd).toFixed(2)}</span></div>}
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-muted-foreground">Delivery fee</span>
                    <div className="flex items-center gap-1.5">
                      {(parseFloat(editDelivery) || 0) !== Number(order.delivery_fee_usd || 0) && (
                        <button type="button" onClick={() => setEditDelivery(String(Number(order.delivery_fee_usd || 0)))}
                          className="text-[11px] text-muted-foreground hover:text-foreground underline">reset</button>
                      )}
                      <span className="text-muted-foreground">$</span>
                      <input type="number" min="0" step="0.5" value={editDelivery}
                        onChange={e => setEditDelivery(e.target.value)}
                        title="Set 0 to remove the delivery fee"
                        className="w-20 text-right px-2 py-1 rounded-lg border border-input bg-background text-sm" />
                    </div>
                  </div>
                  <div className="flex items-center justify-between gap-2 font-bold border-t border-border pt-1.5">
                    <span>New total</span>
                    <div className="flex items-center gap-1.5">
                      <button type="button"
                        onClick={() => { setEditTotalOverridden(true); setEditTotalInput(String(Math.ceil(editGrand))); }}
                        title="Round up to the next whole dollar"
                        className="text-[11px] font-medium px-2 py-1 rounded-lg bg-muted text-muted-foreground hover:text-foreground">Round ↑</button>
                      {editTotalOverridden && (
                        <button type="button" onClick={() => setEditTotalOverridden(false)}
                          title="Reset to auto total"
                          className="text-[11px] text-muted-foreground hover:text-foreground underline">auto</button>
                      )}
                      <span className="text-primary">$</span>
                      <input type="number" min="0" step="0.01" value={editTotalOverridden ? editTotalInput : editAutoGrand.toFixed(2)}
                        onChange={e => { setEditTotalOverridden(true); setEditTotalInput(e.target.value); }}
                        className="w-24 text-right px-2 py-1 rounded-lg border border-input bg-background text-sm font-bold text-primary" />
                      {Math.abs(editGrand - Number(order.grand_total_usd || 0)) > 0.001 && (
                        <span className="text-xs font-normal text-muted-foreground">(was ${Number(order.grand_total_usd || 0).toFixed(2)})</span>
                      )}
                    </div>
                  </div>
                  {editTotalOverridden && (
                    <p className="text-[11px] text-amber-700 text-right">Manual total override — this is the stored total.</p>
                  )}
                  {order.payment_method === 'Cash on Delivery' && Math.abs(editGrand - Number(order.grand_total_usd || 0)) > 0.001 && (
                    <p className="text-xs text-amber-700 pt-1">💵 COD: tell the courier the new amount is ${editGrand.toFixed(2)}.</p>
                  )}
                </div>

                {editErr && <p className="text-xs text-destructive">{editErr}</p>}
                {editShortages.length > 0 && (
                  <div className="bg-destructive/10 border border-destructive/20 rounded-xl p-3 space-y-1">
                    <p className="text-xs font-semibold text-destructive">Not enough stock — the order was NOT changed:</p>
                    {editShortages.map((s, i) => (
                      <p key={i} className="text-xs text-destructive">• {s.name}: {s.available} available, {s.needed} needed{s.reason ? ` (${s.reason})` : ''}</p>
                    ))}
                  </div>
                )}

                <div className="flex gap-2">
                  <button onClick={saveEdit} disabled={editSaving}
                    className="px-4 py-2 rounded-xl bg-primary text-primary-foreground text-sm font-semibold disabled:opacity-50 hover:bg-primary/90">
                    {editSaving ? 'Saving…' : 'Save Changes'}
                  </button>
                  <button onClick={() => setEditing(false)} disabled={editSaving}
                    className="px-4 py-2 rounded-xl border border-border text-sm font-medium hover:bg-muted">
                    Discard
                  </button>
                </div>
                <p className="text-xs text-muted-foreground">Stock updates automatically: freed items go back on sale, new items are taken out of stock — all-or-nothing.</p>
              </div>
            )}
          </div>

          {/* Totals */}
          <div className="bg-muted/40 rounded-xl p-4 space-y-1.5">
            <div className="flex justify-between text-sm"><span className="text-muted-foreground">Subtotal</span><span>${(order.subtotal_usd || 0).toFixed(2)}</span></div>
            {order.discount_usd > 0 && <div className="flex justify-between text-sm text-green-700"><span>Discount</span><span>-${order.discount_usd.toFixed(2)}</span></div>}
            {order.gift_box && <div className="flex justify-between text-sm"><span className="text-muted-foreground">Premium gift box</span><span>{Number(order.gift_box_fee_usd || 0) > 0 ? `$${Number(order.gift_box_fee_usd).toFixed(2)}` : 'Free'}</span></div>}
            <div className="flex justify-between text-sm"><span className="text-muted-foreground">Delivery ({order.delivery_zone})</span><span>${(order.delivery_fee_usd || 0).toFixed(2)}</span></div>
            <div className="flex justify-between font-bold border-t border-border pt-2 mt-2"><span>Total</span><span className="text-primary">${(order.grand_total_usd || 0).toFixed(2)}</span></div>
          </div>

          {/* Customer & Address */}
          <div className="grid sm:grid-cols-2 gap-4">
            <div>
              <h4 className="text-xs font-semibold text-muted-foreground uppercase tracking-wide mb-2">Customer</h4>
              <div className="bg-muted/30 rounded-xl p-3 space-y-1">
                <p className="text-sm font-medium text-foreground">{order.customer_name}</p>
                <p className="text-sm text-muted-foreground">{order.customer_phone}</p>
                <p className="text-xs text-muted-foreground">{order.payment_method}</p>
                {order.recipient_name && (
                  <div className="mt-2 pt-2 border-t border-border">
                    <p className="text-xs font-semibold text-amber-800">🎁 Deliver to (recipient)</p>
                    <p className="text-sm font-medium text-foreground">{order.recipient_name}</p>
                    <p className="text-sm text-muted-foreground">{order.recipient_phone}</p>
                  </div>
                )}
              </div>
            </div>
            <div>
              <h4 className="text-xs font-semibold text-muted-foreground uppercase tracking-wide mb-2">Address</h4>
              <div className="bg-muted/30 rounded-xl p-3 text-sm text-muted-foreground space-y-0.5">
                {order.building && <p>Bldg {order.building}{order.floor ? `, Fl ${order.floor}` : ''}{order.apartment ? `, Apt ${order.apartment}` : ''}</p>}
                {order.street && <p>{order.street}</p>}
                {order.district && <p>{order.district}</p>}
                <p className="font-medium text-foreground">{order.city}</p>
                {order.landmark && <p className="text-xs">Near: {order.landmark}</p>}
              </div>
            </div>
          </div>

          {/* Gift options */}
          {order.is_gift && (
            <div>
              <h4 className="text-xs font-semibold text-muted-foreground uppercase tracking-wide mb-2 flex items-center gap-1.5">
                <Gift className="w-3.5 h-3.5" /> Gift
              </h4>
              <div className="bg-amber-50 border border-amber-200 rounded-xl px-4 py-3 space-y-1.5 text-sm">
                <p className="font-semibold text-amber-800">🎁 This order is a gift</p>
                <div className="flex flex-wrap gap-2">
                  <span className={`text-xs px-2 py-0.5 rounded-full font-medium ${order.gift_box || order.gift_wrapping ? 'bg-amber-200 text-amber-900' : 'bg-muted text-muted-foreground'}`}>
                    {order.gift_box ? '✓ Premium gift box' : order.gift_wrapping ? '✓ Gift wrapping' : 'No wrapping'}
                  </span>
                  <span className={`text-xs px-2 py-0.5 rounded-full font-medium ${order.hide_invoice_price ? 'bg-amber-200 text-amber-900' : 'bg-muted text-muted-foreground'}`}>
                    {order.hide_invoice_price ? '✓ Hide prices on slip' : 'Prices shown'}
                  </span>
                </div>
                {order.gift_message && (
                  <p className="text-amber-900 italic bg-white/60 rounded-lg px-3 py-2 mt-1">“{order.gift_message}”</p>
                )}
              </div>
            </div>
          )}

          {/* Notes */}
          {order.notes && (
            <div>
              <h4 className="text-xs font-semibold text-muted-foreground uppercase tracking-wide mb-2">Notes</h4>
              <p className="text-sm text-foreground bg-muted/30 rounded-xl px-4 py-3">{order.notes}</p>
            </div>
          )}

          {/* History */}
          {history.length > 0 && (
            <div>
              <h4 className="text-xs font-semibold text-muted-foreground uppercase tracking-wide mb-2">Status History</h4>
              <div className="space-y-1.5">
                {history.map(h => (
                  <div key={h.id} className="flex items-center gap-3 text-xs text-muted-foreground">
                    <span className={`px-2 py-0.5 rounded-full font-medium ${STATUS_COLORS[h.status] || 'bg-muted text-muted-foreground'}`}>{h.status}</span>
                    <span>{h.changed_by}</span>
                    <span>{h.changed_at ? new Date(h.changed_at).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : ''}</span>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

function esc(v) {
  return String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function buildPrintHTML(order, items) {
  // When a gift order requests price masking, omit all prices/totals (and the
  // COD amount) from the printed packing slip so the recipient never sees them.
  const hidePrice = !!(order.is_gift && order.hide_invoice_price);
  const itemsHTML = items.map(i => {
    const label = `${i.product_name}${i.size ? ` (${i.size}` : ''}${i.color ? `/${i.color})` : i.size ? ')' : ''}`;
    const priceCell = hidePrice ? '' : `<td style="text-align:right">$${(i.line_total_usd || i.unit_price_usd * i.quantity).toFixed(2)}</td>`;
    return `<tr><td>${label}</td><td style="text-align:center">${i.quantity}</td>${priceCell}</tr>`;
  }).join('');
  const priceHeader = hidePrice ? '' : '<th style="text-align:right">Total</th>';
  const totalsRows = hidePrice ? '' :
    `${order.gift_box ? `<tr class="total-row"><td colspan="2">Premium gift box</td><td style="text-align:right">$${Number(order.gift_box_fee_usd || 0).toFixed(2)}</td></tr>` : ''}
     <tr class="total-row"><td colspan="2">Delivery</td><td style="text-align:right">$${(order.delivery_fee_usd || 0).toFixed(2)}</td></tr>
     <tr class="total-row"><td colspan="2">GRAND TOTAL</td><td style="text-align:right">$${(order.grand_total_usd || 0).toFixed(2)}</td></tr>`;
  // What the driver collects. Whish orders are prepaid: show PAID / collect $0
  // (even on price-masked gift slips, so the driver doesn't ask the recipient).
  const coll = collectionStatus(order);
  const codBlock = coll.kind === 'paid'
    ? `<div class="cod">✅ PAID (${esc(order.payment_method)}) — collect $0</div>`
    : coll.kind === 'awaiting'
      ? `<div class="cod">⚠️ ${esc(order.payment_method)} NOT confirmed — do not dispatch</div>`
      : (!hidePrice && coll.kind === 'cod')
        ? `<div class="cod">💵 COD Amount to Collect: $${(order.grand_total_usd || 0).toFixed(2)}</div>` : '';
  const giftBlock = order.is_gift
    ? `<div class="gift">🎁 Gift${order.gift_box ? ' · PREMIUM GIFT BOX' : order.gift_wrapping ? ' · please gift-wrap' : ''}${order.gift_message ? `<br/><em>"${esc(order.gift_message)}"</em>` : ''}</div>` : '';
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><title>Order ${order.order_number}</title>
  <style>body{font-family:Arial,sans-serif;font-size:13px;padding:20px;color:#222}h1{font-size:20px;margin-bottom:4px}.label{color:#888;font-size:11px}table{width:100%;border-collapse:collapse;margin:12px 0}th{background:#f0f0f0;padding:6px 8px;text-align:left;font-size:11px}td{padding:6px 8px;border-bottom:1px solid #eee}.total-row td{font-weight:bold;border-top:2px solid #222}.cod{background:#fffbe6;border:1px solid #f6c90e;padding:8px 12px;border-radius:6px;font-size:15px;font-weight:bold;margin-top:12px}.gift{background:#fff7ed;border:1px dashed #d97706;padding:8px 12px;border-radius:6px;margin-top:12px}</style>
  </head><body>
  <h1>MiniYo — ${hidePrice ? 'Packing Slip' : 'Order Slip'}</h1>
  <p class="label">Order #</p><p><strong>${order.order_number}</strong></p>
  <p class="label">Date</p><p>${order.order_date ? new Date(order.order_date).toLocaleDateString('en-GB') : ''}</p>
  ${order.recipient_name
    ? `<p class="label">Deliver to (recipient)</p><p><strong>${esc(order.recipient_name)} · ${esc(order.recipient_phone)}</strong></p>
       <p class="label">Sent by</p><p>${esc(order.customer_name)} · ${esc(order.customer_phone)}</p>`
    : `<p class="label">Customer</p><p>${esc(order.customer_name)} · ${esc(order.customer_phone)}</p>`}
  <p class="label">Address</p><p>${[order.building, order.street, order.district, order.city].filter(Boolean).join(', ')}</p>
  <p class="label">Zone</p><p>${order.delivery_zone || ''}</p>
  <table><thead><tr><th>Item</th><th style="text-align:center">Qty</th>${priceHeader}</tr></thead>
  <tbody>${itemsHTML}${totalsRows}</tbody></table>
  <p class="label">Payment</p><p>${order.payment_method}</p>
  ${codBlock}
  ${giftBlock}
  ${order.notes ? `<p class="label">Notes</p><p>${order.notes}</p>` : ''}
  </body></html>`;
}

function buildWhatsAppMsg(order, items) {
  const itemLines = items.map(i => `• ${i.product_name}${i.size ? ` (${i.size}` : ''}${i.color ? `/${i.color})` : i.size ? ')' : ''} x${i.quantity} — $${(i.line_total_usd || i.unit_price_usd * i.quantity).toFixed(2)}`).join('\n');
  return `*MiniYo Order Confirmation*\nOrder: ${order.order_number}\n\n${itemLines}\n\nDelivery: $${(order.delivery_fee_usd || 0).toFixed(2)}\n*Total: $${(order.grand_total_usd || 0).toFixed(2)}*\n\nDeliver to: ${[order.building, order.street, order.district, order.city].filter(Boolean).join(', ')}\nPhone: ${order.customer_phone}\n${order.payment_method === 'Cash on Delivery' ? `\n💵 Please have $${(order.grand_total_usd || 0).toFixed(2)} ready for the driver.` : ''}`;
}
