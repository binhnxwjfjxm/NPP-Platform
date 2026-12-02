import { IDEMPOTENCY_KEY_PATTERN } from '@npp/contracts';
import { prepareComboDraftGroups, projectComboGroups, hasComboLine, comboLifecyclePreviewEnabled } from './sales-order-combo-draft.js';
import { validateComboMoneyPrecision } from './product-combo-math.js';
import { companyComboSalesEnabled } from './company-combo-policy.js';
import * as legacy from './sales-order-legacy.js';
import * as appliedPriceService from './sales-order-applied-price.js';
import * as fulfillmentService from './sales-fulfillment.js';
import { lockOrderStockScopes } from './sales-fulfillment-replenishment.js';
import * as manualEditReleaseService from './sales-fulfillment-allocation-release.js';
import * as salesOrderRepository from '../db/repositories/sales-order.js';
import { lockComboFulfillmentCatalog } from '../db/repositories/sales-fulfillment.js';
import * as commercialRepository from '../db/repositories/sales-order-commercial.js';
import * as sourceEmployeeRepository from '../db/repositories/sales-order-provenance.js';
import * as deliveryExecutionRepository from '../db/repositories/sales-order-delivery-execution.js';
import { hasSavedPriceSnapshot, savedLinePricing, storedVnd } from './sales-order-saved-price.js';
import {
  allocateLargestRemainder,
  canonicalPricingFingerprint,
  documentDiscountTarget,
  halfUp,
  normalizeDocumentDiscount,
  parseScaledDecimal,
} from './sales-order-commercial.js';

export * from './sales-order-legacy.js';

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const MONEY_PATTERN = /^(?:0|[1-9]\d{0,18})$/;
const SCALE = 1_000_000n;
const DELIVERY_EXECUTION_MODES = new Set(['TRIP', 'MANUAL']);

function failure(code, message, retryable = false, details = {}) {
  return Object.freeze({ ok: false, code, message, retryable, details });
}

function normalizeDeliveryExecution(payload) {
  const deliveryMode = String(payload?.deliveryMode ?? 'DELIVERY').trim().toUpperCase();
  const rawExecutionMode = payload?.deliveryExecutionMode;
  const supplied = rawExecutionMode !== undefined
    && rawExecutionMode !== null
    && String(rawExecutionMode).trim() !== '';

  if (deliveryMode === 'DELIVERY') {
    const deliveryExecutionMode = supplied
      ? String(rawExecutionMode).trim().toUpperCase()
      : 'TRIP';
    if (!DELIVERY_EXECUTION_MODES.has(deliveryExecutionMode)) {
      return failure('INVALID_DELIVERY_EXECUTION_MODE', 'Hình thức giao nhận không hợp lệ.');
    }
    return Object.freeze({ ok: true, deliveryExecutionMode });
  }

  if (deliveryMode === 'PICKUP') {
    if (supplied) {
      return failure(
        'DELIVERY_EXECUTION_MODE_NOT_APPLICABLE',
        'Khách nhận tại kho không dùng hình thức giao theo chuyến hoặc giao thủ công.',
      );
    }
    return Object.freeze({ ok: true, deliveryExecutionMode: null });
  }

  return Object.freeze({ ok: true, deliveryExecutionMode: null });
}

function fallbackExecutionMode(deliveryMode, deliveryExecutionMode) {
  if (deliveryMode === 'PICKUP') return null;
  return deliveryExecutionMode ?? 'TRIP';
}

function mergeDetailedOrder(order, rows) {
  if (!order) return order;
  const facts = new Map((rows ?? []).map((row) => [
    String(row.version_number),
    fallbackExecutionMode(row.delivery_mode, row.delivery_execution_mode),
  ]));
  const versions = Array.isArray(order.versions)
    ? order.versions.map((version) => Object.freeze({
        ...version,
        deliveryExecutionMode: facts.has(String(version.versionNumber))
          ? facts.get(String(version.versionNumber))
          : fallbackExecutionMode(version.deliveryMode, null),
      }))
    : order.versions;
  const current = Array.isArray(versions)
    ? versions.find((version) => String(version.versionNumber) === String(order.currentVersionNumber))
      ?? versions.at(-1)
    : null;
  return Object.freeze({
    ...order,
    deliveryExecutionMode: current?.deliveryExecutionMode
      ?? fallbackExecutionMode(order.deliveryMode, null),
    versions: Array.isArray(versions) ? Object.freeze(versions) : versions,
  });
}

function manualQuickEditGuard(order) {
  if (!order || order.status !== 'confirmed') {
    return failure('INVALID_STATUS_TRANSITION', 'Chỉ đơn đã Chốt mới được sửa trực tiếp.');
  }
  if (order.deliveryMode !== 'DELIVERY' || order.deliveryExecutionMode !== 'MANUAL') {
    return failure(
      'MANUAL_DELIVERY_EDIT_NOT_AVAILABLE',
      'Sửa trực tiếp sau Chốt chỉ áp dụng cho đơn Giao thủ công.',
    );
  }
  return Object.freeze({ ok: true });
}


function preserveStoredManualLinePrices(salesOrder, payload) {
  if (!Array.isArray(payload?.lines)) return { ok: true, payload };
  const savedById = new Map((salesOrder?.versions ?? []).flatMap((version) =>
    (version.lines ?? []).map((line) => [String(line.id), line])));
  const usedSourceIds = new Set();
  const lines = [];
  for (const line of payload.lines) {
    const sourceId = String(line?.sourceLineId ?? '').trim();
    if (!sourceId) {
      lines.push(line);
      continue;
    }
    if (usedSourceIds.has(sourceId) || !savedById.has(sourceId)) {
      return failure('REVISION_CONFLICT', 'Dòng hàng đã thay đổi. Hãy tải lại đơn trước khi sửa.', true);
    }
    usedSourceIds.add(sourceId);
    const previous = savedById.get(sourceId);
    // A different variant is an intentional new item, not the previously saved price.
    const preserve = previous.variantId === line.variantId
      && previous.priceSource === 'MANUAL_OVERRIDE'
      && line.resetManualPrice !== true
      && (line.manualUnitPriceMinor === undefined
        || line.manualUnitPriceMinor === null || line.manualUnitPriceMinor === '');
    const savedManualPrice = preserve ? storedVnd(previous.unitPrice) : null;
    if (preserve && savedManualPrice === null) {
      return failure('SAVED_PRICE_INVALID', 'Giá đã lưu không hợp lệ. Hãy tải lại đơn và kiểm tra.');
    }
    lines.push(preserve
      ? { ...line, manualUnitPriceMinor: savedManualPrice }
      : line);
  }
  return { ok: true, payload: { ...payload, lines } };
}

