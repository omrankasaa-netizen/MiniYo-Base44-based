import React, { useMemo, useEffect, useRef } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { trackSearch } from '@/lib/metaPixel';
import { ttSearch } from '@/lib/tiktokPixel';
import { useLang } from '@/contexts/LanguageContext';
import { useDiscounts } from '@/contexts/DiscountContext';
import { base44 } from '@/api/base44Client';
import { useQuery } from '@tanstack/react-query';
import ProductCard from '@/components/storefront/ProductCard';
import { buildImagesByProduct, normalizeImage } from '@/lib/imageFraming';
import { productAvailableQty } from '@/lib/inventory';
import { buildColorSwatches } from '@/lib/colorSwatches';
import {
  productSizeBucketsWithVariants,
  normalizeAge,
  genderMatchBuckets,
  availableSizeBuckets,
  availableAgeBuckets,
  availableGenderBuckets,
  SIZE_LABELS_AR,
  AGE_LABELS_AR,
  GENDER_LABELS_AR,
} from '@/lib/filterNormalize';
import { SlidersHorizontal, X, Search, ChevronDown, ChevronUp } from 'lucide-react';
import { productMatchesTags, isNewSeasonItem, tagLabel } from '@/lib/shopFilters';

const BASE_QUICK_RESET = { category: '', sub: '', gender: '', age: '', collection: '', sizes: '', mat: '', sale: '', stock: '', pmin: '', pmax: '', tag: '', view: '' };
const QUICK_SHOP_LINKS = [
  { key: 'newborn', en: 'Newborn', ar: 'حديثو الولادة', query: { ...BASE_QUICK_RESET, age: 'Newborn' } },
  { key: 'baby-girl', en: 'Baby Girl', ar: 'بنات بيبي', query: { ...BASE_QUICK_RESET, age: 'Baby', gender: 'Girls' } },
  { key: 'baby-boy', en: 'Baby Boy', ar: 'أولاد بيبي', query: { ...BASE_QUICK_RESET, age: 'Baby', gender: 'Boys' } },
  { key: 'toddler', en: 'Toddler', ar: 'تودلر', query: { ...BASE_QUICK_RESET, age: 'Toddler' } },
  { key: 'new-arrivals', en: 'New Arrivals', ar: 'وصولات جديدة', query: { ...BASE_QUICK_RESET, sort: 'new' } },
];

const MATERIAL_KEYWORDS = ['cotton', 'organic', 'muslin', 'linen', 'knit', 'fleece'];

// ── URL state helpers ──────────────────────────────────────────────────────────
function useUrlFilters() {
  const location = useLocation();
  const navigate = useNavigate();

  const params = useMemo(() => new URLSearchParams(location.search), [location.search]);

  function get(key, def = '') { return params.get(key) || def; }
  function getArr(key) { const v = params.get(key); return v ? v.split(',').filter(Boolean) : []; }

  function set(updates) {
    const p = new URLSearchParams(location.search);
    for (const [k, v] of Object.entries(updates)) {
      if (!v || (Array.isArray(v) && v.length === 0)) p.delete(k);
      else p.set(k, Array.isArray(v) ? v.join(',') : v);
    }
    navigate({ search: p.toString() }, { replace: true });
  }

  function clear() { navigate({ search: '' }, { replace: true }); }

  return { get, getArr, set, clear, params };
}

// ── Price slider ───────────────────────────────────────────────────────────────
function PriceSlider({ min, max, value, onChange }) {
  const [lo, hi] = value;
  return (
    <div className="space-y-2">
      <div className="flex justify-between text-xs text-muted-foreground">
        <span>${lo}</span><span>${hi}</span>
      </div>
      <div className="relative h-5 flex items-center">
        <div className="absolute left-0 right-0 h-1.5 bg-muted rounded-full" />
        <div className="absolute h-1.5 bg-primary rounded-full"
          style={{ left: `${((lo - min) / (max - min)) * 100}%`, right: `${((max - hi) / (max - min)) * 100}%` }} />
        <input type="range" min={min} max={max} value={lo}
          onChange={e => { const v = Math.min(Number(e.target.value), hi - 1); onChange([v, hi]); }}
          className="absolute w-full appearance-none bg-transparent cursor-pointer [&::-webkit-slider-thumb]:appearance-none [&::-webkit-slider-thumb]:w-4 [&::-webkit-slider-thumb]:h-4 [&::-webkit-slider-thumb]:rounded-full [&::-webkit-slider-thumb]:bg-primary [&::-webkit-slider-thumb]:border-2 [&::-webkit-slider-thumb]:border-white [&::-webkit-slider-thumb]:shadow-md" />
        <input type="range" min={min} max={max} value={hi}
          onChange={e => { const v = Math.max(Number(e.target.value), lo + 1); onChange([lo, v]); }}
          className="absolute w-full appearance-none bg-transparent cursor-pointer [&::-webkit-slider-thumb]:appearance-none [&::-webkit-slider-thumb]:w-4 [&::-webkit-slider-thumb]:h-4 [&::-webkit-slider-thumb]:rounded-full [&::-webkit-slider-thumb]:bg-primary [&::-webkit-slider-thumb]:border-2 [&::-webkit-slider-thumb]:border-white [&::-webkit-slider-thumb]:shadow-md" />
      </div>
    </div>
  );
}

