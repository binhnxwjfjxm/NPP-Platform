import { test, expect, type APIRequestContext, type Page } from '@playwright/test';
import { configureWarehouseLocationMode } from './support/warehouse-location-mode';

const ORDER_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const CHANNEL_ID = '11111111-1111-4111-8111-111111111111';
const VARIANT_ID = '22222222-2222-4222-8222-222222222222';

function suffix() {
  return Date.now().toString(36).toUpperCase().slice(-10);
}

async function createWarehouse(request: APIRequestContext, token: string) {
  const branchResponse = await request.post('/api/organization/branches', {
    headers: { 'Idempotency-Key': `so-recovery-branch-${token}` },
    data: { code: `SRB-${token}`, name: `Chi nhánh recovery ${token}` },
  });
  expect(branchResponse.status()).toBe(201);
  const branch = (await branchResponse.json()).data;
  const warehouseResponse = await request.post('/api/organization/warehouses', {
    headers: { 'Idempotency-Key': `so-recovery-warehouse-${token}` },
    data: {
      branchId: branch.id,
      code: `SRW-${token}`,
      name: `Kho recovery ${token}`,
      warehouseType: 'main',
    },
  });
  expect(warehouseResponse.status()).toBe(201);
  const warehouse = (await warehouseResponse.json()).data as { id: string };
  await configureWarehouseLocationMode(request, warehouse.id, 'UNMANAGED');
  return warehouse;
}

function orderEnvelope(
  payload: Record<string, unknown>,
  status: 'draft' | 'confirmed',
  revision: string,
) {
  const now = '2026-08-01T00:00:00.000Z';
  const lines = Array.isArray(payload.lines) ? payload.lines as Array<Record<string, unknown>> : [];
  return {
    data: {
      id: ORDER_ID,
      number: status === 'confirmed' ? 'SO-260801-000001' : null,
      status,
      currentVersionNumber: '1',
      sourceType: 'MANUAL',
      sourceId: null,
      sourceOutletId: null,
      customerMode: 'WALK_IN',
      customerId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      customerCode: 'WALK-IN',
      customerName: 'Khách vãng lai',
      walkInDisplayName: null,
      walkInPhone: null,
      customerAddressId: null,
      warehouseId: String(payload.warehouseId ?? ''),
      warehouseCode: 'SRW-E2E',
      warehouseName: 'Kho recovery E2E',
      salesChannelId: String(payload.salesChannelId ?? CHANNEL_ID),
      salesChannelCode: 'FIELD',
      salesChannelName: 'Bán hàng thị trường',
      deliveryMode: 'PICKUP',
      collectionPolicy: 'COLLECT_ON_DELIVERY',
      fulfillmentStatus: 'unallocated',
      deliveryStatus: 'not_required',
      settlementStatus: 'not_due',
      currency: 'VND',
      requestedDeliveryDate: null,
      note: null,
      revision,
      confirmedAt: status === 'confirmed' ? now : null,
      confirmedBy: status === 'confirmed' ? 'bootstrap:e2e' : null,
      cancelledAt: null,
      cancelledBy: null,
      cancellationReason: null,
      createdAt: now,
      updatedAt: now,
      createdBy: 'bootstrap:e2e',
      updatedBy: 'bootstrap:e2e',
      versions: [{
        id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
        versionNumber: '1',
        status,
        customerMode: 'WALK_IN',
        customerId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        customerCode: 'WALK-IN',
        customerName: 'Khách vãng lai',
        walkInDisplayName: null,
        walkInPhone: null,
        customerAddressId: null,
        customerAddress: null,
        warehouseId: String(payload.warehouseId ?? ''),
        warehouseCode: 'SRW-E2E',
        warehouseName: 'Kho recovery E2E',
        salesChannelId: String(payload.salesChannelId ?? CHANNEL_ID),
        salesChannelCode: 'FIELD',
        salesChannelName: 'Bán hàng thị trường',
        deliveryMode: 'PICKUP',
        sourceType: 'MANUAL',
        sourceId: null,
        sourceOutletId: null,
        collectionPolicy: 'COLLECT_ON_DELIVERY',
        currency: 'VND',
        requestedDeliveryDate: null,
        note: null,
        subtotal: '9100',
        discountTotal: '0',
        taxTotal: '728',
        total: '9828',
        documentDiscountMode: 'NONE',
        documentDiscountValue: '0',
        documentDiscountReason: null,
        amendmentReason: null,
        basedOnVersionNumber: null,
        priceOverrideReason: null,
        revision,
        createdAt: now,
        createdBy: 'bootstrap:e2e',
        confirmedAt: status === 'confirmed' ? now : null,
        confirmedBy: status === 'confirmed' ? 'bootstrap:e2e' : null,
        lines: lines.map((line, index) => ({
          id: `dddddddd-dddd-4ddd-8ddd-${String(index + 1).padStart(12, '0')}`,
          lineNumber: index + 1,
          variantId: String(line.variantId),
          sku: 'SKU-RECOVERY',
          itemName: 'Sản phẩm recovery',
          unitId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
          unitCode: 'THUNG',
          conversionToBase: '1',
          quantity: String(line.quantity),
          baseQuantity: String(line.quantity),
          priceListId: null,
          priceRuleId: null,
          priceSource: 'PRICE_ENGINE',
          baseUnitPrice: '10000',
          systemUnitPrice: String(line.expectedSystemUnitPriceMinor ?? '9100'),
          unitPrice: String(line.expectedSystemUnitPriceMinor ?? '9100'),
          manualOverrideReason: null,
          pricingTrace: [],
          discountMode: 'TOTAL_AMOUNT',
          discountValue: '0',
          discountAmount: '0',
          taxMode: 'EXCLUSIVE',
          taxRate: '8',
          taxAmount: '728',
          lineSubtotal: '9100',
          lineTotal: '9828',
          note: null,
        })),
      }],
    },
    requestId: `e2e-recovery-${status}-${revision}`,
  };
}

