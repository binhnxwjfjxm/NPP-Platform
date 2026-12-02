import { sharedComboImageKey, PRODUCT_IMAGE_CONTENT_TYPE } from '../storage/product-images.js';
import { STORAGE_ERROR_CODES } from '../storage/errors.js';
import { lockComboCatalogWrites } from '../db/repositories/combo-catalog-lock.js';
import { createHash, randomUUID } from 'node:crypto';
import * as repo from '../db/repositories/product-combos.js';
import * as priceRepo from '../db/repositories/pricing.js';
import * as pricing from './pricing.js';
import { normalizeComboPriceItem, resolveComboPrice } from './pricing-legacy.js';
import { evaluateSalesOrderSkuEligibility } from './sales-order-entry-legacy.js';
import { getWarehouseByIdForInstallation } from '../db/repositories/warehouse.js';
import { listSalesOrderSkuInventoryPreviews } from '../db/repositories/sales-order-search-preview.js';
import { getSalesOrderSettings } from '../db/repositories/sales-order.js';
import { parseScaledDecimal, formatScaledDecimal, halfUp, taxAfterDiscount } from './sales-order-commercial.js';
import { computeComboAvailability, allocateComboPrice, validateComboMoneyPrecision } from './product-combo-math.js';
import { parseHoldQuantity, formatHoldQuantity } from './sales-fulfillment-hold.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SKU = /^[A-Z0-9._-]{1,96}$/;
const SCALE = 1_000_000n;
const QUANTITY_LIMIT = 10n ** 20n;
const failure = (code, message, details = {}) => ({ ok: false, code, message, retryable: false, details });
const text = value => typeof value === 'string' ? value.trim() : '';
const uuid = value => UUID.test(text(value)) ? text(value).toLowerCase() : null;
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const revisionMatches = (expected, current) => typeof expected === 'string' && /^[1-9]\d*$/.test(expected) && expected === String(current);
const qty = value => (typeof value === 'string' || Number.isSafeInteger(value))
  ? parseScaledDecimal(value, { allowZero: false, maxWholeDigits: 14 }) : null;

function mapComponent(row) {
  return {
    position: row.position, variantId: row.variant_id, baseVariantId: row.base_variant_id,
    sku: row.sku_snapshot, name: row.name_snapshot, unitId: row.unit_id,
    unitCode: row.unit_code_snapshot, unitName: row.unit_name_snapshot,
    quantityPerBundle: String(row.quantity_per_bundle), conversionToBase: String(row.conversion_to_base),
  };
}
function mapCombo(row) {
  if (!row) return null;
  return {
    id: row.id, installationId: row.installation_id, kind: 'COMBO', sku: row.sku,
    barcode: row.barcode, revision: String(row.current_revision), name: row.name,
    unitId: row.unit_id, unitCode: row.unit_code_snapshot, unitName: row.unit_name_snapshot,
    taxBasis: row.tax_basis, isActive: row.is_active, imageKey: row.image_key,
    isInventoryManaged: false, ...(row.components ? { components: row.components.map(mapComponent) } : {}),
  };
}
function mapPrice(row) {
  return {
    id: row.id, comboId: row.combo_id, priceListId: row.price_list_id, adjustmentType: row.adjustment_type,
    amountMinor: row.amount_minor === null ? null : String(row.amount_minor), rateBps: row.rate_bps,
    minQuantity: String(row.min_quantity), maxQuantity: row.max_quantity === null ? null : String(row.max_quantity),
    effectiveFrom: row.effective_from, effectiveTo: row.effective_to,
    sourceKind: row.source_kind, sourceKey: row.source_key, externalRuleCode: row.external_rule_code,
    note: row.note, sourceMetadata: row.source_metadata, isActive: row.is_active,
    revision: String(row.revision), updatedAt: row.updated_at,
  };
}

async function validateUnit(client, installationId, id) {
  if (!uuid(id)) return failure('INVALID_COMBO_UNIT', 'Đơn vị bộ không hợp lệ');
  const unit = await repo.getUnit(client, { installationId, id });
  if (!unit?.is_active || unit.allows_fractional !== false || !['COUNT','PACKAGE'].includes(unit.unit_kind)) {
    return failure('INVALID_COMBO_UNIT', 'Chọn đơn vị tính theo bộ còn hoạt động, không bán lẻ phần bộ');
  }
  return { ok: true, unit };
}

