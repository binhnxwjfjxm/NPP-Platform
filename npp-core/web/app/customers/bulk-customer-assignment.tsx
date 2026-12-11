'use client';

import { useEffect, useRef, useState } from 'react';
import { isValidIdempotencyKey } from '@npp/contracts';
import type { Customer } from '../../lib/customer-types';
import { EmployeePicker, type EmployeePickerOption } from '../components/employee-picker';
import styles from './customers.module.css';

export const CUSTOMER_ASSIGNMENT_LIMIT = 500;
const MAPPINGS = ['CUSTOMER_CODE', 'RESPONSIBLE_EMPLOYEE_CODE'];

type Row = {
  rowNumber: number; customerCode: string; customerName: string; customerId: string | null;
  expectedUpdatedAt: string | null; status: 'ready' | 'unchanged' | 'error' | 'updated';
  errors: { code: string; message: string }[];
  changes: { field: string; oldValue: string; newValue: string }[];
  cells: string[];
};
type Result = { operationKey?: string; ready: number; updated: number; unchanged: number; skipped: number; rows: Row[] };
type Props = { customers: readonly Customer[]; employees: readonly EmployeePickerOption[]; onClose: (reload: boolean) => void };

async function bulkUpdate(body: unknown, key?: string): Promise<Result> {
  const response = await fetch('/api/customers/bulk-update', {
    method: 'PATCH', cache: 'no-store',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json', ...(key ? { 'Idempotency-Key': key } : {}) },
    body: JSON.stringify(body),
  });
  const envelope = await response.json().catch(() => null) as { data?: Result; error?: { message?: string } } | null;
  if (!response.ok || !envelope?.data) throw new Error(envelope?.error?.message || 'Không nhận được kết quả cập nhật khách hàng.');
  return envelope.data;
}

