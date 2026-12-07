'use client';

import Link from 'next/link';
import { FormEvent, useCallback, useEffect, useMemo, useState } from 'react';
import { AppShell } from './app-shell';
import { SalesReportingExportDialog } from './sales-reporting-export-dialog';
import {
  BusinessTableSequenceCell,
  BusinessTableSequenceHeader,
} from './business-table-sequence';
import type {
  SalesBreakdownKey,
  SalesBreakdownRow,
  SalesReportingDashboard,
  SalesReportingTrendRow,
  SalesScopeWarehouse,
} from '../../lib/sales-reporting-types';
import styles from './sales-reporting-workspace.module.css';

type ApiEnvelope<T> = Readonly<{
  data?: T;
  error?: {
    code?: string;
    message?: string;
    details?: { mismatchCount?: number; mismatches?: { orderNumber?: string; currencyCode?: string; versionTotal?: string; lineTotal?: string }[] };
  };
}>;

type Filters = Readonly<{
  from: string;
  to: string;
  warehouseId: string;
  productGroupId: string;
  brandId: string;
  customerGroupId: string;
  employeeIds: readonly string[];
  includeZeroProducts: boolean;
}>;

type DimensionOption = Readonly<{
  key: SalesBreakdownKey;
  label: string;
}>;

const EMPTY_FILTERS: Filters = Object.freeze({
  from: '',
  to: '',
  warehouseId: '',
  productGroupId: '',
  brandId: '',
  customerGroupId: '',
  employeeIds: Object.freeze([]),
  includeZeroProducts: false,
});

const DIMENSIONS: readonly DimensionOption[] = Object.freeze([
  Object.freeze({ key: 'customers', label: 'Khách hàng' }),
  Object.freeze({ key: 'customerGroups', label: 'Loại khách' }),
  Object.freeze({ key: 'channels', label: 'Kênh bán' }),
  Object.freeze({ key: 'products', label: 'Sản phẩm' }),
  Object.freeze({ key: 'productGroups', label: 'Nhóm hàng' }),
  Object.freeze({ key: 'employees', label: 'Nhân viên bán hàng' }),
]);

type ComparisonFilter = 'all' | SalesBreakdownRow['comparisonState'];

const SAVED_VIEW_KEY = 'npp.sales-reporting.view.v1';

const PERIOD_PRESETS = Object.freeze([
  Object.freeze({ key: 'today', label: 'Hôm nay' }),
  Object.freeze({ key: 'last7', label: '7 ngày' }),
  Object.freeze({ key: 'thisMonth', label: 'Tháng này' }),
  Object.freeze({ key: 'previousMonth', label: 'Tháng trước' }),
] as const);

function isBreakdownKey(value: unknown): value is SalesBreakdownKey {
  return typeof value === 'string' && DIMENSIONS.some((item) => item.key === value);
}

function isComparisonFilter(value: unknown): value is ComparisonFilter {
  return value === 'all' || value === 'new' || value === 'inactive' || value === 'comparable';
}

function vietnamTodayIso() {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Ho_Chi_Minh',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date());
  const values = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  return `${values.year}-${values.month}-${values.day}`;
}

function shiftIsoDate(iso: string, days: number) {
  const [year, month, day] = iso.split('-').map(Number);
  const value = new Date(Date.UTC(year, month - 1, day));
  value.setUTCDate(value.getUTCDate() + days);
  return value.toISOString().slice(0, 10);
}

function presetRange(key: (typeof PERIOD_PRESETS)[number]['key']) {
  const today = vietnamTodayIso();
  if (key === 'today') return Object.freeze({ from: today, to: today });
  if (key === 'last7') return Object.freeze({ from: shiftIsoDate(today, -6), to: today });
  if (key === 'thisMonth') return Object.freeze({ from: `${today.slice(0, 7)}-01`, to: today });
  const firstCurrentMonth = `${today.slice(0, 7)}-01`;
  const previousMonthLast = shiftIsoDate(firstCurrentMonth, -1);
  return Object.freeze({ from: `${previousMonthLast.slice(0, 7)}-01`, to: previousMonthLast });
}

function formatDecimal(value: string | null | undefined, maxFractionDigits = 6) {
  const normalized = String(value ?? '0').trim();
  const match = /^(-?)(\d+)(?:\.(\d+))?$/.exec(normalized);
  if (!match) return normalized || '0';

  const [, sign, rawInteger, rawFraction = ''] = match;
  const scale = Math.max(0, maxFractionDigits);
  let integer = rawInteger;
  let fraction = rawFraction.slice(0, scale);

  if (rawFraction.length > scale && rawFraction.charCodeAt(scale) >= 53) {
    const factor = 10n ** BigInt(scale);
    const absolute = (BigInt(integer) * factor) + BigInt(fraction || '0') + 1n;
    integer = (absolute / factor).toString();
    fraction = scale ? (absolute % factor).toString().padStart(scale, '0') : '';
  }

  fraction = fraction.replace(/0+$/, '');
  const grouped = integer.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return `${sign}${grouped}${fraction ? `.${fraction}` : ''}`;
}