async function resolveComponents(client, installationId, input) {
  if (!Array.isArray(input) || !input.length || input.length > 50) return failure('INVALID_COMBO_COMPONENTS', 'Combo phải có từ 1 đến 50 thành phần');
  const ids = new Set();
  const requested = [];
  for (const row of input) {
    const id = uuid(row?.variantId);
    const quantity = qty(row?.quantityPerBundle);
    if (!id || quantity === null || ids.has(id)) return failure('INVALID_COMBO_COMPONENT', 'Mã hàng thành phần trùng hoặc số lượng không hợp lệ');
    ids.add(id);
    requested.push({ id, quantity });
  }
  const physical = await repo.getPhysicalComponents(client, { installationId, variantIds: [...ids] });
  const byId = new Map(physical.map(row => [row.id,row]));
  const components = [];
  for (const { id, quantity } of requested) {
    const row = byId.get(id);
    const eligible = evaluateSalesOrderSkuEligibility(row);
    if (!eligible.selectable || row.is_inventory_managed !== true || row.base_count !== 1 || !row.base_variant_id ||
        row.base_unit_active !== true || qty(row.base_conversion) !== SCALE) {
      return failure('COMBO_COMPONENT_NOT_ELIGIBLE', 'Thành phần phải là mã hàng bán được và quản lý tồn kho thực tế', { variantId: id, reason: eligible.code });
    }
    const conversion = qty(row.conversion_to_base);
    if (conversion === null || (row.allows_fractional !== true && quantity % SCALE !== 0n) ||
        quantity * conversion % SCALE !== 0n || quantity * conversion / SCALE >= QUANTITY_LIMIT ||
        (row.base_allows_fractional !== true && quantity * conversion % (SCALE * SCALE) !== 0n)) {
      return failure('INVALID_COMBO_COMPONENT_QUANTITY', 'Số lượng thành phần không phù hợp đơn vị hoặc hệ số quy đổi', { variantId: id });
    }
    components.push({
      variantId: id, baseVariantId: row.base_variant_id, sku: row.sku, name: row.name,
      unitId: row.unit_id, unitCode: row.unit_code, unitName: row.unit_name,
      quantityPerBundle: formatScaledDecimal(quantity), conversionToBase: formatScaledDecimal(conversion),
    });
  }
  return { ok: true, components };
}

async function prepareDefinition(client, installationId, id, payload, previous = null) {
  if (!object(payload)) return failure('INVALID_COMBO_INPUT', 'Nội dung combo không hợp lệ');
  const name = text(payload.name ?? previous?.name);
  const sku = text(payload.sku ?? previous?.sku).toUpperCase();
  const barcodeInput = Object.hasOwn(payload, 'barcode') ? payload.barcode : previous?.barcode ?? null;
  const barcode = barcodeInput === null || barcodeInput === '' ? null : text(barcodeInput).toUpperCase();
  if (!name || name.length > 256 || !SKU.test(sku) || (previous && previous.sku !== sku) ||
      (barcodeInput !== null && barcodeInput !== '' && (!barcode || barcode.length > 128))) {
    return failure('INVALID_COMBO_IDENTITY', 'Tên, SKU hoặc mã vạch combo không hợp lệ; không đổi SKU đã tạo');
  }
  const isActive = Object.hasOwn(payload, 'isActive') ? payload.isActive : previous?.isActive ?? true;
  const hasImage = Boolean(previous?.imageKey);
  if (Object.hasOwn(payload, 'hasImage') && payload.hasImage !== hasImage) {
    return failure('COMBO_IMAGE_UPLOAD_REQUIRED', 'Hãy tải lên hoặc xóa ảnh qua chức năng ảnh combo');
  }
  const taxBasis = payload.taxBasis ?? previous?.taxBasis;
  if (typeof isActive !== 'boolean' || typeof hasImage !== 'boolean' || !['INCLUSIVE','EXCLUSIVE'].includes(taxBasis)) {
    return failure('INVALID_COMBO_CONFIGURATION', 'Cần xác định trạng thái và giá combo đã gồm hay chưa gồm thuế');
  }
  // Always allow stopping an existing combo, even if its old components or
  // unit have since been deactivated. No other fields may change in this path.
  if (previous && isActive === false && Object.keys(payload).every(key => ['expectedRevision','isActive'].includes(key))) {
    return { ok: true, data: { ...previous, isActive: false } };
  }
  const unit = await validateUnit(client, installationId, payload.unitId ?? previous?.unitId);
  if (!unit.ok) return unit;
  const components = await resolveComponents(client, installationId, payload.components ?? previous?.components);
  if (!components.ok) return components;
  return { ok: true, data: {
    sku, name, barcode, taxBasis, isActive,
    unitId: unit.unit.id, unitCode: unit.unit.code, unitName: unit.unit.name,
    imageKey: previous?.imageKey ?? null,
    components: components.components,
  } };
}