export function BulkCustomerAssignment({ customers, employees, onClose }: Props) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const busyRef = useRef(false);
  const attempted = useRef(false);
  const [targetId, setTargetId] = useState('');
  const [preview, setPreview] = useState<Result | null>(null);
  const [result, setResult] = useState<Result | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [attemptedCommit, setAttemptedCommit] = useState(false);
  const target = employees.find((employee) => employee.id === targetId && employee.isActive !== false);
  const validSelection = customers.length > 0 && customers.length <= CUSTOMER_ASSIGNMENT_LIMIT && customers.every((customer) => customer.is_active);

  useEffect(() => {
    const dialog = dialogRef.current;
    dialog?.showModal();
    return () => { if (dialog?.open) dialog.close(); };
  }, []);

  function close() {
    if (!busyRef.current) onClose(attempted.current);
  }

  async function prepare() {
    if (busyRef.current || !target?.code || !validSelection || attempted.current) return;
    busyRef.current = true;
    setBusy(true);
    setError('');
    setPreview(null);
    try {
      const rows = customers.map((customer, index) => ({ rowNumber: index + 1, cells: [customer.code, target.code!] }));
      const next = await bulkUpdate({ dryRun: true, mappings: MAPPINGS, rows });
      if (!next.operationKey || !isValidIdempotencyKey(next.operationKey) || next.rows.length !== rows.length
        || next.rows.some((row, index) => row.customerId !== customers[index].id && row.status !== 'error')
        || next.rows.some((row) => row.status === 'ready' && (!row.expectedUpdatedAt || row.cells[1] !== target.code))) {
        throw new Error('Bản xem trước không đầy đủ. Vui lòng tải lại dữ liệu rồi thử lại.');
      }
      setPreview(next);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : 'Không xem trước được phân công.');
    } finally { busyRef.current = false; setBusy(false); }
  }

  async function apply() {
    if (busyRef.current || !preview?.operationKey || !preview.ready || preview.skipped || result) return;
    busyRef.current = true;
    attempted.current = true;
    setAttemptedCommit(true);
    setBusy(true);
    setError('');
    try {
      // Frozen preview rows and server-issued key are reused on uncertain retries.
      const rows = preview.rows.filter((row) => row.status === 'ready').map((row) => ({
        rowNumber: row.rowNumber, cells: row.cells, expectedUpdatedAt: row.expectedUpdatedAt,
      }));
      setResult(await bulkUpdate({ dryRun: false, mappings: MAPPINGS, rows }, preview.operationKey));
    } catch (failure) {
      setError((failure instanceof Error ? failure.message : 'Không nhận được kết quả lưu.') + ' Thử lại cùng yêu cầu để tránh cập nhật trùng, hoặc đóng và tải lại danh sách.');
    } finally { busyRef.current = false; setBusy(false); }
  }

  const rows = result?.rows ?? preview?.rows ?? [];
  return (
    <dialog ref={dialogRef} className={styles.bulkDialog} aria-labelledby="bulk-assignment-title"
      onCancel={(event) => { event.preventDefault(); close(); }}>
      <div className={styles.bulkHeader}>
        <div><h2 id="bulk-assignment-title">Phân công nhân viên phụ trách</h2><p>{customers.length} khách hàng đã chọn</p></div>
        <button type="button" onClick={close} disabled={busy} className={styles.bulkSecondary}>Đóng</button>
      </div>
      <p className={styles.bulkHelp}>Chỉ đổi người phụ trách khách hàng. Đơn đã chốt không bị chuyển doanh số.</p>
      <EmployeePicker label="Nhân viên nhận phụ trách" mode="single" inline
        options={employees.filter((employee) => employee.isActive !== false)}
        value={targetId ? [targetId] : []} emptyLabel="Chọn nhân viên"
        disabled={busy || attemptedCommit || Boolean(result)}
        testId="bulk-assignment-employee" onChange={(ids) => { setTargetId(ids[0] ?? ''); setPreview(null); setError(''); }} />
      {error ? <p className={styles.bulkError} role="alert">{error}</p> : null}
      {!preview ? (
        <div className={styles.bulkPreviewList}>
          {customers.map((customer) => <div key={customer.id}><strong>{customer.code} · {customer.name}</strong><span>{customer.responsible_employee_name || 'Chưa phân công'}</span></div>)}
        </div>
      ) : (
        <>
          <p role="status" className={styles.bulkHelp}>
            {result ? `Đã cập nhật ${result.updated} · Không đổi ${preview.unchanged + result.unchanged} · Lỗi ${result.skipped}`
              : `Sẽ cập nhật ${preview.ready} · Không đổi ${preview.unchanged} · Lỗi ${preview.skipped}`}
          </p>
          <div className={styles.bulkPreviewList}>
            {rows.map((row) => (
              <div key={row.rowNumber}>
                <strong>{row.customerCode} · {row.customerName}</strong>
                <span>{row.status === 'error' ? row.errors.map((item) => item.message).join(' · ')
                  : row.status === 'unchanged' ? 'Đã phân công đúng nhân viên'
                    : row.changes.map((change) => change.oldValue + ' → ' + change.newValue).join(' · ')}</span>
                {row.status === 'updated' ? <small>Đã cập nhật</small> : null}
              </div>
            ))}
          </div>
        </>
      )}
      <div className={styles.bulkActions}>
        <button type="button" className={styles.bulkSecondary} onClick={close} disabled={busy}>{result ? 'Hoàn tất' : 'Hủy'}</button>
        {!preview ? <button type="button" className={styles.bulkPrimary} disabled={busy || !target?.code || !validSelection} onClick={() => void prepare()}>
          {busy ? 'Đang xem trước…' : 'Xem trước thay đổi'}
        </button> : !result ? <button type="button" className={styles.bulkPrimary} disabled={busy || !preview.ready || preview.skipped > 0} onClick={() => void apply()}>
          {busy ? 'Đang cập nhật…' : attemptedCommit ? 'Thử lại cập nhật' : 'Xác nhận phân công ' + preview.ready + ' khách'}
        </button> : null}
      </div>
    </dialog>
  );
}
