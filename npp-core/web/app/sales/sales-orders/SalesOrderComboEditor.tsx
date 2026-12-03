'use client';

import { useRef, useState } from 'react';
import type { ComboDraft, ComboOrderContext, ComboQuote } from '../../../lib/sales-order-combo-types';
import { comboContextKey, currentComboQuote } from '../../../lib/sales-order-combo-types';
import { apiRequest, formatMoney, formatQuantity } from './sales-order-ui';
import styles from './sales-orders.module.css';
import comboStyles from './sales-order-combo.module.css';

type Props = {
  groups: ComboDraft[];
  context: ComboOrderContext;
  disabled: boolean;
  salesEnabled?: boolean;
  onChange: (groups: ComboDraft[]) => void;
  onPending: (pending: boolean) => void;
  groupTotals: Record<string, string>;
};

export default function SalesOrderComboEditor({ groups, context, disabled, salesEnabled, onChange, onPending, groupTotals }: Props) {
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
  return (
    <section className={comboStyles.panel} aria-label="Combo trong đơn" data-testid="sales-order-combo-editor">
      <h3>Combo trong đơn</h3>
      <p>Chọn combo ngay tại Tìm hàng nhanh. {salesEnabled ? 'Giá và hàng thành phần do Công Ty xác định; giữ hàng theo từng SKU khi xác nhận đơn.' : 'Chế độ thử chỉ lưu nháp, chưa giữ hàng hoặc xuất kho.'}</p>
      {pending && <p role="status">Đang tải giá combo…</p>}
      {error && <p role="alert" className={styles.priceNotice}>{error}</p>}
      {groups.map((group, index) => {
        const current = currentComboQuote(group, context);
        return <article className={comboStyles.group} key={group.key} data-testid="sales-order-combo-group">
          <header><strong>Combo {index + 1} · {group.quote.sku} — {group.quote.name}</strong>
            <strong>{current ? formatMoney(groupTotals[group.key] ?? group.quote.totals.total) + ' ₫' : 'Chưa xác nhận giá'}</strong></header>
          <fieldset disabled={disabled || pending} className={comboStyles.fields}>
            <label>Số bộ combo {index + 1}<input inputMode="numeric" value={group.bundleCount} onChange={event => {
              const bundleCount = event.target.value;
              onChange(groups.map(row => row.key === group.key ? { ...row, bundleCount } : row));
            }} /></label>
            <span>Giá mỗi bộ: {formatMoney(group.quote.price.finalUnitPriceMinor)} ₫</span>
            <button type="button" disabled={!ready} className={styles.linkButton} onClick={() => void run(() => refresh(group))}>Xem lại giá</button>
            <button type="button" className={styles.linkButton} onClick={() => onChange(groups.filter(row => row.key !== group.key))}>Bỏ combo {index + 1}</button>
          </fieldset>
          {!current && <p role="alert">Số bộ hoặc thông tin áp giá đã đổi. Xem lại giá trước khi lưu.</p>}
          {current && group.quote.availableBundles !== undefined && <p>Khả dụng lúc xem giá: {formatQuantity(group.quote.availableBundles)} bộ (chưa giữ hàng).</p>}
          <ul>{group.quote.components.map(component => <li key={component.variantId}>
            {component.sku} · {component.name} — {formatQuantity(component.quantity)} {component.unitName || component.unitCode} · {formatMoney(component.allocatedBasisMinor)} ₫ theo cơ sở giá
          </li>)}</ul>
        </article>;
      })}
    </section>
  );
}
