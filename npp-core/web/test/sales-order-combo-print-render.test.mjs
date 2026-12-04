import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import ts from 'typescript';
import * as display from '../lib/sales-order-display.mjs';

const require = createRequire(import.meta.url);
const source = readFileSync(new URL('../app/sales/sales-orders/SalesOrderPrintSheet.tsx', import.meta.url), 'utf8');
const compiled = ts.transpileModule(source, {
  compilerOptions: {
    target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS,
    jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true,
  },
}).outputText;

function capturePrint(order, version) {
  let captured;
  const exports = {};
  function capture(props) {
    captured = props;
    return React.createElement('div');
  }
  function load(name) {
    if (name === '../../components/business-document-print') return capture;
    if (name === '../../../lib/sales-order-display.mjs') return display;
    if (name === './sales-order-ui') return {
      collectionLabels: {}, deliveryMethodLabel: () => 'Giao tại quầy',
      formatMoney: value => String(value),
      formatQuantity: value => String(value),
    };
    return require(name);
  }
  new Function('exports', 'require', compiled)(exports, load);
  renderToStaticMarkup(React.createElement(exports.default, { order, version }));
  assert.ok(captured);
  return captured;
}

const line = {
  id: 'line-1', lineNumber: 1, itemName: 'Sữa', sku: 'MILK-CT',
  unitName: 'Thùng', quantity: '5', unitPrice: '1000',
  lineTotal: '5000', discountAmount: '0', taxAmount: '0',
};
const version = {
  id: 'version-1', revision: '1', lines: [line], customerName: 'Khách',
  subtotal: '5000', total: '5000', discountTotal: '0', taxTotal: '0',
  note: 'Ghi chú giữ nguyên', collectionPolicy: 'PREPAID',
};
const plain = { id: 'order-1', number: 'SO-001', status: 'confirmed' };

test('ordinary confirmed and cancelled orders retain the configured warehouse-slip template, money and notes', () => {
  for (const status of ['confirmed', 'closed', 'cancelled']) {
    const print = capturePrint({ ...plain, status }, version);
    assert.equal(print.documentType, 'SALES_ORDER');
    assert.equal(print.title, 'PHIẾU XUẤT KHO');
    assert.deepEqual(print.signatures, ['Người lập', 'Kho giao hàng', 'Khách hàng']);
    assert.equal(renderToStaticMarkup(print.note), '<strong>Ghi chú giữ nguyên</strong>');
    assert.equal(print.rows.length, 1);
    assert.equal(print.rows[0].cells.sku, 'MILK-CT');
    assert.equal(print.rows[0].cells.quantity, '5');
    assert.equal(print.rows[0].cells.unit, 'Thùng');
    assert.equal(renderToStaticMarkup(print.rows[0].cells.itemName), '<strong>Sữa</strong>');
    assert.equal(renderToStaticMarkup(print.rows[0].cells.total), '<strong>5000</strong>');
  }
});

test('combo draft retains physical rows and exact saved totals, bypasses warehouse-slip template and marks its draft status', () => {
  const loose = { ...line, id: 'loose-1', lineNumber: 2 };
  const print = capturePrint({ ...plain, number: null, status: 'draft' }, {
    ...version, subtotal: '10000', total: '10000', lines: [line, loose],
    comboGroups: [{ groupId: 'combo-group-1', sku: 'COMBO1', name: 'Combo mẫu', unitName: 'Bộ', bundleCount: '1', price: { finalUnitPriceMinor: '5000' }, components: [{ lineId: line.id, roundingDiscountMinor: '0' }] }],
  });
  assert.equal(print.documentType, undefined);
  assert.equal(print.title, 'BẢN NHÁP ĐƠN HÀNG — CHƯA XÁC NHẬN');
  assert.equal(print.number, 'BẢN NHÁP');
  assert.deepEqual(print.signatures, ['Người lập']);
  assert.match(renderToStaticMarkup(print.note), /Chưa xác nhận — không dùng để xuất kho/);
  assert.match(renderToStaticMarkup(print.note), /Ghi chú giữ nguyên/);
  assert.deepEqual(print.rows.map(row => row.id), ['combo-combo-group-1','line-1','loose-1']);
  assert.match(renderToStaticMarkup(print.rows[0].cells.itemName), /Combo mẫu/);
  assert.equal(print.rows[0].cells.sku, 'COMBO1');
  assert.equal(print.rows[0].cells.unitPrice, '5000');
  assert.equal(renderToStaticMarkup(print.rows[0].cells.total), '<strong>5000</strong>');
  assert.equal(print.rows[1].cells.quantity, '5');
  assert.equal(print.rows[1].cells.sku, 'MILK-CT');
  for (const column of ['unitPrice', 'discount', 'tax', 'total']) assert.equal(print.rows[1].cells[column], '');
  assert.equal(print.rows[2].cells.unitPrice, '1000');
  assert.equal(print.totals.find(row => row.key === 'total_total').value, '10000 ₫');
});
