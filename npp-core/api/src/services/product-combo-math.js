// Internal combo arithmetic. Inputs must be resolved by the Công Ty server
// from an installation-scoped catalog/pricing/warehouse snapshot, never trusted
// from the client. No writes, pricing override, stock reservation or sales entry.
const QTY_SCALE = 1_000_000n;
// Sales Order line and version amounts use numeric(20,6): at most 14 whole digits.
const SALES_MONEY_LIMIT_MINOR = 100_000_000_000_000n;

function failure(code, message, details = {}) {
  return { ok: false, code, message, retryable: false, details };
}

/**
 * Validate nonnegative whole minor amounts before persistence. Use the same
 * guard on canonical post-tax line amounts and accumulated document totals
 * (including ordinary lines) when wiring the sales-order integration.
 */
export function validateComboMoneyPrecision(...amountsMinor) {
  if (amountsMinor.length === 0 || amountsMinor.some(amount =>
    typeof amount !== 'bigint' || amount < 0n || amount >= SALES_MONEY_LIMIT_MINOR)) {
    return failure('COMBO_MONEY_OVERFLOW', 'Số tiền combo vượt giới hạn lưu chứng từ hoặc không hợp lệ');
  }
  return { ok: true };
}

function parseUnsigned(value, fractionDigits, wholeDigits) {
  if (typeof value !== 'string') return null;
  const pattern = new RegExp('^(0|[1-9]\\d{0,' + (wholeDigits - 1) + '})'
    + (fractionDigits ? '(?:\\.(\\d{1,' + fractionDigits + '}))?' : '') + '$');
  const match = pattern.exec(value);
  if (!match) return null;
  const scale = 10n ** BigInt(fractionDigits);
  return BigInt(match[1]) * scale + BigInt((match[2] ?? '').padEnd(fractionDigits, '0') || '0');
}

function formatUnsigned(value, digits) {
  const scale = 10n ** BigInt(digits);
  const fraction = (value % scale).toString().padStart(digits, '0').replace(/0+$/, '');
  return fraction ? (value / scale).toString() + '.' + fraction : (value / scale).toString();
}

function validId(value) {
  return typeof value === 'string' && value.length > 0 && value.trim() === value;
}

function normalizeComponentQuantities(components) {
  if (!Array.isArray(components) || components.length === 0) {
    return failure('COMBO_COMPONENTS_REQUIRED', 'Combo phải có sản phẩm thành phần');
  }
  const ids = new Set();
  const normalized = [];
  for (const component of components) {
    const variantId = component?.variantId;
    const quantity = parseUnsigned(component?.quantityPerBundle, 6, 14);
    if (!validId(variantId) || quantity === null || quantity <= 0n) {
      return failure('INVALID_COMBO_COMPONENT', 'Mã hoặc số lượng thành phần combo không hợp lệ');
    }
    if (ids.has(variantId)) {
      return failure('DUPLICATE_COMBO_COMPONENT', 'SKU thành phần bị trùng', { variantId });
    }
    ids.add(variantId);
    normalized.push({ component, variantId, quantity });
  }
  return { ok: true, components: normalized };
}

/**
 * The availability on each row is the same warehouse-scoped base quantity
 * from the canonical inventory preview, after existing holds. The caller
 * must verify that all components are active, eligible, physical SKUs with
 * one active inventory base, and that the warehouse is authorized.
 */
export function computeComboAvailability(components) {
  const normalized = normalizeComponentQuantities(components);
  if (!normalized.ok) return normalized;
  const demands = new Map();
  for (const { component, variantId, quantity } of normalized.components) {
    const baseVariantId = component.baseVariantId;
    const conversion = parseUnsigned(component.conversionToBase, 6, 14);
    const available = parseUnsigned(component.availableBaseQuantity, 12, 18);
    if (!validId(baseVariantId) || conversion === null || conversion <= 0n || available === null) {
      return failure('COMBO_STOCK_CONTEXT_INVALID', 'Thiếu thông tin quy đổi hoặc tồn khả dụng', { variantId });
    }
    const demand = quantity * conversion; // scale 12, exact
    // Existing Sales Order base quantities have scale 6. Fail closed rather
    // than advertise capacity that could differ after per-line rounding.
    if (demand % QTY_SCALE !== 0n || demand / QTY_SCALE >= 10n ** 20n) {
      return failure('COMBO_BASE_QUANTITY_UNREPRESENTABLE', 'Số lượng quy đổi thành phần vượt độ chính xác hoặc giới hạn dòng đơn', { variantId });
    }
    const existing = demands.get(baseVariantId);
    if (existing && existing.available !== available) {
      return failure('COMBO_STOCK_SNAPSHOT_MISMATCH', 'Tồn khả dụng của cùng mã tồn kho không nhất quán', { baseVariantId });
    }
    demands.set(baseVariantId, {
      available,
      demand: (existing?.demand ?? 0n) + demand,
    });
  }
  let availableBundles = null;
  const baseDemand = [];
  for (const [baseVariantId, { available, demand }] of demands) {
    const capacity = available / demand;
    availableBundles = availableBundles === null || capacity < availableBundles ? capacity : availableBundles;
    baseDemand.push({ baseVariantId, quantityPerBundle: formatUnsigned(demand, 12) });
  }
  return {
    ok: true,
    availableBundles: availableBundles.toString(),
    baseDemand,
  };
}