export async function listCombos(client, { installationId, search = '', limit = 100, offset = 0, activeOnly = false }) {
  if (typeof search !== 'string' || search.length > 256 || !Number.isInteger(limit) || limit < 1 || limit > 200 || !Number.isInteger(offset) || offset < 0 || offset > 1000000) return failure('INVALID_COMBO_QUERY', 'Bộ lọc combo không hợp lệ');
  return { ok: true, combos: (await repo.listCombos(client, { installationId, search, limit, offset, activeOnly })).map(mapCombo) };
}
export async function searchComboComponents(client, { installationId, search = '', limit = 30, offset = 0 }) {
  if (typeof search !== 'string' || search.length > 256 || !Number.isInteger(limit) || limit < 1 || limit > 200 || !Number.isInteger(offset) || offset < 0 || offset > 1000000) {
    return failure('INVALID_COMBO_QUERY','Bộ lọc thành phần combo không hợp lệ');
  }
  const rows = await repo.searchPhysicalComponents(client, { installationId, search:search.trim(), limit, offset });
  return { ok:true, items:rows.map(row=>({
    variantId:row.id, baseVariantId:row.base_variant_id, sku:row.sku, name:row.name,
    unitId:row.unit_id, unitCode:row.unit_code, unitName:row.unit_name,
    conversionToBase:String(row.conversion_to_base), allowsFractional:row.allows_fractional===true,
  })) };
}
export async function getCombo(client, { installationId, id }) {
  if (!uuid(id)) return failure('COMBO_NOT_FOUND', 'Không tìm thấy combo');
  const combo = mapCombo(await repo.getCombo(client, { installationId, id }));
  return combo ? { ok: true, combo } : failure('COMBO_NOT_FOUND', 'Không tìm thấy combo');
}

// All mutations run inside the route's canonical audited transaction.
const trialConflict = () => failure('COMBO_CATALOG_TRIAL_CONFLICT', 'Chỉ được thiết lập thử combo chưa kinh doanh. Hãy tải lại danh sách combo.');

export async function createCombo(client, { installationId, payload, actorId, catalogOnly = false }) {
  if (catalogOnly && payload?.isActive !== false) return trialConflict();
  await lockComboCatalogWrites(client, installationId);
  const id = randomUUID();
  const checked = await prepareDefinition(client, installationId, id, payload);
  if (!checked.ok) return checked;
  await repo.insertCombo(client, { installationId, id, sku: checked.data.sku, barcode: checked.data.barcode, actorId });
  await repo.insertRevision(client, { installationId, id, revision: '1', data: checked.data, actorId });
  return getCombo(client, { installationId, id });
}
export async function updateCombo(client, { installationId, id, payload, actorId, catalogOnly = false }) {
  if (!uuid(id)) return failure('COMBO_NOT_FOUND', 'Không tìm thấy combo');
  await lockComboCatalogWrites(client, installationId);
  const previous = mapCombo(await repo.getCombo(client, { installationId, id, forUpdate: true }));
  if (!previous) return failure('COMBO_NOT_FOUND', 'Không tìm thấy combo');
  if (catalogOnly && (previous.isActive !== false || payload?.isActive !== false)) return trialConflict();
  if (!revisionMatches(payload?.expectedRevision, previous.revision)) return failure('COMBO_REVISION_CONFLICT', 'Combo đã được thay đổi, hãy tải lại');
  const checked = await prepareDefinition(client, installationId, id, payload, previous);
  if (!checked.ok) return checked;
  const revision = (BigInt(previous.revision) + 1n).toString();
  await repo.insertRevision(client, { installationId, id, revision, data: checked.data, actorId });
  await repo.setCurrentRevision(client, { installationId, id, revision, barcode: checked.data.barcode });
  const result = await getCombo(client, { installationId, id });
  return { ...result, beforeData: previous };
}

