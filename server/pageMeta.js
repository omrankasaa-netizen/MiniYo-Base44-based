// Server-side SEO for the non-product storefront pages.
//
// The SPA shell's default <head> describes the homepage, so before this every
// route (/shop, /gifts, /faq, a category…) told Google "I am the homepage"
// (same title, same description, canonical https://miniyokids.com/). Google
// then folds those pages into the homepage and never ranks them. This module
// rewrites the same MINIYO_SOCIAL_META marker region productMeta.js uses with a
// per-page title, description, self-canonical, OpenGraph tags and JSON-LD.

const SITE_BASE = process.env.MINIYO_SITE_BASE || 'https://miniyokids.com';
const SHARE_IMAGE = `${SITE_BASE}/miniyo-share.jpg`;
const SOCIAL_START = '<!-- MINIYO_SOCIAL_META_START';
const SOCIAL_END = 'MINIYO_SOCIAL_META_END -->';

export function escapeAttr(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function jsonLdTag(obj) {
  return `<script type="application/ld+json">${JSON.stringify(obj).replace(/</g, '\\u003c')}</script>`;
}

const HOME_DESC = 'MiniYo — soft, thoughtful baby and kids clothing delivered across Lebanon. Shop newborn, baby, toddler & kids styles. Cash on delivery. | ميني يو — ملابس ناعمة وأنيقة للأطفال في لبنان، توصيل لجميع المناطق، الدفع عند الاستلام.';

// Static, indexable pages. Titles stay under ~60 chars, descriptions ~155.
export const STATIC_PAGES = {
  '/': {
    title: 'MiniYo | Baby & Kids Clothing Lebanon — ملابس أطفال لبنان',
    description: HOME_DESC,
    h1: 'MiniYo — Baby & Kids Clothing in Lebanon',
  },
  '/shop': {
    title: 'Shop Baby & Kids Clothes | MiniYo Lebanon',
    description: 'Browse all MiniYo baby and kids clothing: rompers, sets, pyjamas, winter outfits and accessories from newborn to 5 years. Delivery across Lebanon, cash on delivery.',
    h1: 'Shop baby & kids clothing',
  },
  '/gifts': {
    title: 'Baby Gift Boxes & Newborn Gifts Lebanon | MiniYo',
    description: 'Build a baby gift box in 3 easy steps: pick the age, girl or boy, and the pieces. Gift wrapping, a free card and delivery straight to the recipient across Lebanon.',
    h1: 'Baby gift boxes',
  },
  '/faq': {
    title: 'FAQ — Delivery, Sizes & Exchanges | MiniYo',
    description: 'Answers about MiniYo delivery across Lebanon, sizing, cash on delivery, Whish payments, gift wrapping and easy exchanges.',
    h1: 'Frequently asked questions',
  },
  '/about': {
    title: 'About MiniYo | Baby & Kids Clothing Lebanon',
    description: 'MiniYo is a Lebanese online store for soft, thoughtful baby and kids clothing, packed with love and delivered across Lebanon.',
    h1: 'About MiniYo',
  },
  '/track': {
    title: 'Track Your Order | MiniYo',
    description: 'Check the status of your MiniYo order with your order number and phone.',
    h1: 'Track your order',
  },
  '/legal/contact': { title: 'Contact MiniYo', description: 'Contact MiniYo on WhatsApp, Instagram or email for orders, sizing and gifts.', h1: 'Contact us' },
  '/legal/shipping': { title: 'Delivery & Shipping | MiniYo Lebanon', description: 'MiniYo delivery zones, fees and timing across Lebanon, with free delivery on larger orders.', h1: 'Delivery & shipping' },
  '/legal/returns': { title: 'Returns & Exchanges | MiniYo', description: 'How to exchange or return a MiniYo order.', h1: 'Returns & exchanges' },
  '/legal/privacy': { title: 'Privacy Policy | MiniYo', description: 'How MiniYo handles your personal data.', h1: 'Privacy policy' },
  '/legal/terms': { title: 'Terms & Conditions | MiniYo', description: 'Terms and conditions for shopping at MiniYo.', h1: 'Terms & conditions' },
};

// Pages that must never be indexed (account, cart, checkout, auth, landing
// pages used only by ads).
const NOINDEX = [/^\/cart$/, /^\/checkout$/, /^\/account/, /^\/wishlist$/, /^\/login$/, /^\/register$/,
  /^\/forgot-password$/, /^\/reset-password$/, /^\/landing\//, /^\/meta\/landing$/, /^\/admin/];

export function isNoindexPath(pathname) {
  return NOINDEX.some((re) => re.test(pathname));
}

function organizationLd(settings = {}) {
  const sameAs = [settings.instagram_url, settings.facebook_url, settings.tiktok_url]
    .filter((u) => typeof u === 'string' && /^https?:\/\//.test(u));
  return {
    '@context': 'https://schema.org',
    '@type': 'OnlineStore',
    name: 'MiniYo',
    url: `${SITE_BASE}/`,
    logo: `${SITE_BASE}/miniyo-share.jpg`,
    areaServed: 'LB',
    ...(sameAs.length ? { sameAs } : {}),
    ...(settings.whatsapp_number ? {
      contactPoint: { '@type': 'ContactPoint', telephone: settings.whatsapp_number, contactType: 'customer service', areaServed: 'LB', availableLanguage: ['English', 'Arabic'] },
    } : {}),
  };
}

function websiteLd() {
  return {
    '@context': 'https://schema.org',
    '@type': 'WebSite',
    name: 'MiniYo',
    url: `${SITE_BASE}/`,
    inLanguage: ['en', 'ar'],
    potentialAction: {
      '@type': 'SearchAction',
      target: `${SITE_BASE}/shop?q={search_term_string}`,
      'query-input': 'required name=search_term_string',
    },
  };
}

export function breadcrumbLd(items) {
  return {
    '@context': 'https://schema.org',
    '@type': 'BreadcrumbList',
    itemListElement: items.map((it, i) => ({ '@type': 'ListItem', position: i + 1, name: it.name, item: it.url })),
  };
}

// Resolve the SEO description for a request. Returns null for paths we don't
// describe (the untouched shell is served). `category` is an optional Category
// record when the URL is /shop?category=<slug-or-id>.
export function resolvePageMeta(pathname, { category = null, query = {} } = {}) {
  const path = pathname.replace(/\/+$/, '') || '/';
  if (isNoindexPath(path)) {
    return { noindex: true, title: 'MiniYo', description: '', canonical: null };
  }
  if (path === '/shop' && category) {
    const name = (category.name || '').trim();
    const slug = category.slug || category.id;
    return {
      title: `${name} for Babies & Kids | MiniYo Lebanon`,
      description: (category.description || `Shop MiniYo ${name.toLowerCase()} for babies and kids: soft fabrics, sizes from newborn to 5 years, delivery across Lebanon and cash on delivery.`).slice(0, 300),
      canonical: `${SITE_BASE}/shop?category=${encodeURIComponent(slug)}`,
      h1: name,
      breadcrumb: [
        { name: 'Home', url: `${SITE_BASE}/` },
        { name: 'Shop', url: `${SITE_BASE}/shop` },
        { name, url: `${SITE_BASE}/shop?category=${encodeURIComponent(slug)}` },
      ],
    };
  }
  const page = STATIC_PAGES[path];
  if (!page) return null;
  // Filtered/sorted /shop variants consolidate onto plain /shop.
  const canonical = path === '/' ? `${SITE_BASE}/` : `${SITE_BASE}${path}`;
  return {
    ...page,
    canonical,
    isHome: path === '/',
    breadcrumb: path === '/' ? null : [
      { name: 'Home', url: `${SITE_BASE}/` },
      { name: page.h1, url: canonical },
    ],
    query,
  };
}

export function buildPageMetaBlock(meta, settings = {}) {
  const lines = ['<!-- Per-page SEO (server-injected) -->'];
  lines.push(`<title>${escapeAttr(meta.title)}</title>`);
  if (meta.description) lines.push(`<meta name="description" content="${escapeAttr(meta.description)}" />`);
  lines.push('<meta name="author" content="MiniYo" />');
  if (meta.noindex) {
    lines.push('<meta name="robots" content="noindex, follow" />');
    return lines.map((l) => `    ${l}`).join('\n');
  }
  lines.push(`<link rel="canonical" href="${escapeAttr(meta.canonical)}" />`);
  lines.push(`<link rel="alternate" hreflang="x-default" href="${escapeAttr(meta.canonical)}" />`);
  lines.push(`<link rel="alternate" hreflang="en" href="${escapeAttr(meta.canonical)}" />`);
  lines.push('<meta property="og:type" content="website" />');
  lines.push('<meta property="og:site_name" content="MiniYo" />');
  lines.push(`<meta property="og:url" content="${escapeAttr(meta.canonical)}" />`);
  lines.push(`<meta property="og:title" content="${escapeAttr(meta.title)}" />`);
  if (meta.description) lines.push(`<meta property="og:description" content="${escapeAttr(meta.description)}" />`);
  lines.push(`<meta property="og:image" content="${SHARE_IMAGE}" />`);
  lines.push('<meta property="og:image:width" content="1200" />');
  lines.push('<meta property="og:image:height" content="630" />');
  lines.push('<meta property="og:locale" content="en_US" />');
  lines.push('<meta property="og:locale:alternate" content="ar_AR" />');
  lines.push('<meta name="twitter:card" content="summary_large_image" />');
  lines.push(`<meta name="twitter:title" content="${escapeAttr(meta.title)}" />`);
  if (meta.description) lines.push(`<meta name="twitter:description" content="${escapeAttr(meta.description)}" />`);
  lines.push(`<meta name="twitter:image" content="${SHARE_IMAGE}" />`);
  if (meta.isHome) {
    lines.push(jsonLdTag(organizationLd(settings)));
    lines.push(jsonLdTag(websiteLd()));
  }
  if (meta.breadcrumb) lines.push(jsonLdTag(breadcrumbLd(meta.breadcrumb)));
  return lines.map((l) => `    ${l}`).join('\n');
}

// Replace the marker region. Also swaps the splash wordmark for a real,
// page-specific <h1> so crawlers that don't run JS see a meaningful heading.
export function injectPageMeta(template, meta, settings = {}) {
  const start = template.indexOf(SOCIAL_START);
  const endMarker = template.indexOf(SOCIAL_END);
  if (start === -1 || endMarker === -1 || !meta) return template;
  const end = endMarker + SOCIAL_END.length;
  let html = template.slice(0, start) + buildPageMetaBlock(meta, settings) + template.slice(end);
  if (meta.noindex) {
    // The shell also carries a site-wide "index, follow"; drop it so the two don't conflict.
    html = html.replace(/\s*<meta name="robots" content="index, follow" \/>/, '');
  }
  if (meta.h1) html = setSplashH1(html, meta.h1);
  return html;
}

export function setSplashH1(html, text) {
  // Splash (replaced by React on load): wordmark becomes a <p>, and the
  // visible line under it becomes the page's real <h1>.
  return html
    .replace('<h1 class="wordmark">MiniYo</h1>', '<p class="wordmark">MiniYo</p>')
    .replace(/<p class="tagline">[^<]*<\/p>/, `<h1 class="tagline">${escapeAttr(text)}</h1>`);
}
