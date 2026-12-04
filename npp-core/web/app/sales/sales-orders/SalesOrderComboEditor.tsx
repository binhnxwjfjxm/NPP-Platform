'use client';

import { useRef, useState } from 'react';
import type { ComboDraft, ComboOrderContext, ComboQuote } from '../../../lib/sales-order-combo-types';
import { comboContextKey, currentComboQuote } from '../../../lib/sales-order-combo-types';
import { apiRequest, formatMoney, formatQuantity } from './sales-order-ui';
import { BusinessSequenceNumber } from '../../components/business-table-sequence';
import styles from './sales-orders.module.css';
import comboStyles from './sales-order-combo.module.css';

type Props = {
  groups: ComboDraft[];
  context: ComboOrderContext;
  disabled: boolean;
  ordinaryLineCount: number;
  groupDiscounts: Record<string, string>;
  onChange: (groups: ComboDraft[]) => void;
  onPending: (pending: boolean) => void;
  groupTotals: Record<string, string>;
};

export default function SalesOrderComboEditor({ groups, context, disabled, ordinaryLineCount, onChange, onPending, groupTotals, groupDiscounts }: Props) {
  const pendingRef = useRef(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const ready = Boolean(context.warehouseId && context.channelId
    && (context.customerMode === 'WALK_IN' || context.customerId)
    && context.priceSelectionMode === 'STANDARD');

  async function run(action: () => Promise<void>) {
    if (pendingRef.current || disabled) return;
    pendingRef.current = true;
    setPending(true);
    onPending(true);
    setError('');
    try { await action(); }
    catch (error) { setError(error instanceof Error ? error.message : 'Không tải được dữ liệu combo.'); }
    finally { pendingRef.current = false; setPending(false); onPending(false); }
  }
  function quote(id: string, bundleCount: string) {
    if (!ready) throw new Error('Chọn khách hàng, kho và kênh bán trước khi xem giá combo.');
    if (!/^[1-9]\d{0,13}$/.test(bundleCount)) throw new Error('Số bộ phải là số nguyên dương.');
    return apiRequest<ComboQuote>('/api/products/combos/' + encodeURIComponent(id) + '/preview', {
      method: 'POST',
      body: JSON.stringify({ bundleCount, warehouseId: context.warehouseId, channelId: context.channelId, customerId: context.customerId }),
    });
  }
  async function refresh(group: ComboDraft) {
    const original = group.original;
    const reviewed = original && original.bundleCount === group.bundleCount && comboContextKey(original.orderContext) === comboContextKey(context)
      ? original : await quote(group.quote.comboId, group.bundleCount);
    onChange(groups.map(row => row.key === group.key ? { ...row, quote: reviewed, contextKey: comboContextKey(context) } : row));
  }
  if (!groups.length) return null;
  return (
    <div className={comboStyles.rowList} data-testid="sales-order-combo-editor">
      {pending && <p role="status" className={comboStyles.feedback}>Đang tải giá combo…</p>}
      {error && <p role="alert" className={styles.priceNotice}>{error}</p>}
      {groups.map((group, index) => {
        const current = currentComboQuote(group, context);
        return (
          <article className={styles.orderLineCard} key={group.key} data-testid="sales-order-combo-group">
            <BusinessSequenceNumber rowIndex={index} value={ordinaryLineCount + groups.length - index} className={styles.lineSequence} />
            <div className={styles.lineIdentity}>
              <strong>{group.quote.name}</strong>
              <small>Combo {group.quote.sku}</small>
              {!current && <small role="alert" className={styles.priceNotice}>Số bộ hoặc thông tin áp giá đã đổi. Xem lại giá trước khi lưu.</small>}
              <ul className={comboStyles.components}>
                {group.quote.components.map(component => <li key={component.variantId} data-testid="sales-combo-component">
                  {component.name} · {component.sku} — {formatQuantity(component.quantity)} {component.unitName || component.unitCode}
                </li>)}
              </ul>
              {!current && <small>Số lượng thành phần theo lần xem giá gần nhất.</small>}
              {current && group.quote.availableBundles !== undefined && <small>Khả dụng: {formatQuantity(group.quote.availableBundles)} bộ (chưa giữ hàng)</small>}
              <button type="button" disabled={!ready || disabled || pending} className={comboStyles.refreshButton} onClick={() => void run(() => refresh(group))}>Xem lại giá</button>
            </div>
            <div className={styles.unitCell}><span>ĐVT</span><strong>{group.quote.unitName || 'Bộ'}</strong></div>
            <div className={styles.quantityCell}>
              <span>SL</span>
              <input className={styles.directPriceInput} aria-label={'Số bộ combo ' + (index + 1)} inputMode="numeric" value={group.bundleCount} disabled={disabled || pending} onChange={event => {
                const bundleCount = event.target.value;
                onChange(groups.map(row => row.key === group.key ? { ...row, bundleCount } : row));
              }} />
            </div>
            <div className={styles.priceCell}><span>Đơn giá</span><strong>{current ? formatMoney(group.quote.price.finalUnitPriceMinor) + ' ₫' : '—'}</strong></div>
            <div className={styles.discountCell}><span>CK</span><strong>{current ? formatMoney(groupDiscounts[group.key] ?? '0') + ' ₫' : '—'}</strong></div>
            <div className={styles.priceCell}><span>Thành tiền</span><strong>{current ? formatMoney(groupTotals[group.key] ?? group.quote.totals.total) + ' ₫' : 'Chưa xác nhận giá'}</strong></div>
            <button type="button" className={styles.removeLineButton} aria-label={'Bỏ combo ' + (index + 1)} disabled={disabled || pending} onClick={() => {
              setError('');
              onChange(groups.filter(row => row.key !== group.key));
            }}>Xóa</button>
          </article>
        );
      })}
    </div>
  );
}