function formatMoney(value: string | null | undefined, currencyCode: string) {
  const suffix = currencyCode === 'VND' ? '₫' : currencyCode;
  return `${formatDecimal(value, 2)} ${suffix}`;
}

function percent(value: string | null | undefined) {
  if (value === null || value === undefined || String(value).trim() === '') return 'Chưa có cơ sở so sánh';
  return `${formatDecimal(value, 2)}%`;
}

function rowChange(row: SalesBreakdownRow) {
  if (row.comparisonState === 'new') return 'Mới trong kỳ';
  if (row.comparisonState === 'inactive') return 'Không phát sinh kỳ này';
  return percent(row.changePercent);
}

function metricLabel(dimension: SalesBreakdownKey) {
  if (dimension === 'products') return 'Sản lượng';
  if (dimension === 'customers') return 'Số đơn';
  if (dimension === 'customerGroups') return 'Khách · đơn';
  if (dimension === 'channels') return 'Đơn · khách';
  if (dimension === 'productGroups') return 'Số sản phẩm';
  return 'Đơn · khách';
}

function metricValue(row: SalesBreakdownRow, dimension: SalesBreakdownKey) {
  if (dimension === 'products') {
    const unit = row.unit?.name || row.unit?.code || 'ĐVT chưa xác định';
    return `${formatDecimal(row.quantity)} ${unit}`;
  }
  if (dimension === 'customers') return `${formatDecimal(row.documentCount)} đơn`;
  if (dimension === 'customerGroups') return `${formatDecimal(row.customerCount)} khách · ${formatDecimal(row.documentCount)} đơn`;
  if (dimension === 'channels') return `${formatDecimal(row.documentCount)} đơn · ${formatDecimal(row.customerCount)} khách`;
  if (dimension === 'productGroups') return `${formatDecimal(row.productCount)} sản phẩm`;
  return `${formatDecimal(row.documentCount)} đơn · ${formatDecimal(row.customerCount)} khách`;
}

function previousValue(row: SalesBreakdownRow, dimension: SalesBreakdownKey) {
  const revenue = formatMoney(row.previousRevenue, row.currencyCode);
  if (dimension !== 'products') return revenue;
  const unit = row.unit?.name || row.unit?.code || 'ĐVT chưa xác định';
  return `${revenue} · ${formatDecimal(row.previousQuantity)} ${unit}`;
}

type ChartDecimal = Readonly<{ digits: bigint; scale: number }>;

function parseChartDecimal(value: string | null | undefined): ChartDecimal {
  const normalized = String(value ?? '0').trim();
  const match = /^(-?)(\d+)(?:\.(\d+))?$/.exec(normalized);
  if (!match) return Object.freeze({ digits: 0n, scale: 0 });
  const fraction = match[3] ?? '';
  const absolute = BigInt(`${match[2]}${fraction}` || '0');
  return Object.freeze({
    digits: match[1] === '-' ? -absolute : absolute,
    scale: fraction.length,
  });
}

function alignChartDecimal(value: ChartDecimal, scale: number) {
  return value.digits * (10n ** BigInt(scale - value.scale));
}

function chartSeriesPoints(rows: readonly SalesReportingTrendRow[]) {
  const current = rows.map((row) => parseChartDecimal(row.revenue));
  const previous = rows.map((row) => parseChartDecimal(row.previousRevenue));
  const all = [...current, ...previous];
  const scale = Math.max(0, ...all.map((value) => value.scale));
  const aligned = all.map((value) => alignChartDecimal(value, scale));
  const minValue = aligned.reduce((minimum, value) => value < minimum ? value : minimum, aligned[0] ?? 0n);
  const maxValue = aligned.reduce((maximum, value) => value > maximum ? value : maximum, aligned[0] ?? 0n);
  const range = maxValue === minValue ? 1n : maxValue - minValue;

  function points(values: readonly ChartDecimal[]) {
    if (!values.length) return '';
    return values.map((value, index) => {
      const x = values.length === 1 ? 0n : (BigInt(index) * 1000n) / BigInt(values.length - 1);
      const alignedValue = alignChartDecimal(value, scale);
      const y = 10n + (((maxValue - alignedValue) * 280n) / range);
      return `${x},${y}`;
    }).join(' ');
  }

  return Object.freeze({
    current: points(current),
    previous: points(previous),
  });
}