// ── Collapsible filter section ─────────────────────────────────────────────────
function FilterSection({ title, children, defaultOpen = true }) {
  const [open, setOpen] = React.useState(defaultOpen);
  return (
    <div className="border-b border-border py-3 last:border-b-0">
      <button onClick={() => setOpen(o => !o)}
        className="w-full flex items-center justify-between text-sm font-semibold text-foreground pb-2">
        {title}
        {open ? <ChevronUp className="w-4 h-4 text-muted-foreground" /> : <ChevronDown className="w-4 h-4 text-muted-foreground" />}
      </button>
      {open && <div className="space-y-1.5">{children}</div>}
    </div>
  );
}

function FilterChip({ label, onRemove }) {
  return (
    <span className="inline-flex items-center gap-1 bg-primary/10 text-primary text-xs px-2.5 py-1 rounded-full">
      {label}
      <button onClick={onRemove}><X className="w-3 h-3" /></button>
    </span>
  );
}

// ── Main ShopPage ──────────────────────────────────────────────────────────────
export default function ShopPage() {
  const { t, lang } = useLang();
  const { getDiscountedPrice, liveDiscounts = [] } = useDiscounts();
  const { get, getArr, set, clear } = useUrlFilters();
  const [mobileFilterOpen, setMobileFilterOpen] = React.useState(false);

  // URL-driven filter state
  const search = get('q');
  const filterCategory = get('category');
  const filterSubcategory = get('sub');
  const filterGender = get('gender');
  const filterAge = get('age');
  const filterSizes = getArr('sizes');
  const filterCollection = get('collection');
  const filterMaterials = getArr('mat');
  const filterTags = getArr('tag');
  const filterView = get('view');
  const filterOnSale = get('sale') === '1';
  const filterInStock = get('stock') === '1';
  const filterSort = get('sort', 'new');
  const filterPriceMin = parseInt(get('pmin', '0'));
  const filterPriceMax = parseInt(get('pmax', '500'));

  // Data fetching
  const { data: products = [], isLoading } = useQuery({
    queryKey: ['shop-products'],
    queryFn: () => base44.entities.Product.filter({ status: 'Active' }, '-created_date', 500),
  });

  const productIds = useMemo(() => products.map(p => p.id), [products]);

  const { data: images = [] } = useQuery({
    queryKey: ['shop-product-images', productIds.join(',')],
    // Full galleries (same pattern as GiftGuidePage), not just primary images:
    // the in-card photo carousel (arrows/swipe) needs every gallery image on
    // the shop grid, exactly like the home rails. imgMap below still derives
    // the primary image, so nothing else changes.
    queryFn: () => productIds.length === 0
      ? []
      : base44.entities.ProductImage.filter({ product_id: productIds }, 'sort_order'),
    enabled: products.length > 0,
    staleTime: 60_000,
  });

  const { data: variants = [] } = useQuery({
    queryKey: ['shop-variants'],
    queryFn: () => base44.entities.ProductVariant.list('-created_date', 3000),
    enabled: products.length > 0,
    staleTime: 60_000,
  });

  // Published reviews fetched ONCE at list level and grouped by product_id so
  // ProductCard ratings don't create N+1 queries.
  const { data: reviews = [] } = useQuery({
    queryKey: ['shop-reviews'],
    queryFn: () => base44.entities.Review.filter({ is_published: true }, '-created_date', 3000),
    staleTime: 60_000,
  });

  const ratingsByProduct = useMemo(() => {
    const m = {};
    for (const r of reviews) {
      if (!r.product_id) continue;
      if (!m[r.product_id]) m[r.product_id] = { sum: 0, count: 0 };
      m[r.product_id].sum += Number(r.rating) || 0;
      m[r.product_id].count += 1;
    }
    const out = {};
    for (const [pid, { sum, count }] of Object.entries(m)) {
      if (count > 0) out[pid] = { avg: sum / count, count };
    }
    return out;
  }, [reviews]);

  const { data: categories = [] } = useQuery({
    queryKey: ['categories'],
    // Fetch ALL categories, not just is_active: 25 of 31 categories are
    // currently flagged inactive in the DB (data issue, not merchandising
    // intent), and filtering here hides real departments (Bodysuits, Rompers,
    // Pyjama sets…) from the facet. The facet only lists categories that
    // actually hold products anyway.
    queryFn: () => base44.entities.Category.filter({}, 'sort_order', 100),
  });

  const { data: collections = [] } = useQuery({
    queryKey: ['collections'],
    queryFn: () => base44.entities.Collection.filter({ is_active: true }, 'name', 50),
  });

  // Build lookup maps: primary url + full ordered image list (with focal/crop)
  const imgMap = useMemo(() => {
    const m = {};
    for (const img of images) {
      const normalized = normalizeImage(img);
      if (!normalized) continue;
      if (!m[img.product_id] || img.is_primary) m[img.product_id] = normalized.url;
    }
    return m;
  }, [images]);

  const imagesByProduct = useMemo(() => buildImagesByProduct(images), [images]);

  const variantsByProduct = useMemo(() => {
    const m = {};
    for (const v of variants) { if (!m[v.product_id]) m[v.product_id] = []; m[v.product_id].push(v); }
    return m;
  }, [variants]);

  const catMap = useMemo(() => Object.fromEntries(categories.map(c => [c.id, c])), [categories]);
  // ?category= accepts a readable slug (/shop?category=rompers, used by the
  // sitemap and homepage links) or a category id (older links).
  const filterCategoryId = useMemo(
    () => (filterCategory ? (categories.find(c => c.slug === filterCategory)?.id || filterCategory) : ''),
    [filterCategory, categories],
  );
  const collectionMap = useMemo(() => Object.fromEntries(collections.map(c => [c.id, c])), [collections]);

  // Category facet: flat list of categories that actually have products.
  // The parent category rows no longer exist in the DB, so a parent/child tree
  // renders nothing (children were orphaned under missing parents). Products
  // point subcategory_id at the leaf categories, so match on either field and
  // count per category.
  const categoryFacet = useMemo(() => {
    const counts = {};
    for (const p of products) {
      if (p.category_id) counts[p.category_id] = (counts[p.category_id] || 0) + 1;
      if (p.subcategory_id && p.subcategory_id !== p.category_id) {
        counts[p.subcategory_id] = (counts[p.subcategory_id] || 0) + 1;
      }
    }
    return categories
      .map(c => ({ ...c, count: counts[c.id] || 0 }))
      .filter(c => c.count > 0)
      .sort((a, b) => (a.sort_order ?? 999) - (b.sort_order ?? 999) || a.name.localeCompare(b.name));
  }, [products, categories]);

  // Determine max price for slider
  const maxPrice = useMemo(() => {
    const m = Math.ceil(Math.max(...products.map(p => p.price_usd || 0), 100) / 10) * 10;
    return Math.min(m, 500);
  }, [products]);

  // Derive available filter options from NORMALIZED buckets (fixed logical
  // order, no ghost/empty buckets). Sizes are variant-aware: 8 winter products
  // have no `sizes` string and all purchasable sizes live on variant rows.
  const availableSizes = useMemo(() => availableSizeBuckets(products, variantsByProduct), [products, variantsByProduct]);
  const availableAges = useMemo(() => availableAgeBuckets(products), [products]);
  const availableGenders = useMemo(() => availableGenderBuckets(products), [products]);
  const availableMaterials = useMemo(() => {
    const found = new Set();
    for (const p of products) {
      const tags = String(p.tags || '').toLowerCase();
      MATERIAL_KEYWORDS.forEach((m) => {
        if (tags.includes(m)) found.add(m);
      });
    }
    return MATERIAL_KEYWORDS.filter((m) => found.has(m));
  }, [products]);

  // Enrich products with images and availability. availableStock subtracts
  // qty_reserved (via availableQty) so out-of-stock / in-stock filtering and the
  // ProductCard reflect what a new shopper can actually order, not raw on-hand.
  // colorSwatches feeds the card's color-dot row (2+ distinct colors only).
  const enriched = useMemo(() => products.map(p => {
    const pvs = variantsByProduct[p.id] || [];
    const availableStock = productAvailableQty(p, pvs);
    return { ...p, primaryImage: imgMap[p.id] || null, images: imagesByProduct[p.id] || [], availableStock, colorSwatches: buildColorSwatches(p, pvs) };
  }), [products, imgMap, imagesByProduct, variantsByProduct]);

  // Check if product is on sale
  function isOnSale(p) {
    if (p.compare_at_price_usd && p.compare_at_price_usd > p.price_usd) return true;
    const discounted = getDiscountedPrice(p);
    return discounted < p.price_usd;
  }

  // Apply all filters
  const filtered = useMemo(() => {
    let list = enriched.filter(p => {
      if (search) {
        const q = search.toLowerCase();
        if (!p.name?.toLowerCase().includes(q) && !(p.name_ar || '').includes(q) && !(p.sku || '').toLowerCase().includes(q)) return false;
      }
      if (filterCategory) {
        const isInCategory = p.category_id === filterCategoryId || p.subcategory_id === filterCategoryId;
        if (!isInCategory) return false;
      }
      if (filterSubcategory && p.subcategory_id !== filterSubcategory) return false;
      // Gender: Unisex products surface under both Girls and Boys.
      if (filterGender && !genderMatchBuckets(p.gender).includes(filterGender)) return false;
      // Age: raw "Baby" normalizes to Newborn; "Kids" is dropped.
      if (filterAge && normalizeAge(p.age_group) !== filterAge) return false;
      if (filterCollection) {
        const ids = (p.collection_ids || '').split(',').map(s => s.trim());
        if (!ids.includes(filterCollection) && p.collection_id !== filterCollection) return false;
      }
      if (filterSizes.length > 0) {
        // A product matches if ANY of its size tokens (product-level string OR
        // its variant rows) maps to a selected bucket.
        const pBuckets = productSizeBucketsWithVariants(p, variantsByProduct[p.id] || []);
        if (!filterSizes.some(s => pBuckets.includes(s))) return false;
      }
      if (filterMaterials.length > 0) {
        const tags = String(p.tags || '').toLowerCase();
        if (!filterMaterials.some((m) => tags.includes(m))) return false;
      }
      // Merchandising views from the home promo cards.
      if (filterView === 'new-season' && !isNewSeasonItem(p, isOnSale)) return false;
      if (filterTags.length > 0 && !productMatchesTags(p, filterTags)) return false;
      if (filterOnSale && !isOnSale(p)) return false;
      if (filterInStock && p.availableStock <= 0) return false;
      const effectivePrice = getDiscountedPrice(p);
      if (effectivePrice < filterPriceMin || effectivePrice > filterPriceMax) return false;
      return true;
    });

    // Sort
    switch (filterSort) {
      case 'price_asc': list = [...list].sort((a, b) => a.price_usd - b.price_usd); break;
      case 'price_desc': list = [...list].sort((a, b) => b.price_usd - a.price_usd); break;
      case 'featured': list = [...list].sort((a, b) => (b.is_featured ? 1 : 0) - (a.is_featured ? 1 : 0)); break;
      default: list = [...list].sort((a, b) => new Date(b.created_date) - new Date(a.created_date)); break;
    }
    return list;
  }, [enriched, search, filterCategory, filterCategoryId, filterSubcategory, filterGender, filterAge, filterCollection, filterSizes, filterMaterials, filterTags, filterView, filterOnSale, filterInStock, filterPriceMin, filterPriceMax, filterSort, liveDiscounts, variantsByProduct]);

  // Meta Pixel Search — fire when a search term settles (debounced so we don't
  // emit an event on every keystroke). Reports the matched result skus.
  const lastSearchFired = useRef('');
  useEffect(() => {
    const q = (search || '').trim();
    if (!q || q === lastSearchFired.current) return;
    const timer = setTimeout(() => {
      lastSearchFired.current = q;
      const resultSkus = filtered.slice(0, 20).map(p => p.sku || p.id);
      trackSearch(q, resultSkus);
      ttSearch(q, resultSkus);
    }, 700);
    return () => clearTimeout(timer);
  }, [search, filtered]);

  // Active filter chips
  const activeChips = useMemo(() => {
    const chips = [];
    if (search) chips.push({ label: `"${search}"`, key: 'q' });
    if (filterCategory) {
      const cat = catMap[filterCategoryId];
      chips.push({ label: `Category: ${cat ? (lang === 'ar' ? (cat.name_ar || cat.name) : cat.name) : filterCategory}`, key: 'category' });
    }
    if (filterSubcategory) {
      const cat = catMap[filterSubcategory];
      chips.push({ label: `Sub: ${cat ? (lang === 'ar' ? (cat.name_ar || cat.name) : cat.name) : filterSubcategory}`, key: 'sub' });
    }
    if (filterGender) chips.push({ label: lang === 'ar' ? (GENDER_LABELS_AR[filterGender] || filterGender) : filterGender, key: 'gender' });
    if (filterAge) chips.push({ label: lang === 'ar' ? (AGE_LABELS_AR[filterAge] || filterAge) : filterAge, key: 'age' });
    if (filterCollection) {
      const col = collectionMap[filterCollection];
      chips.push({ label: `Collection: ${col ? (lang === 'ar' ? (col.name_ar || col.name) : col.name) : filterCollection}`, key: 'collection' });
    }
    filterSizes.forEach(s => chips.push({ label: `${t('Size', 'المقاس')}: ${lang === 'ar' ? (SIZE_LABELS_AR[s] || s) : s}`, key: 'sizes', val: s, isArr: true }));
    filterMaterials.forEach((m) => chips.push({ label: `${t('Fabric', 'الخامة')}: ${m}`, key: 'mat', val: m, isArr: true }));
    if (filterOnSale) chips.push({ label: t('On Sale', 'تخفيضات'), key: 'sale' });
    if (filterInStock) chips.push({ label: t('In Stock', 'متوفر'), key: 'stock' });
    if (filterView === 'new-season') chips.push({ label: t('New Season Collection', 'مجموعة الموسم الجديد'), key: 'view' });
    filterTags.forEach((tg) => chips.push({ label: tagLabel(tg, lang), key: 'tag', val: tg, isArr: true }));
    if (filterPriceMin > 0 || filterPriceMax < maxPrice) chips.push({ label: `$${filterPriceMin}–$${filterPriceMax}`, key: 'price' });
    return chips;
  }, [search, filterCategory, filterSubcategory, filterGender, filterAge, filterCollection, filterSizes, filterMaterials, filterTags, filterView, filterOnSale, filterInStock, filterPriceMin, filterPriceMax, maxPrice, catMap, collectionMap, lang]);

  function removeChip(chip) {
    if (chip.isArr) {
      const arr = chip.key === 'mat' ? filterMaterials : chip.key === 'tag' ? filterTags : filterSizes;
      set({ [chip.key]: arr.filter(v => v !== chip.val) });
    } else if (chip.key === 'price') {
      set({ pmin: '', pmax: '' });
    } else {
      set({ [chip.key]: '' });
    }
  }

  // Shared filter panel content
  function FilterPanel() {
    return (
      <div className="space-y-0">
        {/* Category — flat list of categories that actually hold products
            (parent rows are gone from the DB, so a tree renders nothing) */}
        <FilterSection title={t('Category', 'الفئة')}>
          <div className="space-y-1">
            <button onClick={() => set({ category: '', sub: '' })}
              className={`w-full text-left text-sm px-2 py-1 rounded-lg transition-colors ${!filterCategory ? 'text-primary font-semibold' : 'text-muted-foreground hover:text-foreground hover:bg-muted'}`}>
              {t('All Categories', 'جميع الفئات')}
            </button>
            {categoryFacet.map(cat => (
              <button key={cat.id} onClick={() => set({ category: filterCategory === cat.id ? '' : cat.id, sub: '' })}
                className={`w-full text-left text-sm px-2 py-1 rounded-lg transition-colors flex items-center justify-between gap-2
                  ${filterCategory === cat.id ? 'text-primary font-semibold bg-primary/5' : 'text-foreground hover:bg-muted'}`}>
                <span className="min-w-0 truncate">{lang === 'ar' ? (cat.name_ar || cat.name) : cat.name}</span>
                <span className="text-xs text-muted-foreground shrink-0">{cat.count}</span>
              </button>
            ))}
          </div>
        </FilterSection>

        {/* Material/Fabric */}
        {availableMaterials.length > 0 && (
          <FilterSection title={t('Fabric', 'الخامة')} defaultOpen={false}>
            <div className="flex flex-wrap gap-1.5">
              {availableMaterials.map((m) => (
                <button
                  key={m}
                  onClick={() => set({ mat: filterMaterials.includes(m) ? filterMaterials.filter((x) => x !== m) : [...filterMaterials, m] })}
                  className={`text-xs px-2.5 py-1 rounded-full border transition-colors ${
                    filterMaterials.includes(m)
                      ? 'bg-primary text-primary-foreground border-primary'
                      : 'border-border text-muted-foreground hover:border-primary hover:text-primary'
                  }`}
                >
                  {m}
                </button>
              ))}
            </div>
          </FilterSection>
        )}

        {/* Gender (Girls / Boys only; Unisex surfaces under both) */}
        {availableGenders.length > 0 && (
          <FilterSection title={t('Gender', 'الجنس')}>
            {availableGenders.map(g => (
              <button key={g} onClick={() => set({ gender: filterGender === g ? '' : g })}
                className={`w-full text-left text-sm px-2 py-1 rounded-lg transition-colors ${filterGender === g ? 'text-primary font-semibold bg-primary/5' : 'text-muted-foreground hover:text-foreground hover:bg-muted'}`}>
                {t(g, GENDER_LABELS_AR[g] || g)}
              </button>
            ))}
          </FilterSection>
        )}

        {/* Age (Newborn / Baby / Toddler — honest mapping of catalog values) */}
        {availableAges.length > 0 && (
          <FilterSection title={t('Age Group', 'الفئة العمرية')}>
            {availableAges.map(a => (
              <button key={a} onClick={() => set({ age: filterAge === a ? '' : a })}
                className={`w-full text-left text-sm px-2 py-1 rounded-lg transition-colors ${filterAge === a ? 'text-primary font-semibold bg-primary/5' : 'text-muted-foreground hover:text-foreground hover:bg-muted'}`}>
                {t(a, AGE_LABELS_AR[a] || a)}
              </button>
            ))}
          </FilterSection>
        )}

        {/* Sizes (clean clothing buckets, fixed age order) */}
        {availableSizes.length > 0 && (
          <FilterSection title={t('Size', 'المقاس')}>
            <div className="flex flex-wrap gap-1.5">
              {availableSizes.map(s => (
                <button key={s} onClick={() => set({ sizes: filterSizes.includes(s) ? filterSizes.filter(x => x !== s) : [...filterSizes, s] })}
                  className={`text-xs px-2.5 py-1 rounded-full border transition-colors ${filterSizes.includes(s) ? 'bg-primary text-primary-foreground border-primary' : 'border-border text-muted-foreground hover:border-primary hover:text-primary'}`}>
                  {t(s, SIZE_LABELS_AR[s] || s)}
                </button>
              ))}
            </div>
          </FilterSection>
        )}

        {/* Price Range */}
        <FilterSection title={t('Price Range', 'نطاق السعر')}>
          <PriceSlider min={0} max={maxPrice}
            value={[filterPriceMin, filterPriceMax < filterPriceMin ? maxPrice : Math.min(filterPriceMax, maxPrice)]}
            onChange={([lo, hi]) => set({ pmin: lo > 0 ? lo : '', pmax: hi < maxPrice ? hi : '' })} />
        </FilterSection>

        {/* Collections */}
        {collections.length > 0 && (
          <FilterSection title={t('Collection', 'المجموعة')} defaultOpen={false}>
            <button onClick={() => set({ collection: '' })}
              className={`w-full text-left text-sm px-2 py-1 rounded-lg transition-colors ${!filterCollection ? 'text-primary font-semibold' : 'text-muted-foreground hover:text-foreground hover:bg-muted'}`}>
              {t('All', 'الكل')}
            </button>
            {collections.map(col => (
              <button key={col.id} onClick={() => set({ collection: filterCollection === col.id ? '' : col.id })}
                className={`w-full text-left text-sm px-2 py-1 rounded-lg transition-colors ${filterCollection === col.id ? 'text-primary font-semibold bg-primary/5' : 'text-foreground hover:bg-muted'}`}>
                {lang === 'ar' ? (col.name_ar || col.name) : col.name}
              </button>
            ))}
          </FilterSection>
        )}

        {/* Toggles */}
        <FilterSection title={t('More Filters', 'فلاتر أخرى')} defaultOpen={false}>
          <label className="flex items-center gap-2.5 cursor-pointer py-1 group">
            <div onClick={() => set({ sale: filterOnSale ? '' : '1' })}
              className={`w-9 h-5 rounded-full transition-colors cursor-pointer ${filterOnSale ? 'bg-primary' : 'bg-muted-foreground/30'}`}>
              <div className={`w-4 h-4 m-0.5 bg-white rounded-full shadow transition-transform ${filterOnSale ? 'translate-x-4' : ''}`} />
            </div>
            <span className="text-sm text-foreground">{t('On Sale only', 'التخفيضات فقط')}</span>
          </label>
          <label className="flex items-center gap-2.5 cursor-pointer py-1">
            <div onClick={() => set({ stock: filterInStock ? '' : '1' })}
              className={`w-9 h-5 rounded-full transition-colors cursor-pointer ${filterInStock ? 'bg-primary' : 'bg-muted-foreground/30'}`}>
              <div className={`w-4 h-4 m-0.5 bg-white rounded-full shadow transition-transform ${filterInStock ? 'translate-x-4' : ''}`} />
            </div>
            <span className="text-sm text-foreground">{t('In Stock only', 'المتوفر فقط')}</span>
          </label>
        </FilterSection>
      </div>
    );
  }

  const activeCatName = filterCategory && catMap[filterCategory]
    ? (lang === 'ar' ? (catMap[filterCategory].name_ar || catMap[filterCategory].name) : catMap[filterCategory].name)
    : null;
  // Promo-card landings get a merchandising title instead of a bare "Shop".
  const viewTitle = filterView === 'new-season'
    ? t('New Season Collection', 'مجموعة الموسم الجديد')
    : (filterTags.length === 1 ? tagLabel(filterTags[0], lang) : null);

  return (
    <div className="min-h-screen bg-background pb-24 lg:pb-0">
      <div className="max-w-7xl mx-auto px-4 sm:px-6 py-6">
        <div className="rounded-3xl border border-border bg-card px-4 sm:px-6 py-5 sm:py-6 mb-5">
          <h1 className="text-2xl sm:text-3xl font-heading font-bold text-foreground mb-1.5">
            {t('Soft, practical outfits for every stage', 'إطلالات ناعمة وعملية لكل مرحلة')}
          </h1>
          <p className="text-sm text-muted-foreground mb-4">
            {t('Filter by age, size, fabric, and category to find the right fit in minutes.', 'فلتر حسب العمر، المقاس، الخامة، والفئة للوصول للمناسب بسرعة.')}
          </p>
          <div className="flex flex-wrap gap-2">
            {QUICK_SHOP_LINKS.map((item) => (
              <button
                key={item.key}
                onClick={() => set({ ...item.query, q: '' })}
                className="min-h-[40px] px-3 rounded-xl border border-border text-xs sm:text-sm font-semibold text-foreground hover:border-primary/40 hover:bg-primary/5 transition-colors"
              >
                {lang === 'ar' ? item.ar : item.en}
              </button>
            ))}
          </div>
        </div>

        {/* Page header */}
        <div className="mb-5">
          <h1 className="text-2xl font-heading font-bold text-foreground">
            {activeCatName || viewTitle || t('Shop', 'المتجر')}
          </h1>
        </div>

        {/* Toolbar — flex-wrap + min-w-0 keep search / filter / sort inside the
            viewport on narrow phones (the sort select used to be pushed ~220px
            off-screen to the right, reading as a "shifted / cut off" page). */}
        <div className="flex flex-wrap items-center gap-2 sm:gap-3 mb-4">
          {/* Search */}
          <div className="flex items-center gap-2 bg-card border border-border rounded-xl px-3 py-2 flex-1 min-w-0 max-w-sm">
            <Search className="w-4 h-4 text-muted-foreground shrink-0" />
            <input value={search} onChange={e => set({ q: e.target.value })}
              placeholder={t('Search…', 'بحث…')}
              className="bg-transparent text-sm flex-1 min-w-0 outline-none text-foreground" />
            {search && <button onClick={() => set({ q: '' })}><X className="w-3.5 h-3.5 text-muted-foreground" /></button>}
          </div>

          {/* Mobile filter toggle */}
          <button onClick={() => setMobileFilterOpen(true)}
            className="lg:hidden flex items-center gap-1.5 bg-card border border-border rounded-xl px-3 py-2 text-sm text-foreground">
            <SlidersHorizontal className="w-4 h-4" />
            {t('Filter', 'فلتر')}
            {activeChips.length > 0 && (
              <span className="bg-primary text-primary-foreground rounded-full w-5 h-5 text-xs flex items-center justify-center">{activeChips.length}</span>
            )}
          </button>

          {/* Sort */}
          <div className="ml-auto flex items-center gap-2">
            <span className="text-sm text-muted-foreground hidden sm:block">{filtered.length} {t('items', 'منتج')}</span>
            <select value={filterSort} onChange={e => set({ sort: e.target.value })}
              className="bg-card border border-border rounded-xl px-3 py-2 text-sm text-foreground outline-none cursor-pointer max-w-[9rem] sm:max-w-none">
              <option value="new">{t('Newest', 'الأحدث')}</option>
              <option value="price_asc">{t('Price: Low → High', 'السعر: منخفض → عالٍ')}</option>
              <option value="price_desc">{t('Price: High → Low', 'السعر: عالٍ → منخفض')}</option>
              <option value="featured">{t('Featured', 'المميز')}</option>
            </select>
          </div>
        </div>

        {/* Active filter chips */}
        {activeChips.length > 0 && (
          <div className="flex flex-wrap gap-2 mb-4">
            {activeChips.map((chip, i) => (
              <FilterChip key={i} label={chip.label} onRemove={() => removeChip(chip)} />
            ))}
            <button onClick={clear} className="text-xs text-muted-foreground hover:text-destructive underline underline-offset-2">
              {t('Clear all', 'مسح الكل')}
            </button>
          </div>
        )}

        <div className="flex gap-6">
          {/* Desktop sidebar */}
          <aside className="hidden lg:block w-56 shrink-0">
            <div className="bg-card border border-border rounded-2xl p-4 sticky top-24">
              <div className="flex items-center justify-between mb-2">
                <h2 className="font-semibold text-sm text-foreground">{t('Filters', 'الفلاتر')}</h2>
                {activeChips.length > 0 && (
                  <button onClick={clear} className="text-xs text-muted-foreground hover:text-destructive">
                    {t('Clear', 'مسح')}
                  </button>
                )}
              </div>
              <FilterPanel />
            </div>
          </aside>

          {/* Grid */}
          <div className="flex-1 min-w-0">
            {isLoading ? (
              <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-3 xl:grid-cols-4 gap-4">
                {Array.from({ length: 12 }).map((_, i) => (
                  <div key={i} className="aspect-square bg-muted rounded-3xl animate-pulse" />
                ))}
              </div>
            ) : filtered.length === 0 ? (
              <div className="text-center py-20 text-muted-foreground">
                <SlidersHorizontal className="w-10 h-10 mx-auto mb-3 opacity-30" />
                <p className="text-sm">{t('No products found. Try clearing some filters.', 'لم يُعثر على منتجات. جرب إزالة بعض الفلاتر.')}</p>
                {activeChips.length > 0 && (
                  <button onClick={clear} className="mt-3 text-sm text-primary underline">{t('Clear all filters', 'مسح جميع الفلاتر')}</button>
                )}
              </div>
            ) : (
              <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-3 xl:grid-cols-4 gap-4">
                {filtered.map(p => <ProductCard key={p.id} product={p} rating={ratingsByProduct[p.id]} />)}
              </div>
            )}
          </div>
        </div>
      </div>

      <div className="lg:hidden fixed inset-x-0 bottom-3 z-40 px-4">
        <div className="rounded-2xl bg-card/95 backdrop-blur border border-border shadow-lg p-2 flex gap-2">
          <button
            onClick={() => setMobileFilterOpen(true)}
            className="flex-1 min-h-[44px] rounded-xl border border-border text-sm font-semibold text-foreground"
          >
            {t('Filters', 'الفلاتر')} ({activeChips.length})
          </button>
          <button
            onClick={() => set({ ...BASE_QUICK_RESET, sort: 'new', q: '' })}
            className="flex-1 min-h-[44px] rounded-xl bg-primary text-primary-foreground text-sm font-semibold"
          >
            {t('New Arrivals', 'الوصولات الجديدة')}
          </button>
        </div>
      </div>

      {/* Mobile filter drawer */}
      {mobileFilterOpen && (
        <>
          <div className="fixed inset-0 bg-black/40 z-40 lg:hidden" onClick={() => setMobileFilterOpen(false)} />
          <div className={`fixed inset-y-0 z-50 w-80 max-w-[85vw] bg-card flex flex-col lg:hidden shadow-2xl ${lang === 'ar' ? 'left-0 border-r border-border' : 'right-0 border-l border-border'}`}>
            <div className="flex items-center justify-between px-5 py-4 border-b border-border shrink-0">
              <h2 className="font-heading font-semibold text-foreground">{t('Filters', 'الفلاتر')}</h2>
              <button onClick={() => setMobileFilterOpen(false)} className="p-2 rounded-xl hover:bg-muted"><X className="w-4 h-4" /></button>
            </div>
            <div className="flex-1 overflow-y-auto px-4 py-2">
              <FilterPanel />
            </div>
            <div className="px-5 py-4 border-t border-border shrink-0 flex gap-3">
              <button onClick={() => { clear(); setMobileFilterOpen(false); }}
                className="flex-1 py-2.5 rounded-xl border border-border text-sm font-medium hover:bg-muted">
                {t('Clear All', 'مسح الكل')}
              </button>
              <button onClick={() => setMobileFilterOpen(false)}
                className="flex-1 py-2.5 rounded-xl bg-primary text-primary-foreground text-sm font-semibold">
                {t('Show Results', 'عرض النتائج')} ({filtered.length})
              </button>
            </div>
          </div>
        </>
      )}
    </div>
  );
}