function guardManualEditStoredPrices(before, updated, payload, versionNumber) {
  const original = before.versions?.find(
    (version) => String(version.versionNumber) === String(before.currentVersionNumber),
  );
  const revised = updated.versions?.find(
    (version) => String(version.versionNumber) === String(versionNumber),
  );
  if (!original || !revised || !Array.isArray(revised.lines)) {
    return failure('SALES_ORDER_DRAFT_NOT_FOUND', 'Không kiểm tra được phiên bản đơn sau khi sửa.', true);
  }

  // Context changes intentionally reprice automatic lines, never a stored manual 0.
  const contextChanged = original.customerMode !== revised.customerMode
    || original.customerId !== revised.customerId
    || original.salesChannelId !== revised.salesChannelId
    || original.priceSelectionMode !== revised.priceSelectionMode;

  const originalById = new Map((original.lines ?? []).map((line) => [line.id, line]));
  const revisedByNumber = new Map(revised.lines.map((line) => [Number(line.lineNumber), line]));
  for (const [index, input] of (payload.lines ?? []).entries()) {
    const sourceId = String(input?.sourceLineId ?? '').trim();
    const previous = sourceId
      ? originalById.get(sourceId)
      : original.lines?.[index]; // Older API clients can still use ordinal identity.
    if (sourceId && !previous) {
      return failure('REVISION_CONFLICT', 'Dòng hàng đã thay đổi. Hãy tải lại đơn trước khi sửa.', true);
    }
    const next = revisedByNumber.get(index + 1);
    if (!previous || !next || previous.variantId !== next.variantId) continue;
    const nextPrice = parseScaledDecimal(next.unitPrice, { allowZero: true });
    if (previous.priceSource === 'MANUAL_OVERRIDE') {
      // A previous zero or special price must survive every edit, including
      // quantity/context changes. A deliberate "Giá hệ thống" reset is explicit.
      if (input.resetManualPrice === true && next.priceSource !== 'MANUAL_OVERRIDE') continue;
      const requestedPrice = input.manualUnitPriceMinor === undefined
        || input.manualUnitPriceMinor === null || input.manualUnitPriceMinor === ''
        ? previous.unitPrice : input.manualUnitPriceMinor;
      const expectedManual = parseScaledDecimal(requestedPrice, { allowZero: true });
      if (next.priceSource !== 'MANUAL_OVERRIDE'
        || expectedManual === null || nextPrice !== expectedManual) {
        return failure(
          'SAVED_MANUAL_PRICE_CHANGED',
          'Giá đã sửa tay trên dòng hàng bị thay đổi. Hãy tải lại đơn và kiểm tra.',
          false,
          { line: index + 1, sourceLineId: previous.id },
        );
      }
      continue;
    }
    if (contextChanged || next.priceSource === 'MANUAL_OVERRIDE'
      || input.resetManualPrice === true
      || parseScaledDecimal(previous.quantity, { allowZero: false })
        !== parseScaledDecimal(next.quantity, { allowZero: false })) continue;
    const previousPrice = parseScaledDecimal(previous.unitPrice, { allowZero: true });
    if (previousPrice === null || nextPrice === null || previousPrice === nextPrice) continue;

    // A global acknowledgement must not authorize changing unrelated saved rows.
    // An intentional reprice is expressed by the changed inputs or per-line reset above.
    return failure(
      'SALES_PRICE_CHANGED',
      'Giá hệ thống của dòng hàng đã đổi. Hãy kiểm tra giá mới trước khi lưu lại.',
      false,
      {
        line: index + 1, variantId: next.variantId,
        previousUnitPriceMinor: String(previous.unitPrice),
        currentUnitPriceMinor: String(next.unitPrice),
      },
    );
  }
  return { ok: true };
}

function pickupQuickEditGuard(order) {
  if (!order || order.status !== 'confirmed') {
    return failure('INVALID_STATUS_TRANSITION', 'Chỉ đơn đã Chốt mới được sửa trực tiếp.');
  }
  if (order.deliveryMode !== 'PICKUP') {
    return failure(
      'PICKUP_EDIT_NOT_AVAILABLE',
      'Sửa trực tiếp sau Chốt chỉ áp dụng cho đơn Giao tại quầy.',
    );
  }
  if (['partially_issued', 'issued', 'partially_fulfilled', 'fulfilled'].includes(order.fulfillmentStatus)) {
    return failure(
      'PICKUP_EDIT_LOCKED',
      'Đơn đã Xuất kho không thể sửa trực tiếp. Hãy xử lý điều chỉnh theo quy trình Công Ty.',
    );
  }
  return Object.freeze({ ok: true });
}

function deliveryExecutionLane(value) {
  if (value?.deliveryMode === 'PICKUP') return 'PICKUP';
  return fallbackExecutionMode(value?.deliveryMode, value?.deliveryExecutionMode);
}

function deliveryExecutionTransitionGuard(order, targetVersion, facts) {
  if (!order || order.status !== 'confirmed' || !targetVersion) {
    return Object.freeze({ ok: true });
  }
  if (deliveryExecutionLane(order) === deliveryExecutionLane(targetVersion)) {
    return Object.freeze({ ok: true });
  }

  if (Number(facts?.delivery_attempts ?? 0) > 0) {
    return failure(
      'DELIVERY_EXECUTION_CHANGE_BLOCKED',
      'Đơn đã có kết quả giao khách. Cần xử lý thu hồi hoặc hoàn hàng trước khi đổi cách giao.',
      false,
      {
        from: deliveryExecutionLane(order),
        to: deliveryExecutionLane(targetVersion),
      },
    );
  }
  return Object.freeze({ ok: true });
}

async function guardDeliveryExecutionTransition(client, {
  requestContext,
  salesOrder,
  targetVersion,
}) {
  if (!salesOrder || salesOrder.status !== 'confirmed' || !targetVersion) {
    return Object.freeze({ ok: true });
  }
  if (deliveryExecutionLane(salesOrder) === deliveryExecutionLane(targetVersion)) {
    return Object.freeze({ ok: true });
  }
  const facts = await deliveryExecutionRepository.getDeliveryExecutionTransitionFacts(client, {
    installationId: requestContext.installationId,
    salesOrderId: salesOrder.id,
  });
  if (!facts) {
    return failure(
      'DELIVERY_EXECUTION_STATE_UNAVAILABLE',
      'Không xác định được tình trạng xử lý giao hàng của đơn. Hãy tải lại rồi thử lại.',
      true,
    );
  }
  return deliveryExecutionTransitionGuard(salesOrder, targetVersion, facts);
}

function sourceEmployeeContext(requestContext, payload) {
  const sourceType = String(payload?.sourceType ?? 'MANUAL').trim().toUpperCase();
  if (sourceType !== 'MCP') return { ok: true, employeeId: null };
  if (!Array.isArray(requestContext?.roles) || !requestContext.roles.includes('mcp-sales-order-service')) {
    return failure('MCP_SOURCE_CONTEXT_REQUIRED', 'Đơn MCP chỉ được tạo từ ngữ cảnh máy chủ MCP đã xác thực.');
  }
  const employeeId = String(requestContext?.employeeId ?? '').trim().toLowerCase();
  if (!UUID_PATTERN.test(employeeId)) {
    return failure('MCP_SOURCE_EMPLOYEE_REQUIRED', 'Thiếu ngữ cảnh nhân viên MCP đã xác thực.');
  }
  return { ok: true, employeeId };
}

function hasPermission(requestContext, permission) {
  return Array.isArray(requestContext?.permissions)
    && requestContext.permissions.includes(permission);
}

function withCommercialPricingBoundary(requestContext) {
  return Object.freeze({
    ...requestContext,
    commercialPricingBoundary: true,
  });
}

function initialMcpCreateReadContext(requestContext, sourceEmployeeId) {
  if (!sourceEmployeeId) return requestContext;
  return Object.freeze({
    ...requestContext,
    employeeId: null,
  });
}

function nonZeroLegacyLineDiscount(line) {
  const value = parseScaledDecimal(line?.discountValue ?? '0', { allowZero: true });
  return value !== null && value > 0n;
}

function priceContext(payload, line) {
  return {
    variantId: line.variantId,
    quantity: line.quantity,
    currencyCode: payload.currency ?? 'VND',
    priceAt: new Date().toISOString(),
    channelId: payload.salesChannelId,
    salesChannelId: payload.salesChannelId,
    priceSelectionMode: payload.priceSelectionMode ?? 'STANDARD',
    ...(String(payload.customerMode ?? 'EXISTING').toUpperCase() === 'WALK_IN'
      ? {}
      : { customerId: payload.customerId }),
  };
}

