import { BUSINESS_TIMEZONE, mapRow, mapRows, reportingInternals } from './reporting-common.js';
import { PERMISSIONS } from '../access/permissions.js';
import {
  appendZeroProductRows,
  buildSalesClassificationOptions,
  filterSalesFactsForDimension,
} from './reporting-sales-classification.js';

// All sales report and export queries resolve one installation-scoped employee per order.
export const SALES_CREDIT_EMPLOYEE_JOINS = `
         LEFT JOIN shared.employees source_employee ON source_employee.installation_id = so.installation_id AND source_employee.id = so.source_employee_id
         LEFT JOIN shared.users creator_user ON creator_user.installation_id = so.installation_id AND so.created_by = ('user:' || creator_user.id::text)
         LEFT JOIN shared.employees creator_employee ON creator_employee.installation_id = creator_user.installation_id AND creator_employee.id = creator_user.employee_id
         LEFT JOIN shared.employees credit_employee ON credit_employee.installation_id = so.installation_id
           AND credit_employee.id = CASE WHEN so.sales_credit_employee_source IS NOT NULL
             THEN so.sales_credit_employee_id ELSE COALESCE(source_employee.id, creator_employee.id) END`;

const SCALE = 1_000_000n;
const PERCENT_SCALE = 10_000n;

function shiftDate(date, days) {
  const value = new Date(`${date}T00:00:00.000Z`);
  value.setUTCDate(value.getUTCDate() + days);
  return value.toISOString().slice(0, 10);
}

function previousPeriod(filters) {
  const dayCount = reportingInternals.reportingRangeDays(filters.from, filters.to);
  const from = shiftDate(filters.from, -dayCount);
  const to = shiftDate(filters.from, -1);
  return Object.freeze({ from, to, fromInstant: reportingInternals.toInstant(from), toExclusiveInstant: filters.fromInstant, dayCount });
}

function decimal6(value) {
  const normalized = String(value ?? '0').trim();
  const match = normalized.match(/^(-?)(\d+)(?:\.(\d+))?$/);
  if (!match) throw Object.assign(new Error('sales_report_invalid_decimal'), { code: 'SALES_REPORT_INVALID_DECIMAL' });
  const fraction = `${match[3] ?? ''}000000`.slice(0, 6);
  const scaled = BigInt(match[2]) * SCALE + BigInt(fraction || '0');
  return match[1] ? -scaled : scaled;
}

function decimalText(value) {
  const negative = value < 0n;
  const absolute = negative ? -value : value;
  const whole = absolute / SCALE;
  const fraction = String(absolute % SCALE).padStart(6, '0').replace(/0+$/, '');
  return `${negative ? '-' : ''}${whole}${fraction ? `.${fraction}` : ''}`;
}

function roundedDivide(numerator, denominator) {
  if (denominator === 0n) return null;
  const negative = (numerator < 0n) !== (denominator < 0n);
  const n = numerator < 0n ? -numerator : numerator;
  const d = denominator < 0n ? -denominator : denominator;
  const rounded = (n + (d / 2n)) / d;
  return negative ? -rounded : rounded;
}

function percentText(numerator, denominator) {
  if (denominator === 0n) return null;
  const scaled = roundedDivide(numerator * 100n * PERCENT_SCALE, denominator);
  if (scaled === null) return null;
  const negative = scaled < 0n;
  const absolute = negative ? -scaled : scaled;
  const whole = absolute / PERCENT_SCALE;
  const fraction = String(absolute % PERCENT_SCALE).padStart(4, '0').replace(/0+$/, '');
  return `${negative ? '-' : ''}${whole}${fraction ? `.${fraction}` : ''}`;
}

function text(value, fallback = '') { const normalized = String(value ?? '').trim(); return normalized || fallback; }
function identity(value, fallback) { const normalized = text(value); return normalized || fallback; }
function unitOf(fact) { return Object.freeze({ id: text(fact.unitId) || null, code: text(fact.unitCode, 'Không xác định'), name: text(fact.unitName, text(fact.unitCode, 'Không xác định')) }); }
function currentFacts(facts) { return facts.filter((fact) => fact.period === 'current'); }