async function mockRecoveryApis(page: Page) {
  let systemPrice = '9000';
  let savedPayload: Record<string, unknown> = {};
  let createCount = 0;
  let updateCount = 0;
  let confirmCount = 0;
  let updateExpectedRevision: unknown = null;

  await page.route('**/api/sales-orders/entry-settings', async (route) => {
    await route.fulfill({
      status: 200,
      json: {
        data: {
          walkInConfigured: true,
          walkInBootstrapSupported: true,
          defaultTaxMode: 'EXCLUSIVE',
          defaultTaxRate: '8',
          salesChannels: [{ id: CHANNEL_ID, code: 'FIELD', name: 'Bán hàng thị trường' }],
          defaultSalesChannelId: CHANNEL_ID,
          defaultWarehouseId: null,
          permissions: { canPriceOverride: true, canDiscountOverride: true, canConfirm: true },
        },
        requestId: 'e2e-recovery-entry',
      },
    });
  });

  await page.route('**/api/sales-orders/sku-search**', async (route) => {
    await route.fulfill({
      status: 200,
      json: {
        data: [{
          id: VARIANT_ID,
          productId: '33333333-3333-4333-8333-333333333333',
          productCode: 'SP-RECOVERY',
          productName: 'Sản phẩm recovery',
          sku: 'SKU-RECOVERY',
          variantName: 'Quy cách recovery',
          barcode: '8930000000001',
          unitId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
          unitCode: 'THUNG',
          unitName: 'Thùng',
          conversionToBase: '1',
          allowsFractional: false,
          defaultTaxMode: 'EXCLUSIVE',
          defaultTaxRate: '8',
          eligibility: { selectable: true, code: 'ELIGIBLE', message: 'Có thể chọn để bán.' },
          pricePreview: { status: 'RESOLVED', unitPriceMinor: systemPrice, message: null },
          inventoryPreview: { status: 'TRACKED', onHandQuantity: '12', availableQuantity: '10', unitCode: 'THUNG' },
        }],
        requestId: 'e2e-recovery-sku',
      },
    });
  });

  await page.route('**/api/sales-orders/price-preview', async (route) => {
    const body = route.request().postDataJSON() as {
      quantity: string;
      salesChannelId: string;
      priceSelectionMode: string;
      pricingAt: string;
    };
    expect(body.priceSelectionMode).toBe('STANDARD');
    await route.fulfill({
      status: 200,
      json: {
        data: {
          variant: { id: VARIANT_ID, sku: 'SKU-RECOVERY' },
          currencyCode: 'VND',
          quantity: body.quantity,
          priceAt: body.pricingAt,
          channelId: body.salesChannelId,
          customerId: null,
          customerGroupId: null,
          baseUnitPriceMinor: '10000',
          systemUnitPriceMinor: systemPrice,
          finalUnitPriceMinor: systemPrice,
          lineTotalMinor: systemPrice,
          resolutionFingerprint: `pricing-recovery-${systemPrice}`,
          steps: [
            { kind: 'BASE', priceListCode: 'BASE-VND', priceListType: 'BASE', afterUnitPriceMinor: '10000' },
            { kind: 'RULE', priceListCode: 'FIELD', priceListType: 'CHANNEL', beforeUnitPriceMinor: '10000', afterUnitPriceMinor: systemPrice, priority: 200, stackingMode: 'EXCLUSIVE' },
          ],
        },
        requestId: `e2e-recovery-price-${systemPrice}`,
      },
    });
  });

  await page.route(/\/api\/sales-orders$/, async (route) => {
    createCount += 1;
    savedPayload = route.request().postDataJSON() as Record<string, unknown>;
    await route.fulfill({ status: 201, json: orderEnvelope(savedPayload, 'draft', '1') });
  });

  await page.route(new RegExp(`/api/sales-orders/${ORDER_ID}/draft$`), async (route) => {
    updateCount += 1;
    savedPayload = route.request().postDataJSON() as Record<string, unknown>;
    updateExpectedRevision = savedPayload.expectedRevision;
    if (confirmCount === 1 && systemPrice === '9100') {
      const lines = savedPayload.lines as Array<Record<string, unknown>>;
      // The API would reuse the stale committed snapshot if a source ID were sent.
      expect(lines).toHaveLength(1);
      expect(lines[0].sourceLineId).toBeUndefined();
      expect(lines[0].resetManualPrice).toBeUndefined();
      expect(lines[0].expectedSystemUnitPriceMinor).toBe('9100');
      expect(lines[0].expectedPricingFingerprint).toBe('pricing-recovery-9100');
    }
    await route.fulfill({ status: 200, json: orderEnvelope(savedPayload, 'draft', '2') });
  });

  await page.route(new RegExp(`/api/sales-orders/${ORDER_ID}/confirm$`), async (route) => {
    confirmCount += 1;
    if (confirmCount === 1) {
      systemPrice = '9100';
      await route.fulfill({
        status: 409,
        json: {
          error: {
            code: 'SALES_PRICE_CHANGED',
            message: 'System price changed',
            retryable: false,
            details: {},
          },
          requestId: 'e2e-recovery-mismatch',
        },
      });
      return;
    }
    await route.fulfill({ status: 200, json: orderEnvelope(savedPayload, 'confirmed', '3') });
  });

  return {
    snapshot: () => ({ createCount, updateCount, confirmCount, updateExpectedRevision }),
  };
}