function manualOverride(line, requestContext, lineNumber) {
  const supplied = line?.manualUnitPriceMinor !== undefined
    && line?.manualUnitPriceMinor !== null
    && line?.manualUnitPriceMinor !== '';
  if (line?.resetManualPrice === true) {
    if (supplied) return failure('INVALID_INPUT', 'Không thể vừa nhập giá vừa chọn giá hệ thống.', false, { line: lineNumber });
    if (!hasPermission(requestContext, 'core.sales-order.price.override')) {
      return failure('PRICE_OVERRIDE_FORBIDDEN', 'Price override permission is required', false, { line: lineNumber });
    }
  }
  if (!supplied) return { ok: true, value: null, reason: null };
  if (!hasPermission(requestContext, 'core.sales-order.price.override')) {
    return failure(
      'PRICE_OVERRIDE_FORBIDDEN',
      'Price override permission is required',
      false,
      { line: lineNumber },
    );
  }
  const value = String(line.manualUnitPriceMinor).trim();
  if (!MONEY_PATTERN.test(value)) {
    return failure('INVALID_MONEY', 'Manual unit price must be a non-negative VND amount', false, { line: lineNumber });
  }
  const reason = String(line.manualReason ?? '').trim();
  if (reason.length > 500) {
    return failure(
      'PRICE_OVERRIDE_REASON_INVALID',
      'Price override reason must not exceed 500 characters',
      false,
      { line: lineNumber },
    );
  }
  return { ok: true, value, reason: reason || null };
}

function requiresAutomaticPreviewCheck(manualPrice, saved) {
  return manualPrice === null && !saved?.manualOverride;
}

async function resolveChannel(client, { requestContext, payload }) {
  let id = String(payload?.salesChannelId ?? '').trim();
  if (!id) {
    id = await commercialRepository.getDefaultSalesChannelId(client, {
      installationId: requestContext.installationId,
    }) ?? '';
  }
  if (!UUID_PATTERN.test(id)) {
    return failure('SALES_CHANNEL_REQUIRED', 'An active Sales channel is required');
  }
  const channel = await commercialRepository.getActiveSalesChannel(client, {
    installationId: requestContext.installationId,
    id,
  });
  if (!channel) {
    return failure('SALES_CHANNEL_NOT_FOUND', 'Active Sales channel not found');
  }
  return { ok: true, channel };
}

async function prepareCommercialPayload(client, { requestContext, payload, sourceVersion = null, allowCombo = true }) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return failure('INVALID_INPUT', 'Sales Order payload is required');
  }
  if (!Array.isArray(payload.lines) || (payload.lines.length === 0 && !payload.comboGroups?.length)) {
    return failure('EMPTY_SALES_ORDER', 'Sales Order must contain at least one line');
  }

  const channelResult = await resolveChannel(client, { requestContext, payload });
  if (!channelResult.ok) return channelResult;
  const salesChannelId = channelResult.channel.id;
  const priceSelectionMode = appliedPriceService.normalizePriceSelectionMode(payload.priceSelectionMode);
  if (!priceSelectionMode) {
    return failure('INVALID_PRICE_SELECTION_MODE', 'Cách áp dụng giá không hợp lệ.');
  }
  if (
    priceSelectionMode === 'LAST_PURCHASE'
    && (String(payload.customerMode ?? 'EXISTING').toUpperCase() !== 'EXISTING'
      || !UUID_PATTERN.test(String(payload.customerId ?? '').trim()))
  ) {
    return failure(
      'LAST_PURCHASE_CUSTOMER_REQUIRED',
      'Giá lần mua trước chỉ dùng khi đã chọn khách hàng.',
    );
  }
  const normalizedPayload = { ...payload, salesChannelId, priceSelectionMode };
  const combos = await prepareComboDraftGroups(client, { requestContext, payload:normalizedPayload, sourceVersion, allowCombo });
  if (!combos.ok) return combos;
  const documentDiscount = normalizeDocumentDiscount(payload, requestContext);
  if (!documentDiscount.ok) return documentDiscount;
  const hasLineDiscount = payload.lines.some(nonZeroLegacyLineDiscount);
  if (hasLineDiscount && !hasPermission(requestContext, 'core.sales-order.discount.override')) {
    return failure(
      'LINE_DISCOUNT_FORBIDDEN',
      'Line discount permission is required',
    );
  }
  if (documentDiscount.positive && hasLineDiscount) {
    return failure(
      'MIXED_DISCOUNT_SCOPE',
      'Document discount and non-zero line discount cannot be used together',
    );
  }

  const commercialLines = [];
  const grossByLine = [];
  const savedById = new Map((sourceVersion?.lines ?? []).map((line) => [String(line.id), line]));
  for (let index = 0; index < payload.lines.length; index += 1) {
    const input = payload.lines[index] ?? {};
    const quantity = parseScaledDecimal(input.quantity, { allowZero: false, maxWholeDigits: 14 });
    if (quantity === null) {
      return failure('INVALID_QUANTITY', 'Quantity is invalid', false, { line: index + 1 });
    }
    const manual = manualOverride(input, requestContext, index + 1);
    if (!manual.ok) return manual;
    const saved = savedLinePricing(
      sourceVersion, savedById.get(String(input.sourceLineId ?? '').trim()), normalizedPayload, input,
    );
    if (saved?.errorCode) {
      return failure(saved.errorCode, 'Giá đã lưu không hợp lệ. Hãy tải lại đơn và kiểm tra.', false, { line: index + 1 });
    }
    const resolutionResult = saved
      ? { ok: true, resolution: saved }
      : await appliedPriceService.resolveSalesOrderAppliedPrice(client, {
        installationId: requestContext.installationId,
        payload: priceContext(normalizedPayload, input),
      });

    let baseUnitPriceMinor;
    let systemUnitPriceMinor;
    let fingerprint;
    let systemTrace;
    let priceSource = 'PRICE_ENGINE';
    if (!resolutionResult.ok) {
      if (resolutionResult.code !== 'BASE_PRICE_NOT_FOUND' || manual.value === null) {
        return failure(
          resolutionResult.code,
          resolutionResult.message,
          Boolean(resolutionResult.retryable),
          { line: index + 1 },
        );
      }
      const fallbackResolution = {
        variantId: input.variantId,
        currencyCode: normalizedPayload.currency ?? 'VND',
        quantity: input.quantity,
        channelId: salesChannelId,
        customerGroupId: null,
        customerId: String(normalizedPayload.customerMode ?? 'EXISTING').toUpperCase() === 'WALK_IN'
          ? null
          : (normalizedPayload.customerId ?? null),
        baseUnitPriceMinor: '0',
        systemUnitPriceMinor: '0',
        finalUnitPriceMinor: '0',
        steps: [{ kind: 'SKIPPED', reason: 'BASE_PRICE_NOT_FOUND' }],
      };
      fingerprint = canonicalPricingFingerprint(fallbackResolution);
      baseUnitPriceMinor = '0';
      systemUnitPriceMinor = '0';
      systemTrace = Object.freeze([
        ...fallbackResolution.steps,
        Object.freeze({
          kind: 'RESOLUTION',
          resolutionFingerprint: fingerprint,
          channelId: salesChannelId,
        }),
      ]);
    } else if (saved) {
      baseUnitPriceMinor = saved.baseUnitPriceMinor;
      systemUnitPriceMinor = saved.systemUnitPriceMinor;
      fingerprint = saved.fingerprint;
      systemTrace = saved.systemTrace;
      priceSource = saved.priceSource;
    } else {
      const resolution = resolutionResult.resolution;
      baseUnitPriceMinor = String(resolution.baseUnitPriceMinor);
      systemUnitPriceMinor = String(
        resolution.systemUnitPriceMinor ?? resolution.finalUnitPriceMinor,
      );
      fingerprint = resolution.resolutionFingerprint
        ?? canonicalPricingFingerprint({ ...resolution, systemUnitPriceMinor });
      systemTrace = Object.freeze([...(resolution.steps ?? [])]);
      priceSource = resolution.priceSource === 'HISTORY_REFERENCE'
        ? 'HISTORY_REFERENCE'
        : 'PRICE_ENGINE';
    }

    const reviewedSystemPrice = saved && !saved.manualOverride
      ? saved.finalUnitPriceMinor : systemUnitPriceMinor;
    // An explicit manual price is permission-checked above and is independent
    // of an old automatic quote. Unmodified automatic rows still verify it.
    const checkAutomaticPreview = requiresAutomaticPreviewCheck(manual.value, saved);
    if (
      input.expectedSystemUnitPriceMinor !== undefined
      && checkAutomaticPreview
      && String(input.expectedSystemUnitPriceMinor) !== reviewedSystemPrice
    ) {
      return failure(
        'SALES_PRICE_CHANGED',
        'System price changed after preview',
        false,
        {
          line: index + 1,
          variantId: input.variantId,
          expectedSystemUnitPriceMinor: String(input.expectedSystemUnitPriceMinor),
          currentSystemUnitPriceMinor: reviewedSystemPrice,
          currentPricingFingerprint: fingerprint,
        },
      );
    }
    if (
      input.expectedPricingFingerprint
      && checkAutomaticPreview
      && String(input.expectedPricingFingerprint) !== fingerprint
    ) {
      return failure(
        'SALES_PRICE_CHANGED',
        'Pricing rules changed after preview',
        false,
        {
          line: index + 1,
          variantId: input.variantId,
          expectedPricingFingerprint: String(input.expectedPricingFingerprint),
          currentPricingFingerprint: fingerprint,
          currentSystemUnitPriceMinor: reviewedSystemPrice,
        },
      );
    }

    const finalUnitPriceMinor = saved?.finalUnitPriceMinor ?? manual.value ?? systemUnitPriceMinor;
    const grossMinor = halfUp(quantity * BigInt(finalUnitPriceMinor), SCALE);
    grossByLine.push(grossMinor);
    commercialLines.push(Object.freeze({
      lineNumber: index + 1,
      input,
      quantity,
      baseUnitPriceMinor,
      systemUnitPriceMinor,
      finalUnitPriceMinor,
      systemTrace,
      fingerprint,
      priceSource,
      manualOverride: saved ? saved.manualOverride : manual.value !== null,
      manualReason: saved ? saved.manualReason : manual.reason,
      ...(saved ? { savedSnapshot: saved.savedSnapshot } : {}),
    }));
  }

  // Append groups in request order after ordinary rows. The canonical trace,
  // not a client price or a fake manual override, owns each component price.
  for (const combo of combos.lines) {
    const quantity = parseScaledDecimal(combo.input.quantity, { allowZero:false, maxWholeDigits:14 });
    if (quantity === null || halfUp(quantity * BigInt(combo.unitPrice), SCALE) - combo.rounding !== combo.basis) {
      return failure('COMBO_SNAPSHOT_INVALID','Phân bổ giá combo không khớp dòng hàng');
    }
    grossByLine.push(combo.basis);
    commercialLines.push(Object.freeze({
      lineNumber:commercialLines.length+1,input:combo.input,quantity,
      baseUnitPriceMinor:combo.unitPrice,systemUnitPriceMinor:combo.unitPrice,finalUnitPriceMinor:combo.unitPrice,
      systemTrace:Object.freeze([combo.marker]),fingerprint:combo.marker.header.fingerprint,
      priceSource:'PRICE_ENGINE',manualOverride:false,manualReason:null,combo,
    }));
  }
  const grossTotalMinor = grossByLine.reduce((sum, value) => sum + value, 0n);
  if (combos.groupCount && !validateComboMoneyPrecision(grossTotalMinor, grossTotalMinor + combos.lines.reduce((sum,line)=>sum+line.rounding,0n)).ok) {
    return failure('COMBO_MONEY_OVERFLOW','Tổng tiền đơn có combo vượt giới hạn chứng từ');
  }
  const targetMinor = documentDiscountTarget({
    mode: documentDiscount.mode,
    valueScaled: documentDiscount.scaled,
    grossTotalMinor,
  });
  const allocated = allocateLargestRemainder(grossByLine, targetMinor);
  if (!allocated.ok) return allocated;

  const legacyLines = commercialLines.map((line, index) => ({
    ...line.input,
    manualUnitPriceMinor: undefined,
    manualReason: undefined,
    commercialAppliedPrice: Object.freeze({
      unitPriceMinor: line.finalUnitPriceMinor,
      source: line.manualOverride ? 'MANUAL_OVERRIDE' : 'PRICE_ENGINE',
      manualReason: line.manualReason,
      ...(line.combo?.savedLine ? { savedComboLine:line.combo.savedLine } : {}),
    }),
    ...(line.combo
      ? { discountMode:'TOTAL_AMOUNT', discountValue:(line.combo.rounding + allocated.allocations[index]).toString() }
      : documentDiscount.positive
      ? {
          discountMode: 'TOTAL_AMOUNT',
          discountValue: allocated.allocations[index].toString(),
        }
      : {}),
  }));

  return Object.freeze({
    ok: true,
    channel: channelResult.channel,
    priceSelectionMode,
    documentDiscount,
    commercialLines,
    comboGroupCount:combos.groupCount,
    legacyPayload: Object.freeze({
      ...normalizedPayload,
      lines: Object.freeze(legacyLines),
    }),
    legacyRequestContext: withCommercialPricingBoundary(requestContext),
  });
}

