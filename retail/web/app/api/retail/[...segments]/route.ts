import { NextRequest, NextResponse } from 'next/server';
import { CompanyGatewayError, companyRequest } from '../../../../lib/company-gateway';

export const dynamic = 'force-dynamic';

type GatewayResponse = { data: unknown; requestId: string };
type RetailProductLabel = {
  variantId: string;
  sku?: string | null;
  variantName?: string | null;
  productCode?: string | null;
  productName?: string | null;
  unitCode?: string | null;
};
type OrderLineShape = { variantId?: unknown; itemName?: unknown; [key: string]: unknown };
type OrderVersionAmounts = {
  versionNumber?: unknown;
  subtotal?: unknown;
  discountTotal?: unknown;
  taxTotal?: unknown;
  total?: unknown;
  documentDiscountMode?: unknown;
  documentDiscountValue?: unknown;
  documentDiscountReason?: unknown;
  lines?: OrderLineShape[];
};
type OrderWithVersions = {
  currentVersionNumber?: unknown;
  number?: unknown;
  subtotal?: unknown;
  discountTotal?: unknown;
  taxTotal?: unknown;
  total?: unknown;
  versions?: OrderVersionAmounts[];
  [key: string]: unknown;
};
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const PRODUCT_LABEL_BATCH_SIZE = 100;

function comboPreviewEnabled() {
  return (process.env.NODE_ENV === 'development' || process.env.NODE_ENV === 'test')
    && process.env.NPP_COMBO_LOT_D_PREVIEW === 'true';
}

function comboCheckoutPreviewEnabled(settings: unknown) {
  return process.env.NODE_ENV === 'test'
    && comboPreviewEnabled()
    && process.env.NPP_COMBO_LOT_C_PREVIEW === 'true'
    && process.env.NPP_COMBO_LOT_D_CHECKOUT_PREVIEW === 'true'
    && settings !== null && typeof settings === 'object'
    && (settings as { comboCheckoutPreviewEnabled?: unknown }).comboCheckoutPreviewEnabled === true;
}

function requireComboPreview() {
  if (!comboPreviewEnabled()) {
    throw new CompanyGatewayError('COMBO_PREVIEW_DISABLED', 'Chức năng combo Bán Lẻ chưa được mở.', 404, false);
  }
}

function requestId(request: NextRequest) { return request.headers.get('x-request-id'); }
function json(data: unknown, id: string, status = 200) { return NextResponse.json({ data, requestId: id }, { status, headers: { 'Cache-Control': 'no-store', 'x-request-id': id } }); }
function errorResponse(error: unknown, id: string) {
  const normalized = error instanceof CompanyGatewayError ? error : new CompanyGatewayError('RETAIL_GATEWAY_UNAVAILABLE', 'Chức năng bán tại quầy tạm thời chưa sẵn sàng', 503, true);
  return NextResponse.json({ error: { code: normalized.code, message: normalized.publicMessage, retryable: normalized.retryable, details: normalized.details }, requestId: id }, { status: normalized.statusCode, headers: { 'Cache-Control': 'no-store', 'x-request-id': id } });
}
function query(request: NextRequest, allowed: string[]) {
  const next = new URLSearchParams();
  for (const key of allowed) { const value = request.nextUrl.searchParams.get(key); if (value !== null && value.length <= 256) next.set(key, value); }
  const serialized = next.toString(); return serialized ? `?${serialized}` : '';
}
async function body(request: NextRequest) { try { return await request.json() as Record<string, unknown>; } catch { throw new CompanyGatewayError('INVALID_INPUT', 'Nội dung yêu cầu không hợp lệ', 400, false); } }
type RecentOrderCustomer = {
  customerMode?: unknown;
  customerId?: unknown;
  customerName?: unknown;
  updatedAt?: unknown;
};

async function canBrowseCompanyCustomers(id: string) {
  try {
    await companyRequest<unknown>({ path: '/api/customers?active=true&limit=1', requestId: id });
    return true;
  } catch (error) {
    if (error instanceof CompanyGatewayError && (error.statusCode === 401 || error.statusCode === 403)) return false;
    throw error;
  }
}