test.describe('Sales Order price mismatch recovery', () => {
  test('reuses the committed draft instead of creating an orphan after confirm mismatch', async ({ page, request }) => {
    await page.setViewportSize({ width: 1366, height: 768 });
    const warehouse = await createWarehouse(request, suffix());
    const recovery = await mockRecoveryApis(page);

    await page.goto('/sales/sales-orders');
    await page.getByRole('button', { name: 'Tạo đơn bán hàng', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: 'Biểu mẫu đơn bán hàng' });
    await dialog.getByRole('button', { name: 'Khách vãng lai', exact: true }).click();
    await dialog.getByTestId('sales-channel-select').selectOption(CHANNEL_ID);
    await dialog.getByLabel('Kho xuất *').selectOption(warehouse.id);

    const search = dialog.getByPlaceholder('Tên sản phẩm, mã hàng, SKU hoặc barcode');
    await search.fill('SKU-RECOVERY');
    const option = dialog.getByRole('listbox').locator('button').filter({ hasText: 'SKU-RECOVERY' }).first();
    await expect(option).toBeVisible();
    await option.click();
    await expect(dialog.getByTestId('sales-order-line-1')).toBeVisible();

    await dialog.getByRole('button', { name: 'Lưu và xác nhận', exact: true }).click();
    const pricingMismatchAlert = dialog.getByText(
      'Giá có thay đổi. Hãy kiểm tra dòng vừa sửa trước khi lưu; giá các dòng khác được giữ nguyên.',
      { exact: true },
    );
    await expect(pricingMismatchAlert).toHaveCount(1);
    await expect(pricingMismatchAlert).toBeVisible();
    await expect(dialog.getByTestId('sales-order-form-error')).toHaveText('Giá có thay đổi. Hãy kiểm tra dòng vừa sửa trước khi lưu; giá các dòng khác được giữ nguyên.');
    await expect.poll(() => recovery.snapshot().confirmCount).toBe(1);
    expect(recovery.snapshot().createCount).toBe(1);
    expect(recovery.snapshot().updateCount).toBe(0);

    await dialog.getByRole('button', { name: 'Lưu và xác nhận', exact: true }).click();
    await expect(dialog).toBeHidden();
    await expect(page.getByText('Đã lưu, xác nhận và cấp số đơn bán hàng', { exact: true })).toBeVisible();

    expect(recovery.snapshot()).toEqual({
      createCount: 1,
      updateCount: 1,
      confirmCount: 2,
      updateExpectedRevision: '1',
    });
  });
});