function dimensionDefinition(key) {
  const definitions = {
    customers: (fact) => ({ id: fact.customerId, code: fact.customerCode, name: text(fact.customerName, 'Khách chưa xác định'), source: 'order-snapshot' }),
    customerGroups: (fact) => ({ id: fact.customerGroupId, code: fact.customerGroupCode, name: fact.customerGroupId ? fact.customerGroupName : 'Chưa phân loại', source: fact.customerGroupSource }),
    channels: (fact) => ({ id: fact.salesChannelId, code: fact.salesChannelCode, name: fact.salesChannelId ? fact.salesChannelName : 'Chưa xác định kênh bán', source: fact.salesChannelId ? 'order-snapshot' : 'unavailable' }),
    products: (fact) => ({ id: fact.variantId, code: fact.sku, name: text(fact.itemName, 'Sản phẩm chưa xác định'), source: 'order-line-snapshot' }),
    productGroups: (fact) => ({ id: fact.productGroupId, code: fact.productGroupCode, name: fact.productGroupId ? fact.productGroupName : 'Chưa phân loại', source: fact.productGroupSource }),
    employees: (fact) => ({ id: fact.employeeId, code: fact.employeeCode, name: fact.employeeId ? fact.employeeName : 'Chưa xác định nhân viên bán hàng', source: fact.employeeSource }),
  };
  return definitions[key];
}

function breakdown(facts, key) {
  const select = dimensionDefinition(key);
  const keepQuantity = key === 'products';
  const grouped = new Map();
  const currentDenominators = new Map();
  for (const fact of facts) {
    const dimension = select(fact);
    const unit = unitOf(fact);
    const entityIdentity = identity(dimension.id, `${text(dimension.code)}|${text(dimension.name, 'Chưa xác định')}`);
    const unitIdentity = identity(unit.id, unit.code);
    const currencyCode = text(fact.currencyCode, 'VND');
    const groupKey = `${entityIdentity}|${currencyCode}${keepQuantity ? `|${unitIdentity}` : ''}`;
    const revenue = decimal6(fact.lineTotal);
    const quantity = decimal6(fact.orderedQuantity);
    const existing = grouped.get(groupKey) ?? {
      id: text(dimension.id) || null,
      code: text(dimension.code) || null,
      name: text(dimension.name, 'Chưa xác định'),
      source: text(dimension.source, 'unavailable'),
      currencyCode,
      unit: keepQuantity ? unit : Object.freeze({ id: null, code: '', name: '' }),
      currentRevenue: 0n,
      currentQuantity: 0n,
      previousRevenue: 0n,
      previousQuantity: 0n,
      documentIds: new Set(),
      customerIds: new Set(),
      productIds: new Set(),
      hasCurrent: false,
    };
    if (fact.period === 'current') {
      existing.currentRevenue += revenue;
      if (keepQuantity) existing.currentQuantity += quantity;
      existing.hasCurrent = true;
      existing.id = text(dimension.id) || existing.id;
      existing.code = text(dimension.code) || existing.code;
      existing.name = text(dimension.name, existing.name);
      existing.source = text(dimension.source, existing.source);
      if (text(fact.salesOrderId)) existing.documentIds.add(text(fact.salesOrderId));
      if (text(fact.customerId)) existing.customerIds.add(text(fact.customerId));
      if (text(fact.variantId)) existing.productIds.add(text(fact.variantId));
      currentDenominators.set(currencyCode, (currentDenominators.get(currencyCode) ?? 0n) + revenue);
    } else {
      existing.previousRevenue += revenue;
      if (keepQuantity) existing.previousQuantity += quantity;
    }
    grouped.set(groupKey, existing);
  }
  return Object.freeze([...grouped.values()].sort((left, right) => {
    if (left.hasCurrent !== right.hasCurrent) return left.hasCurrent ? -1 : 1;
    if (left.currentRevenue !== right.currentRevenue) return left.currentRevenue > right.currentRevenue ? -1 : 1;
    return left.name.localeCompare(right.name, 'vi');
  }).map((row) => {
    const denominator = currentDenominators.get(row.currencyCode) ?? 0n;
    return Object.freeze({
      id: row.id,
      code: row.code,
      name: row.name,
      source: row.source,
      currencyCode: row.currencyCode,
      revenue: decimalText(row.currentRevenue),
      quantity: keepQuantity ? decimalText(row.currentQuantity) : '',
      unit: row.unit,
      documentCount: String(row.documentIds.size),
      customerCount: String(row.customerIds.size),
      productCount: String(row.productIds.size),
      sharePercent: percentText(row.currentRevenue, denominator) ?? '0',
      previousRevenue: decimalText(row.previousRevenue),
      previousQuantity: keepQuantity ? decimalText(row.previousQuantity) : '',
      changePercent: row.previousRevenue === 0n ? null : percentText(row.currentRevenue - row.previousRevenue, row.previousRevenue),
      comparisonState: row.previousRevenue === 0n && row.currentRevenue > 0n ? 'new' : row.currentRevenue === 0n && row.previousRevenue > 0n ? 'inactive' : 'comparable',
    });
  }));
}

