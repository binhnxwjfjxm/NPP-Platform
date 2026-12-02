import test from 'node:test';
import assert from 'node:assert/strict';
import { retailComboContextKey, retailComboSelection, retailComboPayloadMatchesCart, splitRetailSavedVersion, comboCartFromSavedGroup, matchRetailComboGroups, rebaseRetailComboCart } from '../lib/retail-combo-cart.mjs';
import { retailSavedCartMatches, draftMatchesQueuedIntent, sameSavedDraft } from '../lib/retail-order-consistency.mjs';
const uuid = n => '10000000-0000-4000-8000-' + String(n).padStart(12, '0');
const context = { warehouseId: uuid(10), customerMode: 'EXISTING', customerId: uuid(11), documentDiscountMode: 'NONE', documentDiscountValue: '0', policy: 'PREPAID', note: '', documentDiscountReason: '', manualPrices: {} };
const key = retailComboContextKey(context.warehouseId, context.customerMode, context.customerId);
const sku = uuid(20);
const line = (id, quantity) => ({ id: uuid(id), variantId: sku, quantity, taxMode: 'INCLUSIVE', taxRate: '10', unitPrice: '420000', priceSource: 'PRICE_ENGINE', lineTotal: String(420000 * Number(quantity)) });
const group = (id, member, fingerprint) => ({ groupId: uuid(id), comboId: uuid(30), sku: 'COMBO1', name: 'Combo 1', unitName: 'Bộ', bundleCount: '1', fingerprint, taxBasis: 'INCLUSIVE', price: { finalUnitPriceMinor: '4190000' }, totals: { total: '4190000' }, componentCount: 1, components: [{ lineId: uuid(member), variantId: sku }] });
const g1 = group(40, 1, 'a'.repeat(64));
const g2 = group(41, 2, 'b'.repeat(64));
const version = { versionNumber: '1', revision: '2', lines: [line(3, '1'), line(1, '5'), line(2, '5')], comboGroups: [g1, g2] };
const order = { ...context, id: uuid(50), status: 'draft', collectionPolicy: 'PREPAID', currentVersionNumber: '1', versions: [version] };
const ordinary = { id: sku, quantity: '1', taxMode: 'INCLUSIVE', taxRate: '10' };
const cart = [ordinary, comboCartFromSavedGroup(g1, key), comboCartFromSavedGroup(g2, key)];
test('Mở lại hai combo trùng SKU thành phần và SKU lẻ: không trộn dòng hoặc tính lại giá', () => {
  const split = splitRetailSavedVersion(version);
  assert.deepEqual(split.looseLines.map(row => row.id), [uuid(3)]);
  assert.equal(new Set(cart.map(row => row.id)).size, 3);
  assert.equal(retailSavedCartMatches(order, cart), true);
  assert.equal(retailSavedCartMatches(order, [ordinary]), false);
  assert.equal(retailSavedCartMatches(order, [ordinary, { ...cart[1], combo: { ...cart[1].combo, quote: { ...cart[1].combo.quote, totalMinor: '1' } } }, cart[2]]), false);
  assert.equal(retailComboSelection(cart[1], key).sourceGroupId, g1.groupId);
  assert.equal(retailComboSelection(cart[1], key).expectedFingerprint, g1.fingerprint);
  assert.equal(retailComboSelection({ ...cart[1], quantity: '2' }, key), null);
  assert.equal(retailComboSelection(cart[1], retailComboContextKey(uuid(12), context.customerMode, context.customerId)), null);
  assert.equal(sameSavedDraft(order, order), false);
});
test('Hàng đợi khớp đúng nhóm, số bộ, fingerprint, SKU lẻ và không ghi đè thao tác cũ', () => {
  const snapshot = { ...context, cart };
  const payload = { lines: [{ variantId: sku, expectedSystemUnitPriceMinor: '420000' }], comboGroups: cart.slice(1).map(row => retailComboSelection(row, key)) };
  assert.equal(retailComboPayloadMatchesCart(payload, snapshot), true);
  assert.equal(draftMatchesQueuedIntent(order, snapshot, payload, version.lines), true);
  assert.equal(draftMatchesQueuedIntent(order, snapshot, { ...payload, comboGroups: [payload.comboGroups[0]] }, version.lines), false);
  assert.equal(draftMatchesQueuedIntent(order, snapshot, { ...payload, comboGroups: payload.comboGroups.map(row => ({ ...row, expectedFingerprint: '0'.repeat(64) })) }, version.lines), false);
  const bad = { ...version, comboGroups: [g1, { ...g2, components: g1.components }] };
  assert.equal(splitRetailSavedVersion(bad), null);
  assert.equal(splitRetailSavedVersion({ ...version, comboGroups: [{ ...g1, componentCount: 2 }, g2] }), null);
  assert.equal(splitRetailSavedVersion({ ...version, comboSnapshotInvalid: true }), null);
});
test('Nhóm chưa có ID lưu được gắn đúng nhóm server, mỗi nhóm chỉ dùng một lần', () => {
  const first = { ...cart[1], id: 'combo:' + uuid(60), combo: { ...cart[1].combo, sourceGroupId: undefined } };
  const second = { ...cart[2], id: 'combo:' + uuid(61), combo: { ...cart[2].combo, sourceGroupId: undefined } };
  const bindings = matchRetailComboGroups([g1, g2], [ordinary, first, second]);
  assert.deepEqual([...bindings.values()], [g1.groupId, g2.groupId]);
  assert.equal(matchRetailComboGroups([g1, g2], [first, { ...first, id: second.id }]), null);
  assert.equal(retailSavedCartMatches({ ...order, versions: [{ ...version, lines: version.lines.slice(1) }] }, [first, second]), true);
});