function manualOrderForRevision(
  warehouseId: string,
  orderRevision: string,
  versionRevision = '2',
) {
  const envelope = orderEnvelope({
    warehouseId,
    salesChannelId: CHANNEL_ID,
    lines: [{ variantId: VARIANT_ID, quantity: '1', expectedSystemUnitPriceMinor: '9000' }],
  }, 'confirmed', orderRevision);
  const current = envelope.data.versions[0];
  const now = new Date().toISOString();
  return {
    ...envelope,
    data: {
      ...envelope.data,
      customerMode: 'EXISTING',
      customerName: 'Khách kiểm tra xung đột',
      customerCode: 'CHECK-MANUAL-EDIT',
      deliveryMode: 'DELIVERY',
      deliveryExecutionMode: 'MANUAL',
      createdAt: now,
      updatedAt: now,
      versions: [{
        ...current,
        customerMode: 'EXISTING',
        customerName: 'Khách kiểm tra xung đột',
        customerCode: 'CHECK-MANUAL-EDIT',
        deliveryMode: 'DELIVERY',
        deliveryExecutionMode: 'MANUAL',
        priceSelectionMode: 'STANDARD',
        revision: versionRevision,
      }],
    },
  };
}

// These scenarios mock browser-side order requests, not the server-rendered
// monthly bootstrap. Enter through the actual history search so the browser
// always loads the mocked list, even after a real combo order exists in the DB.
async function openRecoveryOrder(page: Page) {
  const search = 'CHECK-MANUAL-EDIT';
  const [response] = await Promise.all([
    page.waitForResponse((response) => {
      const url = new URL(response.url());
      return url.pathname === '/api/sales-orders'
        && url.searchParams.get('scope') === 'history'
        && url.searchParams.get('search') === search
        && response.request().method() === 'GET';
    }),
    page.goto('/sales/sales-orders?search=' + encodeURIComponent(search)),
  ]);
  expect(response.ok(), await response.text()).toBeTruthy();
  const { data } = await response.json();
  expect(data.map((order: { id: string }) => order.id)).toEqual([ORDER_ID]);
  await page.getByRole('button', { name: /Khách kiểm tra xung đột/ }).click();
}