function breakdownTotals(facts, key) {
  const keepQuantity = key === 'products';
  const grouped = new Map();
  for (const fact of facts) {
    const currencyCode = text(fact.currencyCode, 'VND');
    const unit = unitOf(fact);
    const unitIdentity = keepQuantity ? identity(unit.id, unit.code) : '';
    const groupKey = `${currencyCode}${keepQuantity ? `|${unitIdentity}` : ''}`;
    const row = grouped.get(groupKey) ?? {
      currencyCode,
      unit: keepQuantity ? unit : Object.freeze({ id: null, code: '', name: '' }),
      currentRevenue: 0n,
      currentQuantity: 0n,
      previousRevenue: 0n,
      previousQuantity: 0n,
      documentIds: new Set(),
      customerIds: new Set(),
      productIds: new Set(),
    };
    const revenue = decimal6(fact.lineTotal);
    const quantity = decimal6(fact.orderedQuantity);
    if (fact.period === 'current') {
      row.currentRevenue += revenue;
      if (keepQuantity) row.currentQuantity += quantity;
      if (text(fact.salesOrderId)) row.documentIds.add(text(fact.salesOrderId));
      if (text(fact.customerId)) row.customerIds.add(text(fact.customerId));
      if (text(fact.variantId)) row.productIds.add(text(fact.variantId));
    } else {
      row.previousRevenue += revenue;
      if (keepQuantity) row.previousQuantity += quantity;
    }
    grouped.set(groupKey, row);
  }

  return Object.freeze([...grouped.values()].sort((left, right) =>
    left.currencyCode.localeCompare(right.currencyCode, 'vi')
      || left.unit.name.localeCompare(right.unit.name, 'vi')
  ).map((row) => Object.freeze({
    id: null,
    code: null,
    name: keepQuantity ? `Tổng ${row.unit.name || row.unit.code || 'ĐVT'}` : 'Tổng',
    source: 'total',
    currencyCode: row.currencyCode,
    unit: row.unit,
    revenue: decimalText(row.currentRevenue),
    quantity: keepQuantity ? decimalText(row.currentQuantity) : '',
    documentCount: String(row.documentIds.size),
    customerCount: String(row.customerIds.size),
    productCount: String(row.productIds.size),
    sharePercent: row.currentRevenue === 0n ? '0' : '100',
    previousRevenue: decimalText(row.previousRevenue),
    previousQuantity: keepQuantity ? decimalText(row.previousQuantity) : '',
    changePercent: row.previousRevenue === 0n
      ? null
      : percentText(row.currentRevenue - row.previousRevenue, row.previousRevenue),
    comparisonState: row.previousRevenue === 0n && row.currentRevenue > 0n
      ? 'new'
      : row.currentRevenue === 0n && row.previousRevenue > 0n
        ? 'inactive'
        : 'comparable',
  })));
}

function revenueSummary(facts) {
  const totals = new Map(); const orderSets = new Map();
  for (const fact of facts) {
    const currency = text(fact.currencyCode, 'VND');
    const row = totals.get(currency) ?? { current: 0n, previous: 0n };
    row[fact.period] += decimal6(fact.lineTotal); totals.set(currency, row);
    if (fact.period === 'current') { const orders = orderSets.get(currency) ?? new Set(); orders.add(text(fact.salesOrderId)); orderSets.set(currency, orders); }
  }
  return Object.freeze([...totals.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([currencyCode, value]) => Object.freeze({ currencyCode, revenue: decimalText(value.current), previousRevenue: decimalText(value.previous), changePercent: value.previous === 0n ? null : percentText(value.current - value.previous, value.previous), documentCount: String(orderSets.get(currencyCode)?.size ?? 0) })));
}

function quantitySummary(facts) {
  const totals = new Map();
  for (const fact of facts) {
    const unit = unitOf(fact); const key = `${text(fact.currencyCode)}|${identity(unit.id, unit.code)}`;
    const row = totals.get(key) ?? { currencyCode: text(fact.currencyCode, 'VND'), unit, current: 0n, previous: 0n };
    row[fact.period] += decimal6(fact.orderedQuantity); totals.set(key, row);
  }
  return Object.freeze([...totals.values()].sort((a, b) => `${a.currencyCode}|${a.unit.code}`.localeCompare(`${b.currencyCode}|${b.unit.code}`)).map((row) => Object.freeze({ currencyCode: row.currencyCode, unit: row.unit, quantity: decimalText(row.current), previousQuantity: decimalText(row.previous), changePercent: row.previous === 0n ? null : percentText(row.current - row.previous, row.previous) })));
}