function recentCustomersFromOrders(data: unknown) {
  if (!Array.isArray(data)) return [];
  const rows = [...data] as RecentOrderCustomer[];
  rows.sort((left, right) => Date.parse(String(right.updatedAt ?? '')) - Date.parse(String(left.updatedAt ?? '')));
  const seen = new Set<string>();
  const customers: Array<{ id: string; code: string; name: string }> = [];
  for (const row of rows) {
    if (String(row.customerMode ?? '').toUpperCase() !== 'EXISTING') continue;
    const id = String(row.customerId ?? '').trim();
    const name = String(row.customerName ?? '').trim();
    if (!UUID_PATTERN.test(id) || !name || seen.has(id)) continue;
    seen.add(id);
    customers.push({ id, code: '', name });
    if (customers.length >= 8) break;
  }
  return customers;
}

async function bootstrap(id: string): Promise<GatewayResponse> {
  const [settings, warehouses, customerAccess, orders, categories] = await Promise.all([
    companyRequest<unknown>({ path: '/api/sales-orders/entry-settings', requestId: id }),
    companyRequest<unknown>({ path: '/api/warehouses?active=true&limit=200', requestId: id }),
    canBrowseCompanyCustomers(id),
    companyRequest<unknown>({ path: '/api/sales-orders?deliveryMode=PICKUP&limit=101&offset=0', requestId: id }).catch(() => ({ data: [] })),
    companyRequest<unknown>({ path: '/api/product-categories?active=true&limit=200', requestId: id }).catch(() => ({ data: [] })),
  ]);
  return {
    data: {
      settings: settings.data,
      ...(comboPreviewEnabled() ? { comboPreviewEnabled: true } : {}),
      ...(comboCheckoutPreviewEnabled(settings.data) ? { comboCheckoutPreviewEnabled: true } : {}),
      warehouses: warehouses.data,
      canBrowseCompanyCustomers: customerAccess,
      recentCustomers: customerAccess ? recentCustomersFromOrders(orders.data) : [],
      orders: orders.data,
      categories: categories.data,
    },
    requestId: settings.requestId,
  };
}
function parts(params: { segments: string[] }) { return params.segments.map((part) => String(part)); }
function salesOrderId(value: string | undefined) { if (!value || !UUID_PATTERN.test(value)) throw new CompanyGatewayError('INVALID_ORDER_ID', 'Mã đơn bán hàng không hợp lệ', 400, false); return value; }
function printTemplatePart(value: string | undefined, label: string) { if (!value || !/^[A-Za-z0-9_.-]{1,64}$/.test(value)) throw new CompanyGatewayError('INVALID_PRINT_TEMPLATE', `${label} không hợp lệ`, 400, false); return value; }
function normalizeOrderAmounts(data: unknown) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return data;
  const order = data as OrderWithVersions;
  const versions = Array.isArray(order.versions) ? order.versions : [];
  const current = versions.find((version) => String(version.versionNumber ?? '') === String(order.currentVersionNumber ?? '')) ?? versions[0];
  if (!current) return data;
  return {
    ...order,
    subtotal: String(current.subtotal ?? order.subtotal ?? '0'),
    discountTotal: String(current.discountTotal ?? order.discountTotal ?? '0'),
    taxTotal: String(current.taxTotal ?? order.taxTotal ?? '0'),
    total: String(current.total ?? order.total ?? '0'),
    // These fields belong to the active commercial version, not the aggregate
    // order row. Loading from the wrong source resets Retail discount inputs.
    documentDiscountMode: String(current.documentDiscountMode ?? order.documentDiscountMode ?? 'NONE'),
    documentDiscountValue: String(current.documentDiscountValue ?? order.documentDiscountValue ?? '0'),
    documentDiscountReason: current.documentDiscountReason ?? order.documentDiscountReason ?? null,
  };
}
function presentationOrderNumber(value: unknown) {
  const number = String(value ?? '').trim();
  return number || 'Đơn đang lập';
}
// A successful write must not wait for additional product-label API calls.
// Those labels are enriched when the order is read, not in the write ACK.
function retailWriteResponse(data: unknown) {
  const normalized = normalizeOrderAmounts(data);
  if (!normalized || typeof normalized !== 'object' || Array.isArray(normalized)) return normalized;
  const order = normalized as OrderWithVersions;
  return { ...order, number: presentationOrderNumber(order.number) };
}

