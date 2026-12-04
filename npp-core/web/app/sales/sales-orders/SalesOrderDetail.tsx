'use client';

import { Fragment } from 'react';
import { projectSalesDisplay } from '../../../lib/sales-order-display.mjs';
import type { SalesOrder, SalesOrderLine, SalesOrderFulfillmentLine } from '../../../lib/sales-order-types';
import { StockHoldBreakdown } from '../../components/stock-hold-breakdown';
import { BusinessSequenceNumber } from '../../components/business-table-sequence';
import ManualSalesOrderSettlement from './ManualSalesOrderSettlement';
import ManualSalesOrderReturns from './ManualSalesOrderReturns';
import SalesOrderPrintSheet from './SalesOrderPrintSheet';
import { confirmSingleStockIssue } from './sales-order-stock-issue-confirm';
import {
  activeVersion,
  collectionLabels,
  deliveryLabels,
  deliveryMethodLabel,
  formatMoney,
  formatQuantity,
  fulfillmentLabels,
  orderLabels,
  pendingVersion,
  settlementLabels,
} from './sales-order-ui';
import styles from './sales-orders.module.css';
import comboStyles from './sales-order-combo.module.css';

type Props = {
  order: SalesOrder | null;
  busy: boolean;
  canCreate: boolean;
  canUpdate: boolean;
  canConfirm: boolean;
  comboSalesEnabled?: boolean;
  canAmend: boolean;
  canCancel: boolean;
  canIssueStock: boolean;
  canSettle: boolean;
  amendmentReason: string;
  cancellationReason: string;
  onAmendmentReason: (value: string) => void;
  onCancellationReason: (value: string) => void;
  onEditDraft: () => void;
  onEditAmendment: () => void;
  onEditManual: () => void;
  onConfirm: () => void;
  onCreateAmendment: () => void;
  onConfirmAmendment: () => void;
  onIssueStock: () => void;
  onManualOrderUpdated: (order: SalesOrder) => void;
  onCancel: () => void;
  onCloseExecution: () => void;
};

function directStockIssueCompleted(value: SalesOrder['fulfillmentStatus']): boolean {
  return ['issued', 'fulfilled'].includes(String(value));
}

function stockValue(
  line: SalesOrderFulfillmentLine | undefined,
  value: string | null | undefined,
): string {
  if (!line || value === null || value === undefined) return '—';
  return `${formatQuantity(value)} ${line.baseUnitName || line.baseUnitCode}`;
}

export function salesOrderCopyHref(orderId: string): string {
  const query = new URLSearchParams({
    quickAction: 'create',
    copyFrom: orderId,
  });
  return `/sales/sales-orders?${query.toString()}`;
}