function dailyTrend(facts, dayCount) {
  const totals = new Map();
  for (const fact of facts) { const key = `${fact.businessDate}|${fact.currencyCode}`; totals.set(key, (totals.get(key) ?? 0n) + decimal6(fact.lineTotal)); }
  const currentDates = new Set(facts.filter((fact) => fact.period === 'current').map((fact) => `${fact.businessDate}|${fact.currencyCode}`));
  return Object.freeze([...currentDates].map((key) => {
    const separator = key.indexOf('|'); const businessDate = key.slice(0, separator); const currencyCode = key.slice(separator + 1); const previousDate = shiftDate(businessDate, -dayCount);
    const revenue = totals.get(key) ?? 0n; const previousRevenue = totals.get(`${previousDate}|${currencyCode}`) ?? 0n;
    return Object.freeze({ businessDate, currencyCode, revenue: decimalText(revenue), totalValue: decimalText(revenue), previousRevenue: decimalText(previousRevenue), changePercent: previousRevenue === 0n ? null : percentText(revenue - previousRevenue, previousRevenue) });
  }).sort((a, b) => a.businessDate.localeCompare(b.businessDate) || a.currencyCode.localeCompare(b.currencyCode)));
}

function reconciliation(facts) {
  const orders = new Map();
  for (const fact of currentFacts(facts)) {
    const id = text(fact.salesOrderId);
    const row = orders.get(id) ?? { orderNumber: text(fact.orderNumber, id), currencyCode: text(fact.currencyCode), versionTotal: decimal6(fact.versionTotal), lineTotal: 0n };
    row.lineTotal += decimal6(fact.lineTotal); orders.set(id, row);
  }
  const mismatches = [...orders.entries()].flatMap(([salesOrderId, row]) => row.versionTotal === row.lineTotal ? [] : [Object.freeze({ salesOrderId, orderNumber: row.orderNumber, currencyCode: row.currencyCode, versionTotal: decimalText(row.versionTotal), lineTotal: decimalText(row.lineTotal) })]);
  if (mismatches.length) throw Object.assign(new Error('sales_report_reconciliation_failed'), { code: 'SALES_REPORT_RECONCILIATION_FAILED', details: { mismatchCount: mismatches.length, mismatches: mismatches.slice(0, 20) } });
  return Object.freeze({ ok: true, checkedOrderCount: String(orders.size), mismatchCount: '0', mismatches: Object.freeze([]) });
}

function quality(facts) {
  const current = currentFacts(facts);
  const customerGroupLegacyFallbackCount = current.filter((row) => row.customerGroupSnapshotCaptured !== true).length;
  const productGroupLegacyFallbackCount = current.filter((row) => row.productGroupSource === 'legacy-unavailable').length;
  const unitNameLegacyFallbackCount = current.filter((row) => row.unitNameSource !== 'snapshot').length;
  const unattributedEmployeeCount = current.filter((row) => row.employeeSource === 'unavailable').length;
  const warnings = [];
  if (customerGroupLegacyFallbackCount) warnings.push('Một phần đơn cũ chưa có ảnh chụp Loại khách để truy vết lịch sử; phân tích Nhóm khách vẫn dùng danh mục khách hàng hiện tại.');
  if (productGroupLegacyFallbackCount) warnings.push('Có dòng doanh thu thuộc sản phẩm hiện chưa được phân loại trong Danh mục sản phẩm.');
  if (unitNameLegacyFallbackCount) warnings.push('Một phần dòng hàng cũ chưa có tên ĐVT lịch sử; báo cáo đang ghi rõ phần dùng tên ĐVT hiện tại để tham chiếu.');
  if (unattributedEmployeeCount) warnings.push('Có dòng doanh thu chưa xác định được Nhân viên bán hàng.');
  return Object.freeze({ customerGroupLegacyFallbackCount: String(customerGroupLegacyFallbackCount), productGroupLegacyFallbackCount: String(productGroupLegacyFallbackCount), unitNameLegacyFallbackCount: String(unitNameLegacyFallbackCount), unattributedEmployeeCount: String(unattributedEmployeeCount), warnings: Object.freeze(warnings) });
}

function compatibilityCustomers(rows) {
  const grouped = new Map();
  for (const row of rows) { const key = `${identity(row.id, `${row.code}|${row.name}`)}|${row.currencyCode}`; const current = grouped.get(key) ?? { ...row, revenueValue: 0n }; current.revenueValue += decimal6(row.revenue); grouped.set(key, current); }
  return Object.freeze([...grouped.values()].sort((a, b) => a.revenueValue > b.revenueValue ? -1 : a.revenueValue < b.revenueValue ? 1 : 0).slice(0, 100).map((row) => Object.freeze({ currencyCode: row.currencyCode, customerId: row.id, customerCode: row.code, customerName: row.name, totalValue: decimalText(row.revenueValue) })));
}

// Shared query budget across concurrent sales reports. Reporting never takes
// more than four connections from the application pool, reserving capacity
// for customer, inventory and the independent warehouse selector requests.
// Queries execute against current PostgreSQL data; no stale report cache.
const MAX_SALES_QUERY_CONNECTIONS = 4;
let activeSalesQueries = 0;
const queuedSalesQueries = [];