async function enrichRetailProductNames(data: unknown, id: string) {
  const normalized = normalizeOrderAmounts(data);
  if (!normalized || typeof normalized !== 'object' || Array.isArray(normalized)) return normalized;
  const order = normalized as OrderWithVersions;
  const versions = Array.isArray(order.versions) ? order.versions : [];
  const variantIds = [...new Set(versions.flatMap((version) =>
    Array.isArray(version.lines)
      ? version.lines.map((line) => String(line?.variantId ?? '').trim()).filter((variantId) => UUID_PATTERN.test(variantId))
      : []
  ))];
  if (variantIds.length === 0) return { ...order, number: presentationOrderNumber(order.number) };

  try {
    const batches: string[][] = [];
    for (let index = 0; index < variantIds.length; index += PRODUCT_LABEL_BATCH_SIZE) {
      batches.push(variantIds.slice(index, index + PRODUCT_LABEL_BATCH_SIZE));
    }
    const responses = await Promise.all(batches.map((variantBatch) => companyRequest<RetailProductLabel[]>({
      path: '/api/retail/product-labels',
      method: 'POST',
      body: { variantIds: variantBatch },
      requestId: id,
    })));
    const labels = new Map(responses.flatMap((response) => response.data).map((label) => [label.variantId, label]));
    return {
      ...order,
      number: presentationOrderNumber(order.number),
      versions: versions.map((version) => ({
        ...version,
        lines: Array.isArray(version.lines) ? version.lines.map((line) => {
          const variantId = String(line?.variantId ?? '').trim();
          const label = labels.get(variantId);
          const productName = String(label?.productName ?? '').trim();
          return productName ? {
            ...line,
            itemName: productName,
            retailProductName: productName,
            retailVariantName: label?.variantName ?? null,
            retailProductCode: label?.productCode ?? null,
          } : line;
        }) : version.lines,
      })),
    };
  } catch {
    return { ...order, number: presentationOrderNumber(order.number) };
  }
}

export async function GET(request: NextRequest, { params }: { params: { segments: string[] } }) {
  const id = requestId(request) ?? crypto.randomUUID(); const path = parts(params);
  try {
    if (path.length === 1 && path[0] === 'bootstrap') { const result = await bootstrap(id); return json(result.data, result.requestId); }
    if (path.length === 1 && path[0] === 'customers') { const result = await companyRequest<unknown>({ path: `/api/customers${query(request, ['search', 'active', 'limit', 'offset'])}`, requestId: id }); return json(result.data, result.requestId); }
    if (path.length === 1 && path[0] === 'products') { const result = await companyRequest<unknown>({ path: `/api/retail/products${query(request, ['search', 'categoryId', 'limit', 'offset'])}`, requestId: id }); return json(result.data, result.requestId); }
    if (path.length === 1 && path[0] === 'combos') { requireComboPreview(); const result = await companyRequest<unknown>({ path: `/api/retail/combos${query(request, ['search', 'limit', 'offset'])}`, requestId: id }); return json(result.data, result.requestId); }
    if (path.length === 1 && path[0] === 'print-templates') { const result = await companyRequest<unknown>({ path: '/api/document-print-templates', requestId: id }); return json(result.data, result.requestId); }
    if (path.length === 1 && path[0] === 'orders') { const suffix = query(request, ['limit', 'offset', 'status', 'search']); const scoped = suffix ? `${suffix}&deliveryMode=PICKUP` : '?deliveryMode=PICKUP'; const result = await companyRequest<unknown>({ path: `/api/sales-orders${scoped}`, requestId: id }); return json(result.data, result.requestId); }
    if (path.length === 2 && path[0] === 'orders') { const result = await companyRequest<unknown>({ path: `/api/sales-orders/${salesOrderId(path[1])}`, requestId: id }); return json(request.nextUrl.searchParams.get('verify') === '1' ? retailWriteResponse(result.data) : await enrichRetailProductNames(result.data, result.requestId), result.requestId); }
    if (path.length === 3 && path[0] === 'orders' && path[2] === 'availability') { const result = await companyRequest<unknown>({ path: `/api/retail/sales-orders/${salesOrderId(path[1])}/availability`, requestId: id }); return json(result.data, result.requestId); }
    throw new CompanyGatewayError('NOT_FOUND', 'Không tìm thấy chức năng yêu cầu', 404, false);
  } catch (error) { return errorResponse(error, id); }
}