test.describe('Sales Order manual edit stale revision recovery', () => {
  for (const commercialChanged of [false, true]) {
    test(commercialChanged
      ? 'preserves the editor and rejects overwrite if the commercial version changed'
      : 'refreshes before edit and retries once if only the order revision changed',
    async ({ page, request }) => {
      const warehouse = await createWarehouse(request, suffix());
      await mockRecoveryApis(page);
      const revisionsRead: string[] = [];
      const saveAttempts: Array<{ expectedOrderRevision: string; quantity: string; key: string }> = [];
      await page.route('**/api/sales-orders?**', async (route) => {
        await route.fulfill({
          status: 200,
          json: { data: [manualOrderForRevision(warehouse.id, '7').data], requestId: 'manual-order-list' },
        });
      });
      await page.route(new RegExp(`/api/sales-orders/${ORDER_ID}$`), async (route) => {
        const revision = revisionsRead.length === 0 ? '10'
          : revisionsRead.length === 1 ? '11' : '12';
        revisionsRead.push(revision);
        await route.fulfill({
          status: 200,
          json: manualOrderForRevision(warehouse.id, revision,
            commercialChanged && revisionsRead.length >= 3 ? '3' : '2'),
        });
      });
      await page.route(new RegExp(`/api/sales-orders/${ORDER_ID}/manual-edit$`), async (route) => {
        const body = route.request().postDataJSON() as {
          expectedOrderRevision: string; lines: Array<{ quantity: string }>;
        };
        saveAttempts.push({
          expectedOrderRevision: body.expectedOrderRevision,
          quantity: body.lines[0]?.quantity ?? '',
          key: route.request().headers()['idempotency-key'] ?? '',
        });
        if (saveAttempts.length === 1) {
          await route.fulfill({
            status: 409,
            json: {
              error: {
                code: 'REVISION_CONFLICT',
                message: 'Đơn đã thay đổi. Hãy tải lại trước khi lưu.',
                retryable: true,
              },
              requestId: 'manual-edit-conflict',
            },
          });
          return;
        }
        await route.fulfill({
          status: 200,
          json: manualOrderForRevision(warehouse.id, '13', '3'),
        });
      });

      await openRecoveryOrder(page);
      await page.getByRole('button', { name: 'Sửa đơn', exact: true }).click();
      const dialog = page.getByRole('dialog', { name: 'Biểu mẫu đơn bán hàng' });
      await expect(dialog).toBeVisible();
      expect(revisionsRead).toEqual(['10', '11']);

      const quantityRepriced = page.waitForResponse((response) =>
        response.url().includes('/api/sales-orders/price-preview')
        && (response.request().postData() ?? '').includes('"quantity":"2"'),
      );
      await dialog.getByLabel('Số lượng SKU-RECOVERY', { exact: true }).fill('2');
      await quantityRepriced;
      await expect(dialog.getByText('Đang tính…')).toHaveCount(0);
      await dialog.getByRole('button', { name: 'Lưu thay đổi', exact: true }).click();

      if (commercialChanged) {
        await expect(dialog).toBeVisible();
        await expect(dialog.getByTestId('sales-order-form-error')).toContainText(
          'Đơn đã được cập nhật. Đóng Sửa đơn và mở lại',
        );
        expect(saveAttempts).toHaveLength(1);
        expect(saveAttempts[0].expectedOrderRevision).toBe('11');
      } else {
        await expect(dialog).toBeHidden();
        await expect(page.getByText('Đã lưu thay đổi đơn Giao thủ công', { exact: true })).toBeVisible();
        expect(saveAttempts.map((attempt) => attempt.expectedOrderRevision)).toEqual(['11', '12']);
        expect(saveAttempts.map((attempt) => attempt.quantity)).toEqual(['2', '2']);
        expect(saveAttempts[0].key).toBeTruthy();
        expect(saveAttempts[1].key).toBeTruthy();
        expect(saveAttempts[0].key).not.toBe(saveAttempts[1].key);
      }
      expect(revisionsRead).toEqual(['10', '11', '12']);
    });
  }
});

