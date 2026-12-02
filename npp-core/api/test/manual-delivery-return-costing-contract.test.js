import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const manual = readFileSync(new URL('../src/services/sales-manual-return.js', import.meta.url), 'utf8');
const legacy = readFileSync(new URL('../src/services/inventory-costing.js', import.meta.url), 'utf8');
const period = readFileSync(new URL('../src/services/inventory-costing-period-resolution.js', import.meta.url), 'utf8');
const costRepository = readFileSync(new URL('../src/db/repositories/inventory-costing.js', import.meta.url), 'utf8');
const finance = readFileSync(new URL('../src/routes/reporting-finance.js', import.meta.url), 'utf8');
const exported = readFileSync(new URL('../src/services/reporting-gross-margin-export.js', import.meta.url), 'utf8');

test('hàng chưa giao nhập trả giữ đúng mã dòng xuất kho để lấy giá vốn gốc', () => {
  assert.match(manual, /originalInventoryMovementLineId: source\.issue_line_id/);
  assert.match(manual, /sourceLineId: source\.issue_line_id/);
  assert.match(legacy, /originalInventoryMovementLineId/);
  assert.match(period, /originalInventoryMovementLineId/);
});

test('hai bộ tính giá vốn đều từ chối nhập trả nếu không tìm được giá vốn gốc', () => {
  assert.match(legacy, /\['SALES_CUSTOMER_RETURN', 'SALES_MANUAL_UNDELIVERED_RETURN', 'LOGISTICS_TRIP_RETURN'\]\.includes\(row\.movement_type\)/);
  assert.match(legacy, /TRIP_RETURN_ORIGINAL_COST_MISSING/);
  assert.match(legacy, /row\.trip_original_movement_line_id/);
  assert.match(period, /\['SALES_CUSTOMER_RETURN', 'SALES_MANUAL_UNDELIVERED_RETURN', 'LOGISTICS_TRIP_RETURN'\]\.includes\(row\.movement_type\)/);
  assert.match(period, /TRIP_RETURN_ORIGINAL_COST_MISSING/);
  assert.match(period, /row\.trip_original_movement_line_id/);
  assert.match(legacy, /MANUAL_RETURN_ORIGINAL_COST_MISSING/);
  assert.match(period, /MANUAL_RETURN_ORIGINAL_COST_MISSING/);
});

test('giá vốn hàng chưa giao cuối chuyến sử dụng liên kết chứng từ bất biến và báo cáo chung', () => {
  assert.match(costRepository, /returned\.inventory_movement_line_id = line\.id/);
  assert.match(costRepository, /original\.id = issue_line\.inventory_movement_line_id/);
  assert.match(costRepository, /receipt\.status = 'POSTED'/);
  assert.match(finance, /line\.accepted_base_quantity = issue_line\.issued_base_quantity - COALESCE\(returned\.quantity, 0\)/);
  assert.match(finance, /-cost\.value_delta - COALESCE\(returned\.value_delta, 0\)/);
  assert.match(finance, /return_cost\.source_cost_type <> 'ORIGINAL_ISSUE_COST'/);
  assert.match(exported, /\$\{DELIVERY_SALES_EVENTS_SQL\}/);
});
