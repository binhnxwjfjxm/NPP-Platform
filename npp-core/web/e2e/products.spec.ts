import { test, expect } from '@playwright/test';
import { createIdempotencyKey } from '@npp/contracts';

test.describe('Danh mục sản phẩm', () => {
  test('quản lý loại, nhãn hàng, sản phẩm, SKU, đơn vị, quy đổi và mã vạch trong một module', async ({ page }) => {
    const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`.toUpperCase();
    const categoryCode = `CAT-${suffix}`;
    const brandCode = `BR-${suffix}`;
    const productCode = `SP-${suffix}`;
    const sku = `SKU-${suffix}`;
    const unitCode = `EA-${suffix}`;
    const barcode = `BAR-${suffix}`;

    await page.goto('/products');
    await expect(page.getByTestId('products-page')).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Danh mục sản phẩm', exact: true })).toBeVisible();
    await expect(page.getByTestId('units-tab')).toBeVisible();

    await page.getByTestId('categories-tab').click();
    await page.getByTestId('add-category-button').click();
    await expect(page.getByTestId('category-form')).toHaveAttribute('role', 'dialog');
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('category-form')).toHaveCount(0);
    await page.getByTestId('add-category-button').click();
    await page.getByTestId('category-code-input').fill(categoryCode.toLowerCase());
    await page.getByTestId('category-name-input').fill(`Loại ${suffix}`);
    await page.getByTestId('save-category-button').click();
    await expect(page.getByTestId('category-form')).toHaveCount(0);
    await expect(page.getByTestId(`category-row-${categoryCode}`)).toBeVisible();

    await page.getByTestId('brands-tab').click();
    await page.getByTestId('add-brand-button').click();
    await expect(page.getByTestId('brand-form')).toHaveAttribute('role', 'dialog');
    await page.getByTestId('brand-code-input').fill(brandCode.toLowerCase());
    await page.getByTestId('brand-name-input').fill(`Nhãn ${suffix}`);
    await page.getByTestId('save-brand-button').click();
    await expect(page.getByTestId('brand-form')).toHaveCount(0);
    await expect(page.getByTestId(`brand-row-${brandCode}`)).toBeVisible();

    await page.getByTestId('products-tab').click();
    await page.getByTestId('add-product-button').click();
    await expect(page.getByTestId('product-form')).toHaveAttribute('role', 'dialog');
    await page.getByTestId('product-code-input').fill(productCode.toLowerCase());
    await page.getByTestId('product-name-input').fill(`Sản phẩm ${suffix}`);
    await page.getByLabel('Loại').selectOption({ label: `${categoryCode} — Loại ${suffix}` });
    await page.getByLabel('Nhãn hàng').selectOption({ label: `${brandCode} — Nhãn ${suffix}` });
    await page.getByTestId('save-product-button').click();
    await expect(page.getByTestId('product-form')).toHaveCount(0);

    let productRow = page.getByTestId(`product-row-${productCode}`);
    await expect(productRow).toBeVisible();
    await expect(productRow).toContainText(`Sản phẩm ${suffix}`);

    const variantsLoaded = page.waitForResponse((response) =>
      response.request().method() === 'GET'
      && /\/api\/products\/[^/]+\/variants(?:\?|$)/.test(new URL(response.url()).pathname + new URL(response.url()).search)
      && response.ok(),
    );
    await page.getByTestId(`manage-variants-${productCode}`).click();
    await variantsLoaded;
    await expect(page.getByTestId('variant-panel')).toBeVisible();
    await page.getByTestId('add-variant-button').click();
    await expect(page.getByTestId('variant-form')).toHaveAttribute('role', 'dialog');
    await page.getByTestId('variant-sku-input').fill(sku.toLowerCase());
    await page.getByTestId('variant-name-input').fill(`SKU ${suffix}`);
    await page.getByLabel('Đơn vị tồn chuẩn').check();
    await page.getByTestId('save-variant-button').click();
    await expect(page.getByTestId('variant-form')).toHaveCount(0);
    await expect(page.getByTestId(`variant-row-${sku}`)).toBeVisible();

    await page.getByTestId(`manage-units-${sku}`).click();
    await expect(page.getByTestId('product-unit-workspace')).toBeVisible();
    await expect(page.getByTestId('sku-conversion-view')).toBeVisible();
    await expect(page.getByTestId('variant-unit-panel')).toBeVisible();
    await expect(page.getByTestId('selected-sku-summary')).toContainText(sku);
    await expect(page.getByTestId('unit-product-select').locator('option:checked')).toHaveText(`${productCode} — Sản phẩm ${suffix}`);
    await expect(page.getByTestId('unit-variant-select').locator('option:checked')).toHaveText(`${sku} — SKU ${suffix}`);

    await page.getByTestId('unit-catalog-tab').click();
    await expect(page.getByTestId('unit-catalog-view')).toBeVisible();
    await page.getByTestId('add-unit-button').click();
    await page.getByTestId('unit-code-input').fill(unitCode.toLowerCase());
    await page.getByTestId('unit-name-input').fill(`Đơn vị ${suffix}`);
    await page.getByTestId('save-unit-button').click();
    await expect(page.getByTestId(`unit-row-${unitCode}`)).toBeVisible();

    await page.getByTestId('sku-conversion-tab').click();
    await expect(page.getByTestId('variant-unit-panel')).toBeVisible();
    await expect(page.getByTestId('unit-product-select').locator('option:checked')).toHaveText(`${productCode} — Sản phẩm ${suffix}`);
    await expect(page.getByTestId('unit-variant-select').locator('option:checked')).toHaveText(`${sku} — SKU ${suffix}`);
    await page.getByTestId('variant-unit-select').selectOption({ label: `${unitCode} — Đơn vị ${suffix}` });
    await page.getByTestId('save-variant-unit-button').click();
    await expect(page.getByText('Đã lưu đơn vị và hệ số quy đổi')).toBeVisible();

    await page.getByTestId('barcode-input').fill(barcode.toLowerCase());
    await page.getByTestId('add-barcode-button').click();
    await expect(page.getByTestId(`barcode-row-${barcode}`)).toBeVisible();

    await page.getByTestId('normalize-quantity-input').fill('3');
    await page.getByTestId('normalize-quantity-button').click();
    await expect(page.getByTestId('normalization-result')).toContainText('3 đơn vị tồn');

    await page.getByTestId('products-tab').click();
    productRow = page.getByTestId(`product-row-${productCode}`);
    await page.getByTestId(`edit-product-${productCode}`).click();
    await expect(page.getByTestId('product-form')).toBeVisible();
    await page.getByLabel('Cho phép đặt hàng').check();
    await page.getByTestId('save-product-button').click();
    await expect(productRow).toContainText('Có');

    await page.getByTestId('products-search-input').fill(productCode);
    await page.getByTestId('products-status-filter').selectOption('active');
    await expect(productRow).toBeVisible();
  });
});


test('tạo combo từ SKU thực, xem giá tham chiếu, lưu giá nền và mở lại không nhân đôi', async ({ page, request }) => {
  const suffix = Date.now().toString(36).toUpperCase() + Math.random().toString(36).slice(2,6).toUpperCase();
  const key = (operation: string) => ({ 'Idempotency-Key':createIdempotencyKey(operation) });
  const unitResponse = await request.post('/api/units',{headers:key('combo-e2e-unit'),data:{code:'CBU-'+suffix,name:'Bộ '+suffix,unitKind:'COUNT',allowsFractional:false}});
  expect(unitResponse.status()).toBe(201);
  const unit = (await unitResponse.json()).data;
  const productResponse = await request.post('/api/products',{headers:key('combo-e2e-product'),data:{code:'CBP-'+suffix,name:'Hàng thử '+suffix,isInventoryManaged:true}});
  expect(productResponse.status()).toBe(201);
  const product = (await productResponse.json()).data;
  const sku = 'CBS-'+suffix;
  const variantResponse = await request.post('/api/products/'+product.id+'/variants',{headers:key('combo-e2e-variant'),data:{sku,name:'Hàng thành phần '+suffix,variantKind:'BASE',isInventoryBase:true,isSellable:true}});
  expect(variantResponse.status()).toBe(201);
  const variant = (await variantResponse.json()).data;
  const assigned = await request.patch('/api/products/'+product.id+'/variants/'+variant.id+'/unit',{data:{unitId:unit.id,conversionToBase:'1',expectedUpdatedAt:variant.updated_at}});
  expect(assigned.status()).toBe(200);
  const currentProduct = await request.get('/api/products/'+product.id);
  expect(currentProduct.ok()).toBeTruthy();
  const orderable = await request.patch('/api/products/'+product.id,{data:{isOrderable:true,expectedUpdatedAt:(await currentProduct.json()).data.updated_at}});
  expect(orderable.status()).toBe(200);
  const listResponse = await request.post('/api/price-lists',{headers:key('combo-e2e-list'),data:{code:'CBL-'+suffix,name:'Giá nền combo '+suffix,listType:'BASE',currencyCode:'VND'}});
  expect(listResponse.status()).toBe(201);
  const list = (await listResponse.json()).data;
  const referencePrice = await request.post('/api/price-lists/'+list.id+'/items',{headers:key('combo-e2e-reference'),data:{variantId:variant.id,adjustmentType:'FIXED_PRICE',amountMinor:'10000',minQuantity:'0'}});
  expect(referencePrice.status()).toBe(201);

  await page.goto('/products');
  // Create the bundle unit after the product page has already loaded.
  // Returning to the product tab must not require an F5.
  const comboUnitCode='CBSET-'+suffix;
  await page.getByTestId('units-tab').click();
  await page.getByTestId('add-unit-button').click();
  await page.getByTestId('unit-code-input').fill(comboUnitCode);
  await page.getByTestId('unit-name-input').fill('Bộ combo '+suffix);
  await page.getByTestId('save-unit-button').click();
  await expect(page.getByTestId('unit-row-'+comboUnitCode)).toBeVisible();
  await page.getByTestId('products-tab').click();
  await page.getByTestId('add-combo-button').click();
  const modal=page.getByTestId('combo-workspace');
  await expect(modal).toBeVisible();
  const comboCode='COMBO-'+suffix;
  await modal.getByTestId('combo-code').fill(comboCode);
  await modal.getByTestId('combo-name').fill('Combo thử '+suffix);
  await modal.getByTestId('combo-unit').selectOption({label:comboUnitCode+' — Bộ combo '+suffix});
  await modal.getByTestId('combo-tax').selectOption('INCLUSIVE');
  const search=modal.getByTestId('combo-component-search');
  const suggestions=modal.getByRole('listbox',{name:'Hàng hóa phù hợp'});
  // Empty search still browses eligible components, without knowing a SKU.
  await search.click();
  await expect(suggestions.getByRole('option').first()).toBeVisible();
  await search.press('Escape');
  await expect(suggestions).toHaveCount(0);
  await expect(modal).toBeVisible();
  await search.fill(sku);
  const option=modal.getByRole('option',{name:new RegExp('^'+sku+' — ')});
  await expect(option).toBeVisible();
  // IME Enter/Escape must not choose a SKU or close the modal.
  for (const key of ['Enter','Escape']) {
    await search.dispatchEvent('keydown',{key,isComposing:true,bubbles:true});
    await expect(search).toHaveValue(sku);
    await expect(option).toBeVisible();
    await expect(modal.getByRole('textbox',{name:'Số lượng '+sku,exact:true})).toHaveCount(0);
  }
  await search.press('Enter');
  await expect(search).toHaveValue('');
  await search.fill(sku);
  await expect(modal.getByText('Các hàng phù hợp đã có trong combo.')).toBeVisible();
  await expect(option).toHaveCount(0);
  await search.fill('');
  await expect(suggestions).toBeVisible();
  await expect(option).toHaveCount(0);
  await search.press('Escape');
  await expect(suggestions).toHaveCount(0);
  await modal.getByRole('textbox',{name:'Số lượng '+sku,exact:true}).fill('5');
  await modal.getByRole('button',{name:'Xem giá tham chiếu',exact:true}).click();
  await expect(modal.getByText(/Tổng tham chiếu: 50\.000/)).toBeVisible();
  // Simulate a lost successful response after the real server mutation.
  const creationKeys: string[] = [];
  await page.route('**/api/products/combos', async route => {
    if (route.request().method() !== 'POST') return route.continue();
    creationKeys.push(route.request().headers()['idempotency-key'] ?? '');
    if (creationKeys.length === 1) {
      const response = await route.fetch();
      expect(response.status()).toBe(201);
      await route.abort('failed');
    } else await route.continue();
  });
  await modal.getByTestId('save-combo').click();
  await expect(modal.getByRole('alert')).toContainText('Mất kết nối tới Công Ty');
  await modal.getByTestId('save-combo').click();
  await expect(modal.getByText('Đã lưu thông tin combo. Chọn chính sách giá để cấu hình giá bán.')).toBeVisible();
  expect(creationKeys).toHaveLength(2);
  expect(creationKeys[0]).toMatch(/^[A-Za-z0-9._-]+$/);
  expect(creationKeys[1]).toBe(creationKeys[0]);
  // Browser CI intentionally has R2 disabled. Do not claim an image exists
  // or enable upload when the real backend cannot verify the bucket.
  await expect(modal.getByTestId('combo-image-status')).toContainText('Kho ảnh R2 chưa sẵn sàng');
  await expect(modal.getByTestId('combo-image-file')).toBeDisabled();
  await modal.getByRole('button',{name:'Chính sách giá',exact:true}).click();
  await modal.getByTestId('combo-price-list').selectOption(list.id);
  await modal.getByTestId('combo-price-value').fill('4190000');
  await modal.getByLabel('Tối đa số bộ (bao gồm)',{exact:true}).fill('10');
  await modal.getByLabel('Từ thời điểm (giờ VN)',{exact:true}).fill('2026-12-05T00:00');
  await modal.getByLabel('Đến trước thời điểm (giờ VN)',{exact:true}).fill('2026-12-21T00:00');
  await modal.getByTestId('save-combo-price').click();
  await expect(modal.getByText('Đã lưu chính sách giá combo')).toBeVisible();
  await expect(modal.getByText('4.190.000 ₫',{exact:true})).toBeVisible();
  await modal.getByRole('button',{name:'Về danh sách',exact:true}).click();
  await modal.getByLabel('Tìm combo',{exact:true}).fill(comboCode);
  await modal.getByRole('button',{name:'Tìm',exact:true}).click();
  const row=modal.getByTestId('combo-row-'+comboCode);
  await expect(row).toBeVisible();
  await row.getByRole('button',{name:'Sửa',exact:true}).click();
  await expect(modal.getByRole('textbox',{name:'Số lượng '+sku,exact:true})).toHaveValue('5');
  await expect(modal.getByTestId('combo-code')).toBeDisabled();
  await modal.getByRole('button',{name:'Chính sách giá',exact:true}).click();
  await expect(modal.getByText('4.190.000 ₫',{exact:true})).toHaveCount(1);
  const combos = await request.get('/api/products/combos?search='+comboCode);
  expect(combos.ok()).toBeTruthy();
  const created = (await combos.json()).data;
  expect(created).toHaveLength(1);
  const prices = await request.get('/api/products/combos/'+created[0].id+'/prices');
  expect(prices.ok()).toBeTruthy();
  const saved = (await prices.json()).data;
  expect(saved).toHaveLength(1);
  expect(saved[0].amountMinor).toBe('4190000');
  expect(Number(saved[0].maxQuantity)).toBe(10);
  await expect(modal.getByText('Từ 0 đến 10 (bao gồm)',{exact:true})).toBeVisible();
  expect(new Date(saved[0].effectiveFrom).toISOString()).toBe('2026-12-04T17:00:00.000Z');
  expect(new Date(saved[0].effectiveTo).toISOString()).toBe('2026-12-20T17:00:00.000Z');
  const ordinary = await request.get('/api/products?search='+comboCode);
  expect(ordinary.ok()).toBeTruthy();
  expect((await ordinary.json()).data).toHaveLength(0);
});


test('không mở combo trên frontend chưa bật môi trường thử nghiệm', async ({ request }) => {
  const response = await request.get('http://127.0.0.1:3005/api/products/combos');
  expect(response.status()).toBe(404);
  expect((await response.json()).error.code).toBe('COMBO_PREVIEW_DISABLED');
  const imageResponse=await request.get('http://127.0.0.1:3005/api/products/combo-images?comboId=aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa');
  expect(imageResponse.status()).toBe(404);
  expect((await imageResponse.json()).error.code).toBe('COMBO_PREVIEW_DISABLED');
});