export async function listComboPriceItems(client, { installationId, id }) {
  const found = await getCombo(client, { installationId, id });
  if (!found.ok) return found;
  return { ok: true, items: (await repo.listPriceItems(client, { installationId, id })).map(mapPrice) };
}

async function preparePriceItem(client, installationId, id, payload, previous = null) {
  if (!object(payload)) return failure('INVALID_COMBO_PRICE', 'Quy tắc giá combo không hợp lệ');
  const priceListId = uuid(payload.priceListId ?? previous?.priceListId);
  if (!priceListId || (previous && previous.priceListId !== priceListId)) return failure('INVALID_COMBO_PRICE_LIST', 'Không đổi bảng giá của quy tắc đã tạo');
  const list = await priceRepo.getPriceListById(client, { installationId, id: priceListId });
  if (!list || list.currency_code !== 'VND') return failure('PRICE_LIST_NOT_FOUND', 'Không tìm thấy bảng giá VND phù hợp');
  for (const field of ['amountMinor','minQuantity','maxQuantity']) {
    const value = payload[field];
    if (value != null && typeof value !== 'string' && !Number.isSafeInteger(value)) return failure('INVALID_COMBO_PRICE','Nhập số tiền và số bộ bằng chuỗi số hoặc số nguyên an toàn');
  }
  const normalized = normalizeComboPriceItem({ ...previous, ...payload }, id);
  if (!normalized.ok) return normalized;
  const data = normalized.normalized;
  if ((list.list_type === 'BASE' && data.adjustmentType !== 'FIXED_PRICE') ||
      (previous && previous.adjustmentType !== data.adjustmentType) ||
      (data.amountMinor !== null && !validateComboMoneyPrecision(BigInt(data.amountMinor)).ok) ||
      (parseScaledDecimal(data.minQuantity) % SCALE !== 0n) ||
      (data.maxQuantity !== null && parseScaledDecimal(data.maxQuantity) % SCALE !== 0n)) {
    return failure('INVALID_COMBO_PRICE', 'Giá combo hoặc số bộ áp dụng không hợp lệ');
  }
  return { ok: true, data: { ...data, priceListId } };
}

// Take the same catalog lock as definition activation, then read the current
// parent revision under lock. A web preflight alone cannot prevent a race.
async function requireInactiveTrialCombo(client, { installationId, id }) {
  if (!uuid(id)) return failure('COMBO_NOT_FOUND', 'Không tìm thấy combo');
  await lockComboCatalogWrites(client, installationId);
  const combo = mapCombo(await repo.getCombo(client, { installationId, id, forUpdate: true }));
  if (!combo) return failure('COMBO_NOT_FOUND', 'Không tìm thấy combo');
  return combo.isActive === false ? { ok: true, combo } : trialConflict();
}

export async function createComboPriceItem(client, { installationId, id, payload, actorId, catalogOnly = false }) {
  const found = await (catalogOnly ? requireInactiveTrialCombo(client, { installationId, id }) : getCombo(client, { installationId, id }));
  if (!found.ok) return found;
  const checked = await preparePriceItem(client, installationId, id, payload);
  if (!checked.ok) return checked;
  return { ok: true, item: mapPrice(await repo.insertPriceItem(client, { installationId, id, itemId: randomUUID(), data: checked.data, actorId })) };
}
export async function updateComboPriceItem(client, { installationId, id, itemId, payload, actorId, catalogOnly = false }) {
  if (!uuid(id) || !uuid(itemId)) return failure('COMBO_PRICE_NOT_FOUND', 'Không tìm thấy quy tắc giá');
  if (catalogOnly) {
    const found = await requireInactiveTrialCombo(client, { installationId, id });
    if (!found.ok) return found;
  }
  const row = await repo.getPriceItem(client, { installationId, id, itemId, forUpdate: true });
  if (!row) return failure('COMBO_PRICE_NOT_FOUND', 'Không tìm thấy quy tắc giá');
  const previous = mapPrice(row);
  if (!revisionMatches(payload?.expectedRevision, previous.revision)) return failure('COMBO_REVISION_CONFLICT', 'Quy tắc giá đã thay đổi, hãy tải lại');
  const checked = await preparePriceItem(client, installationId, id, payload, previous);
  if (!checked.ok) return checked;
  return { ok: true, item: mapPrice(await repo.updatePriceItem(client, { installationId, id, itemId, data: checked.data, actorId })), beforeData: previous };
}

