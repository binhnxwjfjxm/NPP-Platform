import * as combos from './product-combos.js';
import { getSalesChannelByCode } from '../db/repositories/system-sales-channel.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const COUNT = /^[1-9]\d{0,13}$/;
const failure = (code, message) => ({ ok: false, code, message, retryable: false });

// Shared environment/source gate for Retail quote and canonical draft save.
// This is never a production activation switch.
export function retailComboPreviewEnabled(requestContext) {
  return ['development', 'test'].includes(process.env.NODE_ENV)
    && process.env.NPP_COMBO_LOT_D_PREVIEW === 'true'
    && requestContext?.sourceApp === 'retail-web';
}

function guard(requestContext) {
  if (!retailComboPreviewEnabled(requestContext)) {
    return failure('COMBO_PREVIEW_DISABLED', 'Chức năng combo Bán Lẻ chưa được mở.');
  }
  if (!['core.product.read', 'core.price.read', 'core.inventory.read']
      .every(permission => requestContext.permissions?.includes(permission))) {
    return failure('FORBIDDEN', 'Chưa có quyền xem hàng hóa, giá hoặc tồn kho combo.');
  }
  return { ok: true };
}

export async function searchRetailCombos(client, { requestContext, search = '', limit = 30, offset = 0 }) {
  const allowed = guard(requestContext);
  if (!allowed.ok) return allowed;
  if (typeof search !== 'string' || search.length > 256 || !Number.isInteger(limit)
      || limit < 1 || limit > 50 || !Number.isInteger(offset) || offset < 0 || offset > 100000) {
    return failure('INVALID_COMBO_QUERY', 'Bộ lọc combo không hợp lệ.');
  }
  const result = await combos.listCombos(client, {
    installationId: requestContext.installationId, search, limit, offset, activeOnly: true,
  });
  if (!result.ok) return result;
  // Explicit combo identity, never an ordinary product/variant identifier.
  return { ok: true, combos: result.combos.map(row => ({
    kind: 'COMBO', comboId: row.id, sku: row.sku, barcode: row.barcode,
    name: row.name, unitId: row.unitId, unitName: row.unitName,
    revision: row.revision,
  })) };
}

export async function previewRetailCombo(client, { requestContext, comboId, payload }) {
  const allowed = guard(requestContext);
  if (!allowed.ok) return allowed;
  if (!UUID.test(comboId ?? '') || !payload || typeof payload !== 'object' || Array.isArray(payload)
      || Object.keys(payload).some(key => !['warehouseId', 'bundleCount', 'customerId'].includes(key))
      || typeof payload.warehouseId !== 'string' || !UUID.test(payload.warehouseId)
      || typeof payload.bundleCount !== 'string' || !COUNT.test(payload.bundleCount)
      || (payload.customerId != null && (typeof payload.customerId !== 'string' || !UUID.test(payload.customerId)))) {
    return failure('INVALID_COMBO_PREVIEW', 'Chọn combo, kho và số bộ hợp lệ.');
  }
  // Read the canonical system channel; never create one during a preview
  // and never let the browser choose a channel, pricing time or price.
  const channel = await getSalesChannelByCode(client, {
    installationId: requestContext.installationId, code: 'RETAIL',
  });
  if (!channel || channel.is_active !== true) {
    return failure('SALES_CHANNEL_NOT_FOUND', 'Kênh bán lẻ chưa sẵn sàng.');
  }
  const result = await combos.previewCombo(client, {
    requestContext, id: comboId, payload: {
      warehouseId: payload.warehouseId, bundleCount: payload.bundleCount,
      customerId: payload.customerId ?? null, channelId: channel.id,
    },
  });
  if (!result.ok) return result;
  const p = result.preview;
  return { ok: true, preview: {
    kind: 'COMBO', comboId: p.comboId, comboRevision: p.comboRevision,
    sku: p.sku, name: p.name, unitId: p.unitId, unitName: p.unitName,
    bundleCount: p.bundleCount, warehouseId: p.warehouseId, taxBasis: p.taxBasis,
    channelId: channel.id, finalUnitPriceMinor: p.price.finalUnitPriceMinor,
    totals: p.totals, basisTotalMinor: p.basisTotalMinor,
    availableBundles: p.availableBundles, sufficientStock: p.sufficientStock,
    fingerprint: p.fingerprint,
    components: p.components.map(row => ({
      sku: row.sku, name: row.name, unitName: row.unitName,
      quantityPerBundle: row.quantityPerBundle, quantity: row.quantity,
    })),
  } };
}