function mergeCommercialFacts(salesOrder, facts) {
  if (!salesOrder || !Array.isArray(salesOrder.versions)) return salesOrder;
  const versionFacts = new Map(
    facts.versions.map((version) => [String(version.version_number), version]),
  );
  const lineFacts = new Map();
  for (const line of facts.lines) {
    const key = `${line.version_number}:${line.line_number}`;
    lineFacts.set(key, line);
  }
  const versions = salesOrder.versions.map((version) => {
    const commercial = versionFacts.get(String(version.versionNumber));
    const lines = Array.isArray(version.lines)
      ? version.lines.map((line) => {
          const fact = lineFacts.get(`${version.versionNumber}:${line.lineNumber}`);
          return fact ? Object.freeze({
            ...line,
            baseUnitPrice: fact.base_unit_price === null ? null : String(fact.base_unit_price),
            systemUnitPrice: fact.system_unit_price === null ? null : String(fact.system_unit_price),
            priceSource: fact.price_source ?? line.priceSource,
            manualOverrideReason: fact.manual_override_reason ?? null,
            pricingTrace: Array.isArray(fact.pricing_trace_snapshot)
              ? fact.pricing_trace_snapshot
              : [],
          }) : line;
        })
      : version.lines;
    return commercial ? Object.freeze(projectComboGroups({
      ...version,
      salesChannelId: commercial.sales_channel_id ?? null,
      salesChannelCode: commercial.sales_channel_code_snapshot ?? null,
      salesChannelName: commercial.sales_channel_name_snapshot ?? null,
      priceSelectionMode: commercial.price_selection_mode ?? 'STANDARD',
      documentDiscountMode: commercial.document_discount_mode ?? 'NONE',
      documentDiscountValue: String(commercial.document_discount_value ?? 0),
      documentDiscountReason: commercial.document_discount_reason ?? null,
      lines,
    })) : version;
  });
  const current = versions.find(
    (version) => String(version.versionNumber) === String(salesOrder.currentVersionNumber),
  ) ?? versions.at(-1);
  return Object.freeze({
    ...salesOrder,
    salesChannelId: current?.salesChannelId ?? null,
    salesChannelCode: current?.salesChannelCode ?? null,
    salesChannelName: current?.salesChannelName ?? null,
    priceSelectionMode: current?.priceSelectionMode ?? 'STANDARD',
    versions: Object.freeze(versions),
  });
}

