import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
  getRetailOrderAvailability,
  previewRetailAvailability,
  retailCatalogInternals,
} from '../src/services/retail-catalog.js';
import * as salesOrderRepository from '../src/db/repositories/sales-order.js';
import { retailCatalogRouteInternals } from '../src/routes/retail-catalog.js';

const source = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');

test('Retail catalog tái sử dụng SKU search chuẩn nhưng không trả dữ liệu tồn', () => {
  const service = source('../src/services/retail-catalog.js');
  const productResponse = service.slice(
    service.indexOf('products: Object.freeze'),
    service.indexOf('export async function resolveRetailPrice'),
  );
  assert.match(service, /salesOrderEntryService\.searchSalesOrderSkuOptions/);
  assert.match(productResponse, /productCode/);
  assert.match(productResponse, /unitCode/);
  assert.match(productResponse, /conversionToBase: option\.conversionToBase/);
  assert.doesNotMatch(productResponse, /availableQuantity|inventory|onHand|held|baseQuantity/i);
});

test('Retail product search có lọc nhóm và ưu tiên SKU chính xác/prefix', () => {
  const repository = source('../src/db/repositories/sales-order.js');
  assert.match(repository, /categoryId = null/);
  assert.match(repository, /p\.category_id = \$5::uuid/);
  assert.match(repository, /retailSearch = false/);
  assert.match(repository, /\$6::boolean AND upper\(pv\.sku\) LIKE \$2 \|\| '%'/);
  assert.match(repository, /WHEN upper\(pv\.sku\) = \$2 THEN 0/);
  assert.match(repository, /WHEN \$6::boolean AND upper\(pv\.sku\) LIKE \$2 \|\| '%' THEN 3/);
  assert.match(repository, /CASE WHEN \$6::boolean THEN pv\.conversion_to_base END ASC NULLS LAST/);
});

test('Tìm SKU cũ giữ nguyên thứ tự, chỉ Retail mới bật thứ tự prefix', async () => {
  const calls = [];
  const client = {
    async query(statement, params) {
      calls.push({ statement, params });
      return { rows: [] };
    },
  };
  await salesOrderRepository.searchSalesOrderSkuOptions(client, {
    installationId: '66666666-6666-4666-8666-666666666666',
    search: 'SKU',
  });
  await salesOrderRepository.searchSalesOrderSkuOptions(client, {
    installationId: '66666666-6666-4666-8666-666666666666',
    search: 'SKU',
    retailSearch: true,
  });
  assert.equal(calls[0].params[5], false);
  assert.equal(calls[1].params[5], true);
  assert.match(calls[0].statement, /ELSE 9/);
});