/**
 * A precise commercial snapshot for later sales integration. Whole-minor unit
 * price is rounded upward, with a server-owned per-line reconciliation delta.
 * This delta is NOT a user discount or manual override. Lot B must explicitly
 * integrate this trusted fact, not send it as an ordinary client line discount.
 */
export function buildComboCommercialFacts(allocation, taxRate) {
  if (!allocation?.ok) return allocation ?? failure('INVALID_COMBO_ALLOCATION','Chưa có giá combo');
  const rate = parseScaledDecimal(taxRate, { maxWholeDigits: 3 });
  if (rate === null || rate > 100n * SCALE) return failure('COMBO_TAX_CONFIGURATION_REQUIRED','Thuế suất Công Ty chưa hợp lệ');
  const totals = { gross: 0n, discount: 0n, subtotal: 0n, tax: 0n, total: 0n };
  const lines = [];
  for (const row of allocation.lines) {
    const quantity = qty(row.quantity);
    const amount = BigInt(row.allocatedBasisMinor);
    if (quantity === null) return failure('COMBO_QUANTITY_OVERFLOW','Số lượng thành phần không hợp lệ');
    const unitPrice = (amount * SCALE + quantity - 1n) / quantity;
    const gross = halfUp(quantity * unitPrice, SCALE);
    const discount = gross - amount;
    const tax = taxAfterDiscount({ grossMinor: gross, discountMinor: discount, taxMode: allocation.taxBasis, taxRateScaled: rate });
    if (!tax.ok) return tax;
    const guard = validateComboMoneyPrecision(unitPrice,gross,discount,tax.lineSubtotalMinor,tax.taxMinor,tax.lineTotalMinor);
    if (!guard.ok) return guard;
    totals.gross += gross; totals.discount += discount; totals.subtotal += tax.lineSubtotalMinor;
    totals.tax += tax.taxMinor; totals.total += tax.lineTotalMinor;
    lines.push({ ...row, unitPriceMinor: unitPrice.toString(), roundingDiscountMinor: discount.toString(),
      taxMode: allocation.taxBasis, taxRate: formatScaledDecimal(rate), lineSubtotalMinor: tax.lineSubtotalMinor.toString(),
      taxMinor: tax.taxMinor.toString(), lineTotalMinor: tax.lineTotalMinor.toString() });
  }
  const guard = validateComboMoneyPrecision(...Object.values(totals));
  if (!guard.ok) return guard;
  if (totals.gross - totals.discount !== BigInt(allocation.basisTotalMinor) ||
      totals.subtotal - totals.discount + totals.tax !== totals.total) return failure('COMBO_ALLOCATION_FAILED','Tổng tiền combo không khớp');
  return { ok: true, lines, totals: Object.fromEntries(Object.entries(totals).map(([key,value]) => [key,value.toString()])) };
}

