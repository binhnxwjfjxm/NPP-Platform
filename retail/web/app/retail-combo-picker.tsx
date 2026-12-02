'use client';
import { useEffect, useState } from 'react';

export type RetailComboOption = {
  kind: 'COMBO'; comboId: string; sku: string; barcode: string | null; name: string; unitName: string;
};
type Props = {
  load: (search: string, signal: AbortSignal) => Promise<RetailComboOption[]>;
  onSelect: (combo: RetailComboOption) => void;
  onClose: () => void;
};
export function RetailComboPicker({ load, onSelect, onClose }: Props) {
  const [search, setSearch] = useState('');
  const [rows, setRows] = useState<RetailComboOption[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    setLoading(true); setError(''); setRows([]);
    const timer = window.setTimeout(() => {
      void load(search.trim(), controller.signal).then(result => {
        if (!controller.signal.aborted) setRows(result);
      }).catch((reason: unknown) => {
        if (!controller.signal.aborted) setError(reason instanceof Error ? reason.message : 'Chưa tải được combo.');
      }).finally(() => { if (!controller.signal.aborted) setLoading(false); });
    }, 180);
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [load, search, retry]);
  return <section className="dialog-backdrop pos-dialog-backdrop" role="dialog" aria-modal="true" aria-label="Chọn combo">
    <div className="pos-sheet sheet-enter">
      <header><div><p className="section-kicker">HÀNG BÁN THEO BỘ</p><h2>Chọn combo</h2></div><button className="text-action" type="button" onClick={onClose}>Đóng</button></header>
      <label className="cancel-reason-field">Tên, SKU hoặc mã vạch<input autoFocus maxLength={256} value={search} onChange={event => setSearch(event.target.value)} placeholder="Tìm combo" /></label>
      <p className="pos-sheet-help">Giá và số bộ khả dụng sẽ được Công Ty kiểm tra theo khách hàng, kho và số lượng trong đơn.</p>
      {loading ? <p role="status">Đang tìm combo…</p> : error ? <p role="alert">{error} <button type="button" onClick={() => setRetry(value => value + 1)}>Thử lại</button></p> : rows.length ? <div className="customer-choice-list">
        {rows.map(combo => <button className="customer-choice" type="button" key={combo.comboId} onClick={() => onSelect(combo)}><span><strong>{combo.name}</strong><small>{combo.sku} · {combo.unitName}{combo.barcode ? ' · ' + combo.barcode : ''}</small></span><b aria-hidden="true">＋</b></button>)}
      </div> : <p className="empty-cart">Không tìm thấy combo đang kinh doanh.</p>}
    </div>
  </section>;
}