function mergeSourceEmployeeFacts(salesOrder, facts) {
  if (!salesOrder) return salesOrder;
  const versionFacts = new Map(
    (facts?.versions ?? []).map((version) => [String(version.version_number), version.source_employee_id ?? null]),
  );
  const versions = Array.isArray(salesOrder.versions)
    ? salesOrder.versions.map((version) => Object.freeze({
        ...version,
        sourceEmployeeId: versionFacts.get(String(version.versionNumber)) ?? null,
      }))
    : salesOrder.versions;
  return Object.freeze({
    ...salesOrder,
    sourceEmployeeId: facts?.order?.source_employee_id ?? null,
    versions,
  });
}

function mergeFulfillmentProjection(salesOrder, fulfillment) {
  if (!salesOrder) return salesOrder;
  return Object.freeze({
    ...salesOrder,
    fulfillmentStatus: fulfillment?.status ?? salesOrder.fulfillmentStatus,
    fulfillment: fulfillment ?? null,
  });
}

async function enrichResult(client, requestContext, result) {
  if (!result?.ok || !result.salesOrder?.id) return result;
  const [facts, fulfillment, sourceEmployeeFacts, deliveryExecutionFacts] = await Promise.all([
    commercialRepository.loadCommercialFacts(client, {
      installationId: requestContext.installationId,
      salesOrderId: result.salesOrder.id,
    }),
    fulfillmentService.loadSalesOrderFulfillment(client, {
      requestContext,
      salesOrderId: result.salesOrder.id,
    }),
    sourceEmployeeRepository.loadSourceEmployeeFacts(client, {
      installationId: requestContext.installationId,
      salesOrderId: result.salesOrder.id,
    }),
    deliveryExecutionRepository.listVersionDeliveryExecutionModes(client, {
      installationId: requestContext.installationId,
      salesOrderId: result.salesOrder.id,
    }),
  ]);
  const enrichedOrder = mergeFulfillmentProjection(
    mergeSourceEmployeeFacts(
      mergeCommercialFacts(result.salesOrder, facts),
      sourceEmployeeFacts,
    ),
    fulfillment,
  );
  return Object.freeze({
    ...result,
    salesOrder: mergeDetailedOrder(enrichedOrder, deliveryExecutionFacts),
  });
}

async function applySnapshotAndReload(client, {
  requestContext,
  result,
  versionNumber,
  prepared,
}) {
  if (!result.ok) return result;
  if (prepared.comboGroupCount) {
    const version=result.salesOrder.versions?.find(row=>Number(row.versionNumber)===Number(versionNumber));
    const amounts=[version?.subtotal,version?.discountTotal,version?.taxTotal,version?.total].map(storedVnd);
    if (amounts.some(value=>value===null)||!validateComboMoneyPrecision(...amounts.map(BigInt)).ok) {
      return failure('COMBO_MONEY_OVERFLOW','Tổng tiền đơn có combo vượt giới hạn chứng từ');
    }
    for (const fact of prepared.commercialLines.filter(row=>row.combo)) {
      const line=version.lines?.find(row=>row.lineNumber===fact.lineNumber);
      const component=fact.combo.marker.component;
      if (!line||line.variantId!==component.variantId||line.unitId!==component.unitId
        || parseScaledDecimal(line.quantity)!==parseScaledDecimal(component.quantity)
        || parseScaledDecimal(line.baseQuantity)!==parseScaledDecimal(component.baseQuantity)
        || storedVnd(line.unitPrice)!==fact.combo.unitPrice) {
        return failure('COMBO_SNAPSHOT_INVALID','Dòng hàng lưu không khớp phân bổ combo');
      }
    }
  }
  const applied = await commercialRepository.applyCommercialSnapshot(client, {
    installationId: requestContext.installationId,
    salesOrderId: result.salesOrder.id,
    versionNumber,
    channel: prepared.channel,
    priceSelectionMode: prepared.priceSelectionMode,
    documentDiscount: prepared.documentDiscount,
    lines: prepared.commercialLines,
  });
  if (!applied) {
    return failure(
      'SALES_ORDER_COMMERCIAL_SNAPSHOT_FAILED',
      'Sales Order commercial snapshot could not be persisted',
      true,
    );
  }
  const reloaded = await legacy.getSalesOrder(client, {
    requestContext,
    id: result.salesOrder.id,
  });
  const enriched=await enrichResult(client, requestContext, reloaded);
  if (prepared.comboGroupCount && enriched.ok) {
    const saved=enriched.salesOrder.versions?.find(row=>Number(row.versionNumber)===Number(versionNumber));
    if (saved?.comboSnapshotInvalid||saved?.comboGroups?.length!==prepared.comboGroupCount) {
      return failure('COMBO_SNAPSHOT_INVALID','Không thể xác nhận nhóm combo sau khi lưu');
    }
  }
  return enriched;
}

export async function listSalesOrders(client, input) {
  const result = await legacy.listSalesOrders(client, input);
  if (!result?.ok || !Array.isArray(result.salesOrders) || result.salesOrders.length === 0) return result;
  const rows = await deliveryExecutionRepository.listCurrentDeliveryExecutionModes(client, {
    installationId: input.requestContext.installationId,
    salesOrderIds: result.salesOrders.map((order) => order.id),
  });
  const facts = new Map(rows.map((row) => [
    row.sales_order_id,
    Object.freeze({
      deliveryExecutionMode: fallbackExecutionMode(row.delivery_mode, row.delivery_execution_mode),
      total: String(row.total ?? 0),
    }),
  ]));
  return Object.freeze({
    ...result,
    salesOrders: Object.freeze(result.salesOrders.map((order) => {
      const fact = facts.get(order.id);
      return Object.freeze({
        ...order,
        deliveryExecutionMode: fact?.deliveryExecutionMode
          ?? fallbackExecutionMode(order.deliveryMode, null),
        total: fact?.total ?? '0',
      });
    })),
  });
}

export async function getSalesOrder(client, input) {
  return enrichResult(client, input.requestContext, await legacy.getSalesOrder(client, input));
}

export async function createSalesOrder(client, { requestContext, payload }) {
  const deliveryExecution = normalizeDeliveryExecution(payload);
  if (!deliveryExecution.ok) return deliveryExecution;

  const sourceEmployee = sourceEmployeeContext(requestContext, payload);
  if (!sourceEmployee.ok) return sourceEmployee;
  if (sourceEmployee.employeeId) {
    const activeEmployee = await sourceEmployeeRepository.getActiveSourceEmployee(client, {
      installationId: requestContext.installationId,
      employeeId: sourceEmployee.employeeId,
    });
    if (!activeEmployee) {
      return failure('MCP_SOURCE_EMPLOYEE_INVALID', 'Nhân viên MCP không còn hiệu lực trong Công Ty.');
    }
  }

  const prepared = await prepareCommercialPayload(client, { requestContext, payload });
  if (!prepared.ok) return prepared;
  const result = await legacy.createSalesOrder(client, {
    requestContext: initialMcpCreateReadContext(prepared.legacyRequestContext, sourceEmployee.employeeId),
    payload: prepared.legacyPayload,
  });
  if (!result.ok) return result;
  if (sourceEmployee.employeeId) {
    const provenanceApplied = await sourceEmployeeRepository.setInitialSourceEmployeeSnapshot(client, {
      installationId: requestContext.installationId,
      salesOrderId: result.salesOrder.id,
      versionNumber: 1,
      employeeId: sourceEmployee.employeeId,
    });
    if (!provenanceApplied) {
      return failure(
        'MCP_SOURCE_EMPLOYEE_SNAPSHOT_FAILED',
        'Không thể ghi nhận nhân viên nguồn cho đơn MCP.',
        true,
      );
    }
  }
  const executionApplied = await deliveryExecutionRepository.setVersionDeliveryExecutionMode(client, {
    installationId: requestContext.installationId,
    salesOrderId: result.salesOrder.id,
    versionNumber: 1,
    deliveryExecutionMode: deliveryExecution.deliveryExecutionMode,
  });
  if (!executionApplied) {
    return failure(
      'SALES_ORDER_DELIVERY_EXECUTION_SNAPSHOT_FAILED',
      'Không thể lưu hình thức giao nhận của đơn.',
      true,
    );
  }
  return applySnapshotAndReload(client, {
    requestContext,
    result,
    versionNumber: 1,
    prepared,
  });
}

