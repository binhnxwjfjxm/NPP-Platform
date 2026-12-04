import assert from 'node:assert/strict';
import test from 'node:test';
import { projectSalesDisplay } from '../lib/sales-order-display.mjs';

const physical = (id, total, discount = '0', tax = '0') => ({
  id, sku: 'SHARED-SKU', lineTotal: total, discountAmount: discount, taxAmount: tax,
});
const a = physical('a', '7001', '2', '1');
const b = physical('b', '2999', '1', '0');
const c = physical('c', '12345', '0', '0');
const loose = physical('loose', '4000');
const g = (groupId, members, price) => ({
  groupId, sku: 'COMBO-' + groupId, price: { finalUnitPriceMinor: price },
  components: members.map(([lineId, roundingDiscountMinor]) => ({ lineId, roundingDiscountMinor })),
});
const groups = [g('one', [['a','1'],['b','1']], '5000'), g('two',[['c','0']], '12345')];
const version = { lines: [loose,a,c,b], comboGroups: groups, subtotal: '26347', discountTotal: '3', taxTotal: '1', total: '26345' };

test('groups by immutable line identity, preserves physical lines, normalizes allocation rounding only', () => {
  const original = JSON.stringify(version);
  const result = projectSalesDisplay(version);
  assert.deepEqual(result.rows.map(row => row.kind), ['SKU','COMBO','COMBO']);
  assert.equal(result.rows[0].line, loose);
  assert.deepEqual(result.rows[1].lines, [a,b]);
  assert.equal(result.rows[1].total, '10000');
  assert.equal(result.rows[1].discount, '1');
  assert.equal(result.rows[1].tax, '1');
  assert.equal(result.rows[2].total, '12345');
  assert.equal(result.subtotal, '26345');
  assert.equal(result.discount, '1');
  assert.equal(BigInt(result.subtotal)-BigInt(result.discount)+BigInt(version.taxTotal), BigInt(version.total));
  assert.equal(JSON.stringify(version), original);
});

test('ordinary orders retain rows and amounts; invalid group links fail closed', () => {
  const ordinary = { ...version, lines:[loose], comboGroups:[], subtotal:'4000', discountTotal:'0' };
  assert.deepEqual(projectSalesDisplay(ordinary), { rows:[{kind:'SKU',line:loose}], subtotal:'4000', discount:'0' });
  for (const comboGroups of [[g('bad',[['missing','0']], '1')], [groups[0],g('duplicate',[['a','0']], '1')]]) {
    assert.equal(projectSalesDisplay({...version,comboGroups}), null);
  }
  assert.equal(projectSalesDisplay({...version,comboSnapshotInvalid:true}), null);
});
