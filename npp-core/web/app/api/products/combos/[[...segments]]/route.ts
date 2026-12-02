import { NextRequest, NextResponse } from 'next/server';
import { comboLotBPreviewEnabled } from '../../../../../lib/combo-lot-b-preview';
import { requestProductCombo, normalizeProductGatewayError, resolveProductRequestId } from '../../../../../lib/product-gateway';

export const dynamic = 'force-dynamic';
type Context = { params: { segments?: string[] } };

async function handle(request: NextRequest, context: Context, method: 'GET' | 'POST' | 'PATCH') {
  const requestId = resolveProductRequestId(request.headers.get('x-request-id'));
  const headers = { 'Cache-Control': 'no-store', 'x-request-id': requestId };
  if (!comboLotBPreviewEnabled()) {
    return NextResponse.json({ error: { code: 'COMBO_PREVIEW_DISABLED', message: 'Chức năng combo chưa được mở', retryable: false }, requestId }, { status: 404, headers });
  }
  let body: unknown;
  if (method !== 'GET') {
    try { body = await request.json(); }
    catch { return NextResponse.json({ error: { code: 'INVALID_JSON_BODY', message: 'Dữ liệu không hợp lệ', retryable: false }, requestId }, { status: 400, headers }); }
  }
  try {
    const data = await requestProductCombo(method, context.params.segments ?? [], requestId, request.nextUrl.searchParams, body, request.headers.get('idempotency-key') ?? undefined);
    return NextResponse.json({ data, requestId }, { status: method === 'POST' && context.params.segments?.[1] !== 'preview' ? 201 : 200, headers });
  } catch (error) {
    const normalized = normalizeProductGatewayError(error);
    return NextResponse.json({ error: { code: normalized.code, message: normalized.publicMessage, retryable: normalized.retryable, details: normalized.details }, requestId }, { status: normalized.statusCode, headers });
  }
}

export function GET(request: NextRequest, context: Context) { return handle(request, context, 'GET'); }
export function POST(request: NextRequest, context: Context) { return handle(request, context, 'POST'); }
export function PATCH(request: NextRequest, context: Context) { return handle(request, context, 'PATCH'); }