export default function SalesOrderDetail(props: Props) {
  const { order } = props;
  if (!order) {
    return (
      <section className={styles.detailPanel}>
        <div className={styles.emptyDetail}>
          <h2>Chọn một đơn để xem chi tiết</h2>
          <p>Trạng thái đơn, chuẩn bị hàng, giao hàng và thanh toán được theo dõi riêng.</p>
        </div>
      </section>
    );
  }

  const current = activeVersion(order);
  const comboGroups = current?.comboGroups ?? [];
  const hasCombo = comboGroups.length > 0 || Boolean(current?.comboSnapshotInvalid);
  const salesDisplay = current ? projectSalesDisplay(current) : null;
  const comboActionsAllowed=Boolean(salesDisplay) && !current?.comboSnapshotInvalid && (!hasCombo || props.comboSalesEnabled===true);
  const amendment = pendingVersion(order);
  const fulfillment = order.fulfillment;
  const stockBySalesOrderLineId = new Map(
    (fulfillment?.lines ?? []).map((line) => [line.salesOrderLineId, line] as const),
  );
  const isManual = current?.deliveryMode === 'DELIVERY'
    && current.deliveryExecutionMode === 'MANUAL';
  const hasIssued = directStockIssueCompleted(order.fulfillmentStatus);
  const canCloseUnexecutedDelivery = order.status === 'confirmed'
    && !isManual
    && props.canCancel
    && ['partially_delivered', 'failed'].includes(order.deliveryStatus);
  const lineGrid = {
    gridTemplateColumns: '48px minmax(180px,1.45fr) minmax(84px,.55fr) repeat(3,minmax(116px,.72fr)) minmax(100px,.7fr) minmax(110px,.75fr)',
    minWidth: '1030px',
  } as const;

  const orderId = order.id;

  function renderStockRow(line: SalesOrderLine, rowIndex: number, component = false) {
    const stock = stockBySalesOrderLineId.get(line.id);
    return (
      <div className={styles.lineRow} style={lineGrid} key={line.id}>
        {component ? <span /> : <BusinessSequenceNumber rowIndex={rowIndex} className={styles.lineSequence} />}
        <span className={component ? comboStyles.detailComponent : undefined}><b>{line.itemName}</b>{component && <small>{line.sku}</small>}</span>
        <span>{formatQuantity(line.quantity)} {line.unitName || line.unitCode}</span>
        <span>{stockValue(stock, stock?.warehouseOnHandBaseQuantity)}</span>
        <span>
          {stockValue(stock, stock?.warehouseHeldByOthersBaseQuantity)}
          {stock?.warehouseId && stock?.baseVariantId ? (
            <StockHoldBreakdown
              warehouseId={stock.warehouseId}
              baseVariantId={stock.baseVariantId}
              excludeSalesOrderId={orderId}
              displayedHeldQuantity={stock.warehouseHeldByOthersBaseQuantity}
              baseUnitCode={stock.baseUnitCode}
              baseUnitName={stock.baseUnitName}
              title="Xem các đơn khác đang giữ hàng"
            />
          ) : null}
        </span>
        <span>{stockValue(stock, stock?.warehouseAvailableBaseQuantity)}</span>
        <span>{!component && salesDisplay ? formatMoney(line.unitPrice) + ' ₫' : ''}</span>
        <span>{!component && salesDisplay ? formatMoney(line.lineTotal) + ' ₫' : ''}</span>
      </div>
    );
  }

  return (
    <section className={styles.detailPanel}>
      <header className={styles.panelHeading}>
        <div>
          <p className={styles.eyebrow}>{order.number ?? 'Đơn nháp chưa cấp số'}</p>
          <h2>{order.customerName}</h2>
          <p>{order.customerCode} · Kho {order.warehouseName}</p>
        </div>
        <div className={styles.inlineActions}>
          {props.canCreate && !hasCombo ? (
            <a
              href={salesOrderCopyHref(order.id)}
              target="_blank"
              rel="noopener noreferrer"
              className={styles.primaryButton}
              data-testid="sales-order-copy"
            >
              Sao chép đơn
            </a>
          ) : null}
          {order.status === 'confirmed' && isManual && !amendment && props.canAmend && comboActionsAllowed ? (
            <button type="button" disabled={props.busy || hasIssued} onClick={props.onEditManual}>Sửa đơn</button>
          ) : null}
          {order.status === 'confirmed' && isManual && !amendment && props.canIssueStock ? (
            <button
              type="button"
              className={styles.primaryButton}
              disabled={props.busy || hasIssued}
              onClick={() => {
                if (confirmSingleStockIssue(order.number)) props.onIssueStock();
              }}
            >
              {hasIssued ? 'Đã xuất kho' : 'Xuất kho'}
            </button>
          ) : null}
          {current && !current.comboSnapshotInvalid && ((order.number && ['confirmed', 'closed', 'cancelled'].includes(order.status)) || (order.status === 'draft' && comboGroups.length > 0))
            ? <SalesOrderPrintSheet order={order} version={current} />
            : null}
          <span className={styles.statusPill} data-sales-order-tone={order.status}>{orderLabels[order.status] ?? order.status}</span>
        </div>
      </header>
      {isManual && hasIssued ? <small>Đơn đã Xuất kho nên không thể sửa hoặc xuất lại.</small> : null}

      {isManual ? (
        <div className={styles.statusGrid}>
          <article><span>Đơn hàng</span><strong>{orderLabels[order.status] ?? order.status}</strong></article>
          <article><span>Hình thức giao nhận</span><strong>Giao thủ công</strong></article>
          <article><span>Xuất kho</span><strong>{hasIssued ? 'Đã xuất kho' : 'Chưa xuất kho'}</strong></article>
          <article><span>Thanh toán</span><strong>{settlementLabels[order.settlementStatus] ?? order.settlementStatus}</strong></article>
        </div>
      ) : (
        <div className={styles.statusGrid}>
          <article><span>Đơn hàng</span><strong>{orderLabels[order.status] ?? order.status}</strong></article>
          <article><span>Chuẩn bị hàng</span><strong>{fulfillmentLabels[order.fulfillmentStatus] ?? order.fulfillmentStatus}</strong></article>
          <article><span>Giao hàng</span><strong>{deliveryLabels[order.deliveryStatus] ?? order.deliveryStatus}</strong></article>
          <article><span>Thanh toán</span><strong>{settlementLabels[order.settlementStatus] ?? order.settlementStatus}</strong></article>
        </div>
      )}

      {!isManual && fulfillment && fulfillment.lines.length > 0 && (
        <article className={styles.versionCard}>
          <div className={styles.versionHeading}>
            <div>
              <h3>Tình trạng giữ hàng</h3>
              <p>
                {fulfillmentLabels[fulfillment.status] ?? fulfillment.status}
                {' · '}
                {fulfillment.allowBackorder
                  ? 'Cho phép xác nhận phần còn chờ hàng'
                  : 'Phải đủ toàn bộ hàng mới được xác nhận'}
              </p>
            </div>
            <strong>{formatQuantity(fulfillment.totals.reservedBaseQuantity)} đã giữ</strong>
          </div>
          <div className={styles.moneyGrid}>
            <span>Nhu cầu quy đổi <b>{formatQuantity(fulfillment.totals.orderedBaseQuantity)}</b></span>
            <span>Đã giữ <b>{formatQuantity(fulfillment.totals.reservedBaseQuantity)}</b></span>
            <span>Còn chờ hàng <b>{formatQuantity(fulfillment.totals.backorderedBaseQuantity)}</b></span>
          </div>
          <div className={styles.linesTable}>
            <div className={styles.lineHeader}>
              <span>STT</span><span>SKU</span><span>Nhu cầu</span><span>Đã giữ</span><span>Còn thiếu</span>
            </div>
            {fulfillment.lines.map((line, rowIndex) => (
              <div className={styles.lineRow} key={line.id}>
                <BusinessSequenceNumber rowIndex={rowIndex} className={styles.lineSequence} />
                <span><b>{line.sku}</b><small>Dòng đơn {line.lineNumber}</small></span>
                <span>{formatQuantity(line.orderedBaseQuantity)}</span>
                <span>{formatQuantity(line.reservedBaseQuantity)}</span>
                <span>{formatQuantity(line.backorderedBaseQuantity)}</span>
              </div>
            ))}
          </div>
        </article>
      )}

      {current && (
        <article className={styles.versionCard}>
          <div className={styles.versionHeading}>
            <div>
              <h3>{isManual ? 'Chi tiết đơn hàng' : `Phiên bản đang hiệu lực: ${current.versionNumber}`}</h3>
              <p>{collectionLabels[current.collectionPolicy]} · {deliveryMethodLabel(current)}</p>
            </div>
            <strong>{formatMoney(current.total)} ₫</strong>
          </div>
          <div className={styles.moneyGrid}>
            <span>Tạm tính <b>{formatMoney(salesDisplay?.subtotal ?? current.subtotal)} ₫</b></span>
            <span>Chiết khấu <b>{formatMoney(salesDisplay?.discount ?? current.discountTotal)} ₫</b></span>
            <span>Thuế <b>{formatMoney(current.taxTotal)} ₫</b></span>
          </div>
          {!salesDisplay && <p role="alert">Cần kiểm tra dữ liệu nhóm đã lưu. Chưa thể hiển thị giá theo combo.</p>}
          <div className={styles.linesTable} data-testid="sales-order-stock-observation">
            <div className={styles.lineHeader} style={lineGrid}>
              <span>STT</span><span>Sản phẩm</span><span>SL</span><span>Tồn thực tế</span><span>Đơn khác đang giữ</span><span>Khả dụng cho đơn này</span><span>Đơn giá</span><span>Thành tiền</span>
            </div>
            {salesDisplay ? salesDisplay.rows.map((row, rowIndex) => row.kind === 'SKU'
              ? renderStockRow(row.line, rowIndex)
              : <Fragment key={row.group.groupId}>
                  <div className={styles.lineRow + ' ' + comboStyles.detailGroup} style={lineGrid} data-testid="sales-order-detail-combo">
                    <BusinessSequenceNumber rowIndex={rowIndex} className={styles.lineSequence} />
                    <span><b>{row.group.name}</b><small>Combo {row.group.sku}</small></span>
                    <span>{formatQuantity(row.group.bundleCount)} {row.group.unitName || 'Bộ'}</span>
                    <span /><span /><span />
                    <span>{formatMoney(row.group.price.finalUnitPriceMinor)} ₫</span>
                    <span>{formatMoney(row.total)} ₫</span>
                  </div>
                  {row.lines.map(line => renderStockRow(line, rowIndex, true))}
                </Fragment>)
              : (current.lines ?? []).map((line, rowIndex) => renderStockRow(line, rowIndex))}
          </div>
        </article>
      )}

      {!isManual && amendment && order.status === 'confirmed' && (
        <div className={styles.pendingAmendment}>
          <div><strong>Bản điều chỉnh {amendment.versionNumber} đang nháp</strong><p>{amendment.amendmentReason}</p></div>
          <div className={styles.inlineActions}>
            {props.canAmend && comboActionsAllowed && !amendment.comboSnapshotInvalid && (!amendment.comboGroups?.length || props.comboSalesEnabled) && <button type="button" onClick={props.onEditAmendment}>Sửa bản điều chỉnh</button>}
            {props.canAmend && comboActionsAllowed && !amendment.comboSnapshotInvalid && (!amendment.comboGroups?.length || props.comboSalesEnabled) && <button type="button" className={styles.primaryButton} disabled={props.busy} onClick={props.onConfirmAmendment}>Xác nhận điều chỉnh</button>}
          </div>
        </div>
      )}

      <div className={styles.actionSection}>
        {order.status === 'draft' && (
          <div className={styles.inlineActions}>
            {props.canUpdate && <button type="button" onClick={props.onEditDraft}>Sửa đơn nháp</button>}
            {props.canConfirm && comboActionsAllowed && <button type="button" className={styles.primaryButton} disabled={props.busy} onClick={props.onConfirm}>Xác nhận &amp; cấp số</button>}
          </div>
        )}
        {isManual && hasIssued && order.status === 'confirmed' && (
          <ManualSalesOrderReturns
            order={order}
            canReceive={props.canIssueStock}
            onUpdated={props.onManualOrderUpdated}
          />
        )}
        {isManual && hasIssued && order.deliveryStatus === 'returned' && (
          <div className={styles.banner + ' ' + styles.bannerSuccess}>
            Đã nhập trả nguyên đơn về kho. Đơn đã kết thúc, không phát sinh doanh số và công nợ.
          </div>
        )}
        {isManual && hasIssued && ['confirmed', 'closed'].includes(order.status)
          && order.deliveryStatus !== 'returned' && (
          <ManualSalesOrderSettlement
            order={order}
            canComplete={props.canConfirm}
            canSettle={props.canSettle}
            onUpdated={props.onManualOrderUpdated}
          />
        )}
        {order.status === 'confirmed' && !isManual && !amendment && props.canAmend && comboActionsAllowed && (
          <div className={styles.reasonRow}>
            <input value={props.amendmentReason} onChange={(event) => props.onAmendmentReason(event.target.value)} placeholder="Lý do điều chỉnh" />
            <button type="button" disabled={props.busy} onClick={props.onCreateAmendment}>Tạo bản điều chỉnh</button>
          </div>
        )}
        {['draft', 'confirmed'].includes(order.status) && props.canCancel && (!isManual || !hasIssued) && (
          <div className={styles.reasonRow}>
            <input value={props.cancellationReason} onChange={(event) => props.onCancellationReason(event.target.value)} placeholder="Lý do hủy đơn" />
            <button type="button" className={styles.dangerButton} disabled={props.busy} onClick={props.onCancel}>Hủy đơn</button>
          </div>
        )}
        {canCloseUnexecutedDelivery && (
          <div className={styles.reasonRow}>
            <input value={props.cancellationReason} onChange={(event) => props.onCancellationReason(event.target.value)} placeholder="Lý do kết thúc phần chưa giao" />
            <button type="button" disabled={props.busy} onClick={props.onCloseExecution}>Kết thúc phần chưa giao</button>
          </div>
        )}
      </div>

      {!isManual && order.versions && order.versions.length > 1 && (
        <details className={styles.history}>
          <summary>Lịch sử phiên bản ({order.versions.length})</summary>
          {order.versions.map((version) => (
            <div key={version.id}>
              <b>Phiên bản {version.versionNumber}</b>
              <span>{version.status}</span>
              <span>{formatMoney(version.total)} ₫</span>
              <small>{version.amendmentReason ?? 'Phiên bản gốc'}</small>
            </div>
          ))}
        </details>
      )}
    </section>
  );
}