test('reopens and saves persisted prices without inventing missing system snapshots or merging split lines', async ({ page, request }) => {
  const warehouse = await createWarehouse(request, suffix());
  await mockRecoveryApis(page);
  const base = manualOrderForRevision(warehouse.id, '10');
  const first = base.data.versions[0].lines[0];
  const secondId = 'dddddddd-dddd-4ddd-8ddd-000000000002';
  const thirdId = 'dddddddd-dddd-4ddd-8ddd-000000000003';
  const rows = [
    { ...first, sku: 'SKU-SAVED-A', unitPrice: '12500.000000', systemUnitPrice: null, baseUnitPrice: null },
    { ...first, id: secondId, lineNumber: 2, sku: 'SKU-SAVED-A', priceSource: 'MANUAL_OVERRIDE', unitPrice: '0.000000', systemUnitPrice: null, baseUnitPrice: null },
    { ...first, id: thirdId, lineNumber: 3, sku: 'SKU-SAVED-B', priceSource: 'MANUAL_OVERRIDE', unitPrice: '7300.000000', systemUnitPrice: '9000.000000' },
  ];
  let revision = '10';
  const envelope = () => ({
    ...base,
    data: {
      ...base.data, revision,
      versions: [{ ...base.data.versions[0], revision, lines: rows }],
    },
  });
  const saved: Array<Array<Record<string, unknown>>> = [];
  await page.route('**/api/sales-orders?**', async (route) => {
    await route.fulfill({ status: 200, json: { data: [envelope().data], requestId: 'saved-price-list' } });
  });
  await page.route(new RegExp(`/api/sales-orders/${ORDER_ID}$`), async (route) => {
    await route.fulfill({ status: 200, json: envelope() });
  });
  await page.route(new RegExp(`/api/sales-orders/${ORDER_ID}/manual-edit$`), async (route) => {
    saved.push(route.request().postDataJSON().lines);
    revision = '11';
    await route.fulfill({ status: 200, json: envelope() });
  });
  const openAndCheck = async () => {
    await openRecoveryOrder(page);
    await page.getByRole('button', { name: 'Sửa đơn', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: 'Biểu mẫu đơn bán hàng' });
    await expect(dialog).toBeVisible();
    const split = dialog.getByLabel('Đơn giá SKU-SAVED-A', { exact: true });
    await expect(split).toHaveCount(2);
    await expect(split.nth(0)).toHaveValue('0');
    await expect(split.nth(1)).toHaveValue('12.500');
    await expect(dialog.getByLabel('Đơn giá SKU-SAVED-B', { exact: true })).toHaveValue('7.300');
    return dialog;
  };
  const dialog = await openAndCheck();
  const legacyManualPrice = dialog.getByLabel('Đơn giá SKU-SAVED-A', { exact: true }).nth(0);
  await legacyManualPrice.fill('');
  await expect(legacyManualPrice).toHaveValue('');
  await legacyManualPrice.fill('1234');
  await expect(legacyManualPrice).toHaveValue('1.234');
  await legacyManualPrice.fill('');
  await legacyManualPrice.fill('0');
  await expect(legacyManualPrice).toHaveValue('0');
  await dialog.getByRole('button', { name: 'Lưu thay đổi', exact: true }).click();
  await expect(dialog).toBeHidden();
  expect(saved).toHaveLength(1);
  expect(saved[0]).toHaveLength(3);
  const byId = new Map(saved[0].map((line) => [line.sourceLineId, line]));
  expect(byId.get(first.id)?.expectedSystemUnitPriceMinor).toBe('12500');
  expect(byId.get(first.id)?.manualUnitPriceMinor).toBeUndefined();
  expect(byId.get(secondId)?.manualUnitPriceMinor).toBe('0');
  expect(byId.get(secondId)?.expectedSystemUnitPriceMinor).toBeUndefined();
  expect(byId.get(thirdId)?.manualUnitPriceMinor).toBe('7300');
  expect(byId.get(thirdId)?.expectedSystemUnitPriceMinor).toBeUndefined();
  await openAndCheck();
});

