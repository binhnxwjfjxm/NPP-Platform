import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const form = readFileSync(new URL('../app/sales/sales-orders/SalesOrderCommercialForm.tsx', import.meta.url), 'utf8');
const start = form.indexOf('...(!line.manualUnitPriceMinor && ((line.savedUnitPriceMinor');
const end = form.indexOf('...(line.manualUnitPriceMinor ? {', start);
assert.ok(start > 0 && end > start, 'actual sales-order request uses manual price preview guard');
const priceSpreads = form.slice(start, end);
function priceFields(line) {
  return { ...runInNewContext(`({${priceSpreads}})`, { line }) };
}

test('editing saved 250000 to 255000 skips old system price and fingerprint', () => {
  assert.deepEqual(priceFields({
    savedUnitPriceMinor: '250000', systemUnitPriceMinor: '250000',
    manualUnitPriceMinor: '255000', resetManualPrice: false,
    pricingFingerprint: 'old-system-fingerprint',
  }), {});
});
test('a legitimate manual zero keeps its manual identity', () => {
  assert.deepEqual(priceFields({
    savedUnitPriceMinor: '0', systemUnitPriceMinor: '350000',
    manualUnitPriceMinor: '0', resetManualPrice: false, pricingFingerprint: 'paid-quote',
  }), {});
});
test('unchanged and new automatic lines retain system-price checks', () => {
  assert.deepEqual(priceFields({
    savedUnitPriceMinor: '350000', systemUnitPriceMinor: '350000',
    manualUnitPriceMinor: '', resetManualPrice: false, pricingFingerprint: 'stored',
  }), { expectedSystemUnitPriceMinor: '350000', expectedPricingFingerprint: 'stored' });
  assert.deepEqual(priceFields({
    savedUnitPriceMinor: null, systemUnitPriceMinor: '12000',
    manualUnitPriceMinor: '', resetManualPrice: false, pricingFingerprint: 'fresh',
  }), { expectedSystemUnitPriceMinor: '12000', expectedPricingFingerprint: 'fresh' });
});