test('Giữ giỏ sau xung đột: chỉ giữ mã nhóm còn hợp lệ, xóa mã đã mất và buộc xem giá mới', () => {
  const restored = rebaseRetailComboCart([g1], cart, key, key);
  assert.equal(restored[0], ordinary);
  assert.equal(restored[1], cart[1]);
  assert.equal(retailComboSelection(restored[1], key).sourceGroupId, g1.groupId);
  assert.equal(restored[2].combo.sourceGroupId, undefined);
  assert.equal(restored[2].combo.quote, undefined);
  assert.equal(retailComboSelection(restored[2], key), null);
  assert.equal(restored[2].id, cart[2].id);
  const recreated = { ...restored[2], combo: { ...restored[2].combo, quote: { ...cart[2].combo.quote, fingerprint: 'c'.repeat(64) } } };
  const selection = retailComboSelection(recreated, key);
  assert.equal(selection.comboId, g2.comboId);
  assert.equal(selection.expectedFingerprint, 'c'.repeat(64));
  assert.equal(Object.hasOwn(selection, 'sourceGroupId'), false);
  assert.equal(matchRetailComboGroups([g1], cart), null); // strict ACK still rejects missing group
  assert.equal(cart[2].combo.sourceGroupId, g2.groupId); // original queued snapshot never mutated
});
test('Giữ giỏ sau xung đột: nhóm thay combo, thay dấu giá hoặc đổi ngữ cảnh không dùng snapshot cũ', () => {
  const replaced = { ...g1, comboId: uuid(99) };
  assert.equal(rebaseRetailComboCart([replaced, g2], cart, key, key)[1].combo.sourceGroupId, undefined);
  const repriced = { ...g1, fingerprint: 'd'.repeat(64) };
  const rebased = rebaseRetailComboCart([repriced, g2], cart, key, key);
  assert.equal(rebased[1].combo.sourceGroupId, undefined);
  assert.equal(rebased[1].combo.quote, undefined);
  const resized = { ...cart[1], quantity: '2' };
  const resizedRebase = rebaseRetailComboCart([g1], [resized], key, key)[0];
  assert.equal(resizedRebase.combo.sourceGroupId, g1.groupId);
  assert.equal(resizedRebase.combo.quote, undefined);
  const moved = rebaseRetailComboCart([g1], [cart[1]], retailComboContextKey(uuid(12), context.customerMode, context.customerId), key)[0];
  assert.equal(moved.combo.sourceGroupId, g1.groupId);
  assert.equal(moved.combo.quote, undefined);
});
test('Xung đột dùng nhánh rebase riêng, xác thực trước khi bỏ hàng đợi và yêu cầu giá mới', async () => {
  const { readFile } = await import('node:fs/promises');
  const page = await readFile(new URL('../app/retail-workspace.tsx', import.meta.url), 'utf8');
  assert.match(page, /function prepareLocalComboRebase\(saved: Order\)[\s\S]*?if \(!split\) throw[\s\S]*?rebaseRetailComboCart\(split\.groups, current, comboContextKey, savedKey\)[\s\S]*?setPriceRetryEpoch/);
  assert.match(page, /const rebaseLocal = keepLocal \? prepareLocalComboRebase\(latest\) : null;[\s\S]*?const companyCart = keepLocal \? null : cartFromOrder\(latest\);[\s\S]*?await updateRetailDraftIntent[\s\S]*?if \(keepLocal\) \{\s*rebaseLocal\?\.\(\)/);
  assert.match(page, /if \(alreadySaved\) bindSavedComboCart\(latest, cart\);\s*else prepareLocalComboRebase\(latest\)\(\);/);
});