// Read-only internal catalog preview. All prices, quantities, conversion,
// stock and tax facts come from Công Ty, not from client-provided amounts.
export async function previewCombo(client, { requestContext, id, payload }) {
  if (!object(payload)) return failure('INVALID_COMBO_PREVIEW','Thông tin xem giá combo không hợp lệ');
  const { installationId } = requestContext;
  const warehouseId = uuid(payload.warehouseId);
  const count = qty(payload.bundleCount);
  if (!warehouseId || count === null || count % SCALE !== 0n) return failure('INVALID_COMBO_PREVIEW','Chọn kho và số bộ nguyên dương');
  if (!Array.isArray(requestContext.scopes?.warehouseIds) || !requestContext.scopes.warehouseIds.includes(warehouseId)) return failure('WAREHOUSE_SCOPE_DENIED','Kho ngoài phạm vi được cấp');
  const warehouse = await getWarehouseByIdForInstallation(client, { installationId, id: warehouseId });
  if (!warehouse?.is_active) return failure('WAREHOUSE_NOT_FOUND','Kho không còn hoạt động');
  const result = await getCombo(client, { installationId, id });
  if (!result.ok) return result;
  const combo = result.combo;
  if (!combo.isActive) return failure('COMBO_NOT_PRICEABLE','Combo đã ngừng kinh doanh');
  const unit = await validateUnit(client, installationId, combo.unitId);
  if (!unit.ok) return unit;
  const current = await resolveComponents(client, installationId, combo.components);
  if (!current.ok) return current;
  if (current.components.some((row,i) => row.unitId !== combo.components[i].unitId ||
      row.baseVariantId !== combo.components[i].baseVariantId ||
      qty(row.conversionToBase) !== qty(combo.components[i].conversionToBase))) {
    return failure('COMBO_COMPONENT_CHANGED','Đơn vị hoặc quy đổi thành phần đã đổi, cần cập nhật combo');
  }
  const settings = await getSalesOrderSettings(client, { installationId });
  if (!settings || settings.default_tax_mode !== combo.taxBasis || settings.default_tax_rate == null) {
    return failure('COMBO_TAX_CONFIGURATION_REQUIRED','Cần xác nhận cơ sở giá và thuế theo cấu hình Công Ty');
  }
  const priceAt = payload.priceAt ?? requestContext.receivedAt;
  if (typeof priceAt !== 'string' || !Number.isFinite(new Date(priceAt).getTime())) return failure('INVALID_DATE_TIME','Thời điểm tính giá không hợp lệ');
  const context = { currencyCode: 'VND', priceAt, channelId: payload.channelId, customerId: payload.customerId, customerGroupId: payload.customerGroupId };
  const bundleCount = (count / SCALE).toString();
  const bundlePrice = await resolveComboPrice(client, { installationId, combo, payload: { ...context, quantity: bundleCount } });
  if (!bundlePrice.ok) return bundlePrice.code==='BASE_PRICE_NOT_FOUND'
    ? failure('BASE_PRICE_NOT_FOUND','Combo chưa có giá hiệu lực cho kênh bán và khách hàng tại thời điểm này') : bundlePrice;
  const inventory = await listSalesOrderSkuInventoryPreviews(client, { installationId, warehouseId, variantIds: current.components.map(row=>row.variantId) });
  const stockById = new Map(inventory.map(row=>[row.sales_variant_id,row]));
  const eligible=await repo.listComboEligibleAvailability(client,{installationId,warehouseId,baseVariantIds:[...new Set(current.components.map(row=>row.baseVariantId))]});
  const eligibleByBase=new Map(eligible.map(row=>[row.base_variant_id,row.available_quantity]));
  const stockInput = [];
  const priceInput = [];
  const snapshots = [];
  for (const row of current.components) {
    const stock = stockById.get(row.variantId);
    if (!stock || stock.is_inventory_managed !== true || stock.base_variant_count !== 1 || stock.base_variant_id !== row.baseVariantId) {
      return failure('COMBO_STOCK_CONTEXT_INVALID','Không xác định được tồn kho thành phần',{variantId:row.variantId});
    }
    const lineQty = qty(row.quantityPerBundle) * count / SCALE;
    const baseQty = lineQty * qty(row.conversionToBase) / SCALE;
    if (lineQty >= QUANTITY_LIMIT || baseQty >= QUANTITY_LIMIT) return failure('COMBO_QUANTITY_OVERFLOW','Số lượng combo vượt giới hạn chứng từ');
    const reference = await pricing.resolvePrice(client, { installationId, payload: { ...context, variantId:row.variantId, quantity:formatScaledDecimal(lineQty) } });
    if (!reference.ok || reference.resolution?.finalUnitPriceMinor == null) return failure('COMBO_REFERENCE_PRICE_REQUIRED','Thiếu giá tham chiếu thành phần',{variantId:row.variantId});
    const aggregate=parseHoldQuantity(stock.available_quantity);
    const sellable=parseHoldQuantity(eligibleByBase.get(row.baseVariantId)??'0');
    if(aggregate===null||sellable===null)return failure('COMBO_STOCK_CONTEXT_INVALID','Không xác định được tồn kho thành phần',{variantId:row.variantId});
    stockInput.push({ ...row, availableBaseQuantity:formatHoldQuantity(aggregate<sellable?aggregate:sellable) });
    priceInput.push({ ...row, referenceUnitPriceMinor:String(reference.resolution.finalUnitPriceMinor) });
    snapshots.push({ ...row, quantity:formatScaledDecimal(lineQty), baseQuantity:formatScaledDecimal(baseQty), referencePrice:reference.resolution });
  }
  const availability = computeComboAvailability(stockInput);
  if (!availability.ok) return availability;
  const allocation = allocateComboPrice({ bundlePriceMinor:String(bundlePrice.resolution.finalUnitPriceMinor),bundleCount,taxBasis:combo.taxBasis,components:priceInput });
  const commercial = buildComboCommercialFacts(allocation,String(settings.default_tax_rate));
  if (!commercial.ok) return commercial;
  const snapshot = { schemaVersion:1, comboId:combo.id, comboRevision:combo.revision, sku:combo.sku, name:combo.name, unitId:combo.unitId, unitName:unit.unit.name,
    bundleCount, warehouseId, taxBasis:combo.taxBasis, price:bundlePrice.resolution,
    components:snapshots.map((row,i)=>({ ...row, ...commercial.lines[i], position:i+1 })),
    basisTotalMinor:allocation.basisTotalMinor, totals:commercial.totals };
  // A quote is tied to resolved policy, quantities, tax and catalog revision,
  // not the instant at which an unchanged quote was requested. Never accept a
  // client-selected historical pricing time when saving a new sales group.
  const withoutTime = ({ priceAt: _time, ...price }) => price;
  const fingerprint = createHash('sha256').update(JSON.stringify({
    ...snapshot,
    price: withoutTime(snapshot.price),
    components: snapshot.components.map(row=>({ ...row, referencePrice:withoutTime(row.referencePrice) })),
  })).digest('hex');
  return { ok:true, preview:{ ...snapshot, availableBundles:availability.availableBundles, sufficientStock:BigInt(availability.availableBundles)>=BigInt(bundleCount), fingerprint } };
}

