import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
const read = (path) => readFileSync(new URL('../' + path, import.meta.url), 'utf8');

test('Bộ lọc nhân viên dùng bộ chọn tìm kiếm, giữ giới hạn và cùng bộ lọc khi xuất báo cáo', () => {
  const report = read('app/components/sales-reporting-workspace.tsx');
  const picker = read('app/components/employee-picker.tsx');
  assert.match(report, /<EmployeePicker label="Nhân viên bán hàng" mode="multiple"/);
  assert.match(report, /options=\{employeeChoices\} value=\{draft\.employeeIds\}/);
  assert.match(report, /maxSelected=\{50\}/);
  assert.match(report, /employeeIds: next\.filters\.employeeIds/);
  assert.match(picker, /type="search"/);
  assert.match(picker, /normalize\('NFD'\)/);
  assert.match(picker, /aria-expanded=\{open\}/);
  assert.match(picker, /event\.key === 'Escape'/);
  assert.match(picker, /Tất cả nhân viên \(bỏ lọc\)/);
});

test('Phân công hàng loạt chỉ dùng bulk update hiện hữu, xem trước và khóa retry chính xác', () => {
  const customer = read('app/customers/customer-workspace.tsx');
  const bulk = read('app/customers/bulk-customer-assignment.tsx');
  assert.match(customer, /<th>Nhân viên phụ trách<\/th>/);
  assert.match(customer, /bulkCustomers.*setBulkCustomers/s);
  assert.match(customer, /ngoài bộ lọc/);
  assert.match(bulk, /\['CUSTOMER_CODE', 'RESPONSIBLE_EMPLOYEE_CODE'\]/);
  assert.match(bulk, /bulkUpdate\(\{ dryRun: true, mappings: MAPPINGS, rows \}\)/);
  assert.match(bulk, /expectedUpdatedAt: row\.expectedUpdatedAt/);
  assert.match(bulk, /bulkUpdate\(\{ dryRun: false, mappings: MAPPINGS, rows \}, preview\.operationKey\)/);
  assert.match(bulk, /preview\.skipped/);
  assert.doesNotMatch(bulk, /\/api\/sales-orders/);
});

test('Lập đơn chỉ hiển thị dự kiến cho đơn mới hoặc nháp manual, không suy diễn đơn đã chốt', () => {
  const form = read('app/sales/sales-orders/SalesOrderCommercialForm.tsx');
  assert.match(form, /showCreditPreview=\{\(props\.mode === 'create' \|\| props\.mode === 'draft'\) && \(!version \|\| version\.sourceType === 'MANUAL'\)\}/);
  assert.match(form, /Dự kiến hưởng doanh số/);
  assert.match(form, /ghi nhận khi xác nhận đơn/);
  assert.match(form, /selectedCustomer\.responsible_employee_name/);
});

test('Tên khách là link hồ sơ trực tiếp, độc lập thứ tự cột và phân công', () => {
  const customer = read('app/customers/customer-workspace.tsx');
  const page = read('app/customers/page.tsx');
  assert.match(customer, /<Link\s+href=\{\x60\/customers\/\$\{customer\.id\}\x60\}[\s\S]*?data-testid=\{\x60customer-detail-\$\{customer\.code\}\x60\}\s*>\{customer\.name\}<\/Link>/);
  assert.match(customer, /customers\.find\(\(item\) => item\.id === customerId\)/);
  assert.match(customer, /if \(editId\) openCustomerEdit\(customer\);\s*else void openAddresses\(customer\);/);
  assert.doesNotMatch(customer, /td:nth-child|createPortal|MutationObserver/);
  assert.doesNotMatch(page, /CustomerDetailLinkLayer|customer-detail-link-layer/);
});
