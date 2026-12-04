import { test, expect, type APIRequestContext, type Page } from '@playwright/test';
import { createIdempotencyKey } from '@npp/contracts';
import type { SalesOrder, SalesOrderVersion } from '../lib/sales-order-types';
import { configureWarehouseLocationMode } from './support/warehouse-location-mode';

function suffix() {
  return Date.now().toString(36).toUpperCase().slice(-10);
}

async function createWarehouse(request: APIRequestContext, token: string) {
  const branchResponse = await request.post('/api/organization/branches', {
    headers: { 'Idempotency-Key': `so-branch-${token}` },
    data: { code: `SOB-${token}`, name: `Chi nhánh SO ${token}` },
  });
  expect(branchResponse.status()).toBe(201);
  const branch = (await branchResponse.json()).data;
  const warehouseResponse = await request.post('/api/organization/warehouses', {
    headers: { 'Idempotency-Key': `so-warehouse-${token}` },
    data: {
      branchId: branch.id,
      code: `SOW-${token}`,
      name: `Kho SO ${token}`,
      warehouseType: 'main',
    },
  });
  expect(warehouseResponse.status()).toBe(201);
  const warehouse = (await warehouseResponse.json()).data as { id: string; code: string; name: string };
  await configureWarehouseLocationMode(request, warehouse.id, 'UNMANAGED');
  return warehouse;
}

function variantId(index: number) {
  return `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`;
}

function orderEnvelope(payload: Record<string, unknown>, status: 'draft' | 'confirmed') {
  const now = '2026-07-31T00:00:00.000Z';
  const id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const warehouseId = String(payload.warehouseId ?? '');
  const salesChannelId = String(payload.salesChannelId ?? '');
  const lines = Array.isArray(payload.lines) ? payload.lines as Array<Record<string, unknown>> : [];
  return {
    data: {
      id,
      number: status === 'confirmed' ? 'SO-260731-000001' : null,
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
      warehouseId,
      warehouseCode: 'SOW-E2E',
      warehouseName: 'Kho SO E2E',
      salesChannelId,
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
      revision: status === 'confirmed' ? '2' : '1',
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
        warehouseId,
        warehouseCode: 'SOW-E2E',
        warehouseName: 'Kho SO E2E',
        salesChannelId,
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
        subtotal: '162171',
        discountTotal: '8109',
        taxTotal: '12325',
        total: '166387',
        documentDiscountMode: String(payload.documentDiscountMode ?? 'NONE'),
        documentDiscountValue: String(payload.documentDiscountValue ?? '0'),
        documentDiscountReason: String(payload.documentDiscountReason ?? '') || null,
        amendmentReason: null,
        basedOnVersionNumber: null,
        priceOverrideReason: null,
        revision: status === 'confirmed' ? '2' : '1',
        createdAt: now,
        createdBy: 'bootstrap:e2e',
        confirmedAt: status === 'confirmed' ? now : null,
        confirmedBy: status === 'confirmed' ? 'bootstrap:e2e' : null,
        lines: lines.map((line, index) => ({
          id: variantId(index + 101),
          lineNumber: index + 1,
          variantId: String(line.variantId),
          sku: `SKU-${index + 1}`,
          itemName: `Quy cách ${index + 1}`,
          unitId: variantId(index + 201),
          unitCode: 'THUNG',
          conversionToBase: '1',
          quantity: String(line.quantity),
          baseQuantity: String(line.quantity),
          priceListId: null,
          priceRuleId: null,
          priceSource: line.manualUnitPriceMinor ? 'MANUAL_OVERRIDE' : 'PRICE_ENGINE',
          baseUnitPrice: '10000',
          systemUnitPrice: String(line.expectedSystemUnitPriceMinor ?? '9000'),
          unitPrice: String(line.manualUnitPriceMinor ?? line.expectedSystemUnitPriceMinor ?? '9000'),
          manualOverrideReason: String(line.manualReason ?? '') || null,
          pricingTrace: [],
          discountMode: String(line.discountMode ?? 'TOTAL_AMOUNT'),
          discountValue: String(line.discountValue ?? '0'),
          discountAmount: '0',
          taxMode: String(line.taxMode ?? 'EXCLUSIVE'),
          taxRate: String(line.taxRate ?? '8'),
          taxAmount: '0',
          lineSubtotal: '9000',
          lineTotal: '9000',
          note: null,
        })),
      }],
    },
    requestId: `e2e-so-${status}`,
  };
}

