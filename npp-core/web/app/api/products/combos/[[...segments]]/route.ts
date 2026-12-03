import { NextRequest, NextResponse } from 'next/server';
import { comboCatalogMode } from '../../../../../lib/combo-lot-b-preview';
import { allowsComboCatalogRequest } from '../../../../../lib/combo-catalog-policy.mjs';
import { requestProductCombo, normalizeProductGatewayError, resolveProductRequestId } from '../../../../../lib/product-gateway';

export const dynamic = 'force-dynamic';
type Context = { params: { segments?: string[] } };

async function handle(request: NextRequest, context: Context, method: 'GET' | 'POST' | 'PATCH') {
  const requestId = resolveProductRequestId(request.headers.get('x-request-id'));
  const headers = { 'Cache-Control': 'no-store', 'x-request-id': requestId };
  const catalogMode = await comboCatalogMode(requestId);
  if (catalogMode === 'off') {
    return NextResponse.json({ error: { code: 'COMBO_PREVIEW_DISABLED', message: 'Chức năng combo chưa được mở', retryable: false }, requestId }, { status: 404, headers });
  }
  let body: unknown;
  if (method !== 'GET') {
    try { body = await request.json(); }
    catch { return NextResponse.json({ error: { code: 'INVALID_JSON_BODY', message: 'Dữ liệu không hợp lệ', retryable: false }, requestId }, { status: 400, headers }); }
  }
  const segments = context.params.segments ?? [];
  if (!allowsComboCatalogRequest(catalogMode, method, segments, body)) {
    return NextResponse.json({ error: { code: 'COMBO_CATALOG_TRIAL_RESTRICTED', message: 'Đợt thiết lập thử chỉ cho lưu combo ngừng kinh doanh và cấu hình giá; chưa mở bán.', retryable: false }, requestId }, { status: 409, headers });
  }
  try {
    const data = await requestProductCombo(method, segments, requestId, request.nextUrl.searchParams, body, request.headers.get('idempotency-key') ?? undefined, catalogMode === 'catalog-only', catalogMode === 'sales');
    return NextResponse.json({ data, requestId }, { status: method === 'POST' && segments[1] !== 'preview' && segments[0] !== 'sale-search' ? 201 : 200, headers });
  } catch (error) {
    const normalized = normalizeProductGatewayError(error);
    return NextResponse.json({ error: { code: normalized.code, message: normalized.publicMessage, retryable: normalized.retryable, details: normalized.details }, requestId }, { status: normalized.statusCode, headers });
  }
}

export function GET(request: NextRequest, context: Context) { return handle(request, context, 'GET'); }
export function POST(request: NextRequest, context: Context) { return handle(request, context, 'POST'); }
export function PATCH(request: NextRequest, context: Context) { return handle(request, context, 'PATCH'); }
