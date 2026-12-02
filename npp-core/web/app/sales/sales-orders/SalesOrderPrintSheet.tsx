'use client';

import { useEffect, useState } from 'react';
import type { SalesOrder, SalesOrderVersion } from '../../../lib/sales-order-types';
import BusinessDocumentPrint from '../../components/business-document-print';
import { collectionLabels, deliveryMethodLabel, formatMoney, formatQuantity } from './sales-order-ui';

function textValue(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function addressText(address: Record<string, unknown> | null): string {
  if (!address) return '—';
  const parts = [
    textValue(address.addressLine1 ?? address.address_line1),
    textValue(address.addressLine2 ?? address.address_line2),
    textValue(address.ward),
    textValue(address.district),
    textValue(address.province),
  ].filter(Boolean);
  return parts.length ? parts.join(', ') : '—';
}

function dateText(value: string | null | undefined): string {
  if (!value) return '—';
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime())
    ? value
    : new Intl.DateTimeFormat('vi-VN', {
      timeZone: 'Asia/Ho_Chi_Minh',
      day: '2-digit',
      month: '2-digit',
      year: 'numeric',
    }).format(parsed);
}

function isZeroAmount(value: string | number | null | undefined) {
  const normalized = String(value ?? '').trim();
  return /^[-+]?0+(?:\.0+)?$/.test(normalized);
}

function formatWeightKg(value: string | null | undefined): string {
  const match = /^(\d+)(?:\.(\d+))?$/.exec(String(value ?? '').trim());
  if (!match) return 'Chưa đủ dữ liệu';
  const fraction = (match[2] ?? '').padEnd(3, '0');
  let roundedHundredths = BigInt(match[1]) * 100n + BigInt(fraction.slice(0, 2) || '0');
  if ((fraction[2] ?? '0') >= '5') roundedHundredths += 1n;
  const whole = (roundedHundredths / 100n).toString().replace(/\B(?=(\d{3})+(?!\d))/g, '.');
  const roundedFraction = (roundedHundredths % 100n).toString().padStart(2, '0').replace(/0+$/, '');
  return `${whole}${roundedFraction ? `,${roundedFraction}` : ''} kg`;
}

function sumKnownWeightKg(lines: SalesOrderVersion['lines']): string {
  const scale = 1_000_000_000n;
  let totalScaled = 0n;
  for (const line of lines ?? []) {
    const match = /^(\d+)(?:\.(\d{1,9}))?$/.exec(String(line.lineWeightKg ?? '').trim());
    if (!match) continue;
    totalScaled += BigInt(match[1]) * scale + BigInt((match[2] ?? '').padEnd(9, '0'));
  }
  const whole = totalScaled / scale;
  const fraction = (totalScaled % scale).toString().padStart(9, '0').replace(/0+$/, '');
  return fraction ? `${whole}.${fraction}` : whole.toString();
}

function orderWeightText(lines: SalesOrderVersion['lines']): string {
  return formatWeightKg(sumKnownWeightKg(lines ?? []));
}