export async function POST(request: NextRequest, { params }: { params: { segments: string[] } }) {
  const id = requestId(request) ?? crypto.randomUUID(); const path = parts(params);
  try {
    const payload = await body(request); const key = request.headers.get('idempotency-key');
    if (path.length === 3 && path[0] === 'combos' && path[2] === 'preview') {
      requireComboPreview();
      if (!UUID_PATTERN.test(path[1])) throw new CompanyGatewayError('INVALID_COMBO_ID', 'Mã combo không hợp lệ.', 400, false);
      const result = await companyRequest<unknown>({ path: `/api/retail/combos/${path[1]}/preview`, method: 'POST', body: payload, requestId: id });
      return json(result.data, result.requestId);
    }
    if (path.length === 1 && path[0] === 'orders') {
      const result = await companyRequest<unknown>({ path: '/api/sales-orders', method: 'POST', body: payload, idempotencyKey: key, requestId: id });
      return json(retailWriteResponse(result.data), result.requestId, 201);
    }
    if (path.length === 1 && path[0] === 'prices') { const result = await companyRequest<unknown>({ path: '/api/retail/prices', method: 'POST', body: payload, requestId: id }); return json(result.data, result.requestId); }
    if (path.length === 1 && path[0] === 'price') { const result = await companyRequest<unknown>({ path: '/api/retail/price', method: 'POST', body: payload, requestId: id }); return json(result.data, result.requestId); }
    if (path.length === 1 && path[0] === 'availability') { const result = await companyRequest<unknown>({ path: '/api/retail/availability', method: 'POST', body: payload, requestId: id }); return json(result.data, result.requestId); }
    if (path.length === 3 && path[0] === 'orders') {
      const action = path[2]; const orderId = salesOrderId(path[1]);
      const mapping: Record<string, { path: string; body: Record<string, unknown> }> = {
        confirm: { path: `/api/sales-orders/${orderId}/confirm`, body: payload },
        cancel: { path: `/api/sales-orders/${orderId}/cancel`, body: payload },
        'issue-stock': { path: `/api/sales-orders/${orderId}/issue-stock`, body: { ...payload, mode: 'PICKUP' } },
        'pickup-edit': { path: `/api/sales-orders/${orderId}/pickup-edit`, body: payload },
        complete: { path: `/api/pickup-sales-orders/${orderId}/complete`, body: payload },
        settlement: { path: `/api/pickup-sales-orders/${orderId}/settlement`, body: payload },
      };
      const target = mapping[action]; if (!target) throw new CompanyGatewayError('NOT_FOUND', 'Không tìm thấy thao tác yêu cầu', 404, false);
      const result = await companyRequest<unknown>({ path: target.path, method: 'POST', body: target.body, idempotencyKey: key, requestId: id });
      if (action === 'complete') {
        const reloaded = await companyRequest<unknown>({ path: `/api/sales-orders/${orderId}`, requestId: result.requestId });
        return json(retailWriteResponse(reloaded.data), reloaded.requestId);
      }
      return json(retailWriteResponse(result.data), result.requestId);
    }
    throw new CompanyGatewayError('NOT_FOUND', 'Không tìm thấy thao tác yêu cầu', 404, false);
  } catch (error) { return errorResponse(error, id); }
}

export async function PUT(request: NextRequest, { params }: { params: { segments: string[] } }) {
  const id = requestId(request) ?? crypto.randomUUID(); const path = parts(params);
  try {
    if (path.length !== 3 || path[0] !== 'orders' || !['draft', 'pickup-edit'].includes(path[2])) throw new CompanyGatewayError('NOT_FOUND', 'Không tìm thấy chức năng yêu cầu', 404, false);
    const result = await companyRequest<unknown>({ path: `/api/sales-orders/${salesOrderId(path[1])}/${path[2]}`, method: 'PUT', body: await body(request), idempotencyKey: request.headers.get('idempotency-key'), requestId: id });
    return json(retailWriteResponse(result.data), result.requestId);
  } catch (error) { return errorResponse(error, id); }
}

export async function PATCH(request: NextRequest, { params }: { params: { segments: string[] } }) {
  const id = requestId(request) ?? crypto.randomUUID(); const path = parts(params);
  try {
    if (path.length !== 3 || path[0] !== 'print-templates') throw new CompanyGatewayError('NOT_FOUND', 'Không tìm thấy chức năng yêu cầu', 404, false);
    const documentType = printTemplatePart(path[1], 'Loại chứng từ');
    const templateCode = printTemplatePart(path[2], 'Mã mẫu');
    const result = await companyRequest<unknown>({ path: `/api/document-print-templates/${documentType}/${templateCode}`, method: 'PATCH', body: await body(request), idempotencyKey: request.headers.get('idempotency-key'), requestId: id });
    return json(result.data, result.requestId);
  } catch (error) { return errorResponse(error, id); }
}
