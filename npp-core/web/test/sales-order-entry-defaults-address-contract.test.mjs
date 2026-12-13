import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

const read = (path) => readFile(new URL(`../${path}`, import.meta.url), 'utf8');

test('sales order create form keeps account defaults compact beside warehouse and delivery fields', async () => {
  const [form, types] = await Promise.all([
    read('app/sales/sales-orders/SalesOrderCommercialForm.tsx'),
    read('lib/sales-order-types.ts'),
  ]);

  assert.match(form, /data-testid="sales-warehouse-default-toggle"/);
  assert.match(form, /data-testid="sales-delivery-default-toggle"/);
  assert.match(form, /width: 14/);
  assert.match(form, /Dùng làm mặc định/);
  assert.match(form, /settings\.defaultDeliveryChoice/);
  assert.match(form, /entrySettingsUpdatePayload\(\)/);
  assert.match(form, /apiRequest<SalesOrderEntrySettings>\('\/api\/sales-orders\/entry-settings'/);
  assert.match(form, /method: 'PUT'/);
  assert.match(form, /'Idempotency-Key': entrySettingsKey/);
  assert.match(form, /entrySettings\?\.savedWarehouseId/);
  assert.match(form, /entrySettings\?\.savedDeliveryChoice/);
  assert.doesNotMatch(form, /entryDefaults:/);
  assert.doesNotMatch(types, /entryDefaults\?:/);
  assert.match(types, /export type SalesOrderEntrySettingsUpdate/);
  assert.match(types, /defaultDeliveryChoice: SalesOrderDeliveryChoice/);
  assert.match(types, /savedWarehouseId: string \| null/);
});

test('entry settings PUT is forwarded by the Công Ty web gateway with body and idempotency key', async () => {
  const [route, gateway] = await Promise.all([
    read('app/api/sales-orders/entry-settings/route.ts'),
    read('lib/sales-order-gateway.ts'),
  ]);

  assert.match(route, /export async function PUT\(request: NextRequest\)/);
  assert.match(route, /readSalesOrderBody\(request, requestId\)/);
  assert.match(route, /updateSalesOrderEntrySettings<SalesOrderEntrySettings>/);
  assert.match(route, /salesOrderIdempotencyKey\(request\)/);
  assert.match(gateway, /export function updateSalesOrderEntrySettings<T>/);
  assert.match(gateway, /method:'PUT',path:`\$\{path\(\)\}\/entry-settings`/);
  assert.match(gateway, /body:b,idempotencyKey:key\(k\)/);
});

test('sales order is persisted before optional entry settings and settings failure cannot fail the order', async () => {
  const form = await read('app/sales/sales-orders/SalesOrderCommercialForm.tsx');
  const orderSaveIndex = form.indexOf('savedOrder = await apiRequest<SalesOrder>(path');
  const confirmIndex = form.indexOf('savedOrder = await apiRequest<SalesOrder>(confirmPath');
  const settingsWriteIndex = form.indexOf("const updatedSettings = await apiRequest<SalesOrderEntrySettings>('/api/sales-orders/entry-settings'");
  const savedCallbackIndex = form.indexOf('props.onSaved(savedOrder)');

  assert.ok(orderSaveIndex >= 0);
  assert.ok(settingsWriteIndex > orderSaveIndex);
  assert.ok(confirmIndex < 0 || settingsWriteIndex > confirmIndex);
  assert.ok(savedCallbackIndex > settingsWriteIndex);
  assert.match(form, /try \{[\s\S]*updatedSettings = await apiRequest<SalesOrderEntrySettings>[\s\S]*\} catch \(settingsError\) \{/);
  assert.match(form, /Đơn đã lưu thành công nhưng chưa lưu được lựa chọn mặc định/);
});

test('delivery address is optional and the order form does not add a separate one-off address field', async () => {
  const form = await read('app/sales/sales-orders/SalesOrderCommercialForm.tsx');

  assert.doesNotMatch(form, /deliveryExecutionMode === 'TRIP' && !addressId/);
  assert.doesNotMatch(form, /sales-order-direct-delivery-address/);
  assert.doesNotMatch(form, /Địa chỉ giao riêng của đơn/);
  assert.match(form, /addresses\.length > 0/);
  assert.match(form, /Địa chỉ giao hàng \(tùy chọn\)/);
  assert.doesNotMatch(form, /quickAddressKey/);
  assert.doesNotMatch(form, /api\/customers\/\$\{created\.id\}\/addresses/);
});

test('sales order wrapper keeps the error callback stable so gateway errors cannot retrigger child loading effects', async () => {
  const [wrapper, form] = await Promise.all([
    read('app/sales/sales-orders/SalesOrderForm.tsx'),
    read('app/sales/sales-orders/SalesOrderCommercialForm.tsx'),
  ]);

  assert.match(wrapper, /useCallback/);
  assert.match(wrapper, /const handleError = useCallback\(\(message: string\) => \{/);
  assert.match(wrapper, /onErrorRef\.current\(message\)/);
  assert.match(wrapper, /\}, \[\]\);/);
  assert.doesNotMatch(wrapper, /const handleError = \(message: string\) =>/);
  assert.match(form, /apiRequest<CustomerAddress\[]>\(`\/api\/customers\/\$\{customerId\}\/addresses`, \{ signal: controller\.signal \}\)/);
  assert.match(form, /return \(\) => controller\.abort\(\)/);
  assert.match(form, /\[customerId, customerMode, hasVersionDirectDestination, onError\]/);
  assert.doesNotMatch(form, /\[collectionPolicy, customerId, customerMode, hasVersionDirectDestination, onError, priceSelectionMode\]/);
});

test('sales order preview makes product name primary and removes SKU text from the commercial line preview', async () => {
  const detail = await read('app/sales/sales-orders/SalesOrderDetail.tsx');
  assert.match(detail, /<span>Sản phẩm<\/span>/);
  assert.match(detail, /<b>\{line\.itemName\}<\/b>/);
  assert.match(detail, /<b>\{row\.group\.name\}<\/b><small>Combo \{row\.group\.sku\}<\/small>/);
  assert.match(detail, /!component && salesDisplay \? formatMoney\(line\.unitPrice\)/);
  assert.doesNotMatch(detail, /<span><b>\{line\.sku\}<\/b><small>\{line\.itemName\}<\/small><\/span>/);
});

test('customer table visual hierarchy places customer name before customer code without changing filters', async () => {
  const [workspace, css] = await Promise.all([
    read('app/customers/customer-workspace.tsx'),
    read('app/customers/customers.module.css'),
  ]);
  assert.match(workspace, /data-testid="customers-status-filter"/);
  assert.match(workspace, /data-testid="customers-group-filter"/);
  assert.match(workspace, /data-testid="customers-employee-filter"/);
  // The name is first in DOM order, so layout and keyboard navigation agree.
  assert.match(workspace, /<Link\b[^>]*className=\{customerStyles\.profileLink\}[^>]*>\{customer\.name\}<\/Link>\s*<strong className=\{customerStyles\.code\}>\{customer\.code\}<\/strong>/);
  assert.match(css, /\.profileLink\s*\{[^}]*font-weight:\s*750[^}]*\}/);
  assert.match(css, /strong\.code\s*\{[^}]*font-size:\s*0\.72rem[^}]*\}/);
  assert.doesNotMatch(css, /strong\.code(?: \+ span)?\s*\{[^}]*\border\s*:/);
});