export default function SalesOrderPrintSheet({
  order,
  version,
}: {
  order: SalesOrder;
  version: SalesOrderVersion;
}) {
  const displayCustomer = version.customerMode === 'WALK_IN'
    ? version.walkInDisplayName || version.customerName
    : version.customerName;
  const displayPhone = version.customerMode === 'WALK_IN'
    ? version.walkInPhone
    : textValue(version.customerAddress?.phone);
  const lines = version.lines ?? [];
  const comboDraftPrint = order.status === 'draft' && Boolean(version.comboGroups?.length);
  const comboByLine = new Map((version.comboGroups ?? []).flatMap((group, index) => group.components.map(component => [component.lineId, 'Combo ' + (index + 1) + ' · ' + group.sku + ' × ' + group.bundleCount + ' bộ'] as const)));
  const showDiscount = !isZeroAmount(version.discountTotal)
    || lines.some((line) => !isZeroAmount(line.discountAmount));
  const showTax = !isZeroAmount(version.taxTotal)
    || lines.some((line) => !isZeroAmount(line.taxAmount));
  const printKey = `sales-order:last-print:${order.id}`;
  const printFingerprint = `${order.id}:${version.id}:${version.revision}`;
  const [changedAfterPrint, setChangedAfterPrint] = useState(false);

  useEffect(() => {
    try {
      const previous = window.localStorage.getItem(printKey);
      setChangedAfterPrint(Boolean(previous && previous !== printFingerprint));
    } catch {
      setChangedAfterPrint(false);
    }
  }, [printFingerprint, printKey]);

  function recordPrint() {
    try {
      window.localStorage.setItem(printKey, printFingerprint);
      setChangedAfterPrint(false);
    } catch {
      // Việc lưu dấu lần in chỉ phục vụ nhắc người dùng, không ảnh hưởng nghiệp vụ.
    }
  }

  // Draft combo print must not inherit a configured warehouse-slip title
  // or hidden warning/total fields from the operational print template.
  return (
    <div>
      <BusinessDocumentPrint
        id={`sales-order-${order.id}-${version.id}`}
        key={comboDraftPrint ? 'combo-draft' : 'sales-order'}
        documentType={comboDraftPrint ? undefined : 'SALES_ORDER'}
        actionLabel="In đơn"
        actionVariant="text"
        onPrint={recordPrint}
        title={comboDraftPrint ? 'BẢN NHÁP ĐƠN HÀNG — CHƯA XÁC NHẬN' : 'PHIẾU XUẤT KHO'}
        headingFallback="Hưng Phát"
        showSubtitle={false}
        showNumber={false}
        suppressBrowserHeaders
        narrowMargins
        footerText={`${displayCustomer} - ${dateText(version.confirmedAt ?? version.createdAt)}`}
        number={order.number ?? 'BẢN NHÁP'}
        meta={[
          { key: 'customer', label: 'Khách hàng', value: displayCustomer },
          { key: 'document_date', label: 'Ngày đơn', value: dateText(version.confirmedAt ?? version.createdAt) },
          { key: 'total_weight', label: 'Khối lượng', value: orderWeightText(lines), full: true },
          { key: 'customer_code', label: 'Mã khách', value: version.customerCode },
          { key: 'phone', label: 'Điện thoại', value: displayPhone || '—' },
          { key: 'address', label: 'Địa chỉ', value: addressText(version.customerAddress), full: true },
          { key: 'warehouse', label: 'Kho', value: `${version.warehouseCode} — ${version.warehouseName}` },
          { key: 'delivery_method', label: 'Hình thức giao nhận', value: deliveryMethodLabel(version) },
          { key: 'collection_policy', label: 'Thanh toán', value: collectionLabels[version.collectionPolicy] ?? version.collectionPolicy },
          { key: 'requested_delivery_date', label: 'Ngày giao dự kiến', value: dateText(version.requestedDeliveryDate) },
        ]}
        tableLayout="auto"
        columns={[
          { key: 'no', fieldKey: 'line_no', label: 'STT', align: 'center', wrap: 'nowrap' },
          { key: 'itemName', fieldKey: 'line_item', label: 'Tên sản phẩm', wrap: 'anywhere' },
          { key: 'sku', fieldKey: 'line_sku', label: 'SKU', wrap: 'anywhere' },
          { key: 'quantity', fieldKey: 'line_quantity', label: 'SL', align: 'right', wrap: 'nowrap' },
          { key: 'unit', fieldKey: 'line_unit', label: 'ĐVT', align: 'center', wrap: 'nowrap' },
          { key: 'unitPrice', fieldKey: 'line_unit_price', label: 'Đơn giá', align: 'right', wrap: 'nowrap' },
          ...(showDiscount ? [{ key: 'discount', fieldKey: 'line_discount', label: 'CK', align: 'right' as const, wrap: 'nowrap' as const }] : []),
          ...(showTax ? [{ key: 'tax', fieldKey: 'line_tax', label: 'Thuế', align: 'right' as const, wrap: 'nowrap' as const }] : []),
          { key: 'total', fieldKey: 'line_total', label: 'Thành tiền', align: 'right', wrap: 'nowrap' },
        ]}
        rows={lines.map((line) => ({
          id: line.id,
          cells: {
            no: line.lineNumber,
            itemName: <><strong>{line.itemName}</strong>{comboByLine.has(line.id) && <div>{comboByLine.get(line.id)}</div>}</>,
            sku: line.sku,
            quantity: formatQuantity(line.quantity),
            unit: line.unitName || line.unitCode,
            unitPrice: formatMoney(line.unitPrice),
            discount: formatMoney(line.discountAmount),
            tax: formatMoney(line.taxAmount),
            total: <strong>{formatMoney(line.lineTotal)}</strong>,
          },
        }))}
        totals={[
          { key: 'total_subtotal', label: 'Tạm tính', value: `${formatMoney(version.subtotal)} ₫` },
          ...(showDiscount ? [{ key: 'total_discount', label: 'Chiết khấu', value: `${formatMoney(version.discountTotal)} ₫` }] : []),
          ...(showTax ? [{ key: 'total_tax', label: 'Thuế', value: `${formatMoney(version.taxTotal)} ₫` }] : []),
          { key: 'total_total', label: 'TỔNG CỘNG', value: `${formatMoney(version.total)} ₫`, emphasis: true },
        ]}
        note={comboDraftPrint ? <strong>Chưa xác nhận — không dùng để xuất kho. {version.note}</strong> : version.note ? <strong>{version.note}</strong> : undefined}
        signatures={comboDraftPrint ? ['Người lập'] : ['Người lập', 'Kho giao hàng', 'Khách hàng']}
        testId="sales-order-print-sheet"
      />
      {changedAfterPrint ? <small role="status">Đơn đã thay đổi sau lần in gần nhất. Hãy in lại nếu cần.</small> : null}
    </div>
  );
}