// Bounded, authenticated sales search. Catalog activation is independent of
// price dates: keep active rows with unavailable prices visible, but never
// invent a price or allow the browser to select a historical pricing instant.
export async function searchCompanyComboSales(client, {requestContext,payload}) {
  if (!object(payload) || Object.keys(payload).some(key=>!['search','warehouseId','channelId','customerId','limit'].includes(key))
      || typeof payload.search!=='string' || !payload.search.trim() || payload.search.length>256
      || !uuid(payload.warehouseId) || !uuid(payload.channelId)
      || (payload.customerId!=null && !uuid(payload.customerId))
      || !Number.isInteger(payload.limit??12) || (payload.limit??12)<1 || (payload.limit??12)>12) {
    return failure('INVALID_COMBO_QUERY','Thông tin tìm combo không hợp lệ');
  }
  const {installationId}=requestContext;
  if (!requestContext.scopes?.warehouseIds?.includes(payload.warehouseId)) return failure('WAREHOUSE_SCOPE_DENIED','Kho ngoài phạm vi được cấp');
  const warehouse=await getWarehouseByIdForInstallation(client,{installationId,id:payload.warehouseId});
  if (!warehouse?.is_active) return failure('WAREHOUSE_NOT_FOUND','Kho không còn hoạt động');
  const found=await listCombos(client,{installationId,search:payload.search.trim(),limit:payload.limit??12,offset:0,activeOnly:true});
  if (!found.ok) return found;
  const combos=[];
  for (const row of found.combos) {
    const quoted=await previewCombo(client,{requestContext,id:row.id,payload:{warehouseId:payload.warehouseId,
      channelId:payload.channelId,customerId:payload.customerId??null,bundleCount:'1'}});
    combos.push({kind:'COMBO',comboId:row.id,sku:row.sku,name:row.name,unitName:row.unitName,
      priceMinor:quoted.ok?quoted.preview.price.finalUnitPriceMinor:null,
      availableBundles:quoted.ok?quoted.preview.availableBundles:null,
      selectable:quoted.ok,
      message:quoted.ok?null:quoted.message,
      code:quoted.ok?null:quoted.code});
  }
  return {ok:true,combos};
}

