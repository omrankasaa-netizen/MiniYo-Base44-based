import React, { useState, useEffect, useRef } from 'react';
import { useCart } from '@/contexts/CartContext';
import { useAuthUser } from '@/contexts/AuthUserContext';
import { useLang } from '@/contexts/LanguageContext';
import { useSiteSettings } from '@/hooks/useSiteSettings';
import { base44 } from '@/api/base44Client';
import { useNavigate, Link } from 'react-router-dom';
import { ShoppingBag, CheckCircle2, Tag, X, Loader2, Gift } from 'lucide-react';
import { validatePromoCode, calcPromoDiscount, hasSitewideDiscount } from '@/lib/discounts';
import { useDiscounts } from '@/contexts/DiscountContext';
import { reserveOrderStock, availableQty } from '@/lib/inventory';
import { useQuery } from '@tanstack/react-query';
import {
  trackInitiateCheckout, trackPurchase, notifyPurchase, genEventId, hasMarketingConsent,
} from '@/lib/metaPixel';
import { updateAdvancedMatching } from '@/lib/pixel';
import { ttInitiateCheckout, ttCompletePayment, ttNotifyPurchase } from '@/lib/tiktokPixel';
import { ga4TrackBeginCheckout, ga4TrackPurchase } from '@/lib/ga4';
import { readStoredUtmAttribution } from '@/lib/utmAttribution';
import { DEFAULT_COUNTRY, findCountry, validateNationalNumber, validateLebaneseMobile, toE164, stripTrunkZero, cleanPhoneInput } from '@/lib/countryCodes';
import CountryCodeSelect from '@/components/checkout/CountryCodeSelect';
import { giftBoxFee as calcGiftBoxFee, whishWhatsappText, cardLinkWhatsappText, waLink, CARD_LINK_METHOD } from '@/lib/giftOptions';

const ScrollToTop = ({ trigger }) => {
  useEffect(() => {
    if (trigger) window.scrollTo({ top: 0, behavior: 'smooth' });
  }, [trigger]);
  return null;
};

const CITIES = ['Tripoli', 'Beirut', 'Jounieh', 'Sidon', 'Tyre', 'Zahle', 'Batroun', 'Jbail', 'Tripoli North', 'Other'];

function genOrderNum() {
  return 'MNY-' + String(Math.floor(Math.random() * 99999) + 1).padStart(5, '0');
}

