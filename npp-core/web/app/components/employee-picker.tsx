'use client';

import { useEffect, useId, useRef, useState } from 'react';
import styles from './employee-picker.module.css';

export type EmployeePickerOption = Readonly<{ id: string; code: string | null; name: string; isActive?: boolean }>;

type Props = {
  label: string;
  options: readonly EmployeePickerOption[];
  value: readonly string[];
  onChange: (ids: string[]) => void;
  mode: 'single' | 'multiple';
  emptyLabel: string;
  disabled?: boolean;
  maxSelected?: number;
  inline?: boolean;
  testId?: string;
};

function searchKey(value: string) {
  return value.normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[đĐ]/g, 'd').toLocaleLowerCase('vi').trim();
}

function employeeLabel(option: EmployeePickerOption) {
  return [option.code, option.name].filter(Boolean).join(' · ') + (option.isActive === false ? ' (Ngừng sử dụng)' : '');
}

export function EmployeePicker({ label, options, value, onChange, mode, emptyLabel, disabled = false, maxSelected = 50, inline = false, testId }: Props) {
  const id = useId();
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const searchInput = useRef<HTMLInputElement>(null);
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState('');
  const selected = options.find((option) => option.id === value[0]);
  const display = !value.length ? emptyLabel : value.length === 1
    ? selected ? employeeLabel(selected) : 'Nhân viên đã chọn'
    : 'Đã chọn ' + value.length + ' nhân viên';
  const needle = searchKey(search);
  const matches = options.filter((option) => !needle || searchKey([option.code, option.name].filter(Boolean).join(' ')).includes(needle));

  useEffect(() => {
    if (!open) return;
    searchInput.current?.focus();
    function outside(event: PointerEvent) {
      if (event.target instanceof Node && !root.current?.contains(event.target)) setOpen(false);
    }
    document.addEventListener('pointerdown', outside);
    return () => document.removeEventListener('pointerdown', outside);
  }, [open]);

  useEffect(() => { if (disabled) setOpen(false); }, [disabled]);

  function close() {
    setOpen(false);
    trigger.current?.focus();
  }

  return (
    <div ref={root} className={styles.root} onKeyDown={(event) => {
      if (event.key === 'Escape' && open) {
        event.stopPropagation();
        event.preventDefault();
        close();
      }
    }}>
      <span id={id + '-label'} className={styles.label}>{label}</span>
      <button
        type="button" ref={trigger} id={id + '-trigger'} data-testid={testId}
        className={styles.trigger} aria-expanded={open} aria-controls={open ? id + '-panel' : undefined}
        aria-labelledby={id + '-label ' + id + '-value'} disabled={disabled}
        onClick={() => { if (!open) setSearch(''); setOpen(!open); }}
      >
        <span id={id + '-value'} title={display}>{display}</span>
        <svg width="14" height="14" viewBox="0 0 20 20" fill="none" aria-hidden="true"><path d="m5 7 5 5 5-5" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" /></svg>
      </button>
      {open ? (
        <div id={id + '-panel'} className={inline ? styles.inlinePanel : styles.panel}>
          <input ref={searchInput} className={styles.search} type="search" value={search}
            aria-label="Tìm theo mã hoặc tên nhân viên" placeholder="Tìm mã, tên nhân viên…"
            onChange={(event) => setSearch(event.currentTarget.value)} />
          <button type="button" className={styles.clear} disabled={!value.length}
            onClick={() => { onChange([]); if (mode === 'single') close(); }}>
            {mode === 'multiple' ? 'Tất cả nhân viên (bỏ lọc)' : emptyLabel}
          </button>
          <div className={styles.options} role="group" aria-label={label}>
            {matches.map((option) => mode === 'multiple' ? (
              <label className={styles.option} key={option.id}>
                <input type="checkbox" checked={value.includes(option.id)}
                  disabled={disabled || (value.length >= maxSelected && !value.includes(option.id))}
                  onChange={(event) => onChange(event.currentTarget.checked
                    ? [...value, option.id] : value.filter((current) => current !== option.id))} />
                <span>{employeeLabel(option)}</span>
              </label>
            ) : (
              <button key={option.id} type="button" className={styles.optionButton} aria-pressed={value.includes(option.id)}
                onClick={() => { onChange([option.id]); close(); }}>{employeeLabel(option)}</button>
            ))}
            {!matches.length ? <p className={styles.empty}>Không tìm thấy nhân viên phù hợp.</p> : null}
          </div>
          {mode === 'multiple' ? (
            <div className={styles.footer}>
              <span>{value.length} / {maxSelected} đã chọn</span>
              <button type="button" className={styles.done} onClick={close}>Xong</button>
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