async function mockCommercialApis(page: Page) {
  const channelId = '11111111-1111-4111-8111-111111111111';
  let savedPayload: Record<string, unknown> = {};
  await page.route('**/api/sales-orders/entry-settings', async (route) => {
    await route.fulfill({
      status: 200,
      json: {
        data: {
          walkInConfigured: true,
          walkInBootstrapSupported: true,
          defaultTaxMode: 'EXCLUSIVE',
          defaultTaxRate: '8',
          salesChannels: [{ id: channelId, code: 'FIELD', name: 'Bán hàng thị trường' }],
          defaultSalesChannelId: channelId,
          defaultWarehouseId: null,
          permissions: {
            canPriceOverride: true,
            canDiscountOverride: true,
            canConfirm: true,
          },
        },
        requestId: 'e2e-so-entry',
      },
    });
  });

  await page.route('**/api/sales-orders/sku-search**', async (route) => {
    const url = new URL(route.request().url());
    const search = url.searchParams.get('search') ?? 'SKU-1';
    const digits = Number(search.replace(/\D/g, '')) || 1;
    await route.fulfill({
      status: 200,
      json: {
        data: [{
          id: variantId(digits),
          productId: `22222222-2222-4222-8222-${String(digits).padStart(12, '0')}`,
          productCode: `SP-${digits}`,
          productName: `Sản phẩm ${digits}`,
          sku: `SKU-${digits}`,
          variantName: `Quy cách ${digits}`,
          barcode: `893000${String(digits).padStart(6, '0')}`,
          unitId: `33333333-3333-4333-8333-${String(digits).padStart(12, '0')}`,
          unitCode: 'THUNG',
          unitName: 'Thùng',
          conversionToBase: '1',
          allowsFractional: false,
          defaultTaxMode: 'EXCLUSIVE',
          defaultTaxRate: '8',
          eligibility: { selectable: true, code: 'ELIGIBLE', message: 'Có thể chọn để bán.' },
          pricePreview: { status: 'RESOLVED', unitPriceMinor: String(9_000 + digits), message: null },
          inventoryPreview: { status: 'TRACKED', onHandQuantity: '12', availableQuantity: '10', unitCode: 'THUNG' },
        }],
        requestId: `e2e-so-sku-${digits}`,
      },
    });
  });

  await page.route('**/api/sales-orders/price-preview', async (route) => {
    const body = route.request().postDataJSON() as {
      variantId: string;
      quantity: string;
      salesChannelId: string;
      priceSelectionMode: string;
      pricingAt: string;
    };
    expect(body.priceSelectionMode).toBe('STANDARD');
    const systemPrice = String(9_000 + Number(body.variantId.slice(-2)));
    await route.fulfill({
      status: 200,
      json: {
        data: {
          variant: { id: body.variantId, sku: body.variantId },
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
          resolutionFingerprint: `pricing-${body.variantId}-${body.quantity}-${body.salesChannelId}`,
          steps: [
            { kind: 'BASE', priceListCode: 'BASE-VND', priceListType: 'BASE', afterUnitPriceMinor: '10000' },
            { kind: 'RULE', priceListCode: 'FIELD', priceListType: 'CHANNEL', beforeUnitPriceMinor: '10000', afterUnitPriceMinor: systemPrice, priority: 200, stackingMode: 'EXCLUSIVE' },
            { kind: 'SKIPPED', priceListCode: 'LOWER', reason: 'lower_priority' },
          ],
        },
        requestId: 'e2e-so-pricing',
      },
    });
  });

  await page.route(/\/api\/sales-orders$/, async (route) => {
    savedPayload = route.request().postDataJSON() as Record<string, unknown>;
    await route.fulfill({ status: 201, json: orderEnvelope(savedPayload, 'draft') });
  });
  await page.route(/\/api\/sales-orders\/[^/]+\/confirm$/, async (route) => {
    await route.fulfill({ status: 200, json: orderEnvelope(savedPayload, 'confirmed') });
  });
}

