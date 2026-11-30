import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { resolvePageMeta, injectPageMeta } from '../server/pageMeta.js';
import { hasSitewideDiscount } from '../src/lib/discounts.js';

const shell = fs.readFileSync(new URL('../index.html', import.meta.url), 'utf8');

test('shop gets its own title and self canonical', () => {
  const html = injectPageMeta(shell, resolvePageMeta('/shop'));
  assert.match(html, /<title>Shop Baby &amp; Kids Clothes \| MiniYo Lebanon<\/title>/);
  assert.match(html, /rel="canonical" href="https:\/\/miniyokids.com\/shop"/);
  assert.doesNotMatch(html, /rel="canonical" href="https:\/\/miniyokids.com\/"/);
  assert.match(html, /<h1 class="tagline">Shop baby &amp; kids clothing<\/h1>/);
  assert.equal((html.match(/<h1/g) || []).length, 1);
});

test('homepage has Organization + WebSite schema', () => {
  const html = injectPageMeta(shell, resolvePageMeta('/'), { whatsapp_number: '+961 81 38 59 40', instagram_url: 'https://instagram.com/miniyo.store.lb' });
  assert.match(html, /"@type":"OnlineStore"/);
  assert.match(html, /"@type":"WebSite"/);
});

test('category page canonical uses slug', () => {
  const m = resolvePageMeta('/shop', { category: { id: 'x1', slug: 'rompers', name: 'Rompers' } });
  assert.equal(m.canonical, 'https://miniyokids.com/shop?category=rompers');
  assert.match(m.title, /^Rompers/);
});

test('checkout and cart are noindex with no conflicting robots tag', () => {
  const html = injectPageMeta(shell, resolvePageMeta('/checkout'));
  assert.match(html, /noindex, follow/);
  assert.doesNotMatch(html, /content="index, follow"/);
});

test('unknown paths are left alone', () => {
  assert.equal(resolvePageMeta('/something-else'), null);
});

test('sitewide discount detection', () => {
  assert.equal(hasSitewideDiscount([{ applies_to: 'all_products', value: 20 }]), true);
  assert.equal(hasSitewideDiscount([{ applies_to: 'category', value: 20 }]), false);
  assert.equal(hasSitewideDiscount([]), false);
});
