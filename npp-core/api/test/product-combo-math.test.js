import test from 'node:test';
import assert from 'node:assert/strict';
import { computeComboAvailability, allocateComboPrice } from '../src/services/product-combo-math.js';

const stock = (variantId, baseVariantId, quantityPerBundle, conversionToBase, availableBaseQuantity) =>
  ({ variantId, baseVariantId, quantityPerBundle, conversionToBase, availableBaseQuantity });

test('combo stock uses limiting physical SKU and handles missing stock', () => {
  const components = [
    stock('milk', 'milk-base', '5', '12', '600.000000000000'),
    stock('peach', 'peach-base', '5', '12', '300'),
    stock('tea', 'tea-base', '1', '10', '90'),
  ];
  assert.deepEqual(computeComboAvailability(components), {
    ok: true, availableBundles: '5',
    baseDemand: [
      { baseVariantId: 'milk-base', quantityPerBundle: '60' },
      { baseVariantId: 'peach-base', quantityPerBundle: '60' },
      { baseVariantId: 'tea-base', quantityPerBundle: '10' },
    ],
  });
  assert.equal(computeComboAvailability([
    ...components.slice(0, 2), { ...components[2], availableBaseQuantity: '0' },
  ]).availableBundles, '0');
});

test('two sellable units of the same base consume one aggregated stock pool', () => {
  const components = [
    stock('carton', 'same-base', '1', '12', '25'),
    stock('bottle', 'same-base', '2', '1', '25.000000'),
  ];
  assert.deepEqual(computeComboAvailability(components), {
    ok: true, availableBundles: '1',
    baseDemand: [{ baseVariantId: 'same-base', quantityPerBundle: '14' }],
  });
  assert.equal(computeComboAvailability([
    components[0], { ...components[1], availableBaseQuantity: '26' },
  ]).code, 'COMBO_STOCK_SNAPSHOT_MISMATCH');
});

test('stock fails closed for missing context, duplicate SKU and unrepresentable base quantity', () => {
  assert.equal(computeComboAvailability([]).code, 'COMBO_COMPONENTS_REQUIRED');
  const component = stock('sku', 'base', '1', '1', '5');
  assert.equal(computeComboAvailability([component, component]).code, 'DUPLICATE_COMBO_COMPONENT');
  assert.equal(computeComboAvailability([{ ...component, conversionToBase: null }]).code, 'COMBO_STOCK_CONTEXT_INVALID');
  assert.equal(computeComboAvailability([
    stock('tiny', 'base', '0.000001', '0.000001', '5'),
  ]).code, 'COMBO_BASE_QUANTITY_UNREPRESENTABLE');
  assert.equal(computeComboAvailability([
    stock('fractional', 'base', '0.5', '0.2', '0.299999999999'),
  ]).availableBundles, '2');
});

const items = [
  { variantId: 'milk', quantityPerBundle: '5', referenceUnitPriceMinor: '420000' },
  { variantId: 'peach', quantityPerBundle: '5', referenceUnitPriceMinor: '360000' },
  { variantId: 'tea', quantityPerBundle: '1', referenceUnitPriceMinor: '430000' },
];
const allocate = (bundlePriceMinor, bundleCount, components = items, taxBasis = 'INCLUSIVE') =>
  allocateComboPrice({ bundlePriceMinor, bundleCount, taxBasis, components });

test('three owner fixture prices reconcile exactly for one and multiple bundles', () => {
  for (const price of ['4190000', '4290000', '7090000']) {
    for (const count of ['1', '3']) {
      const result = allocate(price, count);
      assert.equal(result.ok, true);
      assert.equal(result.basisTotalMinor, (BigInt(price) * BigInt(count)).toString());
      assert.equal(result.lines.reduce((sum, row) => sum + BigInt(row.allocatedBasisMinor), 0n).toString(), result.basisTotalMinor);
      assert.deepEqual(result.lines.map(row => row.quantity), [(5n * BigInt(count)).toString(), (5n * BigInt(count)).toString(), count]);
    }
  }
});

test('allocation stable tie-breaking, free components, price above references, explicit tax basis', () => {
  const components = [
    { variantId: 'a', quantityPerBundle: '1', referenceUnitPriceMinor: '1' },
    { variantId: 'b', quantityPerBundle: '1', referenceUnitPriceMinor: '1' },
    { variantId: 'free', quantityPerBundle: '1', referenceUnitPriceMinor: '0' },
  ];
  const result = allocate('5', '1', components, 'EXCLUSIVE');
  assert.equal(result.taxBasis, 'EXCLUSIVE');
  assert.deepEqual(result.lines.map(row => row.allocatedBasisMinor), ['3', '2', '0']);
  assert.deepEqual(allocate('0', '1', components).lines.map(row => row.allocatedBasisMinor), ['0', '0', '0']);
  assert.equal(allocate('5', '1', components, null).code, 'COMBO_TAX_BASIS_REQUIRED');
});

test('allocation rejects missing reference, zero weights on positive price, invalid count and duplicate SKU', () => {
  assert.equal(allocate('1', '1', [{ ...items[0], referenceUnitPriceMinor: null }]).code, 'COMBO_REFERENCE_PRICE_REQUIRED');
  assert.equal(allocate('1', '1', [{ ...items[0], referenceUnitPriceMinor: '0' }]).code, 'COMBO_REFERENCE_TOTAL_ZERO');
  assert.equal(allocate('1', '0').code, 'INVALID_COMBO_PRICE_OR_COUNT');
  assert.equal(allocate('1', '1.5').code, 'INVALID_COMBO_PRICE_OR_COUNT');
  assert.equal(allocate('1', '1', [items[0], items[0]]).code, 'DUPLICATE_COMBO_COMPONENT');
});