test.describe('Sales Order commercial controls', () => {
  test('keeps row height and SKU suggestions steady when an old quote returns during fast quantity edits', async ({ page, request }) => {
    await page.setViewportSize({ width: 1366, height: 768 });
    const warehouse = await createWarehouse(request, suffix());
    await mockCommercialApis(page);
    let skuSearchCalls = 0;
    await page.route('**/api/sales-orders/sku-search**', async (route) => {
      skuSearchCalls += 1;
      await route.fallback();
    });

    let releaseFirstQuote: (() => void) | undefined;
    const firstQuoteBlocked = new Promise<void>((resolve) => { releaseFirstQuote = resolve; });
    await page.route('**/api/sales-orders/price-preview', async (route) => {
      const body = route.request().postDataJSON() as {
        variantId: string; quantity: string; pricingAt: string; salesChannelId: string;
      };
      if (body.variantId !== variantId(1) || body.quantity !== '1') {
        await route.fallback();
        return;
      }
      await firstQuoteBlocked;
      await route.fulfill({
        status: 200,
        json: {
          data: {
            variant: { id: variantId(1), sku: 'SKU-1' },
            currencyCode: 'VND',
            quantity: body.quantity,
            priceAt: body.pricingAt,
            channelId: body.salesChannelId,
            customerId: null,
            customerGroupId: null,
            baseUnitPriceMinor: '10000',
            systemUnitPriceMinor: '7000',
            finalUnitPriceMinor: '7000',
            lineTotalMinor: '7000',
            resolutionFingerprint: 'delayed-old-quote',
            steps: [],
          },
          requestId: 'e2e-delayed-old-quote',
        },
      });
    });

    await page.goto('/sales/sales-orders');
    await page.getByRole('button', { name: 'Tạo đơn bán hàng', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: 'Biểu mẫu đơn bán hàng' });
    await dialog.getByRole('button', { name: 'Khách vãng lai', exact: true }).click();
    await dialog.getByTestId('sales-channel-select').selectOption('11111111-1111-4111-8111-111111111111');
    await dialog.getByLabel('Kho xuất *').selectOption(warehouse.id);

    const search = dialog.getByPlaceholder('Tên sản phẩm, mã hàng, SKU hoặc barcode');
    await search.fill('SKU-1');
    const firstOption = dialog.getByRole('listbox').locator('button').filter({ hasText: 'SKU-1' }).first();
    await expect(firstOption).toBeVisible();
    const firstQuoteRequest = page.waitForRequest((req) =>
      req.url().includes('/api/sales-orders/price-preview')
      && (req.postData() ?? '').includes('"quantity":"1"'),
    );
    await firstOption.click();
    await firstQuoteRequest;

    const line = dialog.getByTestId('sales-order-line-1');
    const price = line.getByLabel('Đơn giá SKU-1', { exact: true });
    await expect(price).toHaveValue('');
    const pendingHeight = await line.evaluate((node) => node.getBoundingClientRect().height);
    await search.fill('SKU-2');
    const secondOption = dialog.getByRole('listbox').locator('button').filter({ hasText: 'SKU-2' }).first();
    await expect(secondOption).toBeVisible();
    const searchCountBeforeQuantityChange = skuSearchCalls;

    const oldQuoteResponse = page.waitForResponse((response) =>
      response.url().includes('/api/sales-orders/price-preview')
      && (response.request().postData() ?? '').includes('"quantity":"1"'),
    );
    const newQuoteResponse = page.waitForResponse((response) =>
      response.url().includes('/api/sales-orders/price-preview')
      && (response.request().postData() ?? '').includes('"quantity":"2"'),
    );
    await line.getByLabel('Số lượng SKU-1', { exact: true }).fill('2');
    releaseFirstQuote?.();
    await Promise.all([oldQuoteResponse, newQuoteResponse]);
    await expect(price).toHaveValue('9.001');
    await expect(secondOption).toBeVisible();
    expect(skuSearchCalls).toBe(searchCountBeforeQuantityChange);
    const resolvedHeight = await line.evaluate((node) => node.getBoundingClientRect().height);
    expect(Math.abs(resolvedHeight - pendingHeight)).toBeLessThanOrEqual(1);
    await expect(dialog.getByText(/dòng đang chờ xác minh giá/)).toHaveCount(0);
  });

  test('accepts an explicit zero when the base price is missing and identifies other unpriced SKUs', async ({ page, request }) => {
    const warehouse = await createWarehouse(request, suffix());
    await mockCommercialApis(page);
    await page.route('**/api/sales-orders/price-preview', async (route) => {
      const body = route.request().postDataJSON() as { variantId: string };
      if (body.variantId !== variantId(1) && body.variantId !== variantId(2)) {
        await route.fallback();
        return;
      }
      await route.fulfill({
        status: 422,
        json: {
          error: { code: 'BASE_PRICE_NOT_FOUND', message: 'Chưa có giá Công Ty', retryable: false },
          requestId: 'e2e-missing-base-price',
        },
      });
    });

    await page.goto('/sales/sales-orders');
    await page.getByRole('button', { name: 'Tạo đơn bán hàng', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: 'Biểu mẫu đơn bán hàng' });
    await dialog.getByRole('button', { name: 'Khách vãng lai', exact: true }).click();
    await dialog.getByTestId('sales-channel-select').selectOption('11111111-1111-4111-8111-111111111111');
    await dialog.getByLabel('Kho xuất *').selectOption(warehouse.id);

    const search = dialog.getByPlaceholder('Tên sản phẩm, mã hàng, SKU hoặc barcode');
    for (const sku of ['SKU-1', 'SKU-2']) {
      await search.fill(sku);
      await dialog.getByRole('listbox').locator('button').filter({ hasText: sku }).first().click();
    }
    const secondLine = dialog.getByTestId('sales-order-line-1');
    const secondPrice = secondLine.getByLabel('Đơn giá SKU-2', { exact: true });
    await expect(secondLine.getByText('Chưa có giá Công Ty', { exact: false })).toBeVisible();
    await secondPrice.fill('0');
    await expect(secondPrice).toHaveValue('0');
    await expect(secondLine.getByText('Đã nhận giá nhập tay 0 ₫.')).toBeVisible();

    await dialog.getByRole('button', { name: 'Lưu nháp', exact: true }).click();
    await expect(dialog.getByText(/Chưa có giá bán hợp lệ tại STT 1 \(SKU SKU-1\)/)).toBeVisible();
    const firstPrice = dialog.getByLabel('Đơn giá SKU-1', { exact: true });
    await expect(firstPrice).toBeFocused();
    await firstPrice.fill('0');
    await expect(dialog.getByTestId('sales-order-line-2').getByText('Đã nhận giá nhập tay 0 ₫.')).toBeVisible();

    const [saveRequest] = await Promise.all([
      page.waitForRequest((req) => req.method() === 'POST' && new URL(req.url()).pathname === '/api/sales-orders'),
      dialog.getByRole('button', { name: 'Lưu nháp', exact: true }).click(),
    ]);
    const saved = saveRequest.postDataJSON() as { lines: Array<{ variantId: string; manualUnitPriceMinor?: string }> };
    expect(saved.lines).toHaveLength(2);
    expect(saved.lines.every((line) => line.manualUnitPriceMinor === '0')).toBe(true);
    expect(new Set(saved.lines.map((line) => line.variantId))).toEqual(new Set([variantId(1), variantId(2)]));
    await expect(dialog).toBeHidden();
  });

  test('scrolls the real modal body and completes permissioned save/confirm at 1366x768', async ({ page, request }) => {
    await page.setViewportSize({ width: 1366, height: 768 });
    const warehouse = await createWarehouse(request, suffix());
    await mockCommercialApis(page);

    await page.goto('/sales/sales-orders');
    await page.getByRole('button', { name: 'Tạo đơn bán hàng', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: 'Biểu mẫu đơn bán hàng' });
    await expect(dialog).toBeVisible();
    await dialog.getByRole('button', { name: 'Khách vãng lai', exact: true }).click();
    await dialog.getByTestId('sales-channel-select').selectOption('11111111-1111-4111-8111-111111111111');
    await dialog.getByLabel('Kho xuất *').selectOption(warehouse.id);

    const search = dialog.getByPlaceholder('Tên sản phẩm, mã hàng, SKU hoặc barcode');
    for (let index = 1; index <= 18; index += 1) {
      await search.fill(`SKU-${index}`);
      const option = dialog.getByRole('listbox').locator('button').filter({ hasText: `SKU-${index}` }).first();
      await expect(option).toBeVisible();
      await option.click();
      await expect(dialog.getByTestId(`sales-order-line-${index}`)).toBeVisible();
    }

    const newestLine = dialog.getByTestId('sales-order-line-1');
    await expect(newestLine.getByLabel('Đơn giá SKU-18', { exact: true })).toHaveValue('9.018');

    const sku1Line = dialog.getByTestId('sales-order-line-18');
    const directPrice = sku1Line.getByLabel('Đơn giá SKU-1', { exact: true });
    await expect(sku1Line).toBeVisible();
    await expect(directPrice).toHaveValue('9.001');
    await directPrice.fill('8500');
    await expect(sku1Line.getByText('Giá đã sửa', { exact: true })).toBeHidden();
    await sku1Line.getByRole('button', { name: /^Dùng lại giá hệ thống/ }).click();
    await expect(directPrice).toHaveValue('9.001');
    await directPrice.fill('0');
    await expect(directPrice).toHaveValue('0');

    await sku1Line.getByLabel('Cách CK SKU-1', { exact: true }).selectOption('PERCENT');
    await sku1Line.getByLabel('Chiết khấu SKU-1', { exact: true }).fill('5');
    await expect(dialog.getByTestId('document-discount-mode')).toBeDisabled();

    const body = dialog.getByTestId('sales-order-scroll-body');
    const header = dialog.locator('header').first();
    const footer = dialog.locator('footer').last();
    const before = await Promise.all([header.boundingBox(), footer.boundingBox()]);
    const dimensions = await body.evaluate((element) => ({
      clientHeight: element.clientHeight,
      scrollHeight: element.scrollHeight,
      clientWidth: element.clientWidth,
      scrollWidth: element.scrollWidth,
      scrollTop: element.scrollTop,
    }));
    expect(dimensions.scrollHeight).toBeGreaterThan(dimensions.clientHeight);
    expect(dimensions.scrollWidth).toBeLessThanOrEqual(dimensions.clientWidth);

    await body.evaluate((element) => { element.scrollTop = element.scrollHeight; });
    await expect.poll(() => body.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);
    await expect(dialog.getByTestId('sales-order-scroll-sentinel')).toBeVisible();
    const after = await Promise.all([header.boundingBox(), footer.boundingBox()]);
    expect(after[0]?.y).toBe(before[0]?.y);
    expect(after[1]?.y).toBe(before[1]?.y);
    await expect(dialog.getByRole('button', { name: 'Lưu nháp', exact: true })).toBeVisible();

    await body.evaluate((element) => { element.scrollTop = 0; });
    await expect.poll(() => body.evaluate((element) => element.scrollTop)).toBe(0);
    const modalOverflow = await dialog.evaluate((element) => ({
      clientWidth: element.clientWidth,
      scrollWidth: element.scrollWidth,
    }));
    expect(modalOverflow.scrollWidth).toBeLessThanOrEqual(modalOverflow.clientWidth);

    await dialog.getByRole('button', { name: 'Lưu và xác nhận', exact: true }).click();
    await expect(dialog).toBeHidden();
    await expect(page.getByText('Đã lưu, xác nhận và cấp số đơn bán hàng', { exact: true })).toBeVisible();
  });
});


