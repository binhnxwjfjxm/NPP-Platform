import test from 'node:test';
import assert from 'node:assert/strict';
import { storedVnd, savedLinePricing, savedPriceTrace, hasSavedPriceSnapshot } from '../src/services/sales-order-saved-price.js';

const version = { versionNumber: '1', customerMode: 'EXISTING', customerId: 'c1', salesChannelId: 'channel', priceSelectionMode: 'LAST_PURCHASE', currency: 'VND' };
const paid = { id: 'paid', variantId: 'sku', unitId: 'unit', quantity: '2.000000', unitPrice: '350000.000000', baseUnitPrice: '350000', systemUnitPrice: '350000', priceSource: 'HISTORY_REFERENCE', priceListId: null, priceRuleId: null, manualOverrideReason: null, pricingTrace: [{ kind: 'RESOLUTION', resolutionFingerprint: 'old' }] };
const free = { ...paid, id: 'free', unitPrice: '0.000000', priceSource: 'MANUAL_OVERRIDE' };

test('canonical whole VND preserves zero without rounding or coercion', () => {
  assert.equal(storedVnd('0.000000'), '0');
  assert.equal(storedVnd('350000.000000'), '350000');
  for (const bad of ['', null, undefined, '3.1', '-1', 'NaN', '1e3', '01']) assert.equal(storedVnd(bad), null);
});

test('split paid and free rows retain independent final prices and provenance', () => {
  const a = savedLinePricing(version, paid, version, { variantId: 'sku', quantity: '2' });
  const b = savedLinePricing(version, free, version, { variantId: 'sku', quantity: '2', manualUnitPriceMinor: '0' });
  assert.equal(a.finalUnitPriceMinor, '350000');
  assert.equal(a.priceSource, 'HISTORY_REFERENCE');
  assert.equal(a.manualOverride, false);
  assert.equal(b.finalUnitPriceMinor, '0');
  assert.equal(b.manualOverride, true);
  assert.equal(a.savedSnapshot.trace.at(-1).sourceLineId, 'paid');
  assert.equal(b.savedSnapshot.trace.at(-1).sourceLineId, 'free');
});

test('automatic prices invalidate only on their actual pricing inputs or explicit reset', () => {
  for (const change of [{ customerId: 'c2' }, { salesChannelId: 'other' }, { priceSelectionMode: 'STANDARD' }, { currency: 'USD' }]) {
    assert.equal(savedLinePricing(version, paid, { ...version, ...change }, { variantId: 'sku', quantity: '2' }), null);
  }
  for (const change of [{ variantId: 'other' }, { quantity: '3' }, { resetManualPrice: true }, { manualUnitPriceMinor: '0' }]) {
    assert.equal(savedLinePricing(version, paid, version, { variantId: 'sku', quantity: '2', ...change }), null);
  }
});

test('manual zero survives quantity/customer changes, but explicit manual change and reset win', () => {
  assert.equal(savedLinePricing(version, free, { ...version, customerId: 'c2' }, { variantId: 'sku', quantity: '3' }).finalUnitPriceMinor, '0');
  assert.equal(savedLinePricing(version, free, version, { variantId: 'sku', quantity: '2', manualUnitPriceMinor: '123' }), null);
  assert.equal(savedLinePricing(version, free, version, { variantId: 'sku', quantity: '2', resetManualPrice: true }), null);
});

test('missing legacy system snapshots stay missing, not manufactured from manual price', () => {
  const result = savedLinePricing(version, { ...free, baseUnitPrice: null, systemUnitPrice: null, pricingTrace: [] }, version, { variantId: 'sku', quantity: '2' });
  assert.equal(result.systemUnitPriceMinor, null);
  assert.equal(result.baseUnitPriceMinor, null);
  assert.equal(result.fingerprint, null);
});

test('confirmation recognizes only a matching server-owned saved snapshot', () => {
  const trace = savedPriceTrace(version, paid, { sourceLineId: 'paid' });
  assert.equal(hasSavedPriceSnapshot(version, { ...paid, pricingTrace: trace }), true);
  for (const change of [{ quantity: '3' }, { unitPrice: '0' }, { variantId: 'other' }, { unitId: 'other' }, { systemUnitPrice: '0' }]) {
    assert.equal(hasSavedPriceSnapshot(version, { ...paid, ...change, pricingTrace: trace }), false);
  }
  assert.equal(hasSavedPriceSnapshot({ ...version, customerId: 'c2' }, { ...paid, pricingTrace: trace }), false);
  assert.equal(hasSavedPriceSnapshot(version, paid), false);
  assert.equal(hasSavedPriceSnapshot(version, { ...paid, pricingTrace: [...trace, trace.at(-1)] }), false);
  assert.equal(hasSavedPriceSnapshot(version, { ...paid, unitPrice: 'bad', pricingTrace: [{ kind: 'SAVED_LINE_PRICE', fingerprint: null }] }), false);
});

test('PostgreSQL-shaped confirmation snapshots match exact decimal representation', () => {
  const trace = savedPriceTrace(version, free);
  const dbVersion = { customer_mode_snapshot: 'EXISTING', customer_id: 'c1', sales_channel_id: 'channel', price_selection_mode: 'LAST_PURCHASE', currency_code: 'VND' };
  const dbLine = { variant_id: 'sku', unit_id: 'unit', ordered_quantity: '2.000000', unit_price: '0.000000', base_unit_price: '350000', system_unit_price: '350000', price_source: 'MANUAL_OVERRIDE', price_list_id: null, price_rule_id: null, manual_override_reason: null, pricing_trace_snapshot: trace };
  assert.equal(hasSavedPriceSnapshot(dbVersion, dbLine), true);
});

test('invalid stored monetary values are rejected, not repriced or converted to zero', () => {
  assert.equal(savedLinePricing(version, { ...paid, unitPrice: 'bad' }, version, { variantId: 'sku', quantity: '2' }).errorCode, 'SAVED_PRICE_INVALID');
});