test('editing another item preserves split prices through conflict, saved reread and print', async ({ page, request }) => {
  const warehouse = await createWarehouse(request, suffix());
  await mockRecoveryApis(page);
  await page.route('**/api/document-print-templates', (route) => route.fulfill({ status: 200, json: { data: [] } }));
  const base = manualOrderForRevision(warehouse.id, '10');
  const first = base.data.versions[0].lines[0];
  const otherId = '22222222-2222-4222-8222-222222222223';
  const rows = [
    { ...first, sku: 'SKU-PAID', itemName: 'Paid split', unitPrice: '350000', systemUnitPrice: '350000', quantity: '1', lineSubtotal: '350000', lineTotal: '350000', taxRate: '0', taxAmount: '0' },
    { ...first, id: 'dddddddd-dddd-4ddd-8ddd-000000000002', lineNumber: 2, sku: 'SKU-PAID', itemName: 'Free split', priceSource: 'MANUAL_OVERRIDE', unitPrice: '0', systemUnitPrice: '350000', quantity: '1', lineSubtotal: '0', lineTotal: '0', taxRate: '0', taxAmount: '0' },
    { ...first, id: 'dddddddd-dddd-4ddd-8ddd-000000000003', lineNumber: 3, variantId: otherId, sku: 'SKU-OTHER', itemName: 'Other item', unitPrice: '20000', systemUnitPrice: '20000', quantity: '1', lineSubtotal: '20000', lineTotal: '20000', taxRate: '0', taxAmount: '0' },
  ];
  let revision = 10;
  const savedPayloads: Array<Record<string, unknown>> = [];
  const quotedVariants: string[] = [];
  const envelope = () => {
    const total = rows.reduce((sum, line) => sum + BigInt(line.lineTotal), 0n).toString();
    return { ...base, data: { ...base.data, revision: String(revision), versions: [{
      ...base.data.versions[0], revision: String(revision), lines: rows, subtotal: total, total, taxTotal: '0',
    }] } };
  };
  await page.route('**/api/sales-orders?**', (route) => route.fulfill({ status: 200, json: { data: [envelope().data] } }));
  await page.route(new RegExp(`/api/sales-orders/${ORDER_ID}$`), (route) => route.fulfill({ status: 200, json: envelope() }));
  await page.route('**/api/sales-orders/price-preview', async (route) => {
    const body = route.request().postDataJSON();
    quotedVariants.push(body.variantId);
    const value = body.variantId === otherId ? '20000' : '0';
    await route.fulfill({ status: 200, json: { data: {
      variantId: body.variantId, quantity: body.quantity, baseUnitPriceMinor: value,
      systemUnitPriceMinor: value, finalUnitPriceMinor: value,
      resolutionFingerprint: `split-${body.variantId}`, steps: [],
    } } });
  });
  await page.route(new RegExp(`/api/sales-orders/${ORDER_ID}/manual-edit$`), async (route) => {
    const body = route.request().postDataJSON();
    savedPayloads.push(body);
    if (savedPayloads.length === 1) {
      await route.fulfill({ status: 409, json: { error: { code: 'SALES_PRICE_CHANGED', message: 'Review changed item', retryable: false, details: { line: 3 } } } });
      return;
    }
    // Persist the submitted values by source identity, not fixed fixture rows.
    for (const input of body.lines as Array<Record<string, unknown>>) {
      const row = rows.find((item) => item.id === input.sourceLineId);
      expect(row).toBeTruthy();
      if (!row) throw new Error('Unknown source line');
      row.quantity = String(input.quantity);
      row.unitPrice = String(input.manualUnitPriceMinor ?? input.expectedSystemUnitPriceMinor ?? row.unitPrice);
      row.lineSubtotal = (BigInt(row.quantity) * BigInt(row.unitPrice)).toString();
      row.lineTotal = row.lineSubtotal;
    }
    revision += 1;
    await route.fulfill({ status: 200, json: envelope() });
  });
  const open = async () => {
    await openRecoveryOrder(page);
    await page.getByRole('button', { name: 'Sửa đơn', exact: true }).click();
    return page.getByRole('dialog', { name: 'Biểu mẫu đơn bán hàng' });
  };
  const dialog = await open();
  await dialog.getByLabel('Số lượng SKU-OTHER', { exact: true }).fill('2');
  await expect.poll(() => quotedVariants.length).toBe(1);
  await expect(dialog.getByText('Đang tính…')).toHaveCount(0);
  await dialog.getByRole('button', { name: 'Lưu thay đổi', exact: true }).click();
  await expect.poll(() => savedPayloads.length).toBe(1);
  await expect.poll(() => quotedVariants.length).toBe(2);
  await expect(dialog.getByText('Đang tính…')).toHaveCount(0);
  const prices = dialog.getByLabel('Đơn giá SKU-PAID', { exact: true });
  await expect(prices.nth(0)).toHaveValue('0');
  await expect(prices.nth(1)).toHaveValue('350.000');
  expect(quotedVariants.every((id) => id === otherId)).toBe(true);
  await dialog.getByRole('button', { name: 'Lưu thay đổi', exact: true }).click();
  await expect(dialog).toBeHidden();
  expect(savedPayloads[1].priceChangeAcknowledged).toBeUndefined();
  const sheet = page.getByTestId('sales-order-print-sheet');
  await expect(sheet).toHaveAttribute('data-print-template-ready', 'true');
  await expect(sheet.locator('tbody tr').nth(0)).toContainText('350.000');
  await expect(sheet.locator('tbody tr').nth(1).locator('td').last()).toHaveText('0');
  await expect(sheet).toContainText('390.000');
  const reopened = await open();
  await expect(reopened.getByLabel('Đơn giá SKU-PAID', { exact: true }).nth(0)).toHaveValue('0');
  await expect(reopened.getByLabel('Đơn giá SKU-PAID', { exact: true }).nth(1)).toHaveValue('350.000');
  await expect(reopened.getByLabel('Số lượng SKU-OTHER', { exact: true })).toHaveValue('2');
});