function drainSalesQueryQueue() {
  while (activeSalesQueries < MAX_SALES_QUERY_CONNECTIONS && queuedSalesQueries.length) {
    const task = queuedSalesQueries.shift();
    activeSalesQueries += 1;
    const queueMs = Date.now() - task.queuedAt;
    const startedAt = Date.now();
    Promise.resolve()
      .then(() => task.adapter.query(task.statement, task.values))
      .then(task.resolve, task.reject)
      .finally(() => {
        activeSalesQueries -= 1;
        const executionMs = Date.now() - startedAt;
        if (queueMs >= 1000 || executionMs >= 2000) {
          console.warn(JSON.stringify({
            event: 'sales_reporting_query_stage_slow',
            queryNumber: task.queryNumber,
            queueMs,
            executionMs,
          }));
        }
        drainSalesQueryQueue();
      });
  }
}

export function runSalesQueryWithBudget(adapter, queryNumber, statement, values) {
  return new Promise((resolve, reject) => {
    queuedSalesQueries.push({
      adapter, queryNumber, statement, values,
      queuedAt: Date.now(), resolve, reject,
    });
    drainSalesQueryQueue();
  });
}

// One authorized warehouse lookup shared by the independent selector and report.
export function salesScopeWarehouses(adapter, requestContext, warehouseIds) {
  return adapter.query(`SELECT warehouse.id AS warehouse_id,
              warehouse.code AS warehouse_code,
              warehouse.name AS warehouse_name
         FROM shared.warehouses warehouse
        WHERE warehouse.installation_id = $1
          AND warehouse.id = ANY($2::uuid[])
        ORDER BY warehouse.code, warehouse.id`, [requestContext.installationId, warehouseIds]);
}