/**
 * Allocate the whole combo price on an explicitly chosen common tax basis.
 * Reference unit amounts must be canonical prices on that same basis.
 * This is NOT an independent price resolver or a manual-price override.
 * Tax and persisted line commercial facts must use the canonical
 * sales-order-commercial functions in the integration service.
 */
export function allocateComboPrice({ bundlePriceMinor, bundleCount, taxBasis, components } = {}) {
  if (taxBasis !== 'INCLUSIVE' && taxBasis !== 'EXCLUSIVE') {
    return failure('COMBO_TAX_BASIS_REQUIRED', 'Cần xác định giá combo đã gồm hay chưa gồm thuế');
  }
  const price = parseUnsigned(bundlePriceMinor, 0, 19);
  const count = parseUnsigned(bundleCount, 0, 14);
  if (price === null || count === null || count <= 0n) {
    return failure('INVALID_COMBO_PRICE_OR_COUNT', 'Giá combo hoặc số bộ không hợp lệ');
  }
  const normalized = normalizeComponentQuantities(components);
  if (!normalized.ok) return normalized;
  const target = price * count;
  const moneyPrecision = validateComboMoneyPrecision(target);
  if (!moneyPrecision.ok) return moneyPrecision;
  // All allocated amounts are nonnegative and sum to target, so they also fit.
  const rows = [];
  let totalWeight = 0n;
  for (const { component, variantId, quantity } of normalized.components) {
    const reference = parseUnsigned(component.referenceUnitPriceMinor, 0, 19);
    if (reference === null) {
      return failure('COMBO_REFERENCE_PRICE_REQUIRED', 'Thiếu giá tham chiếu của thành phần combo', { variantId });
    }
    const lineQuantity = quantity * count;
    if (lineQuantity >= 10n ** 20n) {
      return failure('COMBO_QUANTITY_OVERFLOW', 'Số lượng thành phần vượt giới hạn dòng đơn', { variantId });
    }
    const weight = reference * quantity;
    rows.push({ variantId, lineQuantity, weight, amount: 0n, remainder: 0n });
    totalWeight += weight;
  }
  if (target > 0n && totalWeight === 0n) {
    return failure('COMBO_REFERENCE_TOTAL_ZERO', 'Không thể phân bổ giá combo khi tổng giá tham chiếu bằng không');
  }
  if (target > 0n) {
    let assigned = 0n;
    for (const row of rows) {
      const numerator = row.weight * target;
      row.amount = numerator / totalWeight;
      row.remainder = numerator % totalWeight;
      assigned += row.amount;
    }
    // Stable tie-break by canonical component position. Never allocate any
    // amount to zero-weight rows. Unlike a discount, the bundle may cost more
    // than the reference sum, so no upper bound by weight is imposed.
    const ranked = rows.map((row, index) => ({ row, index }))
      .filter(({ row }) => row.weight > 0n)
      .sort((a, b) => a.row.remainder === b.row.remainder
        ? a.index - b.index : a.row.remainder > b.row.remainder ? -1 : 1);
    let remaining = target - assigned;
    for (const { row } of ranked) {
      if (remaining === 0n) break;
      row.amount += 1n;
      remaining -= 1n;
    }
    if (remaining !== 0n) {
      return failure('COMBO_ALLOCATION_FAILED', 'Tổng phân bổ giá combo không khớp');
    }
  }
  return {
    ok: true,
    taxBasis,
    basisTotalMinor: target.toString(),
    lines: rows.map(({ variantId, lineQuantity, amount }) => ({
      variantId,
      quantity: formatUnsigned(lineQuantity, 6),
      allocatedBasisMinor: amount.toString(),
    })),
  };
}