test('Khả dụng Retail chỉ được tính theo đúng đơn, scope kho và đơn vị bán', () => {
  const service = source('../src/services/retail-catalog.js');
  const route = source('../src/routes/retail-catalog.js');
  assert.match(service, /WHERE orders\.installation_id = \$1\s+AND orders\.id = \$2::uuid/);
  assert.match(service, /warehouseAllowed\(requestContext, lines\[0\]\.warehouse_id\)/);
  assert.match(service, /loadDemandHoldAvailability/);
  assert.match(service, /excludingSalesOrderId: salesOrderId/);
  assert.match(service, /convertBaseToSalesQuantity/);
  assert.match(route, /url\.pathname\.match\(\/\^\\\/api\\\/retail\\\/sales-orders/);
  assert.match(route, /coreSalesOrderRead/);
  assert.doesNotMatch(service, /listInventory|inventory_balances.*products/i);
});

test('quy đổi Khả dụng luôn làm tròn xuống để không báo thừa hàng', () => {
  assert.equal(retailCatalogInternals.convertBaseToSalesQuantity('5.000000000000', '2.000000000000'), '2.5');
  assert.equal(retailCatalogInternals.convertBaseToSalesQuantity('5.000000000000', '3.000000000000'), '1.666666666666');
  assert.equal(retailCatalogInternals.convertBaseToSalesQuantity('bad', '1.000000000000'), null);
});

test('Khả dụng chỉ trả một cột nghiệp vụ của các dòng thuộc đúng đơn', async () => {
  const queries = [];
  const client = {
    async query(statement, params) {
      queries.push({ statement, params });
      if (statement.includes('FROM sales.sales_orders orders')) {
        return {
          rows: [{
            sales_order_id: '11111111-1111-4111-8111-111111111111',
            sales_order_status: 'draft',
            warehouse_id: '22222222-2222-4222-8222-222222222222',
            sales_order_line_id: '33333333-3333-4333-8333-333333333333',
            line_number: 1,
            variant_id: '44444444-4444-4444-8444-444444444444',
            sku_snapshot: 'SKU-01',
            item_name_snapshot: 'Sản phẩm kiểm tra',
            unit_code_snapshot: 'HOP',
            conversion_to_base: '2.000000000000',
            is_inventory_managed: true,
            fulfillment_demand_id: null,
            base_variant_ids: ['55555555-5555-4555-8555-555555555555'],
          }],
        };
      }
      if (statement.includes('AS available_quantity')) {
        return {
          rows: [{
            base_variant_id: '55555555-5555-4555-8555-555555555555',
            available_quantity: '5.000000000000',
          }],
        };
      }
      throw new Error('Truy vấn ngoài phạm vi kiểm thử');
    },
  };
  const result = await getRetailOrderAvailability(client, {
    requestContext: {
      installationId: '66666666-6666-4666-8666-666666666666',
      scopes: { warehouseIds: ['22222222-2222-4222-8222-222222222222'] },
    },
    salesOrderId: '11111111-1111-4111-8111-111111111111',
  });
  assert.equal(result.ok, true);
  assert.deepEqual(result.availability, [{
    salesOrderLineId: '33333333-3333-4333-8333-333333333333',
    lineNumber: 1,
    variantId: '44444444-4444-4444-8444-444444444444',
    sku: 'SKU-01',
    itemName: 'Sản phẩm kiểm tra',
    unitCode: 'HOP',
    availabilityStatus: 'AVAILABLE',
    availableQuantity: '2.5',
  }]);
  assert.equal(queries.length, 2);
  assert.match(queries[1].statement, /demand\.sales_order_id <> \$4/);
});

test('Khả dụng chặn scope kho trước khi truy vấn tồn', async () => {
  const queries = [];
  const client = {
    async query(statement) {
      queries.push(statement);
      return {
        rows: [{
          sales_order_status: 'draft',
          warehouse_id: '22222222-2222-4222-8222-222222222222',
        }],
      };
    },
  };
  const result = await getRetailOrderAvailability(client, {
    requestContext: {
      installationId: '66666666-6666-4666-8666-666666666666',
      scopes: { warehouseIds: ['77777777-7777-4777-8777-777777777777'] },
    },
    salesOrderId: '11111111-1111-4111-8111-111111111111',
  });
  assert.deepEqual(result, {
    ok: false,
    code: 'WAREHOUSE_SCOPE_DENIED',
    message: 'Đơn nằm ngoài phạm vi kho được cấp quyền',
    retryable: false,
    details: {},
  });
  assert.equal(queries.length, 1);
});


test('preview Khả dụng nhiều SKU dùng truy vấn batch thay vì tăng truy vấn theo số SKU', async () => {
  const installationId = '66666666-6666-4666-8666-666666666666';
  const warehouseId = '22222222-2222-4222-8222-222222222222';
  const variants = [
    ['11111111-1111-4111-8111-111111111111', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'],
    ['33333333-3333-4333-8333-333333333333', 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'],
    ['44444444-4444-4444-8444-444444444444', 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'],
  ];
  const queries = [];
  const client = {
    async query(statement, params) {
      queries.push({ statement, params });
      if (statement.includes('variant.id = ANY($2::uuid[])')) {
        return {
          rows: variants.map(([variantId, baseVariantId], index) => ({
            variant_id: variantId,
            sku: `SKU-${index + 1}`,
            conversion_to_base: '1.000000000000',
            item_name: `Sản phẩm ${index + 1}`,
            is_inventory_managed: true,
            base_variant_ids: [baseVariantId],
          })),
        };
      }
      if (statement.includes('WITH requested AS')) {
        return {
          rows: variants.map(([, baseVariantId], index) => ({
            base_variant_id: baseVariantId,
            available_quantity: `${index + 5}.000000000000`,
          })),
        };
      }
      throw new Error('Truy vấn ngoài phạm vi kiểm thử');
    },
  };

  const result = await previewRetailAvailability(client, {
    requestContext: {
      installationId,
      scopes: { warehouseIds: [warehouseId] },
    },
    payload: {
      warehouseId,
      variantIds: variants.map(([variantId]) => variantId),
    },
  });

  assert.equal(result.ok, true);
  assert.deepEqual(result.availability.map((row) => row.availableQuantity), ['5', '6', '7']);
  assert.equal(queries.length, 2);
  assert.equal(queries[0].params[1].length, 3);
  assert.equal(queries[1].params[2].length, 3);
});

test('Mã lỗi HTTP riêng của combo không đổi contract Retail cũ', () => {
  const { statusFor, comboStatusFor } = retailCatalogRouteInternals;
  for (const code of ['WAREHOUSE_NOT_FOUND', 'CUSTOMER_NOT_FOUND', 'COMBO_PREVIEW_DISABLED', 'COMBO_NOT_FOUND']) {
    assert.equal(statusFor(code), 400, code);
    assert.equal(comboStatusFor(code), 404, code);
  }
  for (const code of ['COMBO_NOT_PRICEABLE', 'COMBO_COMPONENT_CHANGED', 'COMBO_REFERENCE_PRICE_REQUIRED']) {
    assert.equal(statusFor(code), 400, code);
    assert.equal(comboStatusFor(code), 409, code);
  }
  for (const [code, expected] of [['UNAUTHORIZED', 401], ['FORBIDDEN', 403], ['WAREHOUSE_SCOPE_DENIED', 403], ['VARIANT_NOT_FOUND', 404], ['BASE_PRICE_NOT_FOUND', 409], ['INVALID_INPUT', 400]]) {
    assert.equal(statusFor(code), expected, code);
    assert.equal(comboStatusFor(code), expected, code);
  }
  const route = source('../src/routes/retail-catalog.js');
  assert.equal((route.match(/sendServiceError\(res, result, options, comboStatusFor\)/g) ?? []).length, 1);
  assert.match(route, /sendServiceError\(res, result, options, comboStatusFor\);\s*else sendSuccess\(res, search \? result\.combos : result\.preview/);
});

test('Tổng nhu cầu combo và hàng lẻ dùng cùng SKU gốc; không cộng khả dụng riêng từng dòng', () => {
  const {comboDraftStock}=retailCatalogInternals;
  const shared='base-id';
  const first={sales_order_status:'draft',order_revision:'4',is_inventory_managed:true,base_variant_ids:[shared],base_quantity:'60',pricing_trace_snapshot:[{kind:'COMBO_COMPONENT_V1'}]};
  const other={...first,base_quantity:'5'};
  const loose={...first,base_quantity:'12',pricing_trace_snapshot:[]};
  assert.deepEqual(comboDraftStock([first,other,loose],new Map([[shared,'76']])),{revision:'4',status:'SHORTAGE'});
  assert.deepEqual(comboDraftStock([first,other,loose],new Map([[shared,'77']])),{revision:'4',status:'READY'});
  assert.deepEqual(comboDraftStock([first,{...other,base_variant_ids:[]}],new Map([[shared,'77']])),{revision:'4',status:'UNAVAILABLE'});
  assert.equal(comboDraftStock([loose],new Map([[shared,'12']])),null);
});