// R2 is external to PostgreSQL. A verified object must exist before the image
// reference is published; reconciliation reports discrepancies, never fake presence.
function imageFailure() {
  return Object.assign(new Error('COMBO_IMAGE_STORAGE_UNAVAILABLE'), {
    code: 'COMBO_IMAGE_STORAGE_UNAVAILABLE', publicMessage: 'Chưa xác minh được ảnh trên kho R2. Hãy thử lại cùng thao tác.',
    statusCode: 503, retryable: true,
  });
}
async function comboImageHead(storage, id) {
  try { return await storage.headImage({ comboId: id }); }
  catch (error) {
    if (error?.code === STORAGE_ERROR_CODES.objectNotFound) return null;
    throw imageFailure();
  }
}
export async function readComboImage(client, { installationId, id, storageFactory }) {
  const found = await getCombo(client, { installationId, id });
  if (!found.ok) return found;
  const combo = found.combo;
  try {
    const storage = storageFactory();
    const head = await comboImageHead(storage, combo.id);
    const verified = head !== null && head.key === sharedComboImageKey(combo.id)
      && head.contentType === PRODUCT_IMAGE_CONTENT_TYPE && Number.isInteger(head.size) && head.size > 0
      && /^[0-9a-f]{64}$/.test(head.contentSha256 ?? '');
    const state = combo.imageKey && verified ? 'present' : !combo.imageKey && !head ? 'absent' : 'inconsistent';
    return { ok: true, image: { comboId: combo.id, revision: combo.revision, state,
      imageUrl: state === 'present' ? storage.imageUrl(combo.id) + '?v=' + head.contentSha256 : null } };
  } catch { throw imageFailure(); }
}
export async function updateComboImage(client, { installationId, id, expectedRevision, actorId, bytes, action, storageFactory }) {
  if (!uuid(id)) return failure('COMBO_NOT_FOUND', 'Không tìm thấy combo');
  await lockComboCatalogWrites(client, installationId);
  const previous = mapCombo(await repo.getCombo(client, { installationId, id, forUpdate: true }));
  if (!previous) return failure('COMBO_NOT_FOUND', 'Không tìm thấy combo');
  if (!revisionMatches(expectedRevision, previous.revision)) return failure('COMBO_REVISION_CONFLICT', 'Combo đã được thay đổi, hãy tải lại');
  const key = sharedComboImageKey(previous.id);
  const digest = action === 'upload' ? createHash('sha256').update(bytes).digest('hex') : null;
  try {
    const storage = storageFactory();
    storage.imageUrl(previous.id); // validate the existing public base before changing storage
    if (action === 'upload') {
      await storage.putImage({ comboId: previous.id, body: bytes });
      const head = await comboImageHead(storage, previous.id);
      if (!head || head.key !== key || head.size !== bytes.length || head.contentType !== PRODUCT_IMAGE_CONTENT_TYPE || head.contentSha256 !== digest) throw imageFailure();
    } else {
      await storage.deleteImage({ comboId: previous.id });
      if (await comboImageHead(storage, previous.id)) throw imageFailure();
    }
  } catch { throw imageFailure(); }
  // Keep the saved business definition, including inactive components, intact.
  const revision = (BigInt(previous.revision) + 1n).toString();
  const data = { ...previous, imageKey: action === 'upload' ? key : null };
  await repo.insertRevision(client, { installationId, id, revision, data, actorId });
  await repo.setCurrentRevision(client, { installationId, id, revision, barcode: data.barcode });
  const saved = await getCombo(client, { installationId, id });
  return { ...saved, beforeData: previous, imageDigest: digest };
}