export async function salesReport(adapter, requestContext, filters, warehouseIds) {
  let queryNumber = 0;
  const boundedAdapter = {
    query: (statement, values) => runSalesQueryWithBudget(adapter, ++queryNumber, statement, values),
  };
  const previous = previousPeriod(filters);
  const employeeIds = filters.employeeIds ?? [];
  const factParams = [requestContext.installationId, warehouseIds, filters.fromInstant, filters.toExclusiveInstant, filters.warehouseId, previous.fromInstant, employeeIds];
  const currentParams = [requestContext.installationId, warehouseIds, filters.fromInstant, filters.toExclusiveInstant, filters.warehouseId, employeeIds];
  const [scopeWarehouses, summaryResult, factResult, documentsResult, productGroupsResult, productBrandsResult, customerGroupsResult, catalogProductsResult, employeeOptionsResult] = await Promise.all([
    salesScopeWarehouses(boundedAdapter, requestContext, warehouseIds),
    boundedAdapter.query(`SELECT count(*)::text AS all_order_count,
              count(*) FILTER (WHERE so.status IN ('confirmed','closed'))::text AS effective_order_count,
              count(*) FILTER (WHERE so.status = 'cancelled')::text AS cancelled_order_count,
              count(DISTINCT so.customer_id) FILTER (WHERE so.status IN ('confirmed','closed'))::text AS buyer_count
         FROM sales.sales_orders so
         ${SALES_CREDIT_EMPLOYEE_JOINS}
        WHERE so.installation_id = $1 AND so.warehouse_id = ANY($2::uuid[])
          AND so.confirmed_at >= $3::timestamptz AND so.confirmed_at < $4::timestamptz
          AND ($5::uuid IS NULL OR so.warehouse_id = $5::uuid)
          AND (cardinality($6::uuid[]) = 0 OR credit_employee.id = ANY($6::uuid[]))`, currentParams),
    boundedAdapter.query(`SELECT CASE WHEN so.confirmed_at >= $3::timestamptz THEN 'current' ELSE 'previous' END AS period,
              (so.confirmed_at AT TIME ZONE '${BUSINESS_TIMEZONE}')::date::text AS business_date,
              so.id AS sales_order_id, so.order_number, so.source_employee_id, so.created_by,
              sov.id AS sales_order_version_id, sov.currency_code, sov.total::text AS version_total,
              sov.customer_id, sov.customer_code_snapshot AS customer_code, sov.customer_name_snapshot AS customer_name,
              customer.group_id AS customer_group_id,
              customer_group.code AS customer_group_code,
              customer_group.name AS customer_group_name,
              CASE WHEN customer_group.id IS NOT NULL THEN 'current-master' ELSE 'current-unclassified' END AS customer_group_source,
              sov.customer_group_snapshot_captured,
              sov.customer_group_id_snapshot, sov.customer_group_code_snapshot, sov.customer_group_name_snapshot,
              sov.sales_channel_id, sov.sales_channel_code_snapshot AS sales_channel_code, sov.sales_channel_name_snapshot AS sales_channel_name,
              line.variant_id, line.sku_snapshot AS sku, line.item_name_snapshot AS item_name,
              product.category_id AS product_group_id,
              product_category.code AS product_group_code,
              product_category.name AS product_group_name,
              CASE WHEN product_category.id IS NOT NULL THEN 'legacy-current-master' ELSE 'legacy-unavailable' END AS product_group_source,
              product.brand_id AS brand_id,
              product_brand.code AS brand_code,
              product_brand.name AS brand_name,
              CASE WHEN product_brand.id IS NOT NULL THEN 'current-master' ELSE 'current-unavailable' END AS brand_source,
              line.unit_id, line.unit_code_snapshot AS unit_code,
              CASE WHEN line.reporting_dimension_snapshot_captured THEN line.unit_name_snapshot ELSE unit.name END AS unit_name,
              CASE WHEN line.reporting_dimension_snapshot_captured THEN 'snapshot' WHEN unit.id IS NOT NULL THEN 'legacy-current-master' ELSE 'legacy-unavailable' END AS unit_name_source,
              line.ordered_quantity::text, line.line_total::text,
              credit_employee.id AS employee_id,
              credit_employee.code AS employee_code,
              credit_employee.full_name AS employee_name,
              COALESCE(so.sales_credit_employee_source, CASE WHEN source_employee.id IS NOT NULL THEN 'order-source' WHEN creator_employee.id IS NOT NULL THEN 'creator-user' ELSE 'unavailable' END) AS employee_source
         FROM sales.sales_orders so
         JOIN LATERAL (SELECT version.* FROM sales.sales_order_versions version WHERE version.installation_id = so.installation_id AND version.sales_order_id = so.id AND version.version_status IN ('confirmed','superseded') ORDER BY version.version_number DESC LIMIT 1) sov ON true
         JOIN sales.sales_order_version_lines line ON line.installation_id = sov.installation_id AND line.sales_order_version_id = sov.id
         LEFT JOIN shared.customers customer ON customer.installation_id = sov.installation_id AND customer.id = sov.customer_id
         LEFT JOIN shared.customer_groups customer_group ON customer_group.installation_id = customer.installation_id AND customer_group.id = customer.group_id
         LEFT JOIN shared.product_variants variant ON variant.installation_id = line.installation_id AND variant.id = line.variant_id
         LEFT JOIN shared.products product ON product.installation_id = variant.installation_id AND product.id = variant.product_id
         LEFT JOIN shared.product_categories product_category ON product_category.installation_id = product.installation_id AND product_category.id = product.category_id
         LEFT JOIN shared.product_brands product_brand ON product_brand.installation_id = product.installation_id AND product_brand.id = product.brand_id
         LEFT JOIN shared.units_of_measure unit ON unit.installation_id = line.installation_id AND unit.id = line.unit_id
         ${SALES_CREDIT_EMPLOYEE_JOINS}
        WHERE so.installation_id = $1 AND so.warehouse_id = ANY($2::uuid[])
          AND so.confirmed_at >= $6::timestamptz AND so.confirmed_at < $4::timestamptz
          AND ($5::uuid IS NULL OR so.warehouse_id = $5::uuid) AND so.status IN ('confirmed','closed')
          AND (cardinality($7::uuid[]) = 0 OR credit_employee.id = ANY($7::uuid[]))
        ORDER BY so.confirmed_at, so.id, line.line_number`, factParams),
    boundedAdapter.query(`SELECT so.id AS sales_order_id, so.order_number, so.status, so.fulfillment_status, so.delivery_status, so.settlement_status, so.confirmed_at, so.warehouse_id,
              sov.currency_code, sov.total::text AS total_value, sov.customer_id, sov.customer_code_snapshot AS customer_code, sov.customer_name_snapshot AS customer_name
         FROM sales.sales_orders so
         JOIN LATERAL (SELECT version.* FROM sales.sales_order_versions version WHERE version.installation_id = so.installation_id AND version.sales_order_id = so.id AND version.version_status IN ('confirmed','superseded') ORDER BY version.version_number DESC LIMIT 1) sov ON true
         ${SALES_CREDIT_EMPLOYEE_JOINS}
        WHERE so.installation_id = $1 AND so.warehouse_id = ANY($2::uuid[])
          AND so.confirmed_at >= $3::timestamptz AND so.confirmed_at < $4::timestamptz
          AND ($5::uuid IS NULL OR so.warehouse_id = $5::uuid) AND so.status IN ('confirmed','closed')
          AND (cardinality($6::uuid[]) = 0 OR credit_employee.id = ANY($6::uuid[]))
        ORDER BY so.confirmed_at DESC, so.id DESC LIMIT 200`, currentParams),
    boundedAdapter.query(`SELECT category.id, category.code, category.name, category.parent_category_id
         FROM shared.product_categories category
        WHERE category.installation_id = $1 AND category.is_active = true
        ORDER BY category.sort_order, category.code, category.id`, [requestContext.installationId]),
    boundedAdapter.query(`SELECT brand.id, brand.code, brand.name
         FROM shared.product_brands brand
        WHERE brand.installation_id = $1 AND brand.is_active = true
        ORDER BY brand.code, brand.id`, [requestContext.installationId]),
    boundedAdapter.query(`SELECT customer_group.id, customer_group.code, customer_group.name
         FROM shared.customer_groups customer_group
        WHERE customer_group.installation_id = $1 AND customer_group.is_active = true
        ORDER BY customer_group.code, customer_group.id`, [requestContext.installationId]),
    filters.includeZeroProducts
      ? boundedAdapter.query(`SELECT variant.id AS variant_id, variant.sku, variant.name AS item_name,
                product.category_id AS product_group_id,
                category.code AS product_group_code,
                category.name AS product_group_name,
                product.brand_id AS brand_id,
                brand.code AS brand_code,
                brand.name AS brand_name,
                variant.unit_id, unit.code AS unit_code, unit.name AS unit_name
           FROM shared.product_variants variant
           JOIN shared.products product
             ON product.installation_id = variant.installation_id
            AND product.id = variant.product_id
           JOIN shared.units_of_measure unit
             ON unit.installation_id = variant.installation_id
            AND unit.id = variant.unit_id
           LEFT JOIN shared.product_categories category
             ON category.installation_id = product.installation_id
            AND category.id = product.category_id
           LEFT JOIN shared.product_brands brand
             ON brand.installation_id = product.installation_id
            AND brand.id = product.brand_id
          WHERE variant.installation_id = $1
            AND variant.is_active = true
            AND variant.is_sellable = true
            AND product.is_active = true
            AND variant.unit_id IS NOT NULL
            AND ($2::uuid IS NULL OR product.category_id = $2::uuid)
            AND ($3::uuid IS NULL OR product.brand_id = $3::uuid)
          ORDER BY category.code NULLS LAST, brand.code NULLS LAST, product.code, variant.sku, variant.id`,
        [requestContext.installationId, filters.productGroupId, filters.brandId])
      : Promise.resolve({ rows: [] }),
    // Directory choices do not depend on having a sale. Historical employees
    // remain selectable when credited to orders within the authorized period.
    // Directory permission already exposes installation-wide employee metadata;
    // otherwise a scoped viewer only receives active staff in authorized branches.
    boundedAdapter.query(`SELECT employee.id, employee.code, employee.full_name AS name, employee.is_active
         FROM shared.employees employee
        WHERE employee.installation_id = $1
          AND (
            (employee.is_active AND (
              $6::boolean OR EXISTS (
                SELECT 1 FROM shared.warehouses warehouse
                WHERE warehouse.installation_id = employee.installation_id
                  AND warehouse.id = ANY($2::uuid[])
                  AND warehouse.branch_id = employee.branch_id
              )
            ))
            OR employee.id IN (
              SELECT DISTINCT credit_employee.id
                FROM sales.sales_orders so
                ${SALES_CREDIT_EMPLOYEE_JOINS}
               WHERE so.installation_id = $1 AND so.warehouse_id = ANY($2::uuid[])
                 AND so.confirmed_at >= $3::timestamptz AND so.confirmed_at < $4::timestamptz
                 AND ($5::uuid IS NULL OR so.warehouse_id = $5::uuid)
                 AND credit_employee.id IS NOT NULL
            )
          )
        ORDER BY employee.code, employee.id`,
      [requestContext.installationId, warehouseIds, previous.fromInstant, filters.toExclusiveInstant, filters.warehouseId,
        requestContext.scopeAuthority === 'COMPANY' || (requestContext.permissions ?? []).includes(PERMISSIONS.coreEmployeeRead)]),
  ]);

  const allFacts = mapRows(factResult.rows);
  // Reject mismatched documents before the expensive six-dimension aggregation.
  const reportReconciliation = reconciliation(allFacts);
  const current = currentFacts(allFacts);
  const customerFacts = filterSalesFactsForDimension(allFacts, filters, 'customers');
  const productFacts = filterSalesFactsForDimension(allFacts, filters, 'products');
  const summaryCounts = mapRow(summaryResult.rows?.[0] ?? {});
  const revenues = revenueSummary(allFacts);
  const quantities = quantitySummary(allFacts);
  const soldProductCount = String(new Set(current.map((fact) => text(fact.variantId)).filter(Boolean)).size);
  const baseCustomerBreakdown = breakdown(allFacts, 'customers');
  const baseProductBreakdown = breakdown(allFacts, 'products');
  const filteredProducts = breakdown(productFacts, 'products');
  const productRows = filters.includeZeroProducts
    ? appendZeroProductRows(filteredProducts, mapRows(catalogProductsResult.rows), {
        productGroupId: filters.productGroupId,
        brandId: filters.brandId,
        currencyCode: revenues.length === 1 ? revenues[0].currencyCode : '',
      })
    : filteredProducts;
  const breakdowns = Object.freeze({
    customers: breakdown(customerFacts, 'customers'),
    customerGroups: breakdown(allFacts, 'customerGroups'),
    channels: breakdown(allFacts, 'channels'),
    products: productRows,
    productGroups: breakdown(allFacts, 'productGroups'),
    employees: breakdown(allFacts, 'employees'),
  });
  const breakdownTotalsByDimension = Object.freeze({
    customers: breakdownTotals(customerFacts, 'customers'),
    customerGroups: breakdownTotals(allFacts, 'customerGroups'),
    channels: breakdownTotals(allFacts, 'channels'),
    products: breakdownTotals(productFacts, 'products'),
    productGroups: breakdownTotals(allFacts, 'productGroups'),
    employees: breakdownTotals(allFacts, 'employees'),
  });
  const dataQuality = quality(allFacts);
  const trend = dailyTrend(allFacts, previous.dayCount);
  const compatibilityCustomerRows = compatibilityCustomers(baseCustomerBreakdown);
  const classificationOptions = buildSalesClassificationOptions(
    mapRows(productGroupsResult.rows),
    mapRows(customerGroupsResult.rows),
    mapRows(productBrandsResult.rows),
  );
  const documents = mapRows(documentsResult.rows);

  return Object.freeze({
    family: 'sales', contractVersion: '2026-09-13', generatedAt: requestContext.receivedAt, timezone: BUSINESS_TIMEZONE,
    filters: Object.freeze({
      from: filters.from,
      to: filters.to,
      warehouseId: filters.warehouseId,
      productGroupId: filters.productGroupId ?? null,
      brandId: filters.brandId ?? null,
      customerGroupId: filters.customerGroupId ?? null,
      includeZeroProducts: Boolean(filters.includeZeroProducts),
      employeeIds: Object.freeze([...employeeIds]),
    }),
    scopeWarehouses: mapRows(scopeWarehouses.rows),
    employeeOptions: mapRows(employeeOptionsResult.rows),
    basis: Object.freeze({ date: 'sales.sales_orders.confirmed_at', revenue: 'sum(sales.sales_order_version_lines.line_total), reconciled exactly to latest confirmed/superseded version total', quantity: 'ordered_quantity is only shown on product rows where the product identity is explicit; quantities are never aggregated across different units or unrelated products', classification: 'customer group uses the current customer master and only filters the customer breakdown; product group, brand and zero-product options only filter the product breakdown; summary, trend, documents, reconciliation and other breakdowns remain on the selected period, warehouse and employee scope', employee: 'immutable first-confirmation sales credit; legacy orders use source_employee_id or creator user mapping without current customer reassignment', historicalDimensions: 'customer group analysis uses the current customer master; confirmed customer-group snapshots remain immutable for audit; product group and brand analysis use the current product master; product-group snapshots remain immutable for audit; brand is not snapshotted on historical order lines; unit history still uses confirmed snapshots when captured with explicit legacy fallback', effectiveStates: Object.freeze(['confirmed', 'closed']) }),
    comparison: Object.freeze({ current: Object.freeze({ from: filters.from, to: filters.to, dayCount: previous.dayCount }), previous: Object.freeze({ from: previous.from, to: previous.to, dayCount: previous.dayCount }) }),
    summary: Object.freeze({ ...summaryCounts, revenues, quantities, soldProductCount }),
    breakdowns,
    breakdownTotals: breakdownTotalsByDimension,
    reconciliation: reportReconciliation,
    dataQuality,
    classification: Object.freeze({
      options: classificationOptions,
    }),
    dailyTrend: trend,
    documents,
    currencyTotals: Object.freeze(revenues.map((row) => Object.freeze({ currencyCode: row.currencyCode, documentCount: row.documentCount, totalValue: row.revenue }))),
    statusBreakdown: Object.freeze([]),
    topEntities: Object.freeze(compatibilityCustomerRows.slice(0, 10).map((row) => Object.freeze({ currencyCode: row.currencyCode, entityId: row.customerId, entityCode: row.customerCode, entityName: row.customerName, totalValue: row.totalValue }))),
    topSkus: Object.freeze(baseProductBreakdown.slice(0, 10).map((row) => Object.freeze({ currencyCode: row.currencyCode, variantId: row.id, sku: row.code, itemName: row.name, orderedQuantity: row.quantity, unit: row.unit, totalValue: row.revenue }))),
    customers: compatibilityCustomerRows,
  });
}

export const reportingSalesInternals = Object.freeze({ shiftDate, previousPeriod, decimal6, decimalText, percentText, breakdown, breakdownTotals, reconciliation });