function TrendChart({ currencyCode, rows }: Readonly<{ currencyCode: string; rows: readonly SalesReportingTrendRow[] }>) {
  const points = chartSeriesPoints(rows);
  const latest = rows[rows.length - 1];

  return (
    <article className={styles.trendCard}>
      <div className={styles.trendCardHeading}>
        <div>
          <strong>{currencyCode}</strong>
          <small>{rows.length} ngày có dữ liệu</small>
        </div>
        <span>{latest ? formatMoney(latest.revenue, currencyCode) : '0'}</span>
      </div>
      <svg className={styles.trendChart} viewBox="0 0 1000 300" role="img" aria-label={`Xu hướng doanh thu ${currencyCode}`}>
        <line x1="0" y1="299" x2="1000" y2="299" className={styles.chartAxis} />
        <polyline points={points.previous} className={styles.chartPrevious} />
        <polyline points={points.current} className={styles.chartCurrent} />
      </svg>
      <div className={styles.chartLegend}>
        <span><i className={styles.legendCurrent} /> Kỳ này</span>
        <span><i className={styles.legendPrevious} /> Kỳ trước</span>
      </div>
    </article>
  );
}

function reportingFailureMessage(error?: ApiEnvelope<unknown>['error']) {
  if (error?.code !== 'SALES_REPORT_RECONCILIATION_FAILED') return error?.message || 'Không tải được báo cáo bán hàng.';
  const examples = (error.details?.mismatches ?? []).slice(0, 3).map((item) =>
    `Đơn ${item.orderNumber ?? 'chưa rõ'}: tổng đơn ${item.versionTotal ?? '?'} ${item.currencyCode ?? 'VND'}, cộng dòng ${item.lineTotal ?? '?'} ${item.currencyCode ?? 'VND'}`);
  return [error.message || 'Có đơn bán hàng không khớp tổng tiền.', ...examples].join(' · ');
}

async function requestScopeWarehouses(): Promise<readonly SalesScopeWarehouse[]> {
  const response = await fetch('/api/reporting/sales/warehouses', { method: 'GET', cache: 'no-store' });
  const payload = await response.json().catch(() => null) as ApiEnvelope<readonly SalesScopeWarehouse[]> | null;
  if (!response.ok || !Array.isArray(payload?.data)) throw new Error('Danh sách kho chưa tải được.');
  return payload.data;
}

async function requestReport(filters: Filters): Promise<SalesReportingDashboard> {
  const query = new URLSearchParams();
  if (filters.from) query.set('from', filters.from);
  if (filters.to) query.set('to', filters.to);
  if (filters.warehouseId) query.set('warehouseId', filters.warehouseId);
  if (filters.productGroupId) query.set('productGroupId', filters.productGroupId);
  if (filters.brandId) query.set('brandId', filters.brandId);
  if (filters.customerGroupId) query.set('customerGroupId', filters.customerGroupId);
  if (filters.employeeIds.length) query.set('employeeIds', filters.employeeIds.join(","));
  if (filters.includeZeroProducts) query.set('includeZeroProducts', 'true');
  const serialized = query.toString();
  const response = await fetch(`/api/reporting/sales${serialized ? `?${serialized}` : ''}`, {
    method: 'GET',
    cache: 'no-store',
  });
  const envelope = await response.json().catch(() => ({})) as ApiEnvelope<SalesReportingDashboard>;
  if (!response.ok || !envelope.data) throw new Error(reportingFailureMessage(envelope.error));
  return envelope.data;
}