export default function CheckoutPage() {
  const { items, subtotal, clearCart, isHydrated } = useCart();
  const { currentUser } = useAuthUser();
  const { t, lang } = useLang();
  const navigate = useNavigate();
  const siteSettings = useSiteSettings();

  // Fetch customer tier and settings
  const { data: customers = [] } = useQuery({
    queryKey: ['customers-for-checkout', currentUser?.email],
    queryFn: () => currentUser?.email
      ? base44.entities.Customer.filter({ email: currentUser.email }, '-created_date', 1)
      : Promise.resolve([]),
    enabled: !!currentUser?.email
  });

  const { data: memSettings = [] } = useQuery({
    queryKey: ['membership-settings-checkout'],
    queryFn: () => base44.entities.MembershipSettings.list(),
  });

  const { data: shippingZones = [] } = useQuery({
    queryKey: ['shipping-zones-checkout'],
    queryFn: async () => {
      const zones = await base44.entities.ShippingZone.filter({ is_active: true }, 'sort_order', 100);
      return zones;
    },
  });

  const customer = customers[0];
  const settings = memSettings[0] || {
    bronze_discount_pct: 5,
    silver_discount_pct: 10,
    gold_discount_pct: 15
  };
  const memberDiscount = customer && memSettings.length > 0
    ? {
        Bronze: settings.bronze_discount_pct || 5,
        Silver: settings.silver_discount_pct || 10,
        Gold: settings.gold_discount_pct || 15
      }[customer.current_tier || 'Bronze']
    : 0;

  // Build the list of enabled payment methods from site settings
  const enabledMethods = [
    siteSettings.paymentCodEnabled && { key: 'Cash on Delivery', label: t('Cash on Delivery', 'الدفع عند الاستلام') },
    siteSettings.paymentWhishEnabled && { key: 'Whish', label: 'Whish' },
    siteSettings.paymentCardEnabled && { key: 'Card', label: t('Credit/Debit Card', 'بطاقة ائتمان') },
    siteSettings.paymentCardLinkEnabled && { key: CARD_LINK_METHOD, label: t('Card (we send a link)', 'بطاقة (منبعتلك رابط)') },
  ].filter(Boolean);

  // ── Checkout draft persistence ──────────────────────────────────────────
  // Going back to the cart to fix a mistake used to lose everything typed
  // here. The draft (contact/address/gift fields — never the password) is
  // kept in sessionStorage and restored on return; cleared on success.
  const DRAFT_KEY = 'miniyo_checkout_draft_v1';
  const [savedDraft] = useState(() => {
    try { return JSON.parse(sessionStorage.getItem(DRAFT_KEY)) || {}; } catch { return {}; }
  });

  const [form, setForm] = useState({
    customer_name: currentUser?.full_name || '',
    customer_phone: currentUser?.phone || '',
    customer_email: currentUser?.email || '',
    city: '',
    district: '',
    street: '',
    building: '',
    floor: '',
    landmark: '',
    shipping_zone_id: '',
    payment_method: currentUser?.preferred_payment || 'Cash on Delivery',
    notes: '',
    ...(savedDraft.form || {}),
  });

  const [createAccount, setCreateAccount] = useState(savedDraft.createAccount === true);
  const [accountPassword, setAccountPassword] = useState('');
  const [accountPasswordError, setAccountPasswordError] = useState('');
  const [accountStatus, setAccountStatus] = useState(''); // '' | 'created' | 'existing'
  const [emailError, setEmailError] = useState('');
  const [addressChanged, setAddressChanged] = useState(false);

  // Gift options
  const [gift, setGift] = useState({
    is_gift: false,
    gift_wrapping: false,
    gift_box: false,
    hide_invoice_price: false,
    gift_message: '',
    send_to_someone: false,
    recipient_name: '',
    recipient_phone: '',
    ...(savedDraft.gift || {}),
  });
  // Packaging choice: 'wrap' (free kraft wrap) | 'box' (premium gift box) | 'none'
  const packaging = gift.gift_box ? 'box' : gift.gift_wrapping ? 'wrap' : 'none';
  function setPackaging(v) {
    setGift(g => ({ ...g, gift_box: v === 'box', gift_wrapping: v === 'wrap' }));
  }
  const GIFT_MSG_MAX = 150;
  function setGiftField(k, v) {
    setGift(g => ({ ...g, [k]: v }));
  }

  // All remaining state — declared here so nothing is referenced before init.
  const [submitting, setSubmitting] = useState(false);
  const [success, setSuccess] = useState(null);
  // Payment details for the confirmation screen (Whish QR + amount).
  const [successInfo, setSuccessInfo] = useState(null);
  const [promoInput, setPromoInput] = useState('');
  const [promoCode, setPromoCode] = useState(null);
  const { liveDiscounts = [] } = useDiscounts() || {};
  // During a store-wide sale the discount is already in every price; codes don't stack.
  const sitewideSale = hasSitewideDiscount(liveDiscounts);
  useEffect(() => { if (sitewideSale) setPromoCode(null); }, [sitewideSale]);
  const [promoError, setPromoError] = useState('');
  const [promoLoading, setPromoLoading] = useState(false);
  const [phoneError, setPhoneError] = useState('');
  // Phone: country of the dial code (default Lebanon), WhatsApp confirmation
  // and an optional Lebanese fallback number for the delivery courier — most
  // customers are local, but expats visiting Lebanon often only carry a
  // foreign (WhatsApp) number.
  const [phoneCountry, setPhoneCountry] = useState(savedDraft.phoneCountry || DEFAULT_COUNTRY);
  const [phoneHasWhatsApp, setPhoneHasWhatsApp] = useState(savedDraft.phoneHasWhatsApp !== false);
  const [altLebanesePhone, setAltLebanesePhone] = useState(savedDraft.altLebanesePhone || '');

  // Save the draft on every change (survives cart trips, not tab close).
  useEffect(() => {
    try {
      sessionStorage.setItem(DRAFT_KEY, JSON.stringify({
        form, gift, phoneCountry, phoneHasWhatsApp, altLebanesePhone, createAccount,
      }));
    } catch { /* storage full/blocked — non-fatal */ }
  }, [form, gift, phoneCountry, phoneHasWhatsApp, altLebanesePhone, createAccount]);

  const [addressError, setAddressError] = useState('');
  const [addressErrorField, setAddressErrorField] = useState(''); // 'city' | 'street'
  const [stockError, setStockError] = useState('');

  // Auto-fill address from customer's first saved address (if exists and logged in)
  useEffect(() => {
    if (currentUser?.id && customer && !addressChanged) {
      // Try to load a saved address from CustomerAddress entity
      const tryLoadAddress = async () => {
        try {
          const addresses = await base44.entities.CustomerAddress?.filter?.({ customer_id: customer.id }, 'created_date', 1);
          if (addresses?.length > 0) {
            const addr = addresses[0];
            setForm(f => ({
              ...f,
              city: addr.city || '',
              district: addr.district || '',
              street: addr.street || '',
              building: addr.building || '',
              floor: addr.floor || '',
              landmark: addr.landmark || '',
            }));
          }
        } catch (e) {
          // CustomerAddress might not exist; that's ok
        }
      };
      tryLoadAddress();
    }
  }, [currentUser?.id, customer?.id]);

  // When site settings load, set default to first enabled method if current is disabled
  useEffect(() => {
    if (enabledMethods.length && !enabledMethods.find(m => m.key === form.payment_method)) {
      setF('payment_method', enabledMethods[0].key);
    }
  }, [siteSettings.paymentCodEnabled, siteSettings.paymentWhishEnabled, siteSettings.paymentCardEnabled]);

  // Only redirect when the cart is confirmed hydrated AND truly empty.
  // Without the isHydrated guard a full-page reload evaluates items=[] during
  // the first React commit (before localStorage has been flushed into state),
  // bouncing the user back to /cart even with a persisted cart.
  useEffect(() => {
    if (isHydrated && !success && items.length === 0) {
      navigate('/cart', { replace: true });
    }
  }, [isHydrated, items.length, success]);

  // Calculate promo discount FIRST (before using it in postDiscountSubtotal)
  const isFreeShipping = promoCode?.type === 'free_shipping';
  const promoDiscount = promoCode && items?.length > 0 ? (calcPromoDiscount(promoCode, items, subtotal) ?? 0) : 0;

  // Determine post-discount subtotal for threshold check
  let postDiscountSubtotal = Number(subtotal || 0);
  if (memberDiscount > 0 && promoDiscount > 0) {
    if (promoCode?.stackable_with_membership) {
      postDiscountSubtotal = postDiscountSubtotal - ((postDiscountSubtotal * memberDiscount) / 100) - promoDiscount;
    } else {
      const memberDiscountAmt = (postDiscountSubtotal * memberDiscount) / 100;
      postDiscountSubtotal = memberDiscountAmt > promoDiscount ? postDiscountSubtotal - memberDiscountAmt : postDiscountSubtotal - promoDiscount;
    }
  } else if (memberDiscount > 0) {
    postDiscountSubtotal = postDiscountSubtotal - ((postDiscountSubtotal * memberDiscount) / 100);
  } else if (promoDiscount > 0) {
    postDiscountSubtotal = postDiscountSubtotal - promoDiscount;
  }

  const freeShippingThreshold = Number(siteSettings.freeShippingThreshold || 50);
  const qualifiesForThreshold = postDiscountSubtotal >= freeShippingThreshold;

  // Get shipping zone and fee with fallback
  const selectedZone = form.shipping_zone_id ? shippingZones.find(z => z.id === form.shipping_zone_id) : null;
  const catchallZone = shippingZones.find(z => z.is_catchall);
  const insideFallback = Number.isFinite(Number(siteSettings.deliveryFeeInside)) ? Number(siteSettings.deliveryFeeInside) : 3;
  const outsideFallback = Number.isFinite(Number(siteSettings.deliveryFeeOutside)) ? Number(siteSettings.deliveryFeeOutside) : 6;
  const isInsideCity = String(form.city || '').toLowerCase().includes('tripoli') || String(form.city || '').includes('طرابلس');
  const legacyFallbackFee = isInsideCity ? insideFallback : outsideFallback;
  // Before an area is chosen, estimate with the most common zone fee (the
  // catch-all zone's fee isn't what most customers pay).
  const typicalZone = (() => {
    const counts = {};
    for (const z of shippingZones) if (!z.is_catchall && Number(z.fee_usd) > 0) counts[z.fee_usd] = (counts[z.fee_usd] || 0) + 1;
    const fee = Object.entries(counts).sort((a, b) => b[1] - a[1])[0]?.[0];
    return fee ? { fee_usd: Number(fee) } : null;
  })();
  const zoneForFee = selectedZone || typicalZone || catchallZone || { fee_usd: legacyFallbackFee };
  const deliveryFee = Number(zoneForFee?.fee_usd || legacyFallbackFee);

  // Apply member discount logic
  let effectivePromoDiscount = Number(promoDiscount || 0);
  let effectiveMemberDiscount = 0;

  if (memberDiscount > 0 && promoDiscount > 0) {
    if (promoCode?.stackable_with_membership) {
      effectiveMemberDiscount = (subtotal * memberDiscount) / 100;
    } else {
      const memberDiscountAmt = (subtotal * memberDiscount) / 100;
      if (memberDiscountAmt > promoDiscount) {
        effectivePromoDiscount = 0;
        effectiveMemberDiscount = memberDiscountAmt;
      } else {
        effectiveMemberDiscount = 0;
      }
    }
  } else if (memberDiscount > 0) {
    effectiveMemberDiscount = (subtotal * memberDiscount) / 100;
  }

  const totalDiscount = Number(effectivePromoDiscount + effectiveMemberDiscount);
  // Membership free-delivery credit (Bronze registration credits etc.) zeroes
  // the delivery fee when no promo/threshold already did — and marks a credit
  // to be consumed on order placement.
  const hasDeliveryCredit = !!(customer && (customer.free_delivery_credits_remaining || 0) > 0);
  const creditApplied = hasDeliveryCredit && !isFreeShipping && !qualifiesForThreshold && deliveryFee > 0;
  const effectiveDelivery = isFreeShipping || qualifiesForThreshold || creditApplied ? 0 : deliveryFee;
  // Premium gift box: small fee, free once the order (after discounts) is big enough.
  const giftBoxAmount = gift.is_gift
    ? calcGiftBoxFee({ selected: gift.gift_box, subtotal: postDiscountSubtotal, fee: siteSettings.giftBoxFee, freeOver: siteSettings.giftBoxFreeOver })
    : 0;
  const grandTotal = Number((subtotal - totalDiscount + effectiveDelivery + giftBoxAmount).toFixed(2));

  // Meta Advanced Matching: enrich pixel with hashed PII as soon as user data
  // is available (pre-filled from auth session) so all checkout events carry it.
  useEffect(() => {
    if (!form.customer_email && !form.customer_phone) return;
    updateAdvancedMatching({
      email: form.customer_email,
      phone: form.customer_phone ? toE164(activeCountry, form.customer_phone) : '',
      firstName: form.customer_name?.split(' ')[0],
      lastName: form.customer_name?.split(' ').slice(1).join(' ') || undefined,
      city: form.city || undefined,
      state: form.district || undefined,
      country: activeCountry?.iso,
    }).catch(() => {});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [!!form.customer_email, !!form.customer_phone, !!form.customer_name, !!form.city]);

  // Meta Pixel InitiateCheckout — fire once when the checkout page opens with a
  // non-empty cart.
  const initiateCheckoutFired = useRef(false);
  const trackedPurchaseOrderIdsRef = useRef(new Set());
  useEffect(() => {
    if (initiateCheckoutFired.current || !items?.length) return;
    initiateCheckoutFired.current = true;
    trackInitiateCheckout({ items, value: Number(subtotal) || 0 });
    ttInitiateCheckout({ items, value: Number(subtotal) || 0 });
    ga4TrackBeginCheckout({ items, value: Number(subtotal) || 0, currency: 'USD' });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [items?.length]);

  // Purchase/CompletePayment are emitted as browser events + server API twins
  // (shared event_id dedup). The server event still reads trusted order totals
  // + line items from the DB and is triggered after persistence.

  async function handleApplyPromo() {
    setPromoError('');
    if (sitewideSale) {
      setPromoError(t('The sale discount is already applied to your order — codes can’t be combined with it.', 'خصم التخفيضات مطبّق تلقائياً على طلبك — لا يمكن دمجه مع رمز آخر.'));
      return;
    }
    setPromoLoading(true);
    const codes = await base44.entities.PromoCode.filter({ code: promoInput.toUpperCase().trim() }, 'code', 1);
    setPromoLoading(false);
    if (!codes.length) { setPromoError(t('Invalid promo code.', 'رمز ترويجي غير صحيح.')); return; }
    const code = codes[0];
    const { valid, reason } = validatePromoCode(code, items, subtotal, lang);
    if (!valid) { setPromoError(reason); return; }
    setPromoCode(code);
    setPromoInput('');
  }

  function removePromo() { setPromoCode(null); setPromoError(''); }

  function setF(k, v) {
    setForm(f => ({ ...f, [k]: v }));
    if (k === 'customer_email') setEmailError('');
  }

  function validateEmail(email) {
    const regex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    return regex.test(email);
  }

  // Bring a validation error into view next to its field. On mobile the
  // customer taps "Place order" at the bottom of a long form; an error printed
  // above the fold looked like the button did nothing.
  function revealError(fieldId) {
    requestAnimationFrame(() => {
      const el = document.getElementById(fieldId);
      if (!el) return;
      el.scrollIntoView({ behavior: 'smooth', block: 'center' });
      try { el.focus({ preventScroll: true }); } catch { /* non-focusable */ }
    });
  }

  // Per-country phone validation. form.customer_phone holds only the national
  // digits (dial code lives in phoneCountry); validation uses the country's
  // NSN length range from countryCodes.js.
  const activeCountry = findCountry(phoneCountry) || findCountry(DEFAULT_COUNTRY);

  function normalizePhone() {
    return toE164(activeCountry, form.customer_phone);
  }

  function validateAltLebanese(phone) {
    return validateLebaneseMobile(phone).ok;
  }

  function focusFieldIntoView(event) {
    event.currentTarget.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }

  async function revalidateStock() {
    // Pre-check live AVAILABILITY (on-hand minus qty_reserved) so the shopper
    // sees an "only N left / reserved" warning here, BEFORE submit — instead of
    // only discovering it when the server rejects the reservation. The final
    // reserveOrderStock() call below remains the source of truth.
    //
    // Variant matching is done client-side with the SAME null-safe semantics as
    // the server engine: an unset size/color on the cart line is a wildcard, and
    // a null stored color only matches an unset wanted color. The old version
    // pushed size/color straight into the API filter — for size-only variants
    // (color: null in the DB) the filter returned zero rows, availability was
    // read as 0, and EVERY order containing such a product was falsely rejected
    // with "only 0 left".
    const normOpt = (x) => (x === undefined || x === null || x === '' ? null : String(x));
    const issues = [];
    for (const item of items) {
      try {
        const currentProduct = await base44.entities.Product.get(item.product.id);
        if (!currentProduct) {
          issues.push(`${item.product.name} ${t('is no longer available', 'لم يعد متوفراً')}`);
        } else if (currentProduct.has_variants) {
          const sizeWanted = normOpt(item.variant?.size);
          const colorWanted = normOpt(item.variant?.color);
          const pvs = await base44.entities.ProductVariant?.filter?.(
            { product_id: item.product.id },
            'id',
            100
          ) || [];
          const variant = pvs.find((v) =>
            (sizeWanted ? String(v.size ?? '') === sizeWanted : true) &&
            (colorWanted ? String(v.color ?? '') === colorWanted : true)
          );
          const avail = variant ? availableQty(variant) : 0;
          if (avail < item.quantity) {
            issues.push(`${item.product.name} (${[sizeWanted, colorWanted].filter(Boolean).join('/') || '—'}): ${t('only', 'فقط')} ${avail} ${t('left', 'متبقٍ')}`);
          }
        } else if (availableQty(currentProduct) < item.quantity) {
          issues.push(`${item.product.name}: ${t('only', 'فقط')} ${availableQty(currentProduct)} ${t('left', 'متبقٍ')}`);
        }
      } catch (e) {
        console.error('Stock check failed:', e);
      }
    }
    return issues;
  }

  async function handleSubmit(e) {
    e.preventDefault();
    setEmailError('');
    setPhoneError('');
    setAccountPasswordError('');
    setAddressError('');
    setStockError('');
    setSubmitting(true);

    // Validate email — OPTIONAL for COD checkout, but when provided it must be
    // well-formed (order confirmation emails depend on it).
    if (form.customer_email && form.customer_email.trim() && !validateEmail(form.customer_email)) {
      setEmailError(t('Please enter a valid email address', 'يرجى إدخال عنوان بريد إلكتروني صحيح'));
      setSubmitting(false);
      revealError('checkout-customer_email');
      return;
    }

    if (gift.is_gift && gift.send_to_someone && (!gift.recipient_name.trim() || !gift.recipient_phone.trim())) {
      alert(t('Please add the recipient’s name and phone so the driver can reach them.', 'يرجى إدخال اسم ورقم المستلم ليتمكن السائق من التواصل معه.'));
      setSubmitting(false);
      return;
    }

    // Validate phone against the selected country's format
    if (!form.customer_phone || !form.customer_phone.trim()) {
      setPhoneError(t('Phone is required for COD delivery', 'الهاتف مطلوب للتوصيل عند الاستلام'));
      setSubmitting(false);
      revealError('checkout-phone');
      return;
    }

    const phoneCheck = validateNationalNumber(activeCountry, form.customer_phone);
    if (!phoneCheck.ok) {
      if (activeCountry.iso === 'LB') {
        setPhoneError(t(
          'Please enter a valid Lebanese mobile number (03, 70, 71, 76, 78, 79 or 81 — e.g. 03123456 or 70123456).',
          'يرجى إدخال رقم خليوي لبناني صحيح (03 أو 70 أو 71 أو 76 أو 78 أو 79 أو 81 — مثال: 03123456 أو 70123456).'
        ));
      } else {
        const lenMsg = phoneCheck.min === phoneCheck.max ? `${phoneCheck.min}` : `${phoneCheck.min}–${phoneCheck.max}`;
        setPhoneError(t(
          `Please enter a valid ${activeCountry.name} number (${lenMsg} digits after +${activeCountry.dial})`,
          `يرجى إدخال رقم صحيح (${lenMsg} أرقام بعد +${activeCountry.dial})`
        ));
      }
      setSubmitting(false);
      revealError('checkout-phone');
      return;
    }
    const isLebanese = activeCountry.iso === 'LB';

    // Foreign number: the courier operates inside Lebanon, so we need either
    // WhatsApp on the given number or a local Lebanese fallback number.
    if (!isLebanese && !phoneHasWhatsApp && !altLebanesePhone.trim()) {
      setPhoneError(t(
        'Please confirm this number has WhatsApp, or add a Lebanese number so the delivery courier can reach you.',
        'يرجى تأكيد أن هذا الرقم يتوفر على واتساب، أو إضافة رقم لبناني ليتمكن موظف التوصيل من التواصل معك.'
      ));
      setSubmitting(false);
      revealError('checkout-phone');
      return;
    }
    if (altLebanesePhone.trim() && !validateAltLebanese(altLebanesePhone)) {
      setPhoneError(t(
        'The Lebanese courier number must be a valid mobile (03, 70, 71, 76, 78, 79 or 81).',
        'رقم التوصيل اللبناني يجب أن يكون رقم خليوي صحيح (03 أو 70 أو 71 أو 76 أو 78 أو 79 أو 81).'
      ));
      setSubmitting(false);
      revealError('checkout-phone');
      return;
    }
    const normalizedPhone = normalizePhone();
    const normalizedAltLebanese = altLebanesePhone.trim() ? `+961${stripTrunkZero(altLebanesePhone)}` : '';

    // Account opt-in requires a login email + password — otherwise the customer
    // could never sign in afterwards and the "track my orders" promise broke.
    if (!currentUser && createAccount) {
      if (!form.customer_email || !form.customer_email.trim()) {
        setEmailError(t('An email address is required to create your account', 'البريد الإلكتروني مطلوب لإنشاء حسابك'));
        setSubmitting(false);
        revealError('checkout-customer_email');
        return;
      }
      if (!accountPassword || accountPassword.length < 8) {
        setAccountPasswordError(t('Password must be at least 8 characters', 'كلمة المرور يجب أن تكون 8 أحرف على الأقل'));
        setSubmitting(false);
        revealError('checkout-account-password');
        return;
      }
    }

    // Require city and street to prevent obviously fake/incomplete addresses.
    if (!form.city || form.city.trim().length < 2) {
      setAddressError(t('Please choose your city.', 'يرجى اختيار المدينة.'));
      setAddressErrorField('city');
      setSubmitting(false);
      revealError('checkout-city');
      return;
    }
    if (!form.street || form.street.trim().length < 3) {
      setAddressError(t('Please enter your street / area (min 3 characters).', 'يرجى إدخال الشارع أو المنطقة (٣ أحرف على الأقل).'));
      setAddressErrorField('street');
      setSubmitting(false);
      revealError('checkout-street');
      return;
    }

    // Guard against suspiciously low delivery fee (misconfigured zone or tampered request).
    if (!isFreeShipping && !qualifiesForThreshold && effectiveDelivery > 0 && effectiveDelivery < 1) {
      setStockError(t(
        'Delivery fee could not be confirmed. Please refresh the page and try again or contact us on WhatsApp.',
        'تعذّر تأكيد رسوم التوصيل. يرجى تحديث الصفحة والمحاولة مجدداً أو التواصل عبر واتساب.'
      ));
      setSubmitting(false);
      window.scrollTo({ top: 0, behavior: 'smooth' });
      return;
    }

    // Re-validate stock
    const stockIssues = await revalidateStock();
    if (stockIssues.length > 0) {
      setStockError(stockIssues.join('; '));
      setSubmitting(false);
      window.scrollTo({ top: 0, behavior: 'smooth' });
      return;
    }

    try {
      // Send hashed user data to Meta Advanced Matching so purchase events carry
      // email / phone / external_id and improve Event Match Quality score.
      updateAdvancedMatching({
        email: form.customer_email,
        phone: normalizedPhone,
        firstName: form.customer_name?.split(' ')[0],
        lastName: form.customer_name?.split(' ').slice(1).join(' ') || undefined,
        city: form.city || undefined,
        state: form.district || undefined,
        country: activeCountry?.iso,
      }).catch(() => { /* tracking must never break checkout */ });

      // Create guest account if opted in (requires an email — the account is
      // keyed on it and the welcome email needs somewhere to go).
      let guestCustomerId = currentUser?.id || '';
      if (!currentUser && createAccount && form.customer_email && form.customer_email.trim()) {
        try {
          const existingCustomers = await base44.entities.Customer.filter(
            { email: form.customer_email },
            'email',
            1
          );

          if (existingCustomers.length === 0) {
            const newCustomer = await base44.entities.Customer.create({
              email: form.customer_email,
              name: form.customer_name,
              phone: normalizedPhone,
              current_tier: 'Bronze',
              lifetime_spend_usd: 0,
              free_delivery_credits_remaining: 0
            });
            guestCustomerId = newCustomer.id;

            // Grant Bronze credits
            await base44.functions.invoke('membershipEngine', {
              action: 'grant_bronze_credits',
              customer_id: newCustomer.id
            });

            // Send welcome email
            try {
              await base44.functions.invoke('sendWelcomeEmailNew', {
                customer_id: newCustomer.id,
                email: form.customer_email,
                name: form.customer_name
              });
            } catch (err) {
              console.error('Welcome email failed:', err);
            }
          }
        } catch (err) {
          console.error('Account creation failed:', err);
        }

        // Close the loop: register a REAL login account (email + password) so
        // the customer can sign in later. The server emails an OTP — the first
        // login verifies it, and order history matches past orders by email.
        try {
          await base44.auth.register({
            email: form.customer_email.trim(),
            password: accountPassword,
            full_name: form.customer_name,
            phone: normalizedPhone,
          });
          setAccountStatus('created');
        } catch (err) {
          const msg = String(err?.message || '').toLowerCase();
          if (msg.includes('already') || msg.includes('exists') || msg.includes('registered') || msg.includes('duplicate')) {
            setAccountStatus('existing');
          } else {
            console.error('User registration failed:', err);
          }
        }
      }

      // Meta Conversions API dedup id, generated client-side and stored on the
      // order so the server-side Purchase event reuses it (and re-fires with the
      // same id on retry). meta_consent lets the backend skip CAPI when the
      // visitor declined marketing cookies.
      const metaEventId = genEventId();
      const metaConsent = hasMarketingConsent();
      const utm = readStoredUtmAttribution();

      const order = await base44.entities.Order.create({
        customer_id: guestCustomerId,
        meta_event_id: metaEventId,
        meta_consent: metaConsent,
        customer_name: form.customer_name,
        customer_phone: normalizedPhone,
        phone_country: activeCountry.iso,
        phone_has_whatsapp: isLebanese ? true : phoneHasWhatsApp,
        alt_lebanese_phone: normalizedAltLebanese,
        customer_email: form.customer_email,
        city: form.city,
        district: form.district,
        street: form.street,
        building: form.building,
        floor: form.floor,
        landmark: form.landmark,
        shipping_zone_id: form.shipping_zone_id,
        payment_method: form.payment_method,
        notes: form.notes,
        order_number: genOrderNum(),
        order_date: new Date().toISOString(),
        currency: 'USD',
        subtotal_usd: subtotal,
        discount_usd: totalDiscount,
        delivery_fee_usd: effectiveDelivery,
        grand_total_usd: grandTotal,
        promo_code: promoCode?.code || '',
        order_status: 'New',
        channel: 'Website',
        utm_source: utm?.utm_source || '',
        utm_medium: utm?.utm_medium || '',
        utm_campaign: utm?.utm_campaign || '',
        utm_content: utm?.utm_content || '',
        utm_term: utm?.utm_term || '',
        utm_landing_path: utm?.landing_path || '',
        utm_landing_url: utm?.landing_url || '',
        utm_captured_at: utm?.captured_at || '',
        stock_committed: false,
        is_gift: gift.is_gift,
        gift_wrapping: gift.is_gift ? gift.gift_wrapping : false,
        gift_box: gift.is_gift ? gift.gift_box : false,
        gift_box_fee_usd: giftBoxAmount,
        recipient_name: gift.is_gift && gift.send_to_someone ? gift.recipient_name.trim().slice(0, 80) : '',
        recipient_phone: gift.is_gift && gift.send_to_someone ? gift.recipient_phone.trim().slice(0, 30) : '',
        payment_status: form.payment_method === 'Whish' || form.payment_method === CARD_LINK_METHOD ? 'pending' : '',
        hide_invoice_price: gift.is_gift ? gift.hide_invoice_price : false,
        gift_message: gift.is_gift ? gift.gift_message.slice(0, GIFT_MSG_MAX) : '',
      });

      // Persist line items first so the server can see them when reserving.
      await Promise.all(items.map(item =>
        base44.entities.OrderItem.create({
          order_id: order.id,
          product_id: item.product.id,
          product_name: item.product.name,
          sku: item.product.sku || '',
          size: item.variant?.size || '',
          color: item.variant?.color || '',
          quantity: item.quantity,
          unit_price_usd: Number(item.price),
          line_total_usd: Number(item.price) * item.quantity,
        })
      ));

      // Reserve inventory IMMEDIATELY at placement (atomic check + hold on the
      // server). If anything is short the server cancels the order and we stop
      // here — nothing else (credits, spend, emails, tracking) runs for a failed
      // order, and the cart is preserved so the customer can adjust it.
      let reserveResult;
      try {
        reserveResult = await reserveOrderStock(order.id);
      } catch (reserveErr) {
        reserveResult = reserveErr?.data?.data || reserveErr?.data || { ok: false };
      }
      if (!reserveResult || reserveResult.ok !== true) {
        const shortNames = (reserveResult?.shortages || []).map(s => s.name).filter(Boolean);
        setStockError(
          shortNames.length
            ? t(`Sorry, these items were just reserved by another customer or are out of stock: ${shortNames.join(', ')}.`,
                `عذراً، تم حجز هذه المنتجات للتو من قبل عميل آخر أو نفدت من المخزون: ${shortNames.join('، ')}.`)
            : t('Sorry, some items are no longer available. Please review your cart and try again.',
                'عذراً، بعض المنتجات لم تعد متوفرة. يرجى مراجعة سلتك والمحاولة مرة أخرى.')
        );
        return;
      }

      // Handle free delivery credit consumption (membership credit applied to
      // this order's delivery fee — see creditApplied above)
      if (creditApplied && customer) {
        try {
          await base44.functions.invoke('membershipEngine', {
            action: 'consume_credit',
            customer_id: customer.id
          });
        } catch (e) {
          console.error('Credit consumption failed:', e);
        }
      }

      // Update customer lifetime spend and check tier upgrades. The accrual is
      // computed SERVER-SIDE (membershipEngine 'accrue_spend') — clients only
      // report the order amount, so loyalty fields can no longer be forged.
      if (customer) {
        await base44.functions.invoke('membershipEngine', {
          action: 'accrue_spend',
          customer_id: customer.id,
          amount_usd: grandTotal,
        });

        // Check for tier upgrades
        try {
          await base44.functions.invoke('membershipEngine', {
            action: 'check_tier_upgrade',
            customer_id: customer.id
          });
        } catch (e) {
          console.error('Tier upgrade check failed:', e);
        }
      }
      // Increment promo code usage
      if (promoCode) {
        await base44.entities.PromoCode.update(promoCode.id, { times_used: (promoCode.times_used || 0) + 1 });
      }

      // Save preferred payment method for logged-in customers
      if (currentUser?.id) {
        try {
          await base44.auth.updateMe({ preferred_payment: form.payment_method });
        } catch (_) { /* non-critical */ }
      }

      if (!trackedPurchaseOrderIdsRef.current.has(order.id)) {
        trackedPurchaseOrderIdsRef.current.add(order.id);
        trackPurchase({
          eventId: metaEventId,
          orderNumber: order.order_number,
          value: grandTotal,
          currency: 'USD',
          items,
        });
        ttCompletePayment({
          eventId: metaEventId,
          value: grandTotal,
          currency: 'USD',
          items,
        });
        ga4TrackPurchase({
          orderNumber: order.order_number,
          orderId: order.id,
          value: grandTotal,
          currency: 'USD',
          shipping: effectiveDelivery,
          coupon: promoCode?.code,
          items,
        });
      }

      // Fire confirmation (customer) + notification (admin) emails. Best effort.
      // The customer confirmation is skipped when no email was provided (email
      // is optional at COD checkout).
      if (form.customer_email && form.customer_email.trim()) {
        try {
          await base44.functions.invoke('sendOrderConfirmation', { order_id: order.id });
        } catch (e) {
          console.error('Order confirmation email failed:', e);
        }
      }
      try {
        await base44.functions.invoke('sendOrderNotification', { order_id: order.id });
      } catch (e) {
        console.error('Order notification email failed:', e);
      }

      // Fire the server-side Purchase (Conversions API) now that the order and
      // its line items are persisted. The backend reads the trusted values from
      // the DB; this is a best-effort trigger that never blocks confirmation.
      notifyPurchase(order.id);
      ttNotifyPurchase(order.id);

      sessionStorage.removeItem(DRAFT_KEY);
      clearCart();
      setSuccessInfo({ payment_method: form.payment_method, total: grandTotal });
      setSuccess(order.order_number);
    } catch (err) {
      // Show a human message (the raw server text meant nothing to customers)
      // with a way out, and keep the technical reason in the console.
      console.error('Order submission failed:', err);
      const wa = siteSettings.whatsappNumber ? ` (WhatsApp ${siteSettings.whatsappNumber})` : '';
      setStockError(t(
        `We couldn't place your order just now. Please try again — your cart is saved. If it keeps happening, message us on WhatsApp${wa} and we'll take your order there.`,
        `ما قدرنا نسجّل طلبك هلّق. جرّبي مرة تانية — السلة محفوظة. إذا تكررت المشكلة، راسلينا على واتساب${wa} ومنسجّل الطلب هونيك.`
      ));
      window.scrollTo({ top: 0, behavior: 'smooth' });
    } finally {
      setSubmitting(false);
    }
  }

  if (success) {
    return (
      <>
        <ScrollToTop trigger={success} />
        <div className="min-h-[70vh] flex flex-col items-center justify-center gap-4 px-4 text-center">
          <CheckCircle2 className="w-14 h-14 text-green-500 animate-in zoom-in duration-500" />
          <h2 className="text-2xl font-heading font-bold text-foreground">{t('Order Placed!', 'تم تقديم طلبك!')}</h2>
          <p className="text-muted-foreground">{t('Your order number is', 'رقم طلبك هو')} <strong className="text-primary text-lg">{success}</strong></p>
          {successInfo?.payment_method === 'Whish' ? (
            <div className="w-full max-w-sm rounded-2xl border border-primary/30 bg-card p-5 text-start space-y-3 shadow-sm" dir={lang === 'ar' ? 'rtl' : 'ltr'}>
              <p className="font-semibold text-foreground text-center">{t('Pay by Whish to confirm your order', 'ادفعي عبر Whish لتأكيد الطلب')}</p>
              <img src="/whish-qr.jpg" alt="Whish QR code" className="w-48 h-48 mx-auto rounded-xl border border-border bg-white p-2" />
              <div className="text-sm space-y-1 text-center">
                <p>{t('Amount', 'المبلغ')}: <strong dir="ltr">${Number(successInfo.total || 0).toFixed(2)}</strong></p>
                <p>{t('Whish number', 'رقم Whish')}: <strong dir="ltr">{siteSettings.whishNumber}</strong></p>
                <p className="text-xs text-muted-foreground">{t('After paying, forward the Whish payment proof to this number on WhatsApp with your order number', 'بعد الدفع، ابعتي إثبات الدفع من Whish عالواتساب لنفس الرقم مع رقم الطلب')} <strong dir="ltr">{success}</strong></p>
              </div>
              <a href={waLink(siteSettings.whishNumber, whishWhatsappText({ orderNumber: success, total: successInfo.total, lang }))}
                target="_blank" rel="noopener noreferrer"
                className="w-full min-h-[44px] rounded-xl bg-[#25D366] text-white text-sm font-semibold inline-flex items-center justify-center">
                {t('I paid — send proof on WhatsApp', 'دفعت — ابعتي الإثبات عالواتساب')}
              </a>
              <p className="text-xs text-muted-foreground text-center">{t('We prepare and send your order as soon as we receive the payment.', 'منحضّر ومنبعت الطلب أول ما توصلنا الدفعة.')}</p>
            </div>
          ) : successInfo?.payment_method === CARD_LINK_METHOD ? (
            <div className="w-full max-w-sm rounded-2xl border border-primary/30 bg-card p-5 text-center space-y-3 shadow-sm" dir={lang === 'ar' ? 'rtl' : 'ltr'}>
              <p className="font-semibold text-foreground">💳 {t('Pay by card — we’ll send you a secure link', 'الدفع بالبطاقة — منبعتلك رابط آمن')}</p>
              <p className="text-sm text-muted-foreground">
                {t('Message us on WhatsApp and we’ll send a card payment link for', 'ابعتيلنا عالواتساب ومنبعتلك رابط دفع بالبطاقة بقيمة')} <strong dir="ltr">${Number(successInfo.total || 0).toFixed(2)}</strong>.
                {' '}{t('Works with any Visa or Mastercard, from anywhere in the world.', 'بيمشي مع أي Visa أو Mastercard ومن أي بلد.')}
              </p>
              <a href={waLink(siteSettings.whishNumber, cardLinkWhatsappText({ orderNumber: success, total: successInfo.total, lang }))}
                target="_blank" rel="noopener noreferrer"
                className="w-full min-h-[44px] rounded-xl bg-[#25D366] text-white text-sm font-semibold inline-flex items-center justify-center">
                {t('Get my payment link on WhatsApp', 'بدي رابط الدفع عالواتساب')}
              </a>
              <p className="text-xs text-muted-foreground">{t('We prepare and send your order as soon as the payment goes through.', 'منحضّر ومنبعت الطلب أول ما تمر الدفعة.')}</p>
            </div>
          ) : (
            <p className="text-sm text-muted-foreground">{t('We\'ll deliver Cash on Delivery. Track your order below.', 'سيتم التوصيل بالدفع عند الاستلام.')}</p>
          )}
          {accountStatus === 'created' && (
            <p className="text-sm text-primary bg-primary/10 rounded-xl px-4 py-2 max-w-md">
              {t('Your account was created! We emailed you a verification code — use it the first time you log in to track all your orders.', 'تم إنشاء حسابك! أرسلنا رمز تحقق إلى بريدك الإلكتروني — استخدميه عند تسجيل الدخول لأول مرة لتتبع جميع طلباتك.')}
            </p>
          )}
          {accountStatus === 'existing' && (
            <p className="text-sm text-muted-foreground bg-muted rounded-xl px-4 py-2 max-w-md">
              {t('An account with this email already exists — log in to see this order in your history.', 'يوجد حساب بهذا البريد الإلكتروني — سجلي الدخول لرؤية هذا الطلب في سجل طلباتك.')}
            </p>
          )}
          <div className="flex gap-3">
            <button onClick={() => navigate('/track')} className="px-5 py-2.5 border border-border rounded-full text-sm font-medium hover:bg-muted">
              {t('Track Order', 'تتبع الطلب')}
            </button>
            <button onClick={() => navigate('/shop')} className="px-5 py-2.5 bg-primary text-primary-foreground rounded-full text-sm font-semibold">
              {t('Continue Shopping', 'تابع التسوق')}
            </button>
          </div>
        </div>
      </>
    );
  }

  // Show a skeleton while the cart rehydrates from localStorage — prevents a
  // false empty-cart redirect on a hard page reload with persisted items.
  if (!isHydrated) {
    return (
      <div className="min-h-screen bg-background flex items-center justify-center">
        <div className="w-8 h-8 border-4 border-muted border-t-primary rounded-full animate-spin" />
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-background">
      {/* Signed-in indicator with membership */}
      {currentUser && (
        <div className="bg-primary/5 border-b border-border px-4 py-4 sticky top-0 z-10">
          <div className="max-w-3xl mx-auto flex items-center justify-between gap-4">
            <div className="flex items-center gap-2">
              <span className="text-xs text-muted-foreground">{t('Signed in as', 'تم تسجيل الدخول باسم')}</span>
              <span className="font-semibold text-foreground">{currentUser.full_name || currentUser.email}</span>
              {customer && (
                <>
                  <span className="text-xs text-muted-foreground">•</span>
                  <span className={`text-xs font-bold px-2 py-0.5 rounded-full ${
                    customer.current_tier === 'Gold' ? 'bg-yellow-100 text-yellow-800' :
                    customer.current_tier === 'Silver' ? 'bg-slate-100 text-slate-800' :
                    'bg-orange-100 text-orange-800'
                  }`}>
                    {customer.current_tier} {t('Member', 'العضو')}
                  </span>
                  <span className="text-xs text-muted-foreground">
                    {memberDiscount > 0 && `• ${memberDiscount}% ${t('discount', 'خصم')}`}
                    {customer.free_delivery_credits_remaining > 0 && ` • ${customer.free_delivery_credits_remaining} ${t('free deliveries', 'توصيلات مجانية')}`}
                  </span>
                </>
              )}
            </div>
            <Link to="/account" className="text-xs text-primary hover:underline">{t('Edit Profile', 'تعديل الملف الشخصي')}</Link>
          </div>
        </div>
      )}

      <div className="max-w-3xl mx-auto px-4 py-8">
        <div className="flex items-center justify-between gap-3 mb-6">
          <h1 className="text-2xl font-heading font-bold text-foreground shrink-0 whitespace-nowrap">{t('Checkout', 'إتمام الطلب')}</h1>
          <button onClick={() => navigate('/cart')}
            className="text-xs sm:text-sm font-medium text-primary hover:underline flex items-center gap-1 text-end">
            {t('← Edit cart (your details are saved)', '← عدّل السلة (معلوماتك محفوظة)')}
          </button>
        </div>
        <div className="grid md:grid-cols-[1fr_320px] gap-6">
          <form onSubmit={handleSubmit} className="space-y-4">
            {stockError && (
              <div className="bg-destructive/10 border border-destructive/30 rounded-2xl p-4 flex gap-3">
                <div className="text-destructive text-sm">{stockError}</div>
              </div>
            )}

            <div className="bg-card border border-border rounded-2xl p-5 space-y-3">
              <h2 className="font-semibold text-foreground text-sm">{t('Contact Info', 'معلومات التواصل')}</h2>
              {[
                { k: 'customer_name', label: t('Full Name *', 'الاسم الكامل *'), required: true, autoComplete: 'name' },
                { k: 'customer_phone', label: t('Phone *', 'الهاتف *'), required: true, type: 'tel', inputMode: 'tel', autoComplete: 'tel-national' },
                { k: 'customer_email', label: t('Email Address (optional)', 'عنوان البريد الإلكتروني (اختياري)'), required: false, type: 'email', inputMode: 'email', autoComplete: 'email', readOnly: !!currentUser },
              ].map(({ k, label, required, type, inputMode, autoComplete, readOnly }) => (
                <div key={k}>
                  <label className="text-xs text-muted-foreground block mb-1">{label}</label>
                  {k === 'customer_phone' ? (
                    <div className="flex items-center rounded-xl border border-input bg-background min-h-[44px]">
                      <CountryCodeSelect value={phoneCountry} onChange={(iso) => { setPhoneCountry(iso); setPhoneError(''); }} />
                      <input
                        id="checkout-phone"
                        required={required}
                        type="tel"
                        inputMode="tel"
                        autoComplete={autoComplete}
                        dir="ltr"
                        value={String(form[k] || '').replace(new RegExp(`^\\+?${activeCountry.dial}`), '')}
                        onFocus={focusFieldIntoView}
                        onChange={e => {
                          // Keep digits only — but NOT the trunk-zero strip, so a
                          // Lebanese customer typing 03... sees their leading 0.
                          // A pasted/autofilled +961… is reduced to the national
                          // number (it used to be cut to 9 digits and rejected).
                          const raw = cleanPhoneInput(e.target.value, activeCountry);
                          setF(k, raw);
                          setPhoneError('');
                        }}
                        className="w-full px-3 py-2.5 bg-transparent text-sm min-h-[44px]"
                      />
                    </div>
                  ) : (
                    <input 
                      id={`checkout-${k}`}
                      required={required}
                      type={type || 'text'}
                      inputMode={inputMode}
                      autoComplete={autoComplete}
                      readOnly={readOnly}
                      value={form[k]}
                      onFocus={focusFieldIntoView}
                      onChange={e => { setF(k, e.target.value); if (k === 'customer_phone') setPhoneError(''); }}
                      className={`w-full px-3 py-2.5 rounded-xl border border-input bg-background text-sm min-h-[44px] ${readOnly ? 'bg-muted text-muted-foreground cursor-not-allowed' : ''}`}
                    />
                  )}
                  {k === 'customer_email' && emailError && (
                    <p className="text-xs text-destructive mt-1">{emailError}</p>
                  )}
                  {k === 'customer_phone' && phoneError && (
                    <p className="text-xs text-destructive mt-1">{phoneError}</p>
                  )}
                </div>
              ))}

              {/* Foreign number → courier needs WhatsApp or a Lebanese fallback */}
              {activeCountry.iso !== 'LB' && (
                <div className="rounded-xl border border-primary/25 bg-primary/5 p-3 space-y-2.5">
                  <label className="flex items-start gap-2 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={phoneHasWhatsApp}
                      onChange={(e) => setPhoneHasWhatsApp(e.target.checked)}
                      className="rounded mt-0.5"
                    />
                    <span className="text-xs text-foreground">
                      {t('This number has WhatsApp — my order can be confirmed there', 'هذا الرقم يتوفر على واتساب — يمكن تأكيد طلبي عليه')}
                    </span>
                  </label>
                  <div>
                    <label className="text-xs text-muted-foreground block mb-1">
                      {t('Lebanese number for the delivery courier (optional)', 'رقم لبناني لشركة التوصيل (اختياري)')}
                    </label>
                    <div className="flex items-center rounded-xl border border-input bg-background min-h-[44px]">
                      <span className="px-3 text-sm text-muted-foreground border-r border-border" dir="ltr">+961</span>
                      <input
                        type="tel"
                        inputMode="tel"
                        dir="ltr"
                        value={altLebanesePhone}
                        onChange={(e) => { setAltLebanesePhone(cleanPhoneInput(e.target.value, { iso: 'LB', dial: '961' })); setPhoneError(''); }}
                        onFocus={focusFieldIntoView}
                        placeholder="7x xxx xxx"
                        className="w-full px-3 py-2.5 bg-transparent text-sm min-h-[44px]"
                      />
                    </div>
                    <p className="text-[11px] text-muted-foreground mt-1">
                      {t('Our courier delivers inside Lebanon and may need a local number to reach you.', 'شركة التوصيل تعمل داخل لبنان وقد تحتاج رقماً محلياً للتواصل معك.')}
                    </p>
                  </div>
                </div>
              )}

              {/* Guest account creation option */}
              {!currentUser && (
                <div className="border-t border-border pt-3 space-y-2.5">
                  <label className="flex items-center gap-2 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={createAccount}
                      onChange={(e) => setCreateAccount(e.target.checked)}
                      className="rounded"
                    />
                    <span className="text-xs text-muted-foreground">
                      {t('Create an account to track my orders', 'إنشاء حساب لتتبع طلباتي')}
                    </span>
                  </label>
                  {createAccount && (
                    <div className="space-y-2">
                      {!form.customer_email?.trim() && (
                        <p className="text-[11px] text-amber-700">
                          {t('Add your email address above — it becomes your login.', 'أضيفي بريدك الإلكتروني أعلاه — سيصبح اسم تسجيل الدخول.')}
                        </p>
                      )}
                      <div>
                        <label className="text-xs text-muted-foreground block mb-1">{t('Choose a password *', 'اختاري كلمة مرور *')}</label>
                        <input
                          id="checkout-account-password"
                          type="password"
                          autoComplete="new-password"
                          value={accountPassword}
                          onChange={(e) => { setAccountPassword(e.target.value); setAccountPasswordError(''); }}
                          onFocus={focusFieldIntoView}
                          placeholder={t('At least 8 characters', '8 أحرف على الأقل')}
                          className="w-full px-3 py-2.5 rounded-xl border border-input bg-background text-sm min-h-[44px]"
                        />
                        {accountPasswordError && <p className="text-xs text-destructive mt-1">{accountPasswordError}</p>}
                        <p className="text-[11px] text-muted-foreground mt-1">
                          {t('We\'ll email you a verification code to activate your account after checkout.', 'سنرسل لك رمز تحقق بالبريد الإلكتروني لتفعيل حسابك بعد إتمام الطلب.')}
                        </p>
                      </div>
                    </div>
                  )}
                </div>
              )}
            </div>

            <div className="bg-card border border-border rounded-2xl p-5 space-y-3">
              <h2 className="font-semibold text-foreground text-sm">{t('Delivery Address', 'عنوان التوصيل')}</h2>
              <div>
                <label className="text-xs text-muted-foreground block mb-1">{t('Shipping Zone *', 'منطقة الشحن *')}</label>
                <select required value={form.shipping_zone_id} onFocus={focusFieldIntoView} onChange={e => setF('shipping_zone_id', e.target.value)}
                  className="w-full px-3 py-2 rounded-xl border border-input bg-background text-sm">
                  <option value="">-- {t('Select a zone', 'اختر منطقة')} --</option>
                  {shippingZones.map(z => (
                    <option key={z.id} value={z.id}>
                      {lang === 'ar' ? (z.area_name_ar || z.area_name) : z.area_name} {z.is_catchall ? t('(Other areas)', '(مناطق أخرى)') : ''}
                    </option>
                  ))}
                </select>
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="text-xs text-muted-foreground block mb-1">{t('City *', 'المدينة *')}</label>
                  <select id="checkout-city" value={form.city} onFocus={focusFieldIntoView} onChange={e => { setF('city', e.target.value); if (addressErrorField === 'city') setAddressError(''); }}
                    className="w-full px-3 py-2 rounded-xl border border-input bg-background text-sm">
                    <option value="">--</option>
                    {CITIES.map(c => <option key={c}>{c}</option>)}
                  </select>
                  {addressErrorField === 'city' && addressError && (
                    <p className="text-xs text-destructive mt-1">{addressError}</p>
                  )}
                </div>
                <div>
                  <label className="text-xs text-muted-foreground block mb-1">{t('District', 'المنطقة')}</label>
                  <input value={form.district} onFocus={focusFieldIntoView} onChange={e => setF('district', e.target.value)}
                    className="w-full px-3 py-2.5 rounded-xl border border-input bg-background text-sm" placeholder={t('Optional', 'اختياري')} />
                </div>
              </div>
              {[
                { k: 'street', label: t('Street / area *', 'الشارع / المنطقة *'), autoComplete: 'street-address' },
                { k: 'building', label: t('Building', 'البناية'), autoComplete: 'address-level2' },
                { k: 'floor', label: t('Floor (optional)', 'الطابق (اختياري)') },
                { k: 'landmark', label: t('Landmark (optional)', 'علامة مميزة (اختياري)') },
              ].map(({ k, label, autoComplete }) => (
                <div key={k}>
                  <label className="text-xs text-muted-foreground block mb-1">{label}</label>
                  <input id={`checkout-${k}`} value={form[k]} onFocus={focusFieldIntoView} onChange={e => { setF(k, e.target.value); if (k === 'street' && addressErrorField === 'street') setAddressError(''); }} autoComplete={autoComplete}
                    className="w-full px-3 py-2.5 rounded-xl border border-input bg-background text-sm min-h-[44px]" />
                  {k === 'street' && addressErrorField === 'street' && addressError && (
                    <p className="text-xs text-destructive mt-1">{addressError}</p>
                  )}
                </div>
              ))}
            </div>

            <div className="bg-card border border-border rounded-2xl p-5 space-y-3">
              <div className="flex items-center justify-between">
                <h2 className="font-semibold text-foreground text-sm">{t('Payment', 'الدفع')}</h2>
                {currentUser?.preferred_payment && form.payment_method === currentUser.preferred_payment && (
                  <span className="text-xs text-primary bg-primary/10 px-2 py-0.5 rounded-full">
                    {t('Saved preference', 'طريقة محفوظة')}
                  </span>
                )}
              </div>
              {enabledMethods.length === 0 ? (
                <p className="text-sm text-muted-foreground">{t('No payment methods available.', 'لا توجد طرق دفع متاحة.')}</p>
              ) : (
                <div className="flex gap-3 flex-wrap">
                  {enabledMethods.map(m => (
                    <button type="button" key={m.key} onClick={() => setF('payment_method', m.key)}
                      className={`flex-1 py-2.5 rounded-xl border text-sm font-medium transition-colors min-w-[120px]
                        ${form.payment_method === m.key ? 'border-primary bg-primary/10 text-primary' : 'border-border text-muted-foreground hover:bg-muted'}`}>
                      {m.key === 'Whish' ? t('Whish (pay now)', 'Whish (ادفعي هلّق)') : m.label}
                    </button>
                  ))}
                </div>
              )}
              {form.payment_method === CARD_LINK_METHOD && (
                <p className="text-xs text-muted-foreground bg-muted/50 rounded-xl px-3 py-2">
                  {t('Paying from abroad or prefer a card? Place your order and message us on WhatsApp — we’ll send you a secure Visa/Mastercard payment link. We send the order once it’s paid.',
                    'عم تدفعي من برّا أو بتفضّلي البطاقة؟ اطلبي وابعتيلنا عالواتساب — منبعتلك رابط دفع آمن بالـVisa/Mastercard، ومنبعت الطلب بعد الدفع.')}
                </p>
              )}
              {form.payment_method === 'Whish' && (
                <p className="text-xs text-muted-foreground bg-muted/50 rounded-xl px-3 py-2">
                  {t('Perfect for sending a gift straight to someone: after you place the order we show our Whish QR code and number. We send the order once the payment arrives — nothing to pay on delivery.',
                    'مناسب إذا بدّك تبعتي الهدية مباشرة لحدا: بعد الطلب منورجيكي رمز Whish والرقم، ومنبعت الطلب أول ما توصل الدفعة — ما في شي تدفعيه عند التسليم.')}
                </p>
              )}
            </div>

            {/* Gift options */}
            <div className="bg-card border border-border rounded-2xl p-5 space-y-3">
              <label className="flex items-center gap-2 cursor-pointer">
                <input
                  type="checkbox"
                  checked={gift.is_gift}
                  onChange={e => setGiftField('is_gift', e.target.checked)}
                  className="rounded"
                />
                <span className="font-semibold text-foreground text-sm flex items-center gap-1.5">
                  <Gift className="w-4 h-4 text-primary" /> {t('This is a gift', 'هذا هدية')}
                </span>
              </label>

              {gift.is_gift && (
                <div className="space-y-3 pl-1 border-l-2 border-primary/20 ml-1">
                  <div className="pl-3 space-y-3">
                    <div className="space-y-2" role="radiogroup" aria-label={t('Packaging', 'التغليف')}>
                      {[
                        { key: 'wrap', en: 'Gift wrapping — kraft paper, ribbon & gift sticker', ar: 'تغليف هدية — ورق كرافت، شريطة وستيكر', price: t('Free', 'مجاناً') },
                        { key: 'box', en: 'Premium gift box — kraft box, tissue & satin ribbon', ar: 'علبة هدية مميزة — علبة كرافت، ورق حرير وشريطة ساتان',
                          price: postDiscountSubtotal >= Number(siteSettings.giftBoxFreeOver || 60)
                            ? t('Free', 'مجاناً')
                            : `+$${Number(siteSettings.giftBoxFee ?? 1).toFixed(2)} · ${t('free over', 'مجاناً فوق')} $${Number(siteSettings.giftBoxFreeOver || 60)}` },
                        { key: 'none', en: 'No wrapping', ar: 'بدون تغليف', price: '' },
                      ].map(o => (
                        <label key={o.key} className={`flex items-start gap-2 cursor-pointer rounded-xl border px-3 py-2 ${packaging === o.key ? 'border-primary bg-primary/5' : 'border-border'}`}>
                          <input type="radio" name="gift-packaging" checked={packaging === o.key} onChange={() => setPackaging(o.key)} className="mt-0.5" />
                          <span className="flex-1 text-sm text-foreground">{lang === 'ar' ? o.ar : o.en}</span>
                          {o.price && <span className="text-xs font-semibold text-primary whitespace-nowrap">{o.price}</span>}
                        </label>
                      ))}
                    </div>

                    <label className="flex items-center gap-2 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={gift.hide_invoice_price}
                        onChange={e => setGiftField('hide_invoice_price', e.target.checked)}
                        className="rounded"
                      />
                      <span className="text-sm text-foreground">{t('Hide prices on the packing slip / invoice', 'إخفاء الأسعار في إيصال الطلب')}</span>
                    </label>

                    <div>
                      <label className="text-xs text-muted-foreground block mb-1">{t('Gift message (optional)', 'رسالة الهدية (اختياري)')}</label>
                      <textarea
                        value={gift.gift_message}
                        maxLength={GIFT_MSG_MAX}
                        onChange={e => setGiftField('gift_message', e.target.value.slice(0, GIFT_MSG_MAX))}
                        rows={3}
                        placeholder={t('Write a personal note to the recipient…', 'اكتب رسالة شخصية للمستلم…')}
                        className="w-full px-3 py-2.5 rounded-xl border border-input bg-background text-sm resize-none"
                      />
                      <p className="text-xs text-muted-foreground mt-1 text-right">
                        {gift.gift_message.length}/{GIFT_MSG_MAX}
                      </p>
                      <p className="text-xs text-muted-foreground">{t('We hand-write it on a gift card — free.', 'منكتبها بخط اليد على كرت هدية — مجاناً.')}</p>
                    </div>

                    <label className="flex items-center gap-2 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={gift.send_to_someone}
                        onChange={e => setGiftField('send_to_someone', e.target.checked)}
                        className="rounded"
                      />
                      <span className="text-sm text-foreground">{t('Send it directly to someone else', 'ابعتيها مباشرة لشخص تاني')}</span>
                    </label>
                    {gift.send_to_someone && (
                      <div className="space-y-2">
                        <div className="rounded-xl bg-primary/5 border border-primary/20 px-3 py-3 space-y-2 text-sm">
                          <p className="font-semibold text-foreground">💌 {t('We’ll deliver it to your loved one for you', 'منوصّلها لحبايبك عنك')}</p>
                          <p className="text-xs text-muted-foreground">{t('Gift-wrapped, with your message, and no prices anywhere in the package. Use their address above.', 'مغلّفة، مع رسالتك، وبدون أي سعر بالطرد. حطّي عنوانهم فوق.')}</p>
                          <p className="text-xs font-semibold text-foreground">{t('So they have nothing to pay at the door, pay ahead:', 'حتى ما يدفعوا شي عند الباب، ادفعي مسبقاً:')}</p>
                          <ul className="text-xs text-muted-foreground space-y-1">
                            {siteSettings.paymentWhishEnabled && (
                              <li>📱 <button type="button" className="underline text-primary" onClick={() => setF('payment_method', 'Whish')}>{t('Whish Money', 'Whish Money')}</button> — {t('scan our QR code right after ordering', 'امسحي رمز QR بعد الطلب مباشرة')}</li>
                            )}
                            {siteSettings.paymentCardLinkEnabled && (
                              <li>💳 <button type="button" className="underline text-primary" onClick={() => setF('payment_method', CARD_LINK_METHOD)}>{t('Visa / Mastercard', 'Visa / Mastercard')}</button> — {t('we send you a secure payment link on WhatsApp (great from abroad 🌍)', 'منبعتلك رابط دفع آمن عالواتساب (ممتاز إذا برّا لبنان 🌍)')}</li>
                            )}
                            <li>💵 {t('Or cash on delivery, paid by the recipient', 'أو الدفع عند الاستلام من المستلم')}</li>
                          </ul>
                        </div>
                        <input value={gift.recipient_name} onChange={e => setGiftField('recipient_name', e.target.value.slice(0, 80))}
                          placeholder={t('Recipient’s name', 'اسم المستلم')}
                          className="w-full px-3 py-2.5 rounded-xl border border-input bg-background text-sm" />
                        <input value={gift.recipient_phone} onChange={e => setGiftField('recipient_phone', e.target.value.slice(0, 30))}
                          inputMode="tel" placeholder={t('Recipient’s phone (for the driver)', 'رقم المستلم (للسائق)')}
                          className="w-full px-3 py-2.5 rounded-xl border border-input bg-background text-sm" dir="ltr" />
                      </div>
                    )}
                  </div>
                </div>
              )}
            </div>

            <div className="bg-card border border-border rounded-2xl p-5">
              <label className="text-xs text-muted-foreground block mb-1">{t('Order Notes (optional)', 'ملاحظات الطلب (اختياري)')}</label>
              <textarea value={form.notes} onChange={e => setF('notes', e.target.value)} rows={2}
                onFocus={focusFieldIntoView}
                className="w-full px-3 py-2.5 rounded-xl border border-input bg-background text-sm resize-none" />
            </div>

            <div className="bg-primary/5 border border-primary/20 rounded-2xl p-4">
              <p className="text-xs text-muted-foreground mb-1">{t('Delivery fee', 'رسوم التوصيل')}</p>
              <p className="text-sm font-semibold text-foreground">
                {form.shipping_zone_id
                  ? `$${effectiveDelivery.toFixed(2)}`
                  : t('Calculated at checkout after zone selection', 'تُحتسب بعد اختيار المنطقة')}
              </p>
            </div>

            <button type="submit" disabled={submitting}
              className="w-full py-4 bg-primary text-primary-foreground rounded-2xl font-bold text-sm flex items-center justify-center gap-2 disabled:opacity-50 hover:bg-primary/90 transition-colors shadow-sm">
              {submitting ? <div className="w-4 h-4 border-2 border-white/40 border-t-white rounded-full animate-spin" /> : <ShoppingBag className="w-4 h-4" />}
              {t('Place order —', 'أكّدي الطلب —')} ${grandTotal.toFixed(2)}
            </button>
            {siteSettings.whatsappNumber && (
              <a
                href={`https://wa.me/${String(siteSettings.whatsappNumber).replace(/\D/g, '')}?text=${encodeURIComponent(t('I want to place this order on WhatsApp.', 'أريد تأكيد هذا الطلب عبر واتساب.'))}`}
                target="_blank"
                rel="noopener"
                className="inline-flex min-h-[44px] items-center gap-1.5 text-sm text-primary"
              >
                {t('Order on WhatsApp instead', 'اطلب عبر واتساب بدلاً من ذلك')}
              </a>
            )}
          </form>

          {/* Order summary */}
          <div className="space-y-3">
            <div className="bg-card border border-border rounded-2xl p-5 space-y-3 sticky top-24">
              <h2 className="font-semibold text-foreground text-sm">{t('Order Summary', 'ملخص الطلب')}</h2>
              {items.map((item, i) => {
                const name = lang === 'ar' ? (item.product.name_ar || item.product.name) : item.product.name;
                return (
                  <div key={i} className="flex justify-between text-sm gap-2">
                    <span className="text-muted-foreground line-clamp-1 flex-1">{name} ×{item.quantity}</span>
                    <span className="font-semibold shrink-0">${(Number(item.price) * item.quantity).toFixed(2)}</span>
                  </div>
                );
              })}
              {/* Promo code input */}
              <div className="pt-2 border-t border-border">
                {promoCode ? (
                  <div className="flex items-center gap-2 bg-green-50 border border-green-200 rounded-xl px-3 py-2">
                    <Tag className="w-4 h-4 text-green-700 shrink-0" />
                    <div className="flex-1">
                      <p className="text-xs font-bold text-green-800">{promoCode.code} applied!</p>
                      <p className="text-xs text-green-700">
                        {promoCode.type === 'free_shipping' ? t('Free shipping', 'شحن مجاني') : `-$${promoDiscount.toFixed(2)}`}
                      </p>
                    </div>
                    <button onClick={removePromo} className="text-green-700 hover:text-green-900"><X className="w-4 h-4" /></button>
                  </div>
                ) : (
                  <div className="space-y-1.5">
                    <label className="text-xs text-muted-foreground">{t('Promo Code', 'رمز ترويجي')}</label>
                    <div className="flex gap-2">
                      <input value={promoInput} onChange={e => setPromoInput(e.target.value)}
                        onKeyDown={e => e.key === 'Enter' && handleApplyPromo()}
                        placeholder={t('Enter code', 'أدخل الرمز')}
                        className="flex-1 px-3 py-2 rounded-xl border border-input bg-background text-sm" />
                      <button onClick={handleApplyPromo} disabled={!promoInput.trim() || promoLoading}
                        className="px-3 py-2 bg-primary text-primary-foreground rounded-xl text-xs font-semibold disabled:opacity-50 flex items-center gap-1">
                        {promoLoading ? <Loader2 className="w-3 h-3 animate-spin" /> : t('Apply', 'تطبيق')}
                      </button>
                    </div>
                    {promoError && <p className="text-xs text-destructive">{promoError}</p>}
                  </div>
                )}
              </div>

              <div className="border-t border-border pt-2 space-y-1.5 text-sm">
                <div className="flex justify-between text-muted-foreground"><span>{t('Subtotal', 'المجموع الفرعي')}</span><span>${subtotal.toFixed(2)}</span></div>

                {/* Show member tier and discount */}
                {customer && memberDiscount > 0 && (
                  <div className="flex justify-between items-center">
                    <span className="text-primary flex items-center gap-1 font-medium">
                      <Gift className="w-3 h-3" /> {customer.current_tier} {t('Member Discount', 'خصم العضو')} ({memberDiscount}%)
                    </span>
                    <span className="text-primary font-bold">-${effectiveMemberDiscount.toFixed(2)}</span>
                  </div>
                )}

                {/* Show promo code discount */}
                {effectivePromoDiscount > 0 && (
                  <div className="flex justify-between text-green-700 font-medium">
                    <span>{t('Promo Code', 'رمز ترويجي')} ({promoCode?.code})</span>
                    <span>-${effectivePromoDiscount.toFixed(2)}</span>
                  </div>
                )}

                {gift.is_gift && gift.gift_box && (
                  <div className="flex justify-between text-muted-foreground">
                    <span>{t('Premium gift box', 'علبة هدية مميزة')}</span>
                    <span>{giftBoxAmount > 0 ? `$${giftBoxAmount.toFixed(2)}` : <span className="text-green-700 font-medium">{t('Free', 'مجاني')}</span>}</span>
                  </div>
                )}

                {/* Delivery with free shipping reason */}
                <div className="flex justify-between text-muted-foreground">
                  <span>{t('Delivery', 'التوصيل')}</span>
                  <span className="flex items-center gap-1">
                    {effectiveDelivery === 0 ? (
                      <span className="text-green-700 font-medium">
                        {isFreeShipping ? `${t('Free shipping', 'شحن مجاني')} (${t('promo', 'رمز')})` : `${t('Free', 'مجاني')} (${t('order over', 'طلب فوق')} $${freeShippingThreshold.toFixed(2)})`}
                      </span>
                    ) : !form.shipping_zone_id && shippingZones.length > 0 ? (
                      <span className="text-xs">{t('Choose your area', 'اختاري منطقتك')}</span>
                    ) : (
                      `$${effectiveDelivery.toFixed(2)}`
                    )}
                  </span>
                </div>

                {/* Free shipping progress (if not yet qualified and no promo/credit) */}
                {!qualifiesForThreshold && !isFreeShipping && !creditApplied && (
                  <div className="pt-2 border-t border-border">
                    <div className="flex justify-between items-center mb-1.5">
                      <span className="text-xs text-muted-foreground">{t('Free shipping threshold', 'حد الشحن المجاني')}</span>
                      <span className="text-xs font-semibold text-primary">
                        ${(freeShippingThreshold - postDiscountSubtotal).toFixed(2)} {t('more', 'أكثر')}
                      </span>
                    </div>
                    <div className="w-full h-2 bg-muted rounded-full overflow-hidden">
                      <div
                        className="h-full bg-primary transition-all duration-300"
                        style={{ width: `${Math.min((postDiscountSubtotal / freeShippingThreshold) * 100, 100)}%` }}
                      />
                    </div>
                  </div>
                )}

                <div className="flex justify-between font-bold text-foreground text-base">
                  <span>{t('Total', 'المجموع')}</span>
                  <span>${grandTotal.toFixed(2)}</span>
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