// No route mocks: browser -> authenticated Next BFF -> Company API -> PostgreSQL.
test('lưu, mở lại, sửa và in ba combo thực cùng SKU bán lẻ', async ({page,request})=>{
  test.setTimeout(180000);
  const token=suffix()+'C';
  const headers=(operation:string)=>({'Idempotency-Key':createIdempotencyKey(operation)});
  async function post(path:string,data:Record<string,unknown>,operation:string){
    const response=await request.post(path,{headers:headers(operation),data});
    expect(response.status(),await response.text()).toBe(201);
    return (await response.json()).data;
  }
  const warehouse=await createWarehouse(request,token);
  const channel=await post('/api/sales-channels',{code:'CBC-'+token,name:'Kênh combo '+token},'combo-channel');
  const unit=await post('/api/units',{code:'CBU-'+token,name:'Bộ '+token,unitKind:'COUNT',allowsFractional:false},'combo-unit');
  const product=await post('/api/products',{code:'CBP-'+token,name:'Hàng combo '+token,isInventoryManaged:true},'combo-product');
  const sku='CBS-'+token;
  const variant=await post('/api/products/'+product.id+'/variants',{sku,name:'Thành phần '+token,variantKind:'BASE',isInventoryBase:true,isSellable:true},'combo-variant');
  const assigned=await request.patch('/api/products/'+product.id+'/variants/'+variant.id+'/unit',{data:{unitId:unit.id,conversionToBase:'1',expectedUpdatedAt:variant.updated_at}});
  expect(assigned.status(),await assigned.text()).toBe(200);
  const productNow=await request.get('/api/products/'+product.id);
  expect(productNow.ok()).toBeTruthy();
  const orderable=await request.patch('/api/products/'+product.id,{data:{isOrderable:true,expectedUpdatedAt:(await productNow.json()).data.updated_at}});
  expect(orderable.status(),await orderable.text()).toBe(200);
  const settingsResponse=await request.get('/api/sales-orders/entry-settings');
  expect(settingsResponse.ok()).toBeTruthy();
  const settings=(await settingsResponse.json()).data;
  expect(['INCLUSIVE','EXCLUSIVE']).toContain(settings.defaultTaxMode);
  const list=await post('/api/price-lists',{code:'CBL-'+token,name:'Giá combo '+token,listType:'BASE',currencyCode:'VND'},'combo-price-list');
  await post('/api/price-lists/'+list.id+'/items',{variantId:variant.id,adjustmentType:'FIXED_PRICE',amountMinor:'10000',minQuantity:'0'},'combo-reference');
  const values=['4190000','4290000','7090000'];
  const combos:{id:string;sku:string;rule:{id:string;revision:string}}[]=[];
  for(let i=0;i<values.length;i++){
    const combo=await post('/api/products/combos',{sku:'CB'+(i+1)+'-'+token,name:'Combo '+(i+1)+' '+token,unitId:unit.id,taxBasis:settings.defaultTaxMode,isActive:true,components:[{variantId:variant.id,quantityPerBundle:String(i+1)}]},'combo-create');
    const rule=await post('/api/products/combos/'+combo.id+'/prices',{priceListId:list.id,adjustmentType:'FIXED_PRICE',amountMinor:values[i],minQuantity:'0'},'combo-price');
    combos.push({id:combo.id,sku:combo.sku,rule});
  }

  await page.setViewportSize({width:1366,height:768});
  await page.goto('/sales/sales-orders');
  await page.getByRole('button',{name:'Tạo đơn bán hàng',exact:true}).click();
  const dialog=page.getByRole('dialog',{name:'Biểu mẫu đơn bán hàng'});
  await expect(dialog).toBeVisible();
  await dialog.getByRole('button',{name:'Khách vãng lai',exact:true}).click();
  await dialog.getByTestId('sales-channel-select').selectOption(channel.id);
  await dialog.getByLabel('Kho xuất *').selectOption(warehouse.id);
  await expect(dialog.getByText('Combo trong đơn',{exact:true})).toHaveCount(0);
  const editor=dialog.getByRole('region',{name:'Hàng hóa trong đơn'}).getByTestId('sales-order-combo-editor');
  await expect(editor).toHaveCount(0);
  const groups=editor.getByTestId('sales-order-combo-group');
  for(let i=0;i<combos.length;i++){
    await dialog.getByPlaceholder('Tên sản phẩm, mã hàng, SKU hoặc barcode').fill(combos[i].sku);
    const choice=dialog.getByTestId('sales-combo-search-'+combos[i].id);
    await expect(choice).toBeVisible();
    await expect(choice).toBeEnabled();
    const [quoted]=await Promise.all([
      page.waitForResponse(r=>new URL(r.url()).pathname==='/api/products/combos/'+combos[i].id+'/preview'&&r.request().method()==='POST'),
      choice.click(),
    ]);
    expect(quoted.ok(),await quoted.text()).toBeTruthy();
    const quote=(await quoted.json()).data;
    expect(quote.taxBasis).toBe(settings.defaultTaxMode);
    expect(quote.components).toHaveLength(1);
    expect(quote.components[0].taxMode).toBe(settings.defaultTaxMode);
    expect(Number(quote.components[0].taxRate)).toBe(Number(settings.defaultTaxRate));
    expect(String(quote.price.finalUnitPriceMinor)).toBe(values[i]);
    await expect(groups).toHaveCount(i+1);
    await expect(groups.nth(i)).toContainText(combos[i].sku);
    await expect(groups.nth(i).getByTestId('sales-combo-component')).toContainText(sku);
    await expect(groups.nth(i).getByTestId('sales-combo-component')).not.toContainText('₫');
    await expect(dialog.getByText('Chưa có hàng hóa. Dùng ô tìm nhanh phía trên để thêm hàng.')).toHaveCount(0);
    if(i===1){
      await groups.nth(i).getByLabel('Số bộ combo 2',{exact:true}).fill('2');
      await groups.nth(i).getByRole('button',{name:'Xem lại giá',exact:true}).click();
      await expect(groups.nth(i)).not.toContainText('Chưa xác nhận giá');
    }
  }
  await dialog.getByPlaceholder('Tên sản phẩm, mã hàng, SKU hoặc barcode').fill(sku);
  await dialog.getByRole('listbox').locator('button').filter({hasText:sku}).first().click();
  await expect(dialog.getByLabel('Đơn giá '+sku,{exact:true})).toHaveValue('10.000');
  await expect(dialog.getByRole('button',{name:'Lưu và xác nhận',exact:true})).toHaveCount(0);
  const [createdResponse]=await Promise.all([
    page.waitForResponse(r=>new URL(r.url()).pathname==='/api/sales-orders'&&r.request().method()==='POST'),
    dialog.getByRole('button',{name:'Lưu nháp',exact:true}).click(),
  ]);
  expect(createdResponse.status(),await createdResponse.text()).toBe(201);
  const created=(await createdResponse.json()).data as SalesOrder;
  await expect(dialog).toBeHidden();
  async function readDraft():Promise<SalesOrderVersion>{
    const response=await request.get('/api/sales-orders/'+created.id);
    expect(response.ok(),await response.text()).toBeTruthy();
    const order=(await response.json()).data as SalesOrder;
    expect(order.status).toBe('draft');
    const version=order.versions?.find(row=>row.status==='draft');
    expect(version).toBeTruthy();
    return version!;
  }
  function verifyDraft(version:SalesOrderVersion,expected:{comboId:string;count:string;price:string}[]){
    const savedGroups=version.comboGroups??[];
    const lines=version.lines??[];
    expect(savedGroups.map(group=>group.comboId)).toEqual(expected.map(row=>row.comboId));
    expect(savedGroups.map(group=>group.bundleCount)).toEqual(expected.map(row=>row.count));
    expect(savedGroups.map(group=>String(group.price.finalUnitPriceMinor))).toEqual(expected.map(row=>row.price));
    expect(lines).toHaveLength(expected.length+1);
    expect(new Set(lines.map(line=>line.id)).size).toBe(lines.length);
    expect(lines.every(line=>line.variantId===variant.id)).toBeTruthy();
    const componentIds=savedGroups.flatMap(group=>group.components.map(row=>row.lineId));
    expect(new Set(componentIds).size).toBe(expected.length);
    const loose=lines.filter(line=>!componentIds.includes(line.id));
    expect(loose).toHaveLength(1);
    expect(Number(loose[0].unitPrice)).toBe(10000);
    expect(Number(loose[0].quantity)).toBe(1);
    for(const [i,group] of savedGroups.entries()){
      const component=group.components[0];
      const line=lines.find(row=>row.id===component.lineId)!;
      expect(line).toBeTruthy();
      expect(Number(component.allocatedBasisMinor)).toBe(Number(expected[i].price)*Number(expected[i].count));
      expect(Number(component.lineTotal)).toBe(Number(line.lineTotal));
    }
    expect(Number(version.total)).toBe(lines.reduce((sum,line)=>sum+Number(line.lineTotal),0));
    return savedGroups;
  }
  const initial=await readDraft();
  const initialGroups=verifyDraft(initial,combos.map((combo,i)=>({comboId:combo.id,count:i===1?'2':'1',price:values[i]})));
  const sent=createdResponse.request();
  const replay=await request.post('/api/sales-orders',{headers:{'Idempotency-Key':sent.headers()['idempotency-key']},data:sent.postDataJSON()});
  expect(replay.status(),await replay.text()).toBe(201);
  expect((await replay.json()).data.id).toBe(created.id);
  const confirm=await request.post('/api/sales-orders/'+created.id+'/confirm',{headers:headers('combo-confirm-blocked'),data:{}});
  expect(confirm.ok()).toBeFalsy();
  expect((await confirm.json()).error.code).toBe('COMBO_CONFIRM_LOCKED');

  const changed=await request.patch('/api/products/combos/'+combos[1].id+'/prices/'+combos[1].rule.id,
    {headers:headers('combo-change-price'),data:{expectedRevision:combos[1].rule.revision,amountMinor:'9999999'}});
  expect(changed.status(),await changed.text()).toBe(200);
  await page.getByRole('button',{name:'Sửa đơn nháp',exact:true}).click();
  await expect(groups).toHaveCount(3);
  await expect(groups.nth(1)).toContainText('4.290.000');
  await expect(groups.nth(1).getByLabel('Số bộ combo 2',{exact:true})).toHaveValue('2');
  await groups.nth(0).getByLabel('Số bộ combo 1',{exact:true}).fill('2');
  await expect(groups.nth(0)).toContainText('Chưa xác nhận giá');
  await groups.nth(0).getByRole('button',{name:'Xem lại giá',exact:true}).click();
  await expect(groups.nth(0)).not.toContainText('Chưa xác nhận giá');
  await groups.nth(2).getByRole('button',{name:'Bỏ combo 3',exact:true}).click();
  await expect(groups).toHaveCount(2);
  const [updated]=await Promise.all([
    page.waitForResponse(r=>new URL(r.url()).pathname==='/api/sales-orders/'+created.id+'/draft'&&r.request().method()==='PUT'),
    dialog.getByRole('button',{name:'Lưu nháp',exact:true}).click(),
  ]);
  expect(updated.status(),await updated.text()).toBe(200);
  await expect(dialog).toBeHidden();
  const final=await readDraft();
  const finalGroups=verifyDraft(final,combos.slice(0,2).map((combo,i)=>({comboId:combo.id,count:'2',price:values[i]})));
  expect(finalGroups.map(group=>group.groupId)).toEqual(initialGroups.slice(0,2).map(group=>group.groupId));
  await expect(page.getByRole('button',{name:'Xác nhận & cấp số',exact:true})).toHaveCount(0);
  const print=page.getByTestId('sales-order-print-sheet');
  await expect(print).toContainText('BẢN NHÁP ĐƠN HÀNG — CHƯA XÁC NHẬN');
  await expect(print).toContainText('Chưa xác nhận — không dùng để xuất kho.');
  await expect(print).toContainText(combos[0].sku);
  await expect(print).toContainText(combos[1].sku);
  await expect(print).not.toContainText(combos[2].sku);
});