export function SalesReportingWorkspace() {
  const [draft, setDraft] = useState<Filters>(EMPTY_FILTERS);
  const [applied, setApplied] = useState<Filters>(EMPTY_FILTERS);
  const [report, setReport] = useState<SalesReportingDashboard | null>(null);
  const [scopeWarehouses, setScopeWarehouses] = useState<readonly SalesScopeWarehouse[] | null>(null);
  const [scopeError, setScopeError] = useState('');
  const [activeDimension, setActiveDimension] = useState<SalesBreakdownKey>('customers');
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState('');
  const [analysisSearch, setAnalysisSearch] = useState('');
  const [comparisonFilter, setComparisonFilter] = useState<ComparisonFilter>('all');
  const [selectedRow, setSelectedRow] = useState<SalesBreakdownRow | null>(null);
  const [savedNotice, setSavedNotice] = useState('');

  const load = useCallback(async (filters: Filters, initialize = false) => {
    setBusy(true);
    setError('');
    try {
      const next = await requestReport(filters);
      const canonical = Object.freeze({
        from: next.filters.from,
        to: next.filters.to,
        warehouseId: next.filters.warehouseId ?? '',
        productGroupId: next.filters.productGroupId ?? '',
        brandId: next.filters.brandId ?? '',
        customerGroupId: next.filters.customerGroupId ?? '',
        employeeIds: next.filters.employeeIds ?? [],
        includeZeroProducts: next.filters.includeZeroProducts === true,
      });
      setReport(next);
      setSelectedRow(null);
      // The report already contains the authorized warehouse scope. Avoid a second concurrent DB request.
      setScopeWarehouses(next.scopeWarehouses);
      setScopeError('');
      setApplied(canonical);
      if (initialize) setDraft(canonical);
    } catch (loadError) {
      setError(loadError instanceof Error ? loadError.message : 'Không tải được báo cáo bán hàng.');
      // Keep the independent selector as a fallback only when the initial report fails.
      if (initialize) {
        void requestScopeWarehouses()
          .then((rows) => { setScopeWarehouses(rows); setScopeError(''); })
          .catch(() => setScopeError('Chưa tải được danh sách kho.'));
      }
    } finally {
      setBusy(false);
    }
  }, []);

  // One initial report request supplies both the report and its scoped warehouses.
  useEffect(() => {
    void load(EMPTY_FILTERS, true);
  }, [load]);

  useEffect(() => {
    try {
      const raw = window.localStorage.getItem(SAVED_VIEW_KEY);
      if (!raw) return;
      const saved = JSON.parse(raw) as {
        dimension?: unknown;
        analysisSearch?: unknown;
        comparisonFilter?: unknown;
      };
      if (isBreakdownKey(saved.dimension)) setActiveDimension(saved.dimension);
      if (typeof saved.analysisSearch === 'string') setAnalysisSearch(saved.analysisSearch.slice(0, 80));
      if (isComparisonFilter(saved.comparisonFilter)) setComparisonFilter(saved.comparisonFilter);
    } catch {
      window.localStorage.removeItem(SAVED_VIEW_KEY);
    }
  }, []);

  function applyFilters(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void load(draft);
  }

  function resetFilters() {
    setDraft(EMPTY_FILTERS);
    setAnalysisSearch('');
    setComparisonFilter('all');
    setSelectedRow(null);
    void load(EMPTY_FILTERS, true);
  }

  function applyPreset(key: (typeof PERIOD_PRESETS)[number]['key']) {
    const range = presetRange(key);
    const next = Object.freeze({ ...draft, ...range });
    setDraft(next);
    void load(next);
  }

  function changeDimension(value: string) {
    if (!isBreakdownKey(value)) return;
    setActiveDimension(value);
    setComparisonFilter('all');
    setSelectedRow(null);
  }

  function saveView() {
    window.localStorage.setItem(SAVED_VIEW_KEY, JSON.stringify({
      dimension: activeDimension,
      analysisSearch,
      comparisonFilter,
    }));
    setSavedNotice('Đã lưu chế độ xem trên thiết bị này');
    window.setTimeout(() => setSavedNotice(''), 2200);
  }

  const selectedDimension = DIMENSIONS.find((item) => item.key === activeDimension) ?? DIMENSIONS[0];
  const rows = report?.breakdowns[activeDimension] ?? [];
  const revenueRows = report?.summary.revenues ?? [];
  const warehouses = scopeWarehouses ?? report?.scopeWarehouses ?? [];
  const previousPeriod = report?.comparison.previous;
  const warnings = report?.dataQuality.warnings ?? [];
  const productGroupOptions = report?.classification.options.productGroups ?? [];
  const brandOptions = report?.classification.options.brands ?? [];
  const customerGroupOptions = report?.classification.options.customerGroups ?? [];
  const employeeOptions = report?.employeeOptions ?? [];
  const employeeChoices = [
    ...employeeOptions,
    ...draft.employeeIds.filter((id) => !employeeOptions.some((employee) => employee.id === id))
      .map((id) => ({ id, code: null, name: 'Nhân viên đã chọn không phát sinh trong kỳ' })),
  ];
  const totals = report?.breakdownTotals[activeDimension] ?? [];
  const filteredRows = useMemo(() => {
    const needle = analysisSearch.trim().toLocaleLowerCase('vi');
    return rows.filter((row) => {
      if (comparisonFilter !== 'all' && row.comparisonState !== comparisonFilter) return false;
      if (!needle) return true;
      return [row.code, row.name].filter(Boolean).some((value) => String(value).toLocaleLowerCase('vi').includes(needle));
    });
  }, [rows, analysisSearch, comparisonFilter]);
  const visibleTotals = totals;
  const trendSeries = useMemo(() => {
    const grouped = new Map<string, SalesReportingTrendRow[]>();
    for (const row of report?.dailyTrend ?? []) {
      const bucket = grouped.get(row.currencyCode) ?? [];
      bucket.push(row);
      grouped.set(row.currencyCode, bucket);
    }
    return Array.from(grouped.entries()).map(([currencyCode, values]) => ({ currencyCode, rows: values }));
  }, [report?.dailyTrend]);

  const periodDescription = useMemo(() => {
    if (!applied.from || !applied.to) return 'Tháng hiện tại · giờ Việt Nam';
    return `${applied.from} → ${applied.to}`;
  }, [applied.from, applied.to]);

  const actions = (
    <div className={styles.headerActions}>
      <SalesReportingExportDialog
        dimension={activeDimension}
        filters={applied}
        disabled={busy || !report}
      />
      <Link prefetch={false} className={styles.headerLink} href="/sales/sales-orders">Mở đơn bán hàng</Link>
      <Link prefetch={false} className={styles.headerLink} href="/sales/gross-margin">Xem báo cáo lãi gộp</Link>
    </div>
  );

  return (
    <AppShell
      kicker="Bán hàng · Báo cáo"
      title="Báo cáo bán hàng"
      subtitle="Theo dõi doanh thu, đơn đã chốt, khách mua và sản lượng theo đúng kỳ và phạm vi kho được cấp."
      actions={actions}
    >
      <div className={styles.workspace} data-testid="sales-reporting-workspace" aria-busy={busy}>
        <form className={styles.filters} onSubmit={applyFilters} aria-label="Bộ lọc Báo cáo bán hàng">
          <div className={styles.filterToolbar}>
            <label className={styles.filterControl}>
              <span>Kỳ nhanh</span>
              <select
                defaultValue=""
                disabled={busy}
                onChange={(event) => {
                  const key = event.currentTarget.value as (typeof PERIOD_PRESETS)[number]['key'];
                  if (PERIOD_PRESETS.some((preset) => preset.key === key)) applyPreset(key);
                  event.currentTarget.selectedIndex = 0;
                }}
              >
                <option value="">Chọn kỳ</option>
                {PERIOD_PRESETS.map((preset) => <option key={preset.key} value={preset.key}>{preset.label}</option>)}
              </select>
            </label>

            <label className={styles.filterControl}>
              <span>Từ ngày</span>
              <input
                type="date"
                value={draft.from}
                disabled={busy}
                onChange={(event) => setDraft((current) => ({ ...current, from: event.target.value }))}
              />
            </label>

            <label className={styles.filterControl}>
              <span>Đến ngày</span>
              <input
                type="date"
                value={draft.to}
                disabled={busy}
                onChange={(event) => setDraft((current) => ({ ...current, to: event.target.value }))}
              />
            </label>

            <label className={`${styles.filterControl} ${styles.warehouseControl}`}>
              <span>Kho</span>
              <select
                value={draft.warehouseId}
                disabled={busy}
                onChange={(event) => setDraft((current) => ({ ...current, warehouseId: event.target.value }))}
              >
                <option value="">Tất cả kho</option>
                {warehouses.map((warehouse) => (
                  <option key={warehouse.warehouseId} value={warehouse.warehouseId}>
                    {warehouse.warehouseCode} — {warehouse.warehouseName}
                  </option>
                ))}
              </select>
              {scopeError && warehouses.length === 0 ? <small role="status">{scopeError}</small> : null}
            </label>

            <label className={`${styles.filterControl} ${styles.dimensionControl}`}>
              <span>Chiều phân tích</span>
              <select value={activeDimension} onChange={(event) => changeDimension(event.target.value)}>
                {DIMENSIONS.map((item) => <option key={item.key} value={item.key}>{item.label}</option>)}
              </select>
            </label>

            {activeDimension === 'customers' ? (
              <label className={`${styles.filterControl} ${styles.groupControl}`}>
                <span>Nhóm khách</span>
                <select
                  value={draft.customerGroupId}
                  disabled={busy}
                  onChange={(event) => setDraft((current) => ({ ...current, customerGroupId: event.target.value }))}
                >
                  <option value="">Tất cả nhóm khách hàng</option>
                  {customerGroupOptions.map((group) => (
                    <option key={group.id} value={group.id}>{[group.code, group.name].filter(Boolean).join(' — ')}</option>
                  ))}
                </select>
              </label>
            ) : null}

            {activeDimension === 'products' ? (
              <>
                <label className={`${styles.filterControl} ${styles.groupControl}`}>
                  <span>Loại sản phẩm</span>
                  <select
                    value={draft.productGroupId}
                    disabled={busy}
                    onChange={(event) => setDraft((current) => ({ ...current, productGroupId: event.target.value }))}
                  >
                    <option value="">Tất cả loại sản phẩm</option>
                    {productGroupOptions.map((group) => (
                      <option key={group.id} value={group.id}>{[group.code, group.name].filter(Boolean).join(' — ')}</option>
                    ))}
                  </select>
                </label>
                <label className={`${styles.filterControl} ${styles.groupControl}`}>
                  <span>Nhãn hàng</span>
                  <select
                    value={draft.brandId}
                    disabled={busy}
                    onChange={(event) => setDraft((current) => ({ ...current, brandId: event.target.value }))}
                  >
                    <option value="">Tất cả nhãn hàng</option>
                    {brandOptions.map((brand) => (
                      <option key={brand.id} value={brand.id}>{[brand.code, brand.name].filter(Boolean).join(' — ')}</option>
                    ))}
                  </select>
                </label>
                <label className={styles.zeroProductInline}>
                  <input
                    type="checkbox"
                    checked={draft.includeZeroProducts}
                    disabled={busy}
                    onChange={(event) => setDraft((current) => ({ ...current, includeZeroProducts: event.target.checked }))}
                  />
                  <span>Hiện mã không phát sinh</span>
                </label>
              </>
            ) : null}


            <label className={`${styles.filterControl} ${styles.comparisonControl}`}>
              <span>So với kỳ trước</span>
              <select value={comparisonFilter} onChange={(event) => setComparisonFilter(event.target.value as ComparisonFilter)}>
                <option value="all">Tất cả</option>
                <option value="comparable">Có thể so sánh</option>
                <option value="new">Mới trong kỳ</option>
                <option value="inactive">Không phát sinh kỳ này</option>
              </select>
            </label>

            <label className={`${styles.filterControl} ${styles.searchControl}`}>
              <span>Tìm trong danh sách</span>
              <input
                type="search"
                value={analysisSearch}
                placeholder={`Mã hoặc tên ${selectedDimension.label.toLowerCase()}`}
                onChange={(event) => setAnalysisSearch(event.target.value.slice(0, 80))}
              />
            </label>

            <div className={styles.filterActions}>
              <button type="button" className={styles.secondaryButton} onClick={resetFilters} disabled={busy}>Xóa lọc</button>
              <button type="submit" className={styles.primaryButton} disabled={busy}>{busy ? 'Đang cập nhật…' : 'Áp dụng'}</button>
            </div>
          </div>
          <details className={styles.employeeFilter}>
            <summary>Nhân viên bán hàng · {draft.employeeIds.length ? `Đã chọn ${draft.employeeIds.length}` : 'Tất cả'}</summary>
            <div className={styles.employeeFilterBody}>
              <button type="button" className={styles.secondaryButton} disabled={busy || !draft.employeeIds.length}
                onClick={() => setDraft((current) => ({ ...current, employeeIds: [] }))}>Bỏ chọn tất cả</button>
              <div className={styles.employeeChoices} role="group" aria-label="Lọc theo nhân viên hưởng doanh số">
                {employeeChoices.map((employee) => (
                  <label key={employee.id}>
                    <input type="checkbox" checked={draft.employeeIds.includes(employee.id)}
                      disabled={busy || (draft.employeeIds.length >= 50 && !draft.employeeIds.includes(employee.id))}
                      onChange={(event) => {
                        const checked = event.target.checked;
                        setDraft((current) => ({ ...current, employeeIds: checked
                          ? [...current.employeeIds, employee.id] : current.employeeIds.filter((id) => id !== employee.id) }));
                      }} />
                    {[employee.code, employee.name].filter(Boolean).join(' — ')}
                  </label>
                ))}
                {!employeeChoices.length ? <span>Chưa có nhân viên phát sinh doanh số trong kỳ.</span> : null}
              </div>
              <small>Chọn tối đa 50 nhân viên rồi bấm Áp dụng. Báo cáo và file xuất dùng cùng bộ lọc.</small>
            </div>
          </details>
          <div className={styles.filterFooter}>
            <span>{periodDescription}{applied.employeeIds.length ? ` · ${applied.employeeIds.length} nhân viên` : ''}</span>
            <button type="button" onClick={saveView}>Lưu chế độ xem</button>
            {savedNotice ? <span className={styles.savedNotice} role="status">{savedNotice}</span> : null}
          </div>
        </form>

        {error ? <div className={styles.error} role="alert">{error}</div> : null}
        {busy && !report ? <div className={styles.loading}>Đang tải báo cáo bán hàng…</div> : null}

        {report ? (
          <>
            <section className={styles.summaryGrid} aria-label="Tổng hợp bán hàng">
              <article className={styles.revenueCard}>
                <span className={styles.cardLabel}>Doanh thu</span>
                {revenueRows.length ? revenueRows.map((row) => (
                  <div className={styles.revenueLine} key={row.currencyCode}>
                    <strong>{formatMoney(row.revenue, row.currencyCode)}</strong>
                    <small>Kỳ trước {formatMoney(row.previousRevenue, row.currencyCode)} · {percent(row.changePercent)}</small>
                  </div>
                )) : <strong className={styles.cardValue}>0</strong>}
              </article>
              <article>
                <span className={styles.cardLabel}>Đơn đã chốt</span>
                <strong className={styles.cardValue}>{formatDecimal(report.summary.effectiveOrderCount)}</strong>
              </article>
              <article>
                <span className={styles.cardLabel}>Khách mua</span>
                <strong className={styles.cardValue}>{formatDecimal(report.summary.buyerCount)}</strong>
              </article>
              <article>
                <span className={styles.cardLabel}>Mặt hàng đã bán</span>
                <strong className={styles.cardValue}>{formatDecimal(report.summary.soldProductCount)}</strong>
              </article>
            </section>

            <div className={styles.mainGrid}>
              <section className={`${styles.panel} ${styles.analysisPanel}`} aria-label={`Chi tiết ${selectedDimension.label.toLowerCase()}`}>
                <div className={styles.panelHeading}>
                  <div>
                    <h2>Chi tiết {selectedDimension.label.toLowerCase()}</h2>
                    <small>{filteredRows.length} dòng đang hiển thị</small>
                  </div>
                  <div className={styles.statusStrip}>
                    <span className={report.reconciliation.ok ? styles.okBadge : styles.attentionBadge}>
                      Đối soát: {report.reconciliation.ok ? 'Đã khớp' : 'Cần kiểm tra'}
                    </span>
                    <span className={styles.statusBadge} title={`Đã kiểm ${formatDecimal(report.reconciliation.checkedOrderCount)} đơn · Chênh lệch ${formatDecimal(report.reconciliation.mismatchCount)}`}>
                      {formatDecimal(report.reconciliation.mismatchCount)} chênh lệch
                    </span>
                    {warnings.length ? (
                      <details className={styles.warningDetails}>
                        <summary>{warnings.length} cảnh báo</summary>
                        <ul>{warnings.map((warning) => <li key={warning}>{warning}</li>)}</ul>
                      </details>
                    ) : <span className={styles.okBadge}>Dữ liệu ổn</span>}
                  </div>
                </div>

                <div className={styles.analysisTableWrap}>
                  <table>
                    <thead>
                      <tr>
                        <BusinessTableSequenceHeader />
                        <th>{selectedDimension.label}</th>
                        <th>Doanh thu</th>
                        <th>{metricLabel(activeDimension)}</th>
                        <th>Tỷ trọng</th>
                        <th>Kỳ trước</th>
                        <th>Thay đổi</th>
                        <th>Chi tiết</th>
                      </tr>
                    </thead>
                    <tbody>
                      {filteredRows.map((row, rowIndex) => (
                        <tr key={`${activeDimension}-${row.id ?? row.code ?? row.name}-${row.currencyCode}-${row.unit?.id ?? row.unit?.code ?? ''}`}>
                          <BusinessTableSequenceCell rowIndex={rowIndex} />
                          <td>
                            <strong>{row.name}</strong>
                            <small>{[row.code, row.currencyCode].filter(Boolean).join(' · ')}</small>
                          </td>
                          <td>{formatMoney(row.revenue, row.currencyCode)}</td>
                          <td>{metricValue(row, activeDimension)}</td>
                          <td>{percent(row.sharePercent)}</td>
                          <td>{previousValue(row, activeDimension)}</td>
                          <td><span className={styles.changeBadge}>{rowChange(row)}</span></td>
                          <td>
                            <button type="button" className={styles.detailButton} onClick={() => setSelectedRow(row)}>Xem</button>
                          </td>
                        </tr>
                      ))}
                      {!busy && filteredRows.length === 0 ? (
                        <tr><td colSpan={8} className={styles.empty}>
                          {rows.length ? 'Không có dòng nào khớp bộ lọc phân tích.' : 'Không có dữ liệu cho chiều phân tích này trong kỳ.'}
                        </td></tr>
                      ) : null}
                    </tbody>
                    {visibleTotals.length ? (
                      <tfoot>
                        {visibleTotals.map((row) => (
                          <tr className={styles.totalRow} key={`total-${activeDimension}-${row.currencyCode}-${row.unit?.id ?? row.unit?.code ?? ''}`}>
                            <td aria-hidden="true" />
                            <td><strong>{row.name}</strong><small>{row.currencyCode}</small></td>
                            <td><strong>{formatMoney(row.revenue, row.currencyCode)}</strong></td>
                            <td><strong>{metricValue(row, activeDimension)}</strong></td>
                            <td>{percent(row.sharePercent)}</td>
                            <td>{previousValue(row, activeDimension)}</td>
                            <td><span className={styles.changeBadge}>{rowChange(row)}</span></td>
                            <td>—</td>
                          </tr>
                        ))}
                      </tfoot>
                    ) : null}
                  </table>
                </div>

                {selectedRow ? (
                  <aside className={styles.detailPanel} aria-label={`Chi tiết ${selectedDimension.label.toLowerCase()}`}>
                    <div className={styles.detailHeading}>
                      <div>
                        <p className={styles.eyebrow}>Chi tiết</p>
                        <h3>{selectedRow.name}</h3>
                        <small>{[selectedRow.code, selectedRow.currencyCode].filter(Boolean).join(' · ')}</small>
                      </div>
                      <button type="button" onClick={() => setSelectedRow(null)} aria-label="Đóng chi tiết">Đóng</button>
                    </div>
                    <dl className={styles.detailGrid}>
                      <div><dt>Doanh thu</dt><dd>{formatMoney(selectedRow.revenue, selectedRow.currencyCode)}</dd></div>
                      <div><dt>Kỳ trước</dt><dd>{formatMoney(selectedRow.previousRevenue, selectedRow.currencyCode)}</dd></div>
                      <div><dt>Thay đổi</dt><dd>{rowChange(selectedRow)}</dd></div>
                      <div><dt>Tỷ trọng</dt><dd>{percent(selectedRow.sharePercent)}</dd></div>
                      <div><dt>Số đơn</dt><dd>{formatDecimal(selectedRow.documentCount)}</dd></div>
                      <div><dt>Số khách</dt><dd>{formatDecimal(selectedRow.customerCount)}</dd></div>
                      <div><dt>Số sản phẩm</dt><dd>{formatDecimal(selectedRow.productCount)}</dd></div>
                      <div><dt>Sản lượng</dt><dd>{formatDecimal(selectedRow.quantity)} {selectedRow.unit?.name || selectedRow.unit?.code || ''}</dd></div>
                    </dl>
                  </aside>
                ) : null}
              </section>

              <section className={`${styles.panel} ${styles.trendPanel}`} aria-labelledby="sales-trend-title">
                <div className={styles.panelHeading}>
                  <div>
                    <h2 id="sales-trend-title">Doanh thu theo ngày</h2>
                    <small>{previousPeriod ? `Kỳ trước ${previousPeriod.from} → ${previousPeriod.to}` : 'Giữ riêng từng loại tiền'}</small>
                  </div>
                </div>

                {trendSeries.length ? (
                  <div className={styles.trendGrid}>
                    {trendSeries.map((series) => (
                      <TrendChart key={series.currencyCode} currencyCode={series.currencyCode} rows={series.rows} />
                    ))}
                  </div>
                ) : <p className={styles.goodState}>Không có doanh thu theo ngày trong kỳ.</p>}

                <div className={styles.trendTableWrap}>
                  <table>
                    <thead>
                      <tr>
                        <BusinessTableSequenceHeader />
                        <th>Ngày</th>
                        <th>Tiền tệ</th>
                        <th>Doanh thu</th>
                        <th>Doanh thu kỳ trước</th>
                        <th>Thay đổi</th>
                      </tr>
                    </thead>
                    <tbody>
                      {report.dailyTrend.map((row, rowIndex) => (
                        <tr key={`${row.businessDate}-${row.currencyCode}`}>
                          <BusinessTableSequenceCell rowIndex={rowIndex} />
                          <td>{row.businessDate}</td>
                          <td>{row.currencyCode}</td>
                          <td>{formatMoney(row.revenue, row.currencyCode)}</td>
                          <td>{formatMoney(row.previousRevenue, row.currencyCode)}</td>
                          <td>{percent(row.changePercent)}</td>
                        </tr>
                      ))}
                      {!busy && !report.dailyTrend.length ? (
                        <tr><td colSpan={6} className={styles.empty}>Không có doanh thu theo ngày trong kỳ.</td></tr>
                      ) : null}
                    </tbody>
                  </table>
                </div>
              </section>
            </div>

            <p className={styles.lineage}>
              Số liệu lấy từ đơn bán hàng hiệu lực và các ảnh chụp nghiệp vụ đã lưu khi xác nhận. Báo cáo chỉ dùng phạm vi kho tài khoản hiện tại được cấp.
            </p>
          </>
        ) : null}
      </div>
    </AppShell>
  );
}
