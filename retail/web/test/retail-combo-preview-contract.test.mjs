import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const gateway = await readFile(new URL('../app/api/retail/[...segments]/route.ts', import.meta.url), 'utf8');

test('combo Retail đi qua cổng đọc Công Ty riêng, không trộn vào danh mục SKU', () => {
  assert.match(gateway, /function requireComboPreview\(\)/);
  assert.match(gateway, /process\.env\.NPP_COMBO_LOT_D_PREVIEW === 'true'/);
  assert.match(gateway, /process\.env\.NODE_ENV === 'development' \|\| process\.env\.NODE_ENV === 'test'/);
  assert.match(gateway, /\/api\/retail\/combos\$\{query\(request, \['search', 'limit', 'offset'\]\)\}/);
  assert.match(gateway, /\/api\/retail\/combos\/\$\{path\[1\]\}\/preview/);
  assert.match(gateway, /\/api\/retail\/products\$\{query\(request, \['search', 'categoryId', 'limit', 'offset'\]\)\}/);
});

test('Thanh toán combo chỉ mở khi cả Bán Lẻ và Công Ty xác nhận đủ cờ thử nghiệm', () => {
  const gate = gateway.slice(gateway.indexOf('function comboCheckoutPreviewEnabled('), gateway.indexOf('function requireComboPreview()'));
  assert.match(gate, /process\.env\.NODE_ENV === 'test'/);
  assert.match(gate, /&& comboPreviewEnabled\(\)/);
  assert.match(gate, /process\.env\.NPP_COMBO_LOT_C_PREVIEW === 'true'/);
  assert.match(gate, /process\.env\.NPP_COMBO_LOT_D_CHECKOUT_PREVIEW === 'true'/);
  assert.match(gate, /comboCheckoutPreviewEnabled === true/);
  assert.match(gateway, /\.\.\.\(comboCheckoutPreviewEnabled\(settings\.data\) \? \{ comboCheckoutPreviewEnabled: true \} : \{\}\)/);
});