export async function updateSalesOrderDraft(client, {
  requestContext,
  id,
  versionNumber,
  payload,
  sourceVersionNumber = null,
}) {
  const deliveryExecution = normalizeDeliveryExecution(payload);
  if (!deliveryExecution.ok) return deliveryExecution;

  // Keep the source snapshot stable until the transaction commits. Normal draft
  // edits may use only that draft's IDs; quick edit supplies the current confirmed
  // version as a server-owned argument, never a client-selected historical version.
  const before = await getSalesOrder(client, { requestContext, id, forUpdate: true });
  if (!before.ok) return before;
  const targetDraft = before.salesOrder.versions?.find((version) => version.status === 'draft'
    && (versionNumber == null || Number(version.versionNumber) === Number(versionNumber)));
  if (!targetDraft) return failure('SALES_ORDER_DRAFT_NOT_FOUND', 'Không tìm thấy bản nháp cần sửa.');
  const sourceVersion = sourceVersionNumber === null ? targetDraft : before.salesOrder.versions?.find(
    (version) => version.status === 'confirmed'
      && String(version.versionNumber) === String(sourceVersionNumber)
      && String(version.versionNumber) === String(before.salesOrder.currentVersionNumber),
  );
  if (!sourceVersion) return failure('REVISION_CONFLICT', 'Phiên bản đơn đã thay đổi. Hãy tải lại trước khi lưu.', true);
  const preserved = preserveStoredManualLinePrices({ versions: [sourceVersion] }, payload);
  if (!preserved.ok) return preserved;
  const prepared = await prepareCommercialPayload(client, {
    requestContext, payload: preserved.payload, sourceVersion,
    allowCombo: before.salesOrder.sourceType==='MANUAL' && (before.salesOrder.status==='draft' && sourceVersionNumber===null
      || before.salesOrder.status==='confirmed' && companyComboSalesEnabled(requestContext)),
  });
  if (!prepared.ok) return prepared;
  const result = await legacy.updateSalesOrderDraft(client, {
    requestContext: prepared.legacyRequestContext,
    id,
    versionNumber,
    payload: prepared.legacyPayload,
  });
  if (!result.ok) return result;
  const draft = result.salesOrder.versions?.find((version) => version.status === 'draft');
  const resolvedVersion = Number(versionNumber ?? draft?.versionNumber ?? result.salesOrder.currentVersionNumber);
  const executionApplied = await deliveryExecutionRepository.setVersionDeliveryExecutionMode(client, {
    installationId: requestContext.installationId,
    salesOrderId: id,
    versionNumber: resolvedVersion,
    deliveryExecutionMode: deliveryExecution.deliveryExecutionMode,
  });
  if (!executionApplied) {
    return failure(
      'SALES_ORDER_DELIVERY_EXECUTION_SNAPSHOT_FAILED',
      'Không thể lưu hình thức giao nhận của đơn.',
      true,
    );
  }
  return applySnapshotAndReload(client, {
    requestContext,
    result,
    versionNumber: resolvedVersion,
    prepared,
  });
}

export async function createSalesOrderAmendment(client, { requestContext, id, payload }) {
  const before = await getSalesOrder(client, { requestContext, id });
  if (!before.ok) return before;
  const current=before.salesOrder.versions?.find(version=>String(version.versionNumber)===String(before.salesOrder.currentVersionNumber));
  if (current?.comboSnapshotInvalid || (current?.comboGroups?.length && !companyComboSalesEnabled(requestContext))) {
    return failure('COMBO_AMENDMENT_LOCKED','Chưa thể điều chỉnh đơn có combo. Hãy kiểm tra dữ liệu hoặc quyền mở bán combo.');
  }
  const fromVersionNumber = Number(before.salesOrder.currentVersionNumber);
  const sourceExecutionMode = before.salesOrder.deliveryExecutionMode;
  const result = await legacy.createSalesOrderAmendment(client, { requestContext, id, payload });
  if (!result.ok) return result;
  const draft = result.salesOrder.versions?.find((version) => version.status === 'draft');
  const toVersionNumber = Number(draft?.versionNumber ?? fromVersionNumber + 1);
  const provenanceCopied = await sourceEmployeeRepository.copySourceEmployeeSnapshotToDraft(client, {
    installationId: requestContext.installationId,
    salesOrderId: id,
    fromVersionNumber,
    toVersionNumber,
  });
  if (!provenanceCopied) {
    return failure(
      'SALES_ORDER_SOURCE_EMPLOYEE_SNAPSHOT_FAILED',
      'Không thể sao chép nguồn nhân viên sang phiên bản điều chỉnh.',
      true,
    );
  }
  const copied = await commercialRepository.copyCommercialSnapshotToDraft(client, {
    installationId: requestContext.installationId,
    salesOrderId: id,
    fromVersionNumber,
    toVersionNumber,
  });
  if (!copied) {
    return failure(
      'SALES_ORDER_COMMERCIAL_SNAPSHOT_FAILED',
      'Amendment commercial snapshot could not be copied',
      true,
    );
  }
  const executionApplied = await deliveryExecutionRepository.setVersionDeliveryExecutionMode(client, {
    installationId: requestContext.installationId,
    salesOrderId: id,
    versionNumber: toVersionNumber,
    deliveryExecutionMode: fallbackExecutionMode(draft?.deliveryMode, sourceExecutionMode),
  });
  if (!executionApplied) {
    return failure(
      'SALES_ORDER_DELIVERY_EXECUTION_SNAPSHOT_FAILED',
      'Không thể sao chép hình thức giao nhận sang bản điều chỉnh.',
      true,
    );
  }
  return enrichResult(
    client,
    requestContext,
    await legacy.getSalesOrder(client, { requestContext, id }),
  );
}

export async function quickEditManualSalesOrder(client, {
  requestContext,
  id,
  payload,
  idempotencyKey,
}) {
  // Hold the canonical order lock through the amendment and confirmation.
  const before = await getSalesOrder(client, { requestContext, id, forUpdate: true });
  if (!before.ok) return before;
  const expectedOrderRevision = String(payload?.expectedOrderRevision ?? '').trim();
  if (!/^\d+$/.test(expectedOrderRevision)) {
    return failure('EXPECTED_REVISION_REQUIRED', 'Cần phiên bản hiện tại của đơn để sửa.');
  }
  if (String(before.salesOrder.revision) !== expectedOrderRevision) {
    return failure('REVISION_CONFLICT', 'Đơn đã thay đổi. Hãy tải lại trước khi lưu.', true);
  }
  const guard = manualQuickEditGuard(before.salesOrder);
  if (!guard.ok) return guard;

  const amendment = await createSalesOrderAmendment(client, {
    requestContext,
    id,
    payload: { reason: 'Sửa đơn trước khi giao khách' },
  });
  if (!amendment.ok) return amendment;
  const draft = amendment.salesOrder.versions?.find((version) => version.status === 'draft');
  if (!draft) {
    return failure('SALES_ORDER_DRAFT_NOT_FOUND', 'Không tạo được bản lưu nội bộ để sửa đơn.', true);
  }

  const updated = await updateSalesOrderDraft(client, {
    requestContext,
    id,
    versionNumber: Number(draft.versionNumber),
    sourceVersionNumber: before.salesOrder.currentVersionNumber,
    payload: {
      ...payload,
      expectedRevision: draft.revision,
    },
  });
  if (!updated.ok) return updated;
  // Read the actual saved draft before confirming; the outer transaction rolls
  // back the draft, snapshots and allocations if an old price was replaced.
  const priceReview = guardManualEditStoredPrices(
    before.salesOrder, updated.salesOrder, payload, draft.versionNumber,
  );
  if (!priceReview.ok) return priceReview;

  return confirmSalesOrder(client, {
    requestContext,
    id,
    versionNumber: Number(draft.versionNumber),
    idempotencyKey,
    preExecutionReleaseIntent: 'manual-edit',
  });
}

