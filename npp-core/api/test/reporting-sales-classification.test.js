import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import {
  appendZeroProductRows,
  buildSalesClassificationOptions,
  filterSalesFactsForDimension,
  normalizeSalesClassificationFilters,
} from '../src/routes/reporting-sales-classification.js';
import {
  normalizeSalesReportingExportSelection,
  salesReportingExportInternals,
} from '../src/services/reporting-sales-export.js';

const readApi = (path) => readFile(new URL(`../${path}`, import.meta.url), 'utf8');

test('Báo cáo bán hàng chuẩn hóa bộ lọc nhóm nhưng chỉ áp vào đúng bảng nghiệp vụ', () => {
  const base = Object.freeze({
    ok: true,
    from: '2026-09-01',
    to: '2026-09-12',
    warehouseId: null,
    fromInstant: '2026-08-31T17:00:00.000Z',
    toExclusiveInstant: '2026-09-12T17:00:00.000Z',
  });
  const productGroupId = '11111111-1111-4111-8111-111111111111';
  const brandId = '33333333-3333-4333-8333-333333333333';
  const customerGroupId = '22222222-2222-4222-8222-222222222222';
  const normalized = normalizeSalesClassificationFilters({
    productGroupId: productGroupId.toUpperCase(),
    brandId: brandId.toUpperCase(),
    customerGroupId,
    includeZeroProducts: 'true',
  }, base);

  assert.equal(normalized.ok, true);
  assert.equal(normalized.productGroupId, productGroupId);
  assert.equal(normalized.brandId, brandId);
  assert.equal(normalized.customerGroupId, customerGroupId);
  assert.equal(normalized.includeZeroProducts, true);
  assert.equal(normalizeSalesClassificationFilters({ productGroupId: 'TS' }, base).code, 'INVALID_SALES_PRODUCT_GROUP');
  assert.equal(normalizeSalesClassificationFilters({ brandId: 'BR' }, base).code, 'INVALID_SALES_BRAND');
  assert.equal(normalizeSalesClassificationFilters({ includeZeroProducts: 'yes' }, base).code, 'INVALID_SALES_INCLUDE_ZERO_PRODUCTS');

  const facts = [
    { id: 'a', productGroupId, brandId, customerGroupId },
    { id: 'b', productGroupId, brandId, customerGroupId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' },
    { id: 'c', productGroupId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', brandId, customerGroupId },
    { id: 'd', productGroupId, brandId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', customerGroupId },
  ];

  assert.deepEqual(
    filterSalesFactsForDimension(facts, { customerGroupId, productGroupId, brandId }, 'customers').map((row) => row.id),
    ['a', 'c', 'd'],
  );
  assert.deepEqual(
    filterSalesFactsForDimension(facts, { customerGroupId, productGroupId, brandId }, 'products').map((row) => row.id),
    ['a', 'b'],
  );
  assert.deepEqual(
    filterSalesFactsForDimension(facts, { customerGroupId, productGroupId, brandId }, 'channels').map((row) => row.id),
    ['a', 'b', 'c', 'd'],
  );
});

test('Danh mục nhóm vẫn là nguồn lựa chọn và sản phẩm không phát sinh chỉ được ghép vào bảng Sản phẩm', () => {
  const productGroupId = '11111111-1111-4111-8111-111111111111';
  const options = buildSalesClassificationOptions(
    [{ id: productGroupId, code: 'TS', name: 'Trà sữa', parentCategoryId: null }],
    [{ id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', code: 'KHTV', name: 'Khách thành viên' }],
    [{ id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', code: 'HP', name: 'Hưng Phát' }],
  );
  assert.equal(options.productGroups[0].code, 'TS');
  assert.equal(options.brands[0].code, 'HP');
  assert.equal(options.customerGroups[0].code, 'KHTV');

  const rows = [{
    id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    code: 'SP-A',
    name: 'Sản phẩm A',
    unit: { id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', code: 'THUNG', name: 'Thùng' },
    revenue: '100',
    quantity: '3',
  }];
  const catalog = [
    {
      variantId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      sku: 'SP-A',
      itemName: 'Sản phẩm A',
      productGroupId,
      unitId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      unitCode: 'THUNG',
      unitName: 'Thùng',
    },
    {
      variantId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
      sku: 'SP-ZERO',
      itemName: 'Sản phẩm chưa bán',
      productGroupId,
      unitId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
      unitCode: 'BICH',
      unitName: 'Bịch',
    },
  ];

  const result = appendZeroProductRows(rows, catalog, { productGroupId, currencyCode: 'VND' });
  assert.equal(result.length, 2);
  assert.equal(result.filter((row) => row.code === 'SP-A').length, 1);
  const zero = result.find((row) => row.code === 'SP-ZERO');
  assert.equal(zero.quantity, '0');
  assert.equal(zero.revenue, '0');
  assert.equal(zero.source, 'current-master-zero');
});

test('Backend giữ 6 bảng phân tích cũ và luồng xuất Phân tích mới vẫn tương thích matrix.* cũ, không làm lệch payload báo cáo', async () => {
  const sales = await readApi('src/routes/reporting-sales.js');

  assert.match(sales, /breakdownTotals: breakdownTotalsByDimension/);
  assert.match(sales, /customers: breakdown\(customerFacts, 'customers'\)/);
  assert.match(sales, /products: productRows/);
  assert.match(sales, /customerGroups: breakdown\(allFacts, 'customerGroups'\)/);
  assert.match(sales, /dailyTrend\(allFacts/);
  assert.match(sales, /quality\(allFacts\)/);
  assert.match(sales, /reconciliation\(allFacts\)/);
  assert.doesNotMatch(sales, /productCustomerMatrix,/);

  const matrix = normalizeSalesReportingExportSelection({
    dimension: 'matrix.products.customerGroups.revenue',
    format: 'xlsx',
    columns: [],
  });
  assert.equal(matrix.ok, true);
  assert.equal(matrix.matrix, true);
  assert.equal(matrix.analysis, true);
  assert.deepEqual(matrix.metrics, ['revenue']);
  assert.equal(typeof salesReportingExportInternals.buildAnalysisSheet, 'function');
});

test('Route Công Ty và Admin vẫn nhận ID nhóm, không thêm DB hoặc migration', async () => {
  const [route, adminRoute, sales] = await Promise.all([
    readApi('src/routes/reporting-sales-purchasing.js'),
    readApi('src/routes/reporting-admin-lot-d.js'),
    readApi('src/routes/reporting-sales.js'),
  ]);
  for (const field of ['productGroupId', 'brandId', 'customerGroupId', 'includeZeroProducts']) {
    assert.match(route, new RegExp(field));
    assert.match(adminRoute, new RegExp(field));
    assert.match(sales, new RegExp(field));
  }
  assert.match(sales, /shared\.product_categories/);
  assert.match(sales, /shared\.customer_groups/);
  assert.doesNotMatch(route + adminRoute + sales, /ALTER TABLE|CREATE TABLE|database\/migrations/);
});

test('employee filters normalize and deduplicate up to 50 UUIDs, reject malformed IDs', () => {
  const a = '11111111-1111-4111-8111-111111111111';
  const b = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  assert.deepEqual(normalizeSalesClassificationFilters({ employeeIds: a + ',' + b.toUpperCase() + ',' + a }).employeeIds, [a,b]);
  assert.deepEqual(normalizeSalesClassificationFilters({}).employeeIds, []);
  assert.equal(normalizeSalesClassificationFilters({ employeeIds: a + ',bad' }).code, 'INVALID_SALES_EMPLOYEES');
  assert.equal(normalizeSalesClassificationFilters({ employeeIds: Array(51).fill(a).join(',') }).code, 'INVALID_SALES_EMPLOYEES');
});
