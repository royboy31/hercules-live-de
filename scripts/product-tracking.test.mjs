import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { buildSync } from 'esbuild';

const bundled = buildSync({
  entryPoints: [new URL('../src/lib/tracking.ts', import.meta.url).pathname],
  bundle: true, platform: 'node', format: 'esm', write: false
});
const tracking = await import('data:text/javascript;base64,' +
  Buffer.from(bundled.outputFiles[0].text).toString('base64'));

test('product identity is the catalogue parent ID, never a shared SKU', () => {
  assert.equal(tracking.ga4ItemId(42), '42');
  assert.equal(tracking.ga4ItemId('43'), '43');
});
test('entry price selects positive tiers and rejects malformed prices', () => {
  assert.equal(tracking.lowestTierPrice([
    { conditional_prices: [{ qty: 10, price: '2,5' }, { qty: 100, price: '1.2' }] },
    { conditional_prices: [{ qty: 50, price: 'bad' }, { qty: 1, price: -1 }] }
  ], '1'), 1.2);
  assert.equal(tracking.lowestTierPrice(undefined, '3,50'), 3.5);
  for (const value of [undefined, '', 'bad', 0, -1, Infinity]) {
    assert.equal(tracking.lowestTierPrice([], value), undefined);
  }
});
test('server rendering produces no browser event', () => {
  delete globalThis.window;
  assert.doesNotThrow(() => tracking.pushEcommerce('view_item', {}));
});
test('each event resets ecommerce and contains only supplied catalogue data', () => {
  globalThis.window = { dataLayer: [] };
  const item = { item_id: 'BASE-42', item_name: 'Catalogue scarf', price: 2, quantity: 50 };
  for (const event of ['view_item', 'add_to_cart']) {
    tracking.pushEcommerce(event, { value: 100, items: [item] });
  }
  assert.equal(window.dataLayer.length, 4);
  assert.deepEqual(window.dataLayer[0], { ecommerce: null });
  assert.deepEqual(window.dataLayer[2], { ecommerce: null });
  assert.equal(window.dataLayer[1].event, 'view_item');
  assert.equal(window.dataLayer[3].event, 'add_to_cart');
  assert.equal(window.dataLayer[1].ecommerce.currency, 'EUR');
  assert.deepEqual(window.dataLayer[3].ecommerce.items, [item]);
  assert.equal('user_data' in window.dataLayer[3], false);
  assert.equal('enquiry_id' in window.dataLayer[3], false);
  delete globalThis.window;
});
test('cart instrumentation is confined to the confirmed cart branch', () => {
  const component = readFileSync(new URL('../src/components/ProductConfigurator.tsx', import.meta.url), 'utf8');
  assert.equal((component.match(/pushEcommerce\('add_to_cart'/g) || []).length, 1);
  assert.match(component, /if \(result.success\) \{\s*\/\/ Only a confirmed cart add counts\.[\s\S]*?if \(redirectTo !== 'quote'\) \{\s*pushEcommerce\('add_to_cart'/);
  assert.ok(component.indexOf("pushEcommerce('add_to_cart'") < component.indexOf('// Update cart in localStorage'));
  assert.match(component, /item_name: config.product_name/);
});
test('view payload and configurator use the same catalogue identity', () => {
  const page = readFileSync(new URL('../src/pages/produkte/[slug].astro', import.meta.url), 'utf8');
  assert.equal((page.match(/pushEcommerce\('view_item'/g) || []).length, 1);
  assert.match(page, /item_id: ga4ItemId\(product.id\)/);
  assert.match(page, /item_name: product.name/);
  assert.match(readFileSync(new URL('../src/components/ProductConfigurator.tsx', import.meta.url), 'utf8'), /item_id: ga4ItemId\(config.product_id\)/);
});