export async function quickEditPickupSalesOrder(client, {
  requestContext,
  id,
  payload,
  idempotencyKey,
}) {
  const before = await getSalesOrder(client, { requestContext, id });
  if (!before.ok) return before;
  const guard = pickupQuickEditGuard(before.salesOrder);
  if (!guard.ok) return guard;
  const expectedRevision = String(payload?.expectedRevision ?? '').trim();
  if (!expectedRevision) {
    return failure('EXPECTED_REVISION_REQUIRED', 'Cần phiên bản hiện tại của đơn để sửa.');
  }
  if (String(before.salesOrder.revision) !== expectedRevision) {
    return failure('REVISION_CONFLICT', 'Đơn đã được thay đổi ở yêu cầu khác. Hãy tải lại trước khi sửa.', true);
  }

  const amendment = await createSalesOrderAmendment(client, {
    requestContext,
    id,
    payload: { reason: 'Sửa đơn trước khi Xuất kho' },
  });
  if (!amendment.ok) return amendment;
  const draft = amendment.salesOrder.versions?.find((version) => version.status === 'draft');
  if (!draft) {
    return failure('SALES_ORDER_DRAFT_NOT_FOUND', 'Không tạo được bản lưu nội bộ để sửa đơn.', true);
  }

  const updated = await updateSalesOrderDraft(client, {
    requestContext,
    id,
    versionNumber: Number(draft.versionNumber),
    sourceVersionNumber: before.salesOrder.currentVersionNumber,
    payload: {
      ...payload,
      expectedRevision: draft.revision,
    },
  });
  if (!updated.ok) return updated;

  return confirmSalesOrder(client, {
    requestContext,
    id,
    versionNumber: Number(draft.versionNumber),
    idempotencyKey,
    preExecutionReleaseIntent: 'pickup-edit',
  });
}

async function verifyDraftPricing(client, {
  requestContext,
  id,
  versionNumber,
}) {
  const snapshot = await commercialRepository.getDraftCommercialSnapshot(client, {
    installationId: requestContext.installationId,
    salesOrderId: id,
    versionNumber,
  });
  if (!snapshot) return failure('SALES_ORDER_DRAFT_NOT_FOUND', 'Draft version not found');
  if (!snapshot.version.sales_channel_id) {
    return failure('SALES_CHANNEL_REQUIRED', 'An active Sales channel is required');
  }
  const channel = await commercialRepository.getActiveSalesChannel(client, {
    installationId: requestContext.installationId,
    id: snapshot.version.sales_channel_id,
  });
  if (!channel) return failure('SALES_CHANNEL_NOT_FOUND', 'Active Sales channel not found');
  const priceSelectionMode = appliedPriceService.normalizePriceSelectionMode(
    snapshot.version.price_selection_mode,
  );
  if (!priceSelectionMode) return failure('INVALID_PRICE_SELECTION_MODE', 'Cách áp dụng giá không hợp lệ.');

  const comboVerified = snapshot.lines.some(hasComboLine);
  if (comboVerified && !comboLifecyclePreviewEnabled(requestContext)) {
    return failure('COMBO_CONFIRM_LOCKED','Đơn có combo chưa được chốt cho đến khi hoàn thành nghiệp vụ kho, giao hàng và công nợ.');
  }
  const changed = [];
  for (const line of snapshot.lines) {
    // The locked legacy path validates the allocated price and all group
    // facts. Ordinary SKU repricing would overwrite the combo allocation.
    if (hasComboLine(line)) continue;
    // A matching marker is written only from a validated, server-read saved line.
    // New and deliberately repriced rows still go through the live quote checks.
    if (hasSavedPriceSnapshot(snapshot.version, line)) continue;
    const automatic = await appliedPriceService.resolveSalesOrderAppliedPrice(client, {
      installationId: requestContext.installationId,
      payload: {
        variantId: line.variant_id,
        quantity: String(line.ordered_quantity),
        currencyCode: snapshot.version.currency_code,
        channelId: channel.id,
        salesChannelId: channel.id,
        priceSelectionMode,
        ...(snapshot.version.customer_mode_snapshot === 'WALK_IN'
          ? {}
          : { customerId: snapshot.version.customer_id }),
      },
    });
    if (!automatic.ok) {
      if (automatic.code === 'BASE_PRICE_NOT_FOUND' && line.price_source === 'MANUAL_OVERRIDE') {
        continue;
      }
      changed.push({
        line: Number(line.line_number),
        variantId: line.variant_id,
        code: automatic.code,
      });
      continue;
    }
    const currentSystem = String(
      automatic.resolution.systemUnitPriceMinor
        ?? automatic.resolution.finalUnitPriceMinor,
    );
    const currentFingerprint = automatic.resolution.resolutionFingerprint
      ?? canonicalPricingFingerprint(automatic.resolution);
    const storedTrace = Array.isArray(line.pricing_trace_snapshot)
      ? line.pricing_trace_snapshot
      : [];
    const storedFingerprint = storedTrace.find(
      (step) => step?.kind === 'RESOLUTION',
    )?.resolutionFingerprint ?? null;
    if (
      currentSystem !== String(line.system_unit_price)
      || (storedFingerprint && storedFingerprint !== currentFingerprint)
    ) {
      changed.push({
        line: Number(line.line_number),
        variantId: line.variant_id,
        previousSystemUnitPriceMinor: String(line.system_unit_price),
        currentSystemUnitPriceMinor: currentSystem,
        previousPricingFingerprint: storedFingerprint,
        currentPricingFingerprint: currentFingerprint,
      });
    }
  }
  return changed.length > 0
    ? failure(
        'SALES_PRICE_CHANGED',
        'System price changed after the draft was reviewed',
        false,
        { lines: changed },
      )
    : { ok: true, comboVerified };
}