test('editing confirmed manual-order price saves the new amount and preserves a separate zero line', async ({ page, request }) => {
  const warehouse = await createWarehouse(request, suffix());
  await mockRecoveryApis(page);
  const base = manualOrderForRevision(warehouse.id, '10');
  const first = base.data.versions[0].lines[0];
  const zeroId = 'dddddddd-dddd-4ddd-8ddd-000000000002';
  const rows = [
    { ...first, sku: 'SKU-ZION', itemName: '3Q ZION TRẮNG', unitPrice: '250000',
      systemUnitPrice: '250000', quantity: '1', lineSubtotal: '250000', lineTotal: '250000',
      taxRate: '0', taxAmount: '0', pricingTrace: [{ kind: 'RESOLUTION', resolutionFingerprint: 'old-250000' }] },
    { ...first, id: zeroId, lineNumber: 2, sku: 'SKU-ZION', itemName: 'Tặng kèm',
      priceSource: 'MANUAL_OVERRIDE', unitPrice: '0', systemUnitPrice: '250000',
      quantity: '1', lineSubtotal: '0', lineTotal: '0', taxRate: '0', taxAmount: '0' },
  ];
  let revision = '10';
  const envelope = () => ({ ...base, data: { ...base.data, revision, versions: [{
    ...base.data.versions[0], revision, lines: rows,
    subtotal: rows.reduce((sum, row) => sum + BigInt(row.lineSubtotal), 0n).toString(),
    total: rows.reduce((sum, row) => sum + BigInt(row.lineTotal), 0n).toString(), taxTotal: '0',
  }] } });
  const captured: Array<Record<string, unknown>> = [];
  await page.route('**/api/sales-orders?**', (route) => route.fulfill({ status: 200, json: { data: [envelope().data] } }));
  await page.route(new RegExp('/api/sales-orders/' + ORDER_ID + '$'), (route) => route.fulfill({ status: 200, json: envelope() }));
  await page.route(new RegExp('/api/sales-orders/' + ORDER_ID + '/manual-edit$'), async (route) => {
    const body = route.request().postDataJSON();
    captured.push(body);
    const input = body.lines as Array<Record<string, unknown>>;
    const paid = input.find((line) => line.sourceLineId === first.id);
    const free = input.find((line) => line.sourceLineId === zeroId);
    expect(paid?.manualUnitPriceMinor).toBe('255000');
    expect(paid?.expectedSystemUnitPriceMinor).toBeUndefined();
    expect(paid?.expectedPricingFingerprint).toBeUndefined();
    expect(free?.manualUnitPriceMinor).toBe('0');
    expect(free?.sourceLineId).toBe(zeroId);
    rows[0].unitPrice = String(paid?.manualUnitPriceMinor);
    rows[0].priceSource = 'MANUAL_OVERRIDE';
    rows[0].lineSubtotal = rows[0].unitPrice;
    rows[0].lineTotal = rows[0].unitPrice;
    revision = '11';
    await route.fulfill({ status: 200, json: envelope() });
  });
  const open = async () => {
    await openRecoveryOrder(page);
    await page.getByRole('button', { name: 'Sửa đơn', exact: true }).click();
    return page.getByRole('dialog', { name: 'Biểu mẫu đơn bán hàng' });
  };
  const dialog = await open();
  const prices = dialog.getByLabel('Đơn giá SKU-ZION', { exact: true });
  await expect(prices).toHaveCount(2);
  await expect(prices.nth(1)).toHaveValue('250.000');
  await prices.nth(1).fill('255000');
  await dialog.getByRole('button', { name: 'Lưu thay đổi', exact: true }).click();
  await expect(dialog).toBeHidden();
  expect(captured).toHaveLength(1);
  const print = page.getByTestId('sales-order-print-sheet');
  await expect(print).toContainText('255.000');
  const reread = await open();
  const saved = reread.getByLabel('Đơn giá SKU-ZION', { exact: true });
  await expect(saved.nth(0)).toHaveValue('0');
  await expect(saved.nth(1)).toHaveValue('255.000');
});