export async function confirmSalesOrder(client, {
  requestContext,
  id,
  versionNumber,
  idempotencyKey,
  expectedRevision = null,
  preExecutionReleaseIntent = 'amendment',
}) {
  const existing = await getSalesOrder(client, { requestContext, id });
  if (!existing.ok) return existing;
  const draft = existing.salesOrder.versions?.find((version) => version.status === 'draft');
  const resolvedVersion = Number(
    versionNumber
      ?? draft?.versionNumber
      ?? existing.salesOrder.currentVersionNumber,
  );
  const targetVersion = existing.salesOrder.versions?.find(
    (version) => Number(version.versionNumber) === resolvedVersion,
  );
  const transition = await guardDeliveryExecutionTransition(client, {
    requestContext,
    salesOrder: existing.salesOrder,
    targetVersion,
  });
  if (!transition.ok) return transition;
  const previousVersion=existing.salesOrder.versions?.find(version=>String(version.versionNumber)===String(existing.salesOrder.currentVersionNumber));
  const replacingCombo=existing.salesOrder.status==='confirmed' && Boolean(previousVersion?.comboGroups?.length || previousVersion?.comboSnapshotInvalid);
  if (replacingCombo && (previousVersion.comboSnapshotInvalid || !companyComboSalesEnabled(requestContext) || !comboLifecyclePreviewEnabled(requestContext))) {
    return failure('COMBO_AMENDMENT_LOCKED','Chưa thể xác nhận điều chỉnh đơn có combo.');
  }
  const verified = await verifyDraftPricing(client, {
    requestContext,
    id,
    versionNumber: resolvedVersion,
  });
  if (!verified.ok) return verified;

  // Keep the observed version and its catalog identity stable through demand
  // persistence. Catalog locks precede warehouse/SKU locks for combo orders.
  if (verified.comboVerified || replacingCombo) {
    if (expectedRevision != null && String(expectedRevision).trim() !== String(existing.salesOrder.revision)) {
      return failure('REVISION_CONFLICT', 'Đơn đã thay đổi. Hãy tải lại trước khi chốt.', true);
    }
    await lockComboFulfillmentCatalog(client, {
      installationId: requestContext.installationId,
      salesOrderId: id,
      versionNumber: resolvedVersion,
    });
  }

  // Lock all affected warehouse/SKU scopes before legacy confirmation takes
  // FOR UPDATE on the Sales Order row or releases exact allocations.
  await lockOrderStockScopes(client, {
    installationId: requestContext.installationId,
    salesOrderId: id,
    versionNumber: resolvedVersion,
  });

  const replacingConfirmedVersion = existing.salesOrder.status === 'confirmed'
    && Number(existing.salesOrder.currentVersionNumber) !== resolvedVersion;
  if (replacingConfirmedVersion) {
    const released = await manualEditReleaseService.releasePreExecutionAllocations(client, {
      requestContext,
      salesOrderId: id,
      idempotencyKey: idempotencyKey ?? id,
      intentName: preExecutionReleaseIntent,
    });
    if (!released.ok) return released;
  }

  const result = await legacy.confirmSalesOrder(client, {
    requestContext,
    id,
    versionNumber: resolvedVersion,
    idempotencyKey,
    expectedRevision: verified.comboVerified || replacingCombo ? expectedRevision ?? existing.salesOrder.revision : expectedRevision,
    verifiedCombo: verified.comboVerified === true,
  });
  if (!result.ok) return result;
  const fulfillment = await fulfillmentService.replaceSalesOrderFulfillmentDemand(client, {
    requestContext,
    salesOrderId: id,
    versionNumber: resolvedVersion,
  });
  if (!fulfillment.ok) return fulfillment;
  // Fulfillment updates the order header after legacy confirmation. Refresh
  // it even when the caller cannot read the fulfillment detail projection.
  return enrichResult(client, requestContext, await legacy.getSalesOrder(client, { requestContext, id }));
}

export async function cancelSalesOrder(client, input) {
  if (!IDEMPOTENCY_KEY_PATTERN.test(String(input.idempotencyKey ?? ''))) {
    return failure('INVALID_IDEMPOTENCY_KEY', 'Khóa chống ghi trùng không hợp lệ.');
  }
  const before = await getSalesOrder(client, {
    requestContext: input.requestContext,
    id: input.id,
  });
  if (!before.ok) return before;

  const reason = String(input.payload?.reason ?? '').trim();
  if (!reason || reason.length > 1000) {
    return failure('CANCELLATION_REASON_REQUIRED', 'Vui lòng nhập lý do hủy đơn, tối đa 1000 ký tự.');
  }
  if (!['draft', 'confirmed'].includes(before.salesOrder.status)) {
    return failure('INVALID_STATUS_TRANSITION', 'Đơn ở trạng thái hiện tại không thể hủy trực tiếp.');
  }

  if (before.salesOrder.status === 'confirmed') {
    await lockOrderStockScopes(client, {
      installationId: input.requestContext.installationId,
      salesOrderId: input.id,
    });
    const released = await manualEditReleaseService.releasePreExecutionAllocations(client, {
      requestContext: input.requestContext,
      salesOrderId: input.id,
      idempotencyKey: input.idempotencyKey,
      intentName: 'cancel',
    });
    if (!released.ok) return released;
  }

  const cancelledId = await salesOrderRepository.cancelSalesOrder(client, {
    installationId: input.requestContext.installationId,
    salesOrderId: input.id,
    reason,
    actorId: input.requestContext.actorId,
  });
  if (!cancelledId) {
    return failure('CANCEL_CONFLICT', 'Đơn đã thay đổi trong lúc hủy. Hãy tải lại rồi thử lại.', true);
  }

  const fulfillment = await fulfillmentService.cancelSalesOrderFulfillmentDemand(client, {
    requestContext: input.requestContext,
    salesOrderId: input.id,
  });
  if (!fulfillment.ok) return fulfillment;
  const result = await legacy.getSalesOrder(client, {
    requestContext: input.requestContext,
    id: input.id,
  });
  return enrichResult(client, input.requestContext, result);
}

export async function closeSalesOrderAfterExecution(client, input) {
  if (!IDEMPOTENCY_KEY_PATTERN.test(String(input.idempotencyKey ?? ''))) {
    return failure('INVALID_IDEMPOTENCY_KEY', 'Khóa chống ghi trùng không hợp lệ.');
  }
  const reason = String(input.payload?.reason ?? '').trim();
  if (!reason || reason.length > 1000) {
    return failure('EXECUTION_CLOSE_REASON_REQUIRED', 'Vui lòng nhập lý do kết thúc đơn, tối đa 1000 ký tự.');
  }
  const facts = await deliveryExecutionRepository.getSalesOrderExecutionCloseFacts(client, {
    installationId: input.requestContext.installationId,
    salesOrderId: input.id,
  });
  if (!facts) return failure('SALES_ORDER_NOT_FOUND', 'Không tìm thấy đơn bán hàng.');
  if (facts.status !== 'confirmed') return failure('INVALID_STATUS_TRANSITION', 'Chỉ đơn đã xác nhận mới có thể kết thúc sau đối soát.');
  if (Number(facts.delivery_attempts) < 1) {
    return failure('SALES_ORDER_EXECUTION_CLOSE_NOT_ALLOWED', 'Đơn chưa có kết quả giao nhận thực tế nên không thể kết thúc theo quy trình này.');
  }
  if (Number(facts.open_trips) > 0) {
    return failure('SALES_ORDER_EXECUTION_CLOSE_BLOCKED', 'Còn chuyến chưa được Công Ty đối soát và đóng.');
  }
  await lockOrderStockScopes(client, {
    installationId: input.requestContext.installationId,
    salesOrderId: input.id,
  });
  const released = await manualEditReleaseService.releaseUnexecutedAllocations(client, {
    requestContext: input.requestContext,
    salesOrderId: input.id,
    idempotencyKey: input.idempotencyKey,
  });
  if (!released.ok) return released;
  const closedId = await salesOrderRepository.closeSalesOrderAfterExecution(client, {
    installationId: input.requestContext.installationId,
    salesOrderId: input.id,
    actorId: input.requestContext.actorId,
  });
  if (!closedId) return failure('SALES_ORDER_EXECUTION_CLOSE_CONFLICT', 'Đơn đã thay đổi trong lúc kết thúc. Hãy tải lại rồi thử lại.', true);
  const fulfillment = await fulfillmentService.cancelSalesOrderFulfillmentDemand(client, {
    requestContext: input.requestContext,
    salesOrderId: input.id,
  });
  if (!fulfillment.ok) return fulfillment;
  return enrichResult(client, input.requestContext, await legacy.getSalesOrder(client, { requestContext: input.requestContext, id: input.id }));
}

export const salesOrderDeliveryExecutionInternals = Object.freeze({
  normalizeDeliveryExecution,
  fallbackExecutionMode,
  mergeDetailedOrder,
  manualQuickEditGuard,
  guardManualEditStoredPrices,
  requiresAutomaticPreviewCheck,
  preserveStoredManualLinePrices,
  pickupQuickEditGuard,
  deliveryExecutionLane,
  deliveryExecutionTransitionGuard,
});
