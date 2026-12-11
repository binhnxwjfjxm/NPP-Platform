'use client';

import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Customer, CustomerAddress } from '../../../lib/customer-types';
import type { Product, ProductVariant } from '../../../lib/product-types';
import type { Warehouse } from '../../../lib/organization-types';
import { pricingPolicyLabel, pricingResolutionReasonLabel } from '../../../lib/business-language';
import { MIN_PRODUCT_SEARCH_LENGTH } from '../../../lib/product-search-contract';
import { BusinessSequenceNumber } from '../../components/business-table-sequence';
import type {
  SalesOrder,
  SalesOrderCollectionPolicy,
  SalesOrderCustomerMode,
  SalesOrderDeliveryChoice,
  SalesOrderDeliveryExecutionMode,
  SalesOrderDocumentDiscountMode,
  SalesOrderDraftPayload,
  SalesOrderEntrySettings,
  SalesOrderEntrySettingsUpdate,
  SalesOrderLineDiscountMode,
  SalesOrderPriceSelectionMode,
  SalesOrderSkuSearchOption,
  SalesOrderSkuSearchPreview,
  SalesOrderTaxMode,
  SalesOrderVersion,
  SalesPriceResolution,
  SalesPriceStep,
} from '../../../lib/sales-order-types';
import {
  apiRequest,
  draftRecoveryTarget,
  mutationKey,
  SalesOrderUiError,
} from './sales-order-ui';
import styles from './sales-orders.module.css';
import SalesOrderComboEditor from './SalesOrderComboEditor';
import type { ComboDraft, ComboOrderContext, ComboQuote, ComboSaleSearchOption } from '../../../lib/sales-order-combo-types';
import { initialComboDrafts, currentComboQuote, comboContextKey } from '../../../lib/sales-order-combo-types';

export type SalesOrderFormMode = 'create' | 'draft' | 'amendment' | 'manual-edit';

const SEARCH_DELAY_MS = 0;
const SEARCH_PAGE_SIZE = 30;
const REPRICE_DELAY_MS = 320;
const REPRICE_CONCURRENCY = 4;
const SCALE = 1_000_000n;
const HUNDRED = 100n * SCALE;

type LineDraft = {
  clientLineId: string;
  productId: string | null;
  variantId: string;
  sku: string;
  name: string;
  unitCode: string;
  conversionToBase: string;
  quantity: string;
  taxMode: SalesOrderTaxMode;
  taxRate: string;
  baseUnitPriceMinor: string;
  systemUnitPriceMinor: string;
  manualUnitPriceMinor: string;
  // Authoritative final price from the persisted line, until an explicit pricing change.
  savedUnitPriceMinor: string | null;
  resetManualPrice?: boolean;
  discountMode: SalesOrderLineDiscountMode;
  discountValue: string;
  pricingFingerprint: string;
  priceSteps: SalesPriceStep[];
  resolvingPrice: boolean;
  priceError: string | null;
  pricingErrorCode: string | null;
};

type LineVariantChoiceState = {
  options: ProductVariant[];
  loading: boolean;
  loaded: boolean;
  error: string | null;
};

type QuickCustomerDraft = {
  code: string;
  name: string;
  phone: string;
  addressLine1: string;
};

type Props = {
  mode: SalesOrderFormMode;
  orderId?: string;
  orderRevision?: string;
  version?: SalesOrderVersion | null;
  customers: Customer[];
  warehouses: Warehouse[];
  products: Product[];
  canConfirm: boolean;
  comboPreviewEnabled?: boolean;
  comboSalesEnabled?: boolean;
  canQuickCreateCustomer: boolean;
  canPriceOverride: boolean;
  canDiscountOverride: boolean;
  onClose: () => void;
  onSaved: (order: SalesOrder) => void;
  onError: (message: string) => void;
};

type EstimatedLine = {
  gross: bigint;
  discount: bigint;
  tax: bigint;
  total: bigint;
};

function parseScaled(value: string, allowZero = true): bigint | null {
  const normalized = String(value ?? '').trim();
  const match = /^(0|[1-9]\d{0,18})(?:\.(\d{1,6}))?$/.exec(normalized);
  if (!match) return null;
  const scaled = BigInt(match[1]) * SCALE + BigInt((match[2] ?? '').padEnd(6, '0'));
  return !allowZero && scaled === 0n ? null : scaled;
}

export function compactQuantity(value: string | number | null | undefined): string {
  const normalized = String(value ?? '').trim();
  if (!/^(?:0|[1-9]\d*)(?:\.\d+)?$/.test(normalized)) return normalized;
  const [whole, fraction = ''] = normalized.split('.');
  const compactFraction = fraction.replace(/0+$/, '');
  return compactFraction ? `${whole}.${compactFraction}` : whole;
}

function formatScaledQuantity(value: bigint): string {
  const whole = value / SCALE;
  const fraction = String(value % SCALE).padStart(6, '0').replace(/0+$/, '');
  return fraction ? `${whole}.${fraction}` : whole.toString();
}

function stepQuantity(value: string, direction: -1 | 1): string {
  const current = parseScaled(compactQuantity(value), false);
  if (current === null) return direction > 0 ? '1' : compactQuantity(value);
  const next = current + BigInt(direction) * SCALE;
  return next > 0n ? formatScaledQuantity(next) : compactQuantity(value);
}

function halfUp(numerator: bigint, denominator: bigint): bigint {
  return (numerator + denominator / 2n) / denominator;
}

function vnd(value: string | bigint): string {
  try {
    return `${new Intl.NumberFormat('vi-VN').format(BigInt(value))} ₫`;
  } catch {
    return '—';
  }
}

export function formatVndInput(value: string | null | undefined): string {
  const digits = String(value ?? '').replace(/\D/g, '').replace(/^0+(?=\d)/, '');
  return digits ? digits.replace(/\B(?=(\d{3})+(?!\d))/g, '.') : '';
}

function normalizedPhone(value: string | null | undefined): string {
  return String(value ?? '').replace(/[^0-9+]/g, '').trim();
}

function autoCustomerCode(): string {
  return `KH${Date.now().toString(36).toUpperCase()}`.slice(0, 64);
}

function resolutionFingerprint(steps: SalesPriceStep[]): string {
  return steps.find((step) => step.kind === 'RESOLUTION')?.resolutionFingerprint ?? '';
}

function versionDeliveryAddressLine1(version?: SalesOrderVersion | null): string {
  if (version?.customerAddressId) return '';
  const value = version?.customerAddress?.addressLine1;
  return typeof value === 'string' ? value : '';
}

function versionLines(version: SalesOrderVersion | null | undefined, mode: SalesOrderFormMode): LineDraft[] {
  const documentDiscountActive = version?.documentDiscountMode !== 'NONE'
    && (parseScaled(version?.documentDiscountValue ?? '0', true) ?? 0n) > 0n;
  const comboLineIds = new Set(version?.comboGroups?.flatMap(group => group.components.map(component => component.lineId)) ?? []);
  return [...(version?.lines ?? [])].filter(line => !comboLineIds.has(line.id)).reverse().map((line) => ({
    clientLineId: line.id,
    productId: null,
    variantId: line.variantId,
    sku: line.sku,
    name: line.itemName,
    unitCode: line.unitCode,
    conversionToBase: line.conversionToBase,
    quantity: compactQuantity(line.quantity),
    taxMode: line.taxMode,
    taxRate: line.taxRate,
    // The normalizer represents absent legacy snapshots as ''. Do not confuse
    // a saved manual price with a missing system quote (including manual zero).
    baseUnitPriceMinor: line.baseUnitPrice || '',
    systemUnitPriceMinor: line.systemUnitPrice || (line.priceSource !== 'MANUAL_OVERRIDE' ? line.unitPrice : ''),
    manualUnitPriceMinor: line.priceSource === 'MANUAL_OVERRIDE' ? line.unitPrice : '',
    savedUnitPriceMinor: mode !== 'create' && /^\d+$/.test(line.unitPrice) ? line.unitPrice : null,
    resetManualPrice: false,
    discountMode: documentDiscountActive ? 'TOTAL_AMOUNT' : line.discountMode,
    discountValue: documentDiscountActive ? '0' : line.discountValue,
    pricingFingerprint: resolutionFingerprint(line.pricingTrace ?? []),
    priceSteps: line.pricingTrace ?? [],
    resolvingPrice: false,
    priceError: null,
    pricingErrorCode: null,
  }));
}

function finalUnitPrice(line: LineDraft): string {
  return line.manualUnitPriceMinor.trim() || (line.resetManualPrice
    ? line.systemUnitPriceMinor : (line.savedUnitPriceMinor ?? line.systemUnitPriceMinor));
}

function hasValidManualPrice(line: LineDraft): boolean {
  return /^\d+$/.test(line.manualUnitPriceMinor.trim());
}

// A zero is a legitimate price only when it was resolved or explicitly entered.
// The initial placeholder '0' while waiting for Công Ty is never a verified price.
function hasConfirmedLinePrice(line: LineDraft): boolean {
  if (line.resolvingPrice) return false;
  if (line.pricingErrorCode === 'BASE_PRICE_NOT_FOUND' && hasValidManualPrice(line)) return true;
  return !line.priceError && /^\d+$/.test(finalUnitPrice(line)) && Boolean(
    line.pricingFingerprint || line.savedUnitPriceMinor !== null,
  );
}

function automaticPriceText(line: LineDraft, value: string): string {
  if (line.resolvingPrice) return 'Đang tính…';
  if ((!line.pricingFingerprint && line.savedUnitPriceMinor === null) || !/^\d+$/.test(value)) return 'Chưa có';
  return vnd(value);
}

function pricingErrorDetails(error: unknown): { code: string | null; message: string } {
  if (error instanceof SalesOrderUiError && error.code === 'BASE_PRICE_NOT_FOUND') {
    return {
      code: error.code,
      message: 'Chưa có giá Công Ty. Nhập giá bán cho dòng này để tiếp tục.',
    };
  }
  return {
    code: error instanceof SalesOrderUiError ? error.code : null,
    message: error instanceof Error ? error.message : 'Không phân giải được giá',
  };
}

function grossMinor(line: LineDraft): bigint {
  const quantity = parseScaled(line.quantity, false) ?? 0n;
  const price = /^\d+$/.test(finalUnitPrice(line)) ? BigInt(finalUnitPrice(line)) : 0n;
  return halfUp(quantity * price, SCALE);
}

function lineDiscountMinor(line: LineDraft): bigint | null {
  const gross = grossMinor(line);
  const quantity = parseScaled(line.quantity, false);
  const scaled = parseScaled(line.discountValue || '0', true);
  if (scaled === null || quantity === null) return null;
  let discount: bigint;
  if (line.discountMode === 'PERCENT') {
    if (scaled > HUNDRED) return null;
    discount = halfUp(gross * scaled, HUNDRED);
  } else {
    if (scaled % SCALE !== 0n) return null;
    const money = scaled / SCALE;
    discount = line.discountMode === 'PER_UNIT'
      ? halfUp(quantity * money, SCALE)
      : money;
  }
  return discount <= gross ? discount : null;
}

function discountValueText(line: LineDraft): string {
  const value = line.discountValue || '0';
  if (line.discountMode === 'PERCENT') return `${value}%`;
  return line.discountMode === 'PER_UNIT' ? `${vnd(value)} / ĐVT` : vnd(value);
}

function documentDiscountTarget(
  mode: SalesOrderDocumentDiscountMode,
  valueText: string,
  gross: bigint,
): bigint | null {
  const scaled = parseScaled(valueText || '0', true);
  if (scaled === null) return null;
  if (mode === 'NONE') return scaled === 0n ? 0n : null;
  if (mode === 'PERCENT') {
    if (scaled > HUNDRED) return null;
    return halfUp(gross * scaled, HUNDRED);
  }
  if (scaled % SCALE !== 0n) return null;
  return scaled / SCALE;
}

function largestRemainder(gross: bigint[], target: bigint): bigint[] | null {
  const total = gross.reduce((sum, value) => sum + value, 0n);
  if (target < 0n || target > total) return null;
  const allocations = gross.map(() => 0n);
  if (target === 0n || total === 0n) return allocations;
  const ranked = gross
    .map((value, index) => {
      if (value <= 0n) return null;
      const numerator = value * target;
      const floor = numerator / total;
      allocations[index] = floor;
      return { index, remainder: numerator % total };
    })
    .filter((value): value is { index: number; remainder: bigint } => value !== null)
    .sort((left, right) => left.remainder === right.remainder
      ? left.index - right.index
      : left.remainder > right.remainder ? -1 : 1);
  let remaining = target - allocations.reduce((sum, value) => sum + value, 0n);
  for (const item of ranked) {
    if (remaining === 0n) break;
    if (allocations[item.index] < gross[item.index]) {
      allocations[item.index] += 1n;
      remaining -= 1n;
    }
  }
  return remaining === 0n ? allocations : null;
}

function estimateLine(line: LineDraft, discount: bigint): EstimatedLine {
  const gross = grossMinor(line);
  const discounted = gross > discount ? gross - discount : 0n;
  const taxRate = parseScaled(line.taxRate || '0', true) ?? 0n;
  const tax = line.taxMode === 'INCLUSIVE'
    ? (taxRate === 0n ? 0n : halfUp(discounted * taxRate, HUNDRED + taxRate))
    : halfUp(discounted * taxRate, HUNDRED);
  return {
    gross,
    discount,
    tax,
    total: line.taxMode === 'INCLUSIVE' ? discounted : discounted + tax,
  };
}

function pricingLabel(step: SalesPriceStep): string {
  if (step.kind === 'RESOLUTION') return 'Chi tiết hình thành giá';
  if (step.kind === 'BASE') return step.priceListCode ? `Giá nền · ${step.priceListCode}` : 'Giá nền';
  if (step.kind === 'SAVED_LINE_PRICE') return 'Giá đã lưu';
  if (step.kind === 'HISTORY_REFERENCE') return 'Giá lần mua trước';
  if (step.kind === 'MANUAL_OVERRIDE') return 'Giá điều chỉnh thủ công';
  if (step.kind === 'SKIPPED') {
    const reason = pricingResolutionReasonLabel(step.reason);
    return `Không áp dụng${step.priceListCode ? ` · ${step.priceListCode}` : ''}${reason ? ` · ${reason}` : ''}`;
  }
  const adjustment = {
    FIXED_PRICE: 'Giá cố định',
    PERCENT_DISCOUNT: 'Giảm %',
    AMOUNT_DISCOUNT: 'Giảm tiền',
    PERCENT_MARKUP: 'Tăng %',
    AMOUNT_MARKUP: 'Tăng tiền',
  }[step.adjustmentType ?? ''] ?? 'Điều chỉnh';
  return `${pricingPolicyLabel(step.priceListCode, step.priceListType)} · ${adjustment}`;
}

function searchPriceText(option: SalesOrderSkuSearchOption): string {
  if (option.pricePreview.status === 'PENDING') return 'Đang tính giá…';
  if (option.pricePreview.status === 'RESOLVED' && option.pricePreview.unitPriceMinor !== null) {
    return vnd(option.pricePreview.unitPriceMinor);
  }
  return option.pricePreview.status === 'MISSING' ? 'Chưa có giá' : 'Chưa tính được giá';
}

function compactInventoryQuantity(value: string | null | undefined): string {
  const normalized = String(value ?? '').trim();
  if (!/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(normalized)) return normalized;
  const negative = normalized.startsWith('-');
  const unsigned = negative ? normalized.slice(1) : normalized;
  const [whole, fraction = ''] = unsigned.split('.');
  const compactFraction = fraction.replace(/0+$/, '');
  const compact = compactFraction ? `${whole}.${compactFraction}` : whole;
  return negative && compact !== '0' ? `-${compact}` : compact;
}

function wholeInventoryQuantity(value: string | null | undefined): bigint | null {
  const compact = compactInventoryQuantity(value);
  return /^\d+$/.test(compact) ? BigInt(compact) : null;
}

export function formatInventoryQuantity(
  preview: SalesOrderSkuSearchOption['inventoryPreview'],
  quantity: string | null | undefined,
): string {
  const compact = compactInventoryQuantity(quantity);
  const baseUnitName = preview.unitName?.trim() ?? '';
  const packageUnitName = preview.packageUnitName?.trim() ?? '';
  const baseQuantity = wholeInventoryQuantity(quantity);
  const packageConversion = wholeInventoryQuantity(preview.packageConversionToBase);
  const distinctUnitNames = packageUnitName
    && baseUnitName
    && packageUnitName.toLocaleLowerCase('vi-VN') !== baseUnitName.toLocaleLowerCase('vi-VN');

  if (baseQuantity !== null && packageConversion !== null && packageConversion > 1n && distinctUnitNames) {
    const packageQuantity = baseQuantity / packageConversion;
    const remainder = baseQuantity % packageConversion;
    if (packageQuantity > 0n && remainder > 0n) {
      return `${packageQuantity} ${packageUnitName} + ${remainder} ${baseUnitName}`;
    }
    if (packageQuantity > 0n) return `${packageQuantity} ${packageUnitName}`;
  }

  return baseUnitName ? `${compact} ${baseUnitName}` : compact;
}

function searchInventoryPrimary(option: SalesOrderSkuSearchOption): string {
  if (option.inventoryPreview.status === 'PENDING') return 'Đang lấy tồn…';
  if (option.inventoryPreview.status === 'NOT_MANAGED') return 'Không quản lý tồn';
  if (option.inventoryPreview.status !== 'TRACKED') return 'Chưa có số liệu tồn';
  return `Tồn ${formatInventoryQuantity(option.inventoryPreview, option.inventoryPreview.onHandQuantity)}`;
}

function searchInventorySecondary(option: SalesOrderSkuSearchOption): string | null {
  if (option.inventoryPreview.status !== 'TRACKED') return null;
  return `Khả dụng ${formatInventoryQuantity(option.inventoryPreview, option.inventoryPreview.availableQuantity)}`;
}

function withPendingSearchPreview(option: Omit<SalesOrderSkuSearchOption, 'pricePreview' | 'inventoryPreview'>): SalesOrderSkuSearchOption {
  return {
    ...option,
    pricePreview: { status: 'PENDING', unitPriceMinor: null, message: null },
    inventoryPreview: {
      status: 'PENDING',
      onHandQuantity: null,
      availableQuantity: null,
      heldQuantity: null,
      unitCode: null,
      unitName: null,
      packageUnitName: null,
      packageConversionToBase: null,
    },
  };
}

async function runWithConcurrency<T, R>(
  items: T[],
  limit: number,
  task: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let nextIndex = 0;
  async function worker() {
    while (nextIndex < items.length) {
      const index = nextIndex;
      nextIndex += 1;
      results[index] = await task(items[index]);
    }
  }
  const workers = Array.from(
    { length: Math.min(Math.max(1, limit), items.length) },
    () => worker(),
  );
  await Promise.all(workers);
  return results;
}

function pricingSummary(line: LineDraft): string {
  if (!line.pricingFingerprint) return 'Chưa có giá Công Ty';
  if (line.priceSteps.some((step) => step.kind === 'HISTORY_REFERENCE')) return 'Giá lần mua trước';
  const applied = line.priceSteps.filter((step) => step.kind === 'RULE');
  if (applied.length === 0) return 'Giá nền';
  const labels = applied
    .slice(0, 2)
    .map((step) => pricingPolicyLabel(step.priceListCode, step.priceListType));
  return `${labels.join(' · ')}${applied.length > 2 ? ` · ${applied.length} chính sách` : ''}`;
}

function variantBusinessLabel(variant: ProductVariant): string {
  const unitLabel = variant.unit_name?.trim() || variant.unit_symbol?.trim() || variant.unit_code?.trim();
  if (unitLabel) return unitLabel;
  return variant.variant_kind === 'CARTON' ? 'Thùng' : 'Lẻ';
}

function customerGroupLabel(customer: Customer): string {
  const group = customer.group_name?.trim();
  if (!group) return 'Chưa phân nhóm';
  return /^khách hàng\b/i.test(group) ? group : `Khách hàng ${group}`;
}

function lastPurchaseFallbackChannelId(
  settings: SalesOrderEntrySettings | null,
  currentChannelId: string,
): string {
  if (currentChannelId && settings?.salesChannels.some((channel) => channel.id === currentChannelId)) {
    return currentChannelId;
  }
  const configuredDefault = settings?.defaultSalesChannelId ?? '';
  if (configuredDefault && settings?.salesChannels.some((channel) => channel.id === configuredDefault)) {
    return configuredDefault;
  }
  return settings?.salesChannels.find((channel) => channel.code === 'GT')?.id ?? '';
}

type ExistingCustomerPickerProps = {
  customers: Customer[];
  selectedCustomer: Customer | null;
  onSelect: (customerId: string) => void;
  showCreditPreview?: boolean;
};

const ExistingCustomerPicker = memo(function ExistingCustomerPicker({
  customers,
  selectedCustomer,
  onSelect,
  showCreditPreview = false,
}: ExistingCustomerPickerProps) {
  const [search, setSearch] = useState('');
  const activeCustomers = useMemo(() => customers
    .filter((item) => item.is_active)
    .filter((item) => {
      const term = search.trim().toLocaleLowerCase('vi');
      return !term || [item.code, item.name, item.phone]
        .filter(Boolean)
        .some((value) => String(value).toLocaleLowerCase('vi').includes(term));
    })
    .sort((left, right) => left.name.localeCompare(right.name, 'vi') || left.code.localeCompare(right.code)), [customers, search]);

  return (
    <label className={styles.customerField}>
      <span>Khách hàng *</span>
      <div className={styles.productSearchBox}>
        <input
          value={search}
          onChange={(event) => setSearch(event.target.value)}
          placeholder="Tìm tên, mã hoặc số điện thoại"
          autoComplete="off"
          data-testid="sales-customer-search-input"
        />
        {search.trim() && activeCustomers.length > 0 ? (
          <div className={styles.skuResults} role="listbox" aria-label="Kết quả tìm khách hàng" data-testid="sales-customer-results">
            {activeCustomers.slice(0, SEARCH_PAGE_SIZE).map((item) => (
              <button
                type="button"
                key={item.id}
                className={styles.skuResult}
                aria-label={`Chọn ${item.name} · ${customerGroupLabel(item)}`}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => {
                  setSearch('');
                  onSelect(item.id);
                }}
              >
                <div><span>{item.name}</span><strong>{item.code}</strong><small>{item.phone || 'Không có số điện thoại'}</small></div>
                <div><span style={{ color: '#66766f', opacity: 0.72, fontSize: '.74rem', fontWeight: 700 }}>{customerGroupLabel(item)}</span></div>
              </button>
            ))}
          </div>
        ) : null}
      </div>
      {selectedCustomer ? (
        <div className={styles.walkInNotice} data-testid="sales-selected-customer">
          <strong>{selectedCustomer.name}</strong>
          <span>{selectedCustomer.code} · {selectedCustomer.phone || 'Không có số điện thoại'}</span>
          {showCreditPreview ? <span data-testid="sales-employee-credit-preview">
            {selectedCustomer.responsible_employee_id
              ? `Dự kiến hưởng doanh số: ${selectedCustomer.responsible_employee_name || 'Nhân viên đã phân công'} (ghi nhận khi xác nhận đơn)`
              : 'Chưa phân công khách hàng; ghi nhận theo nhân viên của người tạo đơn nếu có.'}
          </span> : null}
        </div>
      ) : null}
    </label>
  );
});

type OrderNoteFieldProps = {
  draftRef: { current: string };
};

const OrderNoteField = memo(function OrderNoteField({ draftRef }: OrderNoteFieldProps) {
  return (
    <label className={styles.noteField}>
      <span>Ghi chú</span>
      <textarea
        rows={2}
        defaultValue={draftRef.current}
        onChange={(event) => {
          draftRef.current = event.currentTarget.value;
        }}
      />
    </label>
  );
});
export default function SalesOrderCommercialForm(props: Props) {
  const { version, onClose, onError } = props;
  const initialWalkIn = version?.customerMode === 'WALK_IN';
  const [saveKey, setSaveKey] = useState(() => mutationKey(`sales-${props.mode}-save`));
  const [confirmKey, setConfirmKey] = useState(() => mutationKey(`sales-${props.mode}-confirm`));
  const [entrySettingsKey, setEntrySettingsKey] = useState(() => mutationKey('sales-entry-settings-update'));
  const [quickCustomerKey, setQuickCustomerKey] = useState(() => mutationKey('sales-quick-customer'));
  const [entrySettings, setEntrySettings] = useState<SalesOrderEntrySettings | null>(null);
  const [pricingAt, setPricingAt] = useState(() => new Date().toISOString());
  const [customerMode, setCustomerMode] = useState<SalesOrderCustomerMode>(initialWalkIn ? 'WALK_IN' : 'EXISTING');
  const [customerRows, setCustomerRows] = useState(props.customers);
  const [customerId, setCustomerId] = useState(initialWalkIn ? '' : (version?.customerId ?? ''));
  const [walkInDisplayName, setWalkInDisplayName] = useState(version?.walkInDisplayName ?? '');
  const [walkInPhone, setWalkInPhone] = useState(version?.walkInPhone ?? '');
  const [addressId, setAddressId] = useState(version?.customerAddressId ?? '');
  const [deliveryAddressLine1, setDeliveryAddressLine1] = useState(() => versionDeliveryAddressLine1(version));
  const [warehouseId, setWarehouseId] = useState(version?.warehouseId ?? '');
  const [salesChannelId, setSalesChannelId] = useState(version?.salesChannelId ?? '');
  const [priceSelectionMode, setPriceSelectionMode] = useState<SalesOrderPriceSelectionMode>(version?.priceSelectionMode ?? 'STANDARD');
  const [deliveryMode, setDeliveryMode] = useState(version?.deliveryMode ?? 'DELIVERY');
  const [deliveryExecutionMode, setDeliveryExecutionMode] = useState<SalesOrderDeliveryExecutionMode | null>(
    version?.deliveryMode === 'PICKUP' ? null : (version?.deliveryExecutionMode ?? 'TRIP'),
  );
  const [rememberWarehouse, setRememberWarehouse] = useState(false);
  const [rememberDeliveryChoice, setRememberDeliveryChoice] = useState(false);
  const [collectionPolicy, setCollectionPolicy] = useState<SalesOrderCollectionPolicy>(version?.collectionPolicy ?? 'COLLECT_ON_DELIVERY');
  const [requestedDeliveryDate, setRequestedDeliveryDate] = useState(version?.requestedDeliveryDate ?? '');
  const noteInitialRef = useRef(version?.note ?? '');
  const noteDraftRef = useRef(version?.note ?? '');
  const noteAttemptValueRef = useRef((version?.note ?? '').trim());
  const [showMore, setShowMore] = useState(Boolean(version?.note));
  const [lines, setLines] = useState<LineDraft[]>(() => versionLines(version, props.mode));
  const [comboDrafts, setComboDrafts] = useState<ComboDraft[]>(() => initialComboDrafts(version?.comboGroups));
  const [comboPending, setComboPending] = useState(false);
  const comboContext: ComboOrderContext = { customerMode, customerId: customerMode === 'WALK_IN' ? null : customerId, warehouseId, channelId: salesChannelId, priceSelectionMode, currency: 'VND' };
  const comboEnabled = Boolean(props.comboPreviewEnabled && (props.comboSalesEnabled || props.mode === 'create' || props.mode === 'draft'));
  const [comboAddPending, setComboAddPending] = useState(false);
  const comboAddPendingRef = useRef(false);
  const [comboSearch, setComboSearch] = useState<{ key: string; rows: ComboSaleSearchOption[]; loading: boolean; error: string | null }>({ key: '', rows: [], loading: false, error: null });
  const [comboChoice, setComboChoice] = useState<ComboSaleSearchOption | null>(null);
  const [comboCount, setComboCount] = useState('1');
  const comboContextSignature = comboContextKey(comboContext);
  const latestComboContextRef = useRef(comboContextSignature);
  latestComboContextRef.current = comboContextSignature;
  const comboStale = comboDrafts.some(group => !currentComboQuote(group, comboContext));
  const [expandedLineId, setExpandedLineId] = useState<string | null>(null);
  const [lineVariantChoices, setLineVariantChoices] = useState<Record<string, LineVariantChoiceState>>({});
  const [lineVariantErrors, setLineVariantErrors] = useState<Record<string, string>>({});
  const linesRef = useRef(lines);
  const committedDraftRef = useRef<SalesOrder | null>(null);
  // A saved draft receives new row IDs. Keep UI identity stable but send the
  // actual committed IDs on a retry after confirmation failed.
  const committedLineIdsRef = useRef(new Map<string, string>());
  const refreshedCommittedPriceIdsRef = useRef(new Set<string>());
  const [addresses, setAddresses] = useState<CustomerAddress[]>([]);
  const [taxReady, setTaxReady] = useState(Boolean(version?.lines?.length));
  const [skuTerm, setSkuTerm] = useState('');
  const [skuResults, setSkuResults] = useState<SalesOrderSkuSearchOption[]>([]);
  const [skuLoading, setSkuLoading] = useState(false);
  const [skuPreviewLoading, setSkuPreviewLoading] = useState(false);
  const [skuSearchError, setSkuSearchError] = useState<string | null>(null);
  const [skuPreviewError, setSkuPreviewError] = useState<string | null>(null);
  const [skuSearchAttempt, setSkuSearchAttempt] = useState(0);
  const [activeSearchKey, setActiveSearchKey] = useState('');
  const comboSearchKey = JSON.stringify([skuTerm.trim(), comboContextSignature, skuSearchAttempt]);
  const comboRows = comboEnabled && comboSearch.key === comboSearchKey ? comboSearch.rows : [];
  const readyForCombo = Boolean(warehouseId && salesChannelId && priceSelectionMode === 'STANDARD' && (customerMode === 'WALK_IN' || customerId));
  const mixedSearch = [
    ...comboRows.map(option => ({ kind: 'COMBO' as const, key: 'combo:' + option.comboId, option })),
    ...skuResults.map(option => ({ kind: 'SKU' as const, key: 'sku:' + option.id, option })),
  ].sort((a, b) => Number(b.option.sku.toLowerCase() === skuTerm.trim().toLowerCase()) - Number(a.option.sku.toLowerCase() === skuTerm.trim().toLowerCase()));
  const activeSearchIndex = Math.max(0, mixedSearch.findIndex(row => row.key === activeSearchKey));
  const [quickOpen, setQuickOpen] = useState(false);
  const [quickCustomer, setQuickCustomer] = useState<QuickCustomerDraft>(() => ({
    code: autoCustomerCode(), name: '', phone: '', addressLine1: '',
  }));
  const [documentDiscountMode, setDocumentDiscountMode] = useState<SalesOrderDocumentDiscountMode>(version?.documentDiscountMode ?? 'NONE');
  const [documentDiscountValue, setDocumentDiscountValue] = useState(version?.documentDiscountValue ?? '0');
  const [documentDiscountReason, setDocumentDiscountReason] = useState(version?.documentDiscountReason ?? '');
  const [busy, setBusy] = useState(false);
  const [dirty, setDirty] = useState(false);
  const searchRef = useRef<HTMLInputElement>(null);
  const quantityRefs = useRef(new Map<string, HTMLInputElement>());
  const priceRefs = useRef(new Map<string, HTMLInputElement>());
  const variantRefs = useRef(new Map<string, HTMLSelectElement>());
  const pricingContextRef = useRef('');
  const preserveSavedPricingOnInitialOpenRef = useRef(props.mode !== 'create' && Boolean(version?.lines?.length));
  const savedLineIds = useMemo(() => new Set((version?.lines ?? []).map((line) => line.id)), [version]);
  const unresolvedPriceLines = useMemo(
    () => lines.filter((line) => !hasConfirmedLinePrice(line)),
    [lines],
  );
  const quantitySnapshotRef = useRef(new Map(lines.map((line) => [line.clientLineId, line.quantity])));
  const quantityRepricePendingRef = useRef(new Set<string>());
  const pricingGenerationRef = useRef(new Map<string, number>());
  const skuSearchRunRef = useRef(0);
  const lineProductResolveRef = useRef(new Set<string>());
  const variantProductLoadRef = useRef(new Set<string>());
  const deliveryChoiceTouchedRef = useRef(false);

  useEffect(() => {
    linesRef.current = lines;
  }, [lines]);

  const canPriceOverride = props.canPriceOverride
    && (entrySettings?.permissions.canPriceOverride ?? false);
  const canDiscountOverride = props.canDiscountOverride
    && (entrySettings?.permissions.canDiscountOverride ?? false);

  const selectedCustomer = useMemo(
    () => customerRows.find((item) => item.id === customerId) ?? null,
    [customerId, customerRows],
  );

  const estimate = useMemo(() => {
    const canonicalLines = [...lines].reverse();
    const comboRows = comboDrafts.flatMap(group => group.quote.components.map(component => ({ group, component })));
    const gross = [...canonicalLines.map(grossMinor), ...comboRows.map(row => BigInt(row.component.allocatedBasisMinor))];
    const grossTotal = gross.reduce((sum, value) => sum + value, 0n);
    const lineDiscounts = canonicalLines.map(lineDiscountMinor);
    const lineDiscountValid = lineDiscounts.every((value) => value !== null);
    const lineDiscountValues = lineDiscounts.map((value) => value ?? 0n);
    const lineDiscountTotal = lineDiscountValues.reduce((sum, value) => sum + value, 0n);
    const target = documentDiscountTarget(documentDiscountMode, documentDiscountValue, grossTotal);
    const documentAllocations = target === null ? null : largestRemainder(gross, target);
    const documentDiscountTotal = documentAllocations?.reduce((sum, value) => sum + value, 0n) ?? 0n;
    const mixedScope = lineDiscountTotal > 0n && documentDiscountTotal > 0n;
    const effectiveDiscounts = documentDiscountTotal > 0n
      ? (documentAllocations ?? gross.map(() => 0n))
      : lineDiscountValues;
    const canonicalDetails = canonicalLines.map((line, index) =>
      estimateLine(line, effectiveDiscounts[index] ?? 0n));
    const groupTotals: Record<string, string> = {};
    const groupDiscounts: Record<string, string> = {};
    let comboRounding = 0n;
    const comboDetails = comboRows.map(({ group, component }, index) => {
      const basis = BigInt(component.allocatedBasisMinor);
      const rounding = BigInt(component.roundingDiscountMinor);
      const additional = documentDiscountTotal > 0n ? documentAllocations?.[canonicalLines.length + index] ?? 0n : 0n;
      const net = basis - additional;
      const rate = parseScaled(component.taxRate, true) ?? 0n;
      const tax = rate === 0n ? 0n : halfUp(net * rate, component.taxMode === 'INCLUSIVE' ? HUNDRED + rate : HUNDRED);
      const total = component.taxMode === 'INCLUSIVE' ? net : net + tax;
      groupTotals[group.key] = (BigInt(groupTotals[group.key] ?? '0') + total).toString();
      groupDiscounts[group.key] = (BigInt(groupDiscounts[group.key] ?? '0') + additional).toString();
      comboRounding += rounding;
      return { gross: basis + rounding, discount: additional + rounding, tax, total };
    });
    const allDetails = [...canonicalDetails, ...comboDetails];
    return {
      valid: target !== null && documentAllocations !== null && lineDiscountValid && !mixedScope,
      gross: allDetails.reduce((sum, value) => sum + value.gross, 0n),
      discount: allDetails.reduce((sum, value) => sum + value.discount, 0n),
      tax: allDetails.reduce((sum, value) => sum + value.tax, 0n),
      total: allDetails.reduce((sum, value) => sum + value.total, 0n),
      groupTotals,
      groupDiscounts,
      comboRounding,
      lineDiscountTotal,
      documentDiscountTotal,
      mixedScope,
      details: [...canonicalDetails].reverse(),
    };
  }, [documentDiscountMode, documentDiscountValue, lines, comboDrafts]);

  const hasLineDiscount = lines.some((line) => (parseScaled(line.discountValue || '0', true) ?? 0n) > 0n);
  const deliveryChoice: SalesOrderDeliveryChoice = deliveryMode === 'PICKUP' ? 'PICKUP' : (deliveryExecutionMode ?? 'TRIP');
  const hasVersionDirectDestination = Boolean(version && !version.customerAddressId && versionDeliveryAddressLine1(version));
  const priceSelectionValue = priceSelectionMode === 'LAST_PURCHASE' ? 'LAST_PURCHASE' : salesChannelId;
  const lastPurchaseChannelId = lastPurchaseFallbackChannelId(entrySettings, salesChannelId);

  const markDirty = useCallback(() => {
    setDirty(true);
    setSaveKey(mutationKey(`sales-${props.mode}-save`));
    setConfirmKey(mutationKey(`sales-${props.mode}-confirm`));
    setEntrySettingsKey(mutationKey('sales-entry-settings-update'));
    onError('');
  }, [onError, props.mode]);


  const requestClose = useCallback(() => {
    if (busy) return;
    const noteChanged = noteDraftRef.current !== noteInitialRef.current;
    if ((dirty || noteChanged) && !window.confirm('Đơn bán hàng có thay đổi chưa lưu. Đóng và bỏ thay đổi?')) return;
    onClose();
  }, [busy, dirty, onClose]);
  const selectExistingCustomer = useCallback((nextCustomerId: string) => {
    if (nextCustomerId === customerId) return;
    setCustomerId(nextCustomerId);
    markDirty();
  }, [customerId, markDirty]);

  const priceFor = useCallback(async ({
    variantId,
    quantity,
    mode,
    selectedCustomerId,
    channelId,
    appliedPriceMode,
    effectiveAt,
  }: {
    variantId: string;
    quantity: string;
    mode: SalesOrderCustomerMode;
    selectedCustomerId: string;
    channelId: string;
    appliedPriceMode: SalesOrderPriceSelectionMode;
    effectiveAt: string;
  }): Promise<SalesPriceResolution> => {
    if (!channelId) throw new Error('Hãy chọn kênh bán trước khi tính giá');
    return apiRequest<SalesPriceResolution>('/api/sales-orders/price-preview', {
      method: 'POST',
      body: JSON.stringify({
        variantId,
        quantity,
        salesChannelId: channelId,
        priceSelectionMode: appliedPriceMode,
        pricingAt: effectiveAt,
        ...(mode === 'EXISTING' && selectedCustomerId ? { customerId: selectedCustomerId } : {}),
      }),
    });
  }, []);

  const repriceLines = useCallback(async (
    snapshot: LineDraft[],
    effectiveAt: string,
    mode = customerMode,
    selectedCustomerId = customerId,
    channelId = salesChannelId,
    appliedPriceMode = priceSelectionMode,
  ) => {
    if (snapshot.length === 0 || !channelId) return;
    const lineGenerations = new Map(snapshot.map((line) => {
      const generation = (pricingGenerationRef.current.get(line.clientLineId) ?? 0) + 1;
      pricingGenerationRef.current.set(line.clientLineId, generation);
      return [line.clientLineId, generation] as const;
    }));
    const lineIds = new Set(snapshot.map((line) => line.clientLineId));
    setLines((current) => current.map((line) => lineIds.has(line.clientLineId)
      ? { ...line, savedUnitPriceMinor: null, resolvingPrice: true, priceError: null, pricingErrorCode: null }
      : line));
    const results = await runWithConcurrency(snapshot, REPRICE_CONCURRENCY, async (line) => {
      const pricingGeneration = lineGenerations.get(line.clientLineId) ?? 0;
      try {
        const resolution = await priceFor({
          variantId: line.variantId,
          quantity: line.quantity,
          mode,
          selectedCustomerId,
          channelId,
          appliedPriceMode,
          effectiveAt,
        });
        return {
          clientLineId: line.clientLineId,
          pricingGeneration,
          baseUnitPriceMinor: resolution.baseUnitPriceMinor,
          systemUnitPriceMinor: resolution.systemUnitPriceMinor ?? resolution.finalUnitPriceMinor,
          pricingFingerprint: resolution.resolutionFingerprint,
          priceSteps: resolution.steps,
          priceError: null,
          pricingErrorCode: null,
        };
      } catch (error) {
        const details = pricingErrorDetails(error);
        return {
          clientLineId: line.clientLineId,
          pricingGeneration,
          baseUnitPriceMinor: line.baseUnitPriceMinor,
          systemUnitPriceMinor: line.systemUnitPriceMinor,
          pricingFingerprint: '',
          priceSteps: [],
          priceError: details.message,
          pricingErrorCode: details.code,
        };
      }
    });
    const byLineId = new Map(results.map((result) => [result.clientLineId, result]));
    const quotedByLineId = new Map(snapshot.map((line) => [line.clientLineId, line]));
    setLines((current) => current.map((line) => {
      const result = byLineId.get(line.clientLineId);
      const quoted = quotedByLineId.get(line.clientLineId);
      // Quantity changes are debounced: reject an older response even before a new request starts.
      if (!result || !quoted || pricingGenerationRef.current.get(line.clientLineId) !== result.pricingGeneration
        || line.quantity !== quoted.quantity || line.variantId !== quoted.variantId) return line;
      const { pricingGeneration: _pricingGeneration, ...lineResult } = result;
      return { ...line, ...lineResult, resolvingPrice: false };
    }));
  }, [customerId, customerMode, priceFor, priceSelectionMode, salesChannelId]);

  const repriceAll = useCallback(async (
    effectiveAt: string,
    mode = customerMode,
    selectedCustomerId = customerId,
    channelId = salesChannelId,
    appliedPriceMode = priceSelectionMode,
  ) => repriceLines(
    [...linesRef.current],
    effectiveAt,
    mode,
    selectedCustomerId,
    channelId,
    appliedPriceMode,
  ), [customerId, customerMode, priceSelectionMode, repriceLines, salesChannelId]);

  const loadProductVariants = useCallback(async (productId: string) => {
    if (variantProductLoadRef.current.has(productId)) return;
    variantProductLoadRef.current.add(productId);
    setLineVariantChoices((current) => ({
      ...current,
      [productId]: { options: current[productId]?.options ?? [], loading: true, loaded: false, error: null },
    }));
    try {
      const variants = await apiRequest<ProductVariant[]>(`/api/products/${productId}/variants`);
      const options = variants
        .filter((variant) => variant.product_id === productId)
        .filter((variant) => variant.is_active && variant.is_sellable)
        .filter((variant) => variant.variant_kind === 'BASE' || variant.variant_kind === 'CARTON')
        .filter((variant) => Boolean(variant.unit_id && variant.unit_code && variant.conversion_to_base))
        .sort((left, right) => {
          const leftRank = left.variant_kind === 'BASE' ? 0 : 1;
          const rightRank = right.variant_kind === 'BASE' ? 0 : 1;
          return leftRank - rightRank || left.sku.localeCompare(right.sku);
        });
      setLineVariantChoices((current) => ({
        ...current,
        [productId]: {
          options,
          loading: false,
          loaded: true,
          error: options.length ? null : 'Sản phẩm chưa có ĐVT bán hàng hợp lệ.',
        },
      }));
      if (options.length === 0) variantProductLoadRef.current.delete(productId);
    } catch (error) {
      variantProductLoadRef.current.delete(productId);
      setLineVariantChoices((current) => ({
        ...current,
        [productId]: {
          options: [],
          loading: false,
          loaded: false,
          error: error instanceof Error ? error.message : 'Không tải được ĐVT bán hàng.',
        },
      }));
    }
  }, []);

  const resolveLineProduct = useCallback(async (line: LineDraft) => {
    if (line.productId || lineProductResolveRef.current.has(line.clientLineId)) return;
    lineProductResolveRef.current.add(line.clientLineId);
    try {
      const query = new URLSearchParams({ search: line.sku, limit: '50', offset: '0' });
      const rows = await apiRequest<Omit<SalesOrderSkuSearchOption, 'pricePreview' | 'inventoryPreview'>[]>(`/api/sales-orders/sku-search?${query}`);
      const currentOption = rows.find((option) => option.id === line.variantId)
        ?? rows.find((option) => option.sku === line.sku);
      if (!currentOption) {
        lineProductResolveRef.current.delete(line.clientLineId);
        setLineVariantErrors((current) => ({ ...current, [line.clientLineId]: 'Không xác định được ĐVT của SKU này.' }));
        return;
      }
      setLines((current) => current.map((item) => item.clientLineId === line.clientLineId ? {
        ...item,
        productId: currentOption.productId,
        conversionToBase: currentOption.conversionToBase ?? item.conversionToBase,
      } : item));
      setLineVariantErrors((current) => {
        if (!current[line.clientLineId]) return current;
        const next = { ...current };
        delete next[line.clientLineId];
        return next;
      });
      await loadProductVariants(currentOption.productId);
    } catch (error) {
      lineProductResolveRef.current.delete(line.clientLineId);
      setLineVariantErrors((current) => ({
        ...current,
        [line.clientLineId]: error instanceof Error ? error.message : 'Không tải được lựa chọn ĐVT.',
      }));
    }
  }, [loadProductVariants]);

  useEffect(() => {
    apiRequest<SalesOrderEntrySettings>('/api/sales-orders/entry-settings')
      .then((settings) => {
        setEntrySettings(settings);
        setSalesChannelId((current) => current || settings.defaultSalesChannelId || '');
        setWarehouseId((current) => current || settings.defaultWarehouseId || '');
        if (props.mode === 'create' && !version && !deliveryChoiceTouchedRef.current) {
          const next = settings.defaultDeliveryChoice ?? 'TRIP';
          if (next === 'PICKUP') {
            setDeliveryMode('PICKUP');
            setDeliveryExecutionMode(null);
          } else {
            setDeliveryMode('DELIVERY');
            setDeliveryExecutionMode(next);
          }
        }
        if (linesRef.current.length === 0) setTaxReady(true);
      })
      .catch((error) => onError(error instanceof Error ? error.message : 'Không tải được cấu hình lập đơn'));
  }, [onError, props.mode, version]);

  useEffect(() => {
    searchRef.current?.focus();
  }, []);

  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      requestClose();
    }
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [requestClose]);

  useEffect(() => {
    if (customerMode === 'WALK_IN') {
      setPriceSelectionMode('STANDARD');
      setCustomerId('');
      setAddressId('');
      setDeliveryAddressLine1('');
      setAddresses([]);
      setDeliveryMode('PICKUP');
      setDeliveryExecutionMode(null);
      setCollectionPolicy((current) => ['PREPAID', 'COLLECT_ON_DELIVERY'].includes(current)
        ? current
        : 'COLLECT_ON_DELIVERY');
      return;
    }
    if (!customerId) {
      setPriceSelectionMode((current) => current === 'LAST_PURCHASE' ? 'STANDARD' : current);
      setAddresses([]);
      setAddressId('');
      return;
    }
    const controller = new AbortController();
    apiRequest<CustomerAddress[]>(`/api/customers/${customerId}/addresses`, { signal: controller.signal })
      .then((rows) => {
        if (controller.signal.aborted) return;
        const active = rows.filter((item) => item.is_active);
        setAddresses(active);
        setAddressId((current) => current && active.some((item) => item.id === current)
          ? current
          : hasVersionDirectDestination
            ? ''
            : active.find((item) => item.is_default)?.id ?? active[0]?.id ?? '');
      })
      .catch((error) => {
        if (!controller.signal.aborted) onError(error instanceof Error ? error.message : 'Không tải được địa chỉ khách hàng');
      });
    return () => controller.abort();
  }, [customerId, customerMode, hasVersionDirectDestination, onError]);

  useEffect(() => {
    const term = skuTerm.trim();
    const run = ++skuSearchRunRef.current;
    setActiveSearchKey('');
    setSkuSearchError(null);
    setSkuPreviewError(null);
    if (term.length < MIN_PRODUCT_SEARCH_LENGTH || !warehouseId || !salesChannelId) {
      setSkuResults([]);
      setSkuLoading(false);
      setSkuPreviewLoading(false);
      return;
    }
    const controller = new AbortController();
    setSkuResults([]);
    setSkuPreviewLoading(false);
    const timer = window.setTimeout(async () => {
      setSkuLoading(true);
      try {
        const query = new URLSearchParams({
          search: term,
          limit: String(SEARCH_PAGE_SIZE),
          offset: '0',
        });
        const rows = await apiRequest<Omit<SalesOrderSkuSearchOption, 'pricePreview' | 'inventoryPreview'>[]>(`/api/sales-orders/sku-search?${query}`, { signal: controller.signal });
        if (controller.signal.aborted || run !== skuSearchRunRef.current) return;
        setSkuResults(rows.map(withPendingSearchPreview));
        setSkuLoading(false);
        if (rows.length === 0) return;

        setSkuPreviewLoading(true);
        const previewQuery = new URLSearchParams({ warehouseId, salesChannelId, priceSelectionMode, pricingAt });
        if (customerMode === 'EXISTING' && customerId) previewQuery.set('customerId', customerId);
        for (const row of rows) previewQuery.append('variantId', row.id);
        try {
          const previews = await apiRequest<SalesOrderSkuSearchPreview[]>(`/api/sales-orders/sku-previews?${previewQuery}`, { signal: controller.signal });
          if (controller.signal.aborted || run !== skuSearchRunRef.current) return;
          const previewById = new Map(previews.map((preview) => [preview.id, preview]));
          setSkuResults((current) => current.flatMap((option) => {
            const preview = previewById.get(option.id);
            if (!preview) return [];
            return [{
              ...option,
              eligibility: option.eligibility.selectable
                ? { ...option.eligibility, message: preview.eligibilityMessage }
                : option.eligibility,
              pricePreview: preview.pricePreview,
              inventoryPreview: preview.inventoryPreview,
            }];
          }));
        } catch (error) {
          if (controller.signal.aborted || run !== skuSearchRunRef.current) return;
          setSkuPreviewError(error instanceof Error ? error.message : 'Không tải được giá và tồn.');
          setSkuResults((current) => current.map((option) => ({
            ...option,
            pricePreview: { status: 'UNAVAILABLE', unitPriceMinor: null, message: 'Không tải được giá.' },
            inventoryPreview: { ...option.inventoryPreview, status: 'UNAVAILABLE' },
          })));
        } finally {
          if (!controller.signal.aborted && run === skuSearchRunRef.current) setSkuPreviewLoading(false);
        }
      } catch (error) {
        if (!controller.signal.aborted && run === skuSearchRunRef.current) {
          setSkuSearchError(error instanceof Error ? error.message : 'Không tìm được hàng hóa.');
          setSkuResults([]);
        }
      } finally {
        if (!controller.signal.aborted && run === skuSearchRunRef.current) setSkuLoading(false);
      }
    }, SEARCH_DELAY_MS);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [customerId, customerMode, priceSelectionMode, pricingAt, salesChannelId, skuTerm, skuSearchAttempt, warehouseId]);

  useEffect(() => {
    if (!comboEnabled || skuTerm.trim().length < MIN_PRODUCT_SEARCH_LENGTH || !warehouseId || !salesChannelId || priceSelectionMode !== 'STANDARD' || (customerMode === 'EXISTING' && !customerId)) return;
    const controller = new AbortController();
    const timer = window.setTimeout(async () => {
      setComboSearch({ key: comboSearchKey, rows: [], loading: true, error: null });
      try {
        const rows = await apiRequest<ComboSaleSearchOption[]>('/api/products/combos/sale-search', {
          method: 'POST', signal: controller.signal,
          body: JSON.stringify({ search: skuTerm.trim(), warehouseId, channelId: salesChannelId, customerId: customerMode === 'WALK_IN' ? null : customerId, limit: 12 }),
        });
        if (!controller.signal.aborted) setComboSearch({ key: comboSearchKey, rows, loading: false, error: null });
      } catch (error) {
        if (!controller.signal.aborted) setComboSearch({ key: comboSearchKey, rows: [], loading: false, error: error instanceof Error ? error.message : 'Không tìm được combo.' });
      }
    }, 180);
    return () => { window.clearTimeout(timer); controller.abort(); };
  }, [comboEnabled, comboSearchKey, skuTerm, warehouseId, salesChannelId, priceSelectionMode, customerMode, customerId]);

  useEffect(() => { setComboChoice(null); }, [comboContextSignature, skuTerm]);

  useEffect(() => {
    if (!entrySettings || !salesChannelId) return;
    const signature = `${customerMode}:${customerId}:${salesChannelId}:${priceSelectionMode}`;
    if (pricingContextRef.current === signature) return;
    pricingContextRef.current = signature;
    if (preserveSavedPricingOnInitialOpenRef.current) {
      preserveSavedPricingOnInitialOpenRef.current = false;
      return;
    }
    const effectiveAt = new Date().toISOString();
    setPricingAt(effectiveAt);
    void repriceAll(effectiveAt, customerMode, customerId, salesChannelId, priceSelectionMode);
  }, [customerId, customerMode, entrySettings, priceSelectionMode, repriceAll, salesChannelId]);

  const quantitySignature = lines.map((line) => `${line.clientLineId}:${line.quantity}`).join('|');
  useEffect(() => {
    if (!entrySettings || !salesChannelId) return;
    const nextSnapshot = new Map(lines.map((line) => [line.clientLineId, line.quantity]));
    for (const [clientLineId, quantity] of nextSnapshot) {
      const previousQuantity = quantitySnapshotRef.current.get(clientLineId);
      if (previousQuantity !== undefined && previousQuantity !== quantity) {
        quantityRepricePendingRef.current.add(clientLineId);
      }
    }
    quantitySnapshotRef.current = nextSnapshot;
    if (quantityRepricePendingRef.current.size === 0) return;
    const timer = window.setTimeout(() => {
      const pendingIds = new Set(quantityRepricePendingRef.current);
      quantityRepricePendingRef.current.clear();
      const changedLines = linesRef.current.filter((line) => pendingIds.has(line.clientLineId));
      if (changedLines.length === 0) return;
      // Keep the order's pricing timestamp stable. Updating it here restarts the active SKU search.
      const effectiveAt = pricingAt;
      void repriceLines(changedLines, effectiveAt);
    }, REPRICE_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [entrySettings, pricingAt, quantitySignature, repriceLines, salesChannelId]);

  function focusLineQuantity(clientLineId: string) {
    window.setTimeout(() => {
      const input = quantityRefs.current.get(clientLineId);
      input?.focus();
      input?.select();
    }, 0);
  }

  function focusLinePrice(clientLineId: string) {
    window.setTimeout(() => {
      const input = priceRefs.current.get(clientLineId);
      input?.focus();
      input?.select();
    }, 0);
  }

  function focusLineVariant(clientLineId: string) {
    window.setTimeout(() => {
      variantRefs.current.get(clientLineId)?.focus();
    }, 0);
  }

  async function addSku(option: SalesOrderSkuSearchOption) {
    if (!option.eligibility.selectable) return onError(option.eligibility.message);
    if (!salesChannelId) return onError('Hãy chọn kênh bán trước khi thêm hàng');
    if (linesRef.current.some((line) => line.variantId === option.id)) {
      return onError('Hàng này đã có trong đơn. Dùng Tách dòng nếu cần thêm dòng riêng.');
    }
    const pending: LineDraft = {
      clientLineId: crypto.randomUUID(),
      productId: option.productId,
      variantId: option.id,
      sku: option.sku,
      name: option.productName,
      unitCode: option.unitCode ?? '',
      conversionToBase: option.conversionToBase ?? '1',
      quantity: '1',
      taxMode: option.defaultTaxMode,
      taxRate: option.defaultTaxRate,
      baseUnitPriceMinor: '0',
      systemUnitPriceMinor: '0',
      manualUnitPriceMinor: '',
      discountMode: 'PERCENT',
      discountValue: '0',
      savedUnitPriceMinor: null,
      pricingFingerprint: '',
      priceSteps: [],
      resolvingPrice: true,
      priceError: null,
      pricingErrorCode: null,
    };
    setTaxReady(true);
    setLines((current) => [pending, ...current]);
    setSkuTerm('');
    setSkuResults([]);
    void loadProductVariants(option.productId);
    focusLineQuantity(pending.clientLineId);
    markDirty();
    // Use the shared generation guard: a later quantity/customer change must win
    // over an older price response for this newly added line.
    await repriceLines([pending], pricingAt);
  }

  async function changeLineVariant(clientLineId: string, nextVariantId: string) {
    const source = linesRef.current.find((line) => line.clientLineId === clientLineId);
    if (!source || !source.productId || source.variantId === nextVariantId || source.resolvingPrice) return;
    const choice = lineVariantChoices[source.productId];
    const option = choice?.options.find((variant) => variant.id === nextVariantId);
    if (!option
      || !option.is_active
      || !option.is_sellable
      || (option.variant_kind !== 'BASE' && option.variant_kind !== 'CARTON')
      || !option.unit_id
      || !option.unit_code
      || !option.conversion_to_base) {
      return onError('ĐVT đã chọn không còn hợp lệ để bán.');
    }
    const changed: LineDraft = {
      ...source,
      variantId: option.id,
      sku: option.sku,
      unitCode: option.unit_code ?? '',
      conversionToBase: option.conversion_to_base ?? '1',
      manualUnitPriceMinor: '',
      resetManualPrice: true,
      baseUnitPriceMinor: '0',
      systemUnitPriceMinor: '0',
      savedUnitPriceMinor: null,
      pricingFingerprint: '',
      priceSteps: [],
      resolvingPrice: true,
      priceError: null,
      pricingErrorCode: null,
    };
    setLines((current) => current.map((line) =>
      line.clientLineId === clientLineId ? changed : line));
    markDirty();
    await repriceLines([changed], pricingAt);
  }

  async function splitLine(sourceClientLineId: string) {
    if (!canPriceOverride) return onError('Cần quyền Sửa giá bán trên đơn để tách dòng.');
    const source = linesRef.current.find((line) => line.clientLineId === sourceClientLineId);
    if (!source || source.resolvingPrice) return;
    const split: LineDraft = {
      ...source,
      clientLineId: crypto.randomUUID(),
      quantity: '1',
      manualUnitPriceMinor: '',
      resetManualPrice: false,
      baseUnitPriceMinor: '0',
      systemUnitPriceMinor: '0',
      discountMode: 'PERCENT',
      discountValue: '0',
      savedUnitPriceMinor: null,
      pricingFingerprint: '',
      priceSteps: [],
      resolvingPrice: true,
      priceError: null,
      pricingErrorCode: null,
    };
    setLines((current) => {
      const sourceIndex = current.findIndex((line) => line.clientLineId === sourceClientLineId);
      if (sourceIndex < 0) return current;
      return [...current.slice(0, sourceIndex), split, ...current.slice(sourceIndex)];
    });
    markDirty();
    focusLineVariant(split.clientLineId);
    await repriceLines([split], pricingAt);
  }

  async function addComboFromSearch(option: ComboSaleSearchOption, bundleCount = '1') {
    if (!readyForCombo || comboPending || comboAddPendingRef.current || busy) return;
    if (!/^[1-9]\d{0,13}$/.test(bundleCount)) return onError('Số bộ phải là số nguyên dương.');
    const signature = comboContextSignature;
    comboAddPendingRef.current = true;
    setComboAddPending(true);
    try {
      const reviewed = await apiRequest<ComboQuote>('/api/products/combos/' + encodeURIComponent(option.comboId) + '/preview', {
        method: 'POST',
        body: JSON.stringify({ bundleCount, warehouseId, channelId: salesChannelId, customerId: comboContext.customerId }),
      });
      if (latestComboContextRef.current !== signature) return onError('Thông tin áp giá đã thay đổi. Chọn lại combo.');
      setComboDrafts(current => [...current, { key: crypto.randomUUID(), bundleCount: reviewed.bundleCount, quote: reviewed, contextKey: signature }]);
      setComboChoice(null);
      setSkuTerm('');
      setSkuResults([]);
      markDirty();
    } catch (error) {
      onError(error instanceof Error ? error.message : 'Không thêm được combo.');
    } finally {
      comboAddPendingRef.current = false;
      setComboAddPending(false);
    }
  }

  function chooseCombo(option: ComboSaleSearchOption) {
    if (!readyForCombo || comboPending || comboAddPendingRef.current || busy) return;
    if (option.selectable) void addComboFromSearch(option);
    else if (option.code === 'BASE_PRICE_NOT_FOUND') {
      setComboChoice(option);
      setComboCount('1');
    }
  }

  function handleSkuKeyDown(event: React.KeyboardEvent<HTMLInputElement>) {
    if (event.nativeEvent.isComposing) return;
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      setActiveSearchKey(mixedSearch[Math.min(activeSearchIndex + 1, Math.max(0, mixedSearch.length - 1))]?.key ?? '');
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      setActiveSearchKey(mixedSearch[Math.max(0, activeSearchIndex - 1)]?.key ?? '');
    } else if (event.key === 'Enter' && mixedSearch[activeSearchIndex]) {
      event.preventDefault();
      if (busy || comboAddPendingRef.current) return;
      const row = mixedSearch[activeSearchIndex];
      if (row.kind === 'COMBO') chooseCombo(row.option);
      else void addSku(row.option);
    }
  }

  function changeQuantity(index: number, direction: -1 | 1) {
    setLines((current) => current.map((item, itemIndex) => itemIndex === index ? {
      ...item,
      quantity: stepQuantity(item.quantity, direction),
      savedUnitPriceMinor: null,
      pricingFingerprint: '',
      priceSteps: [],
      priceError: null,
      pricingErrorCode: null,
      resolvingPrice: true,
    } : item));
    markDirty();
  }

  function compactLineQuantity(index: number) {
    setLines((current) => current.map((item, itemIndex) => itemIndex === index ? {
      ...item,
      quantity: compactQuantity(item.quantity),
    } : item));
  }

  function useSystemPrice(index: number) {
    setLines((current) => current.map((line, itemIndex) => itemIndex === index ? {
      ...line,
      manualUnitPriceMinor: '',
      savedUnitPriceMinor: null,
      resetManualPrice: true,
    } : line));
    markDirty();
  }

  async function createQuickCustomer() {
    if (!quickCustomer.name.trim()) return onError('Hãy nhập tên khách hàng');
    setBusy(true);
    try {
      const phone = normalizedPhone(quickCustomer.phone);
      if (phone) {
        const query = new URLSearchParams({ search: phone, active: 'true', limit: '30', offset: '0' });
        const matches = await apiRequest<Customer[]>(`/api/customers?${query}`);
        const duplicate = matches.find((item) => normalizedPhone(item.phone) === phone);
        if (duplicate) {
          setCustomerRows((current) => [duplicate, ...current.filter((item) => item.id !== duplicate.id)]);
          setCustomerMode('EXISTING');
          setCustomerId(duplicate.id);
          if (quickCustomer.addressLine1.trim()) {
            setAddressId('');
            setDeliveryAddressLine1(quickCustomer.addressLine1.trim());
          }
          setQuickOpen(false);
          markDirty();
          throw new Error(`Số điện thoại đã thuộc khách ${duplicate.code} — ${duplicate.name}; hệ thống đã chọn khách này thay vì tạo trùng.`);
        }
      }
      const created = await apiRequest<Customer>('/api/customers', {
        method: 'POST',
        headers: { 'Idempotency-Key': quickCustomerKey },
        body: JSON.stringify({
          code: quickCustomer.code,
          name: quickCustomer.name.trim(),
          groupId: null,
          responsibleEmployeeId: null,
          phone: quickCustomer.phone.trim() || null,
          email: null,
          taxCode: null,
          paymentTermsDays: 0,
          creditLimit: '0',
          notes: 'Tạo nhanh từ màn hình đơn bán hàng.',
        }),
      });
      setCustomerRows((current) => [created, ...current.filter((item) => item.id !== created.id)]);
      setCustomerMode('EXISTING');
      setCustomerId(created.id);
      setAddressId('');
      if (quickCustomer.addressLine1.trim()) setDeliveryAddressLine1(quickCustomer.addressLine1.trim());
      setQuickOpen(false);
      setQuickCustomer({ code: autoCustomerCode(), name: '', phone: '', addressLine1: '' });
      setQuickCustomerKey(mutationKey('sales-quick-customer'));
      markDirty();
    } catch (error) {
      onError(error instanceof Error ? error.message : 'Không tạo nhanh được khách hàng');
    } finally {
      setBusy(false);
    }
  }

  function validate(): string | null {
    if (!entrySettings) return 'Chưa tải được cấu hình lập đơn';
    if (!salesChannelId) return 'Hãy chọn kênh bán';
    if (!entrySettings.salesChannels.some((channel) => channel.id === salesChannelId)) return 'Lựa chọn giá không còn hoạt động';
    if (customerMode === 'EXISTING' && !customerId) return 'Hãy chọn khách hàng';
    if (priceSelectionMode === 'LAST_PURCHASE' && (customerMode !== 'EXISTING' || !customerId)) return 'Giá lần mua trước chỉ dùng khi đã chọn khách hàng';
    if (!warehouseId) return 'Hãy chọn kho xuất';
    if (customerMode === 'WALK_IN' && deliveryMode !== 'PICKUP') return 'Khách vãng lai chỉ dùng Giao tại quầy';
    if (customerMode === 'WALK_IN' && !['PREPAID', 'COLLECT_ON_DELIVERY'].includes(collectionPolicy)) {
      return 'Khách vãng lai không được bán chịu hoặc giao trước thu sau';
    }
    if (deliveryMode === 'DELIVERY' && !deliveryExecutionMode) return 'Hãy chọn hình thức giao nhận';
    if (version?.comboSnapshotInvalid) return 'Dữ liệu combo đã lưu không đầy đủ. Hãy tải lại đơn.';
    if ((version?.comboGroups?.length || comboDrafts.length) && !comboEnabled) return 'Không thể sửa combo bằng màn hình này.';
    if (comboPending || comboAddPendingRef.current || comboStale) return 'Hãy hoàn tất xem giá combo trước khi lưu.';
    if (comboDrafts.length && priceSelectionMode !== 'STANDARD') return 'Combo phải sử dụng giá theo kênh bán hiện hành.';
    if (lines.length === 0 && comboDrafts.length === 0) return 'Đơn bán hàng phải có ít nhất một SKU hoặc combo';
    if (lines.some((line) => !parseScaled(line.quantity, false))) return 'Số lượng hàng hóa chưa hợp lệ';
    if (lines.some((line) => line.resolvingPrice)) return 'Hệ thống đang tính giá, hãy đợi hoàn tất';
    // Price 0 explicitly entered by an authorized user is valid. A product
    // without any price is not: identify the exact blocking rows, especially
    // when the order contains many SKUs and its footer is sticky.
    const unresolvedPrices = lines.flatMap((line, index) => (
      hasConfirmedLinePrice(line) ? [] : [{ line, index }]
    ));
    if (unresolvedPrices.length > 0) {
      if (canPriceOverride) focusLinePrice(unresolvedPrices[0].line.clientLineId);
      const sample = unresolvedPrices.slice(0, 3)
        .map(({ line, index }) => `STT ${lines.length - index} (SKU ${line.sku})`)
        .join(', ');
      const remainder = unresolvedPrices.length > 3
        ? ` và ${unresolvedPrices.length - 3} dòng khác`
        : '';
      return `Chưa có giá bán hợp lệ tại ${sample}${remainder}. Hãy nhập giá cho từng dòng; giá 0đ nhập tay vẫn được chấp nhận nếu có quyền sửa giá.`;
    }
    if (lines.some((line) => line.manualUnitPriceMinor && (!canPriceOverride || !hasValidManualPrice(line)))) {
      return 'Đơn giá sửa trực tiếp cần đúng quyền và là số tiền VND hợp lệ';
    }
    if (lines.some((line) => lineDiscountMinor(line) === null)) return 'Chiết khấu từng dòng không hợp lệ hoặc vượt tiền hàng';
    if (estimate.lineDiscountTotal > 0n && !canDiscountOverride) return 'Cần quyền sửa chiết khấu bán hàng để nhập CK từng dòng';
    if (estimate.mixedScope) return 'Chỉ dùng CK từng dòng hoặc chiết khấu toàn đơn trong cùng một đơn';
    if (!taxReady) return 'Chưa tải được chính sách thuế mặc định từ Công Ty';
    if (!estimate.valid) return 'Chiết khấu không hợp lệ hoặc vượt tiền hàng';
    if (estimate.documentDiscountTotal > 0n && (!canDiscountOverride || !documentDiscountReason.trim())) {
      return 'Chiết khấu bổ sung toàn đơn cần đúng quyền và lý do';
    }
    return null;
  }

  function entrySettingsUpdatePayload(): SalesOrderEntrySettingsUpdate | null {
    if (props.mode !== 'create' || (!rememberWarehouse && !rememberDeliveryChoice)) return null;
    return {
      warehouseId: rememberWarehouse ? warehouseId : (entrySettings?.savedWarehouseId ?? null),
      deliveryChoice: rememberDeliveryChoice ? deliveryChoice : (entrySettings?.savedDeliveryChoice ?? null),
    };
  }

  function payload(): SalesOrderDraftPayload {
    const noteValue = noteDraftRef.current.trim();
    return {
      sourceType: 'MANUAL',
      customerMode,
      ...(customerMode === 'EXISTING' ? { customerId } : {
        walkInDisplayName: walkInDisplayName.trim() || undefined,
        walkInPhone: walkInPhone.trim() || undefined,
      }),
      ...(deliveryMode === 'DELIVERY' && addressId ? { customerAddressId: addressId } : {}),
      ...(deliveryMode === 'DELIVERY' && !addressId && deliveryAddressLine1.trim() ? {
        deliveryAddress: {
          label: 'Địa chỉ giao theo đơn',
          recipientName: selectedCustomer?.name,
          phone: selectedCustomer?.phone ?? undefined,
          addressLine1: deliveryAddressLine1.trim(),
          countryCode: 'VN',
        },
      } : {}),
      warehouseId,
      salesChannelId,
      priceSelectionMode,
      pricingAt,
      deliveryMode,
      ...(deliveryMode === 'DELIVERY' ? { deliveryExecutionMode: deliveryExecutionMode ?? 'TRIP' } : {}),
      collectionPolicy,
      currency: 'VND',
      ...(requestedDeliveryDate ? { requestedDeliveryDate } : {}),
      ...(noteValue ? { note: noteValue } : {}),
      ...(props.mode === 'create' ? {} : { expectedRevision: version?.revision }),
      ...(props.mode === 'manual-edit' ? {
        expectedOrderRevision: props.orderRevision,
      } : {}),
      documentDiscountMode,
      documentDiscountValue: documentDiscountMode === 'NONE' ? '0' : documentDiscountValue,
      ...(estimate.discount > 0n ? { documentDiscountReason: documentDiscountReason.trim() } : {}),
      ...(comboDrafts.length || version?.comboGroups?.length ? {
        comboGroups: comboDrafts.map(group => ({
          comboId: group.quote.comboId, bundleCount: group.bundleCount, expectedFingerprint: group.quote.fingerprint,
          ...(group.sourceGroupId ? { sourceGroupId: group.sourceGroupId } : {}),
        })),
      } : {}),
      lines: [...lines].reverse().map((line) => ({
        variantId: line.variantId,
        quantity: compactQuantity(line.quantity),
        taxMode: line.taxMode,
        taxRate: line.taxRate,
        discountMode: line.discountMode,
        discountValue: line.discountValue || '0',
        // A committed row's identity is independent of whether its price was invalidated.
        // Never fall back to the original version's IDs after a successful draft save.
        ...(props.mode !== 'create' && savedLineIds.has(line.clientLineId)
          && !committedDraftRef.current
          ? { sourceLineId: line.clientLineId } : {}),
        ...(committedLineIdsRef.current.has(line.clientLineId)
          && (!refreshedCommittedPriceIdsRef.current.has(line.clientLineId)
            || Boolean(line.manualUnitPriceMinor) || line.resetManualPrice === true)
          ? { sourceLineId: committedLineIdsRef.current.get(line.clientLineId) } : {}),
        ...(line.resetManualPrice && (committedLineIdsRef.current.has(line.clientLineId)
          || (!committedDraftRef.current && savedLineIds.has(line.clientLineId)))
          ? { resetManualPrice: true } : {}),
        // For an unchanged automatic row, guard against silently replacing the saved final price.
        // For manual rows, only send a known system snapshot; never manufacture it from the manual price.
        ...(!line.manualUnitPriceMinor && ((line.savedUnitPriceMinor !== null && !line.resetManualPrice)
          || ((line.pricingFingerprint || line.savedUnitPriceMinor !== null) && /^\d+$/.test(line.systemUnitPriceMinor))) ? {
          expectedSystemUnitPriceMinor: line.savedUnitPriceMinor !== null && !line.resetManualPrice && !line.manualUnitPriceMinor
            ? line.savedUnitPriceMinor : line.systemUnitPriceMinor,
        } : {}),
        ...(!line.manualUnitPriceMinor && line.pricingFingerprint
          ? { expectedPricingFingerprint: line.pricingFingerprint } : {}),
        ...(line.manualUnitPriceMinor ? {
          manualUnitPriceMinor: line.manualUnitPriceMinor,
        } : {}),
      })),
    };
  }

  async function save(confirmAfter: boolean) {
    if (confirmAfter && comboDrafts.length && !props.comboSalesEnabled) return onError('Đơn combo chỉ được lưu nháp.');
    const issue = validate();
    if (issue) return onError(issue);
    const noteValueAtSave = noteDraftRef.current.trim();
    let requestSaveKey = saveKey;
    let requestConfirmKey = confirmKey;
    if (noteValueAtSave !== noteAttemptValueRef.current) {
      requestSaveKey = mutationKey(`sales-${props.mode}-save`);
      requestConfirmKey = mutationKey(`sales-${props.mode}-confirm`);
      noteAttemptValueRef.current = noteValueAtSave;
      setSaveKey(requestSaveKey);
      setConfirmKey(requestConfirmKey);
    }
    setBusy(true);
    let savedOrder: SalesOrder | null = null;
    let settingsWarning: string | null = null;
    try {
      let path = '/api/sales-orders';
      let method = 'POST';
      const submittedLines = [...lines].reverse();
      let draftPayload = payload();
      const recovery = props.mode === 'manual-edit' ? null : committedDraftRef.current
        ? draftRecoveryTarget(
          committedDraftRef.current,
          props.mode === 'amendment' ? version?.versionNumber : null,
        )
        : null;
      if (props.mode === 'manual-edit') {
        path = `/api/sales-orders/${props.orderId}/manual-edit`;
        method = 'PUT';
      } else if (recovery) {
        path = recovery.path;
        method = 'PUT';
        draftPayload = { ...draftPayload, expectedRevision: recovery.expectedRevision };
      } else if (props.mode === 'draft') {
        path = `/api/sales-orders/${props.orderId}/draft`;
        method = 'PUT';
      } else if (props.mode === 'amendment') {
        path = `/api/sales-orders/${props.orderId}/amendments/${version?.versionNumber}/draft`;
        method = 'PUT';
      }
      try {
        savedOrder = await apiRequest<SalesOrder>(path, {
          method,
          headers: { 'Idempotency-Key': requestSaveKey },
          body: JSON.stringify(draftPayload),
        });
      } catch (saveError) {
        if (!(saveError instanceof SalesOrderUiError)
          || saveError.code !== 'REVISION_CONFLICT'
          || props.mode !== 'manual-edit' || !props.orderId) throw saveError;

        // A logistical update may bump the order revision without changing the
        // commercial version. Retry once only when that version is identical.
        // A changed commercial version must never be overwritten automatically.
        const latest = await apiRequest<SalesOrder>(`/api/sales-orders/${props.orderId}`);
        const latestVersion = latest.versions?.find(
          (item) => item.versionNumber === latest.currentVersionNumber,
        );
        const safeToRetry = latest.status === 'confirmed'
          && latestVersion && version
          && latestVersion.id === version.id
          && String(latestVersion.revision) === String(version.revision)
          && !latest.versions?.some((item) => item.status === 'draft')
          && !['issued', 'fulfilled'].includes(String(latest.fulfillmentStatus))
          && String(latest.revision) !== String(props.orderRevision);
        if (!safeToRetry) {
          onError('Đơn đã được cập nhật. Đóng Sửa đơn và mở lại để xem dữ liệu mới trước khi lưu.');
          return;
        }

        // The expected revision changed, so this is a new logical mutation.
        // A fresh canonical key is required; never reuse the previous payload key.
        savedOrder = await apiRequest<SalesOrder>(path, {
          method,
          headers: { 'Idempotency-Key': mutationKey('sales-manual-edit-save') },
          body: JSON.stringify({ ...draftPayload, expectedOrderRevision: latest.revision }),
        });
      }
      if (props.mode !== 'manual-edit') {
        committedDraftRef.current = savedOrder;
        const committedVersion = savedOrder.versions?.find((item) => item.status === 'draft');
        if (committedVersion && (comboDrafts.length || version?.comboGroups?.length)) {
          setComboDrafts(initialComboDrafts(committedVersion.comboGroups ?? []));
        }
        const ids = new Map<string, string>();
        for (const savedLine of committedVersion?.lines ?? []) {
          const submitted = submittedLines[Number(savedLine.lineNumber) - 1];
          if (submitted && submitted.variantId === savedLine.variantId
            && compactQuantity(submitted.quantity) === compactQuantity(savedLine.quantity)) {
            ids.set(submitted.clientLineId, savedLine.id);
          }
        }
        committedLineIdsRef.current = ids;
        refreshedCommittedPriceIdsRef.current.clear();
      }
      setSaveKey(mutationKey(`sales-${props.mode}-save`));
      if (confirmAfter && props.mode !== 'manual-edit') {
        const confirmPath = props.mode === 'amendment'
          ? `/api/sales-orders/${savedOrder.id}/amendments/${version?.versionNumber}/confirm`
          : `/api/sales-orders/${savedOrder.id}/confirm`;
        savedOrder = await apiRequest<SalesOrder>(confirmPath, {
          method: 'POST',
          headers: { 'Idempotency-Key': requestConfirmKey },
          body: JSON.stringify(comboDrafts.length ? { expectedRevision: savedOrder.revision } : {}),
        });
        committedDraftRef.current = null;
      }

      const settingsPayload = entrySettingsUpdatePayload();
      if (settingsPayload) {
        try {
          const updatedSettings = await apiRequest<SalesOrderEntrySettings>('/api/sales-orders/entry-settings', {
            method: 'PUT',
            headers: { 'Idempotency-Key': entrySettingsKey },
            body: JSON.stringify(settingsPayload),
          });
          setEntrySettings(updatedSettings);
          setEntrySettingsKey(mutationKey('sales-entry-settings-update'));
        } catch (settingsError) {
          settingsWarning = settingsError instanceof Error
            ? settingsError.message
            : 'Chưa lưu được lựa chọn mặc định.';
        }
      }

      noteInitialRef.current = noteDraftRef.current;
      noteAttemptValueRef.current = noteValueAtSave;
      setDirty(false);
      if (settingsWarning) {
        onError(`Đơn đã lưu thành công nhưng chưa lưu được lựa chọn mặc định. ${settingsWarning}`);
      }
      props.onSaved(savedOrder);
    } catch (error) {
      if (error instanceof SalesOrderUiError && error.code === 'SALES_PRICE_CHANGED') {
        const details = error.details && typeof error.details === 'object'
          ? error.details as { line?: unknown; lines?: Array<{ line?: unknown }> } : {};
        const changedNumbers = new Set([
          details.line,
          ...(Array.isArray(details.lines) ? details.lines.map((item) => item?.line) : []),
        ].map(Number).filter((value) => Number.isSafeInteger(value) && value > 0));
        const canonicalLines = [...linesRef.current].reverse();
        // A failed Save is not consent to replace persisted prices. Refresh only
        // new/explicitly repriced lines, never unrelated saved rows (including 0).
        const changedLines = canonicalLines.filter((line, index) =>
          (line.savedUnitPriceMinor === null || line.resetManualPrice === true)
          && (changedNumbers.size === 0 || changedNumbers.has(index + 1)));
        setSaveKey(mutationKey(`sales-${props.mode}-save`));
        setConfirmKey(mutationKey(`sales-${props.mode}-confirm`));
        if (changedLines.length > 0) {
          // A refreshed automatic quote must be resolved again at the next save,
          // not silently replaced by the old committed price snapshot. Keep the
          // source identity for manual prices (including zero) and explicit resets.
          for (const line of changedLines) {
            if (committedLineIdsRef.current.has(line.clientLineId)
              && !line.manualUnitPriceMinor && !line.resetManualPrice) {
              refreshedCommittedPriceIdsRef.current.add(line.clientLineId);
            }
          }
          const effectiveAt = new Date().toISOString();
          setPricingAt(effectiveAt);
          await repriceLines(changedLines, effectiveAt);
        }
        // The form wrapper already renders onError in its sticky footer.
        // Use that single alert, including during recovery of a committed draft.
        onError('Giá có thay đổi. Hãy kiểm tra dòng vừa sửa trước khi lưu; giá các dòng khác được giữ nguyên.');
      } else {
        if (error instanceof SalesOrderUiError && !error.retryable) {
          setSaveKey(mutationKey(`sales-${props.mode}-save`));
          setConfirmKey(mutationKey(`sales-${props.mode}-confirm`));
        }
        onError(error instanceof Error ? error.message : 'Không lưu được đơn bán hàng');
      }
    } finally {
      setBusy(false);
    }
  }

  function openQuickCustomerForDelivery() {
    deliveryChoiceTouchedRef.current = true;
    setQuickCustomerKey(mutationKey('sales-quick-customer'));
    setCustomerMode('EXISTING');
    setDeliveryMode('DELIVERY');
    setDeliveryExecutionMode('TRIP');
    setQuickOpen(true);
    markDirty();
  }

  return (
    <div className={styles.modalBackdrop} role="presentation">
      <section className={styles.orderEditorModal} role="dialog" aria-modal="true" aria-label="Biểu mẫu đơn bán hàng">
        <header className={styles.modalHeader}>
          <div>
            <p className={styles.eyebrow}>Bán hàng · Chính sách thương mại</p>
            <h2>{props.mode === 'create'
              ? 'Tạo đơn bán hàng'
              : props.mode === 'manual-edit'
                ? 'Sửa đơn'
                : props.mode === 'amendment'
                  ? `Sửa bản điều chỉnh ${version?.versionNumber}`
                  : 'Sửa đơn bán hàng nháp'}</h2>
          </div>
          <button type="button" className={styles.closeButton} onClick={requestClose} aria-label="Đóng">×</button>
        </header>

        <div className={styles.orderEditorBody} data-testid="sales-order-scroll-body">
          <section className={styles.compactHeader} aria-label="Thông tin đơn hàng">
            <div className={styles.customerModeRow}>
              <button type="button" className={customerMode === 'EXISTING' ? styles.segmentActive : styles.segment} onClick={() => { setCustomerMode('EXISTING'); markDirty(); }}>Khách đã có</button>
              <button type="button" className={customerMode === 'WALK_IN' ? styles.segmentActive : styles.segment} onClick={() => { deliveryChoiceTouchedRef.current = true; setCustomerMode('WALK_IN'); markDirty(); }}>Khách vãng lai</button>
              {props.canQuickCreateCustomer && <button type="button" className={styles.linkButton} onClick={() => setQuickOpen((value) => !value)}>+ Tạo nhanh khách mới</button>}
            </div>

            {customerMode === 'EXISTING' ? (
              <ExistingCustomerPicker
                customers={customerRows}
                selectedCustomer={selectedCustomer}
                onSelect={selectExistingCustomer}
                showCreditPreview={(props.mode === 'create' || props.mode === 'draft') && (!version || version.sourceType === 'MANUAL')}
              />
            ) : (
              <div className={styles.walkInFields}>
                <label><span>Tên khách (tùy chọn)</span><input value={walkInDisplayName} onChange={(event) => { setWalkInDisplayName(event.target.value); markDirty(); }} placeholder="Ví dụ: Anh Nam" /></label>
                <label><span>Số điện thoại (tùy chọn)</span><input value={walkInPhone} onChange={(event) => { setWalkInPhone(event.target.value); markDirty(); }} placeholder="Dùng tra cứu lại đơn" /></label>
                <span>Giao tại quầy; vẫn áp giá theo lựa chọn hiện có, không áp giá nhóm hoặc riêng khách.</span>
                {props.canQuickCreateCustomer && <button type="button" className={styles.linkButton} onClick={openQuickCustomerForDelivery}>Cần giao hàng? Tạo khách chính thức</button>}
              </div>
            )}

            <div data-testid="sales-warehouse-default-field" style={{ display: 'grid', gap: '.18rem', minWidth: 0, alignContent: 'start' }}>
              <label><span>Kho xuất *</span><select value={warehouseId} onChange={(event) => { setWarehouseId(event.target.value); markDirty(); }}><option value="">Chọn kho</option>{props.warehouses.filter((item) => item.is_active).map((item) => <option key={item.id} value={item.id}>{item.code} — {item.name}</option>)}</select></label>
              {props.mode === 'create' && (
                <label data-testid="sales-warehouse-default-toggle" style={{ display: 'inline-flex', alignItems: 'center', gap: '.3rem', width: 'max-content', minHeight: 0, fontSize: '.7rem', fontWeight: 650, cursor: 'pointer' }}>
                  <input type="checkbox" checked={rememberWarehouse} onChange={(event) => { setRememberWarehouse(event.currentTarget.checked); setEntrySettingsKey(mutationKey('sales-entry-settings-update')); }} style={{ width: 14, minWidth: 14, height: 14, minHeight: 14, margin: 0, padding: 0 }} />
                  <span style={{ fontSize: '.7rem', fontWeight: 650 }}>Dùng làm mặc định</span>
                </label>
              )}
            </div>
            <div data-testid="sales-delivery-default-field" style={{ display: 'grid', gap: '.18rem', minWidth: 0, alignContent: 'start' }}>
              <label><span>Hình thức giao nhận</span><select value={deliveryChoice} disabled={customerMode === 'WALK_IN'} onChange={(event) => {
                deliveryChoiceTouchedRef.current = true;
                const value = event.target.value;
                if (value === 'PICKUP') {
                  setDeliveryMode('PICKUP');
                  setDeliveryExecutionMode(null);
                } else {
                  setDeliveryMode('DELIVERY');
                  setDeliveryExecutionMode(value as SalesOrderDeliveryExecutionMode);
                }
                markDirty();
              }}><option value="TRIP">Giao theo chuyến</option><option value="MANUAL">Giao thủ công</option><option value="PICKUP">Giao tại quầy</option></select></label>
              {props.mode === 'create' && (
                <label data-testid="sales-delivery-default-toggle" style={{ display: 'inline-flex', alignItems: 'center', gap: '.3rem', width: 'max-content', minHeight: 0, fontSize: '.7rem', fontWeight: 650, cursor: 'pointer' }}>
                  <input type="checkbox" checked={rememberDeliveryChoice} onChange={(event) => { setRememberDeliveryChoice(event.currentTarget.checked); setEntrySettingsKey(mutationKey('sales-entry-settings-update')); }} style={{ width: 14, minWidth: 14, height: 14, minHeight: 14, margin: 0, padding: 0 }} />
                  <span style={{ fontSize: '.7rem', fontWeight: 650 }}>Dùng làm mặc định</span>
                </label>
              )}
            </div>
            <label><span>Thu tiền</span><select value={collectionPolicy} onChange={(event) => { setCollectionPolicy(event.target.value as SalesOrderCollectionPolicy); markDirty(); }}><option value="COLLECT_ON_DELIVERY">Thu khi giao/nhận</option><option value="PREPAID">Đã trả trước</option>{customerMode === 'EXISTING' && <><option value="COLLECT_AFTER_DELIVERY">Giao trước, thu sau</option><option value="CREDIT_TERMS">Bán chịu theo hạn mức</option></>}</select></label>
            <label><span>Ngày cần hàng</span><input type="date" value={requestedDeliveryDate} onChange={(event) => { setRequestedDeliveryDate(event.target.value); markDirty(); }} /></label>
            {deliveryMode === 'DELIVERY' && customerMode === 'EXISTING' && addresses.length > 0 && (
              <label className={styles.addressField}>
                <span>Địa chỉ giao hàng (tùy chọn)</span>
                <select value={addressId} onChange={(event) => { setAddressId(event.target.value); if (event.target.value) setDeliveryAddressLine1(''); markDirty(); }}>
                  <option value="">Không chọn địa chỉ</option>
                  {addresses.map((item) => <option key={item.id} value={item.id}>{item.label} — {item.address_line1}, {item.ward ?? ''}, {item.province ?? ''}</option>)}
                </select>
              </label>
            )}
            <button type="button" className={styles.moreButton} onClick={() => setShowMore((value) => !value)}>{showMore ? 'Ẩn thông tin thêm' : 'Thông tin thêm'}</button>
            {showMore && <OrderNoteField draftRef={noteDraftRef} />}
          </section>

          {quickOpen && props.canQuickCreateCustomer && (
            <section className={styles.quickCustomerPanel} aria-label="Tạo nhanh khách hàng">
              <header><div><strong>Tạo nhanh khách chính thức</strong><span>Kiểm tra trùng điện thoại, tạo và chọn ngay trong đơn.</span></div><button type="button" onClick={() => setQuickOpen(false)}>Đóng</button></header>
              <label><span>Mã khách</span><input value={quickCustomer.code} onChange={(event) => setQuickCustomer((current) => ({ ...current, code: event.target.value.toUpperCase() }))} /></label>
              <label><span>Tên khách *</span><input value={quickCustomer.name} onChange={(event) => setQuickCustomer((current) => ({ ...current, name: event.target.value }))} /></label>
              <label><span>Số điện thoại</span><input value={quickCustomer.phone} onChange={(event) => setQuickCustomer((current) => ({ ...current, phone: event.target.value }))} /></label>
              <button type="button" className={styles.primaryButton} disabled={busy} onClick={() => void createQuickCustomer()}>Tạo và chọn khách</button>
            </section>
          )}

          <section className={styles.productEntry} aria-label="Nhập hàng hóa">
            <div className={styles.productSearchBox}>
              <div className={styles.productSearchControls}>
                <label className={styles.salesChannelField}><span>Kênh bán *</span><select data-testid="sales-channel-select" value={priceSelectionValue} onChange={(event) => {
                  const value = event.target.value;
                  if (value === 'LAST_PURCHASE') {
                    if (!lastPurchaseChannelId) {
                      onError('Chưa có kênh giá hoạt động để dự phòng khi khách chưa có lịch sử mua.');
                      return;
                    }
                    setSalesChannelId(lastPurchaseChannelId);
                    setPriceSelectionMode('LAST_PURCHASE');
                  } else {
                    setPriceSelectionMode('STANDARD');
                    setSalesChannelId(value);
                  }
                  markDirty();
                }}><option value="">Chọn kênh bán</option><option value="LAST_PURCHASE" disabled={customerMode !== 'EXISTING' || !customerId || !lastPurchaseChannelId}>Giá lần mua trước</option>{entrySettings?.salesChannels.map((channel) => <option key={channel.id} value={channel.id}>{channel.code} — {channel.name}</option>)}</select></label>
                <label><span>Tìm hàng nhanh</span><input ref={searchRef} value={skuTerm} onChange={(event) => setSkuTerm(event.target.value)} onKeyDown={handleSkuKeyDown} placeholder="Tên sản phẩm, mã hàng, SKU hoặc barcode" autoComplete="off" /></label>
              </div>
              {skuLoading && <span className={styles.searchStatus}>Đang tìm…</span>}
              {!skuLoading && skuPreviewLoading && <span className={styles.searchStatus}>Đang cập nhật giá và tồn…</span>}
              {skuSearchError && (
                <p className={styles.priceNotice} role="alert">
                  {skuSearchError}{' '}
                  <button type="button" className={styles.linkButton} onClick={() => setSkuSearchAttempt((current) => current + 1)}>Tìm lại hàng</button>
                </p>
              )}
              {skuPreviewError && (
                <p className={styles.priceNotice} role="alert">
                  Giá và tồn hiện chưa xác minh: {skuPreviewError}{' '}
                  <button type="button" className={styles.linkButton} onClick={() => setSkuSearchAttempt((current) => current + 1)}>Tải lại giá và tồn</button>
                </p>
              )}
              {comboSearch.key === comboSearchKey && comboSearch.loading && <span className={styles.searchStatus}>Đang tìm combo…</span>}
              {comboSearch.key === comboSearchKey && comboSearch.error && <p role="alert" className={styles.priceNotice}>{comboSearch.error} <button type="button" className={styles.linkButton} onClick={() => setSkuSearchAttempt(current => current + 1)}>Tìm lại combo</button></p>}
              {mixedSearch.length > 0 && (
                <div className={styles.skuResults} role="listbox">
                  {mixedSearch.map((row, index) => {
                    if (row.kind === 'COMBO') {
                      const option = row.option;
                      return <button type="button" key={row.key} data-testid={'sales-combo-search-' + option.comboId} className={index === activeSearchIndex ? styles.skuResultActive : styles.skuResult} disabled={busy || comboPending || comboAddPending || !readyForCombo || (!option.selectable && option.code !== 'BASE_PRICE_NOT_FOUND')} onMouseDown={event => event.preventDefault()} onClick={() => chooseCombo(option)}>
                        <div><span>{option.name}</span><strong>Combo {option.sku}</strong><small>{option.unitName || 'Bộ'}</small></div>
                        <div><b>{option.priceMinor !== null ? vnd(option.priceMinor) + ' / bộ' : 'Chưa có giá hiệu lực'}</b>{option.availableBundles !== null && <small>Khả dụng {option.availableBundles} bộ</small>}{option.message && <small className={styles.ineligible}>{option.message}</small>}{option.code === 'BASE_PRICE_NOT_FOUND' && <small>Chọn để kiểm tra giá theo số bộ</small>}</div>
                      </button>;
                    }
                    const option = row.option;
                    return <button type="button" key={row.key} className={index === activeSearchIndex ? styles.skuResultActive : styles.skuResult} disabled={busy || comboAddPending || !option.eligibility.selectable} onMouseDown={(event) => event.preventDefault()} onClick={() => void addSku(option)}>
                      <div><span>{option.productName}</span><strong>SKU {option.sku}</strong><small>{option.productCode}{option.variantName ? ` · ${option.variantName}` : ''}</small></div>
                      <div><b>{searchPriceText(option)}</b><small>{searchInventoryPrimary(option)}</small>{searchInventorySecondary(option) && <small>{searchInventorySecondary(option)}</small>}{option.barcode && <small>Barcode {option.barcode}</small>}{option.eligibility.message ? <small className={option.eligibility.selectable ? styles.eligible : styles.ineligible}>{option.eligibility.message}</small> : null}</div>
                    </button>;
                  })}
                </div>
              )}
              {comboChoice && <div className={styles.priceNotice}>
                <strong>{comboChoice.sku} — {comboChoice.name}</strong>
                <label>Số bộ<input aria-label="Số bộ cần kiểm tra giá" inputMode="numeric" value={comboCount} onChange={event => setComboCount(event.target.value)} disabled={comboAddPending || busy} /></label>
                <button type="button" disabled={comboAddPending || busy} onClick={() => void addComboFromSearch(comboChoice, comboCount)}>Xem giá và thêm combo</button>
                <button type="button" disabled={comboAddPending || busy} onClick={() => setComboChoice(null)}>Bỏ chọn</button>
              </div>}
            </div>
            <p className={styles.keyboardHint}>Gõ để tìm, ↑↓ để chọn, Enter để thêm. Giá được tính theo kênh bán, khách hàng, mã hàng, số lượng và thời điểm.</p>
          </section>

          <section className={styles.orderLines} aria-label="Hàng hóa trong đơn">
            <header className={styles.lineTableHeader}><span>STT</span><span>Hàng hóa</span><span>ĐVT</span><span>SL</span><span>Đơn giá</span><span>CK</span><span>Thành tiền</span><span /></header>
            {comboEnabled && comboDrafts.length > 0 && <SalesOrderComboEditor groups={comboDrafts} context={comboContext} disabled={busy || comboAddPending} ordinaryLineCount={lines.length} groupTotals={estimate.groupTotals} groupDiscounts={estimate.groupDiscounts}
              onChange={groups => { setComboDrafts(groups); markDirty(); }} onPending={setComboPending} />}
            {lines.map((line, index) => {
              const choiceState = line.productId ? lineVariantChoices[line.productId] : undefined;
              const variantOptions = choiceState?.options ?? [];
              const hasCurrentOption = variantOptions.some((variant) => variant.id === line.variantId);
              const lineVariantError = lineVariantErrors[line.clientLineId] ?? choiceState?.error ?? null;
              const priceReady = hasConfirmedLinePrice(line);
              return (
              <article className={styles.orderLineCard} key={line.clientLineId} data-testid={`sales-order-line-${index + 1}`}>
                <BusinessSequenceNumber rowIndex={index} value={lines.length - index} className={styles.lineSequence} />
                <div className={styles.lineIdentity}>
                  <strong>{line.name}</strong>
                  <div className={styles.inlineActions}>
                    <a
                      className={styles.linkButton}
                      href={`/inventory/balances?sku=${encodeURIComponent(line.sku)}&warehouseId=${encodeURIComponent(warehouseId)}`}
                      target="_blank"
                      rel="noreferrer"
                      aria-label={`Mở lịch sử xuất nhập tồn của ${line.sku}`}
                      title="Mở lịch sử xuất nhập tồn trong tab mới"
                    >SKU {line.sku}</a>
                    <button
                      type="button"
                      className={styles.linkButton}
                      aria-expanded={expandedLineId === line.clientLineId}
                      aria-controls={`sales-order-line-details-${index + 1}`}
                      onClick={() => setExpandedLineId((current) => current === line.clientLineId ? null : line.clientLineId)}
                    >
                      {expandedLineId === line.clientLineId ? 'Ẩn chi tiết' : 'Chi tiết'}
                    </button>
                    <button
                      type="button"
                      className={styles.linkButton}
                      aria-label={`Tách dòng ${line.sku}`}
                      title="Tách dòng riêng để bán cùng sản phẩm theo ĐVT khác hoặc điều kiện thương mại khác"
                      disabled={!canPriceOverride || line.resolvingPrice}
                      onClick={() => void splitLine(line.clientLineId)}
                    >↳ Tách dòng</button>
                  </div>
                  <div className={styles.linePriceFeedback}>
                    <small
                      className={line.priceError && line.pricingErrorCode !== 'BASE_PRICE_NOT_FOUND' ? styles.ineligible : styles.priceNotice}
                      title={line.priceError ?? undefined}
                    >
                      {line.priceError
                        ? (line.pricingErrorCode === 'BASE_PRICE_NOT_FOUND' && hasValidManualPrice(line)
                          ? `Đã nhận giá nhập tay ${vnd(line.manualUnitPriceMinor)}.`
                          : line.priceError)
                        : line.resolvingPrice ? 'Đang tính giá…' : !priceReady ? 'Chưa xác minh giá' : '\u00a0'}
                    </small>
                    {!priceReady && !line.resolvingPrice && (
                      <button
                        type="button"
                        className={styles.linkButton}
                        onClick={() => void repriceLines([line], new Date().toISOString())}
                      >Tính lại giá</button>
                    )}
                  </div>
                </div>
                <div className={styles.unitCell}>
                  <select
                    ref={(node) => {
                      if (node) variantRefs.current.set(line.clientLineId, node);
                      else variantRefs.current.delete(line.clientLineId);
                    }}
                    className={styles.directPriceInput}
                    data-testid={`sales-line-variant-select-${index + 1}`}
                    aria-label={`Chọn ĐVT cho ${line.sku}`}
                    value={line.variantId}
                    disabled={line.resolvingPrice || choiceState?.loading === true}
                    onFocus={() => {
                      if (line.productId) void loadProductVariants(line.productId);
                      else void resolveLineProduct(line);
                    }}
                    onChange={(event) => void changeLineVariant(line.clientLineId, event.target.value)}
                  >
                    {!hasCurrentOption && <option value={line.variantId}>{line.unitCode || 'ĐVT'}</option>}
                    {variantOptions.map((variant) => <option key={variant.id} value={variant.id}>{variantBusinessLabel(variant)}</option>)}
                  </select>
                  {lineVariantError && (
                    <>
                      <small className={styles.ineligible}>{lineVariantError}</small>
                      <button
                        type="button"
                        className={styles.linkButton}
                        disabled={choiceState?.loading === true}
                        onClick={() => void (line.productId
                          ? loadProductVariants(line.productId)
                          : resolveLineProduct(line))}
                      >Tải lại ĐVT</button>
                    </>
                  )}
                </div>
                <div className={styles.quantityCell}>
                  <span>SL</span>
                  <div className={styles.quantityStepper}>
                    <button type="button" className={styles.quantityMinus} aria-label={`Giảm số lượng ${line.sku}`} onClick={() => changeQuantity(index, -1)}>−</button>
                    <input
                      ref={(node) => {
                        if (node) quantityRefs.current.set(line.clientLineId, node);
                        else quantityRefs.current.delete(line.clientLineId);
                      }}
                      aria-label={`Số lượng ${line.sku}`}
                      inputMode="decimal"
                      value={line.quantity}
                      onChange={(event) => {
                        const value = event.target.value;
                        setLines((current) => current.map((item, itemIndex) => itemIndex === index ? {
                          ...item,
                          quantity: value,
                          savedUnitPriceMinor: null,
                          pricingFingerprint: '',
                          priceSteps: [],
                          priceError: null,
                          pricingErrorCode: null,
                          resolvingPrice: true,
                        } : item));
                        markDirty();
                      }}
                      onFocus={(event) => event.currentTarget.select()}
                      onClick={(event) => event.currentTarget.select()}
                      onKeyDown={(event) => {
                        if (event.key === 'Enter') {
                          event.preventDefault();
                          event.currentTarget.blur();
                        }
                      }}
                      onBlur={() => compactLineQuantity(index)}
                    />
                    <button type="button" className={styles.quantityPlus} aria-label={`Tăng số lượng ${line.sku}`} onClick={() => changeQuantity(index, 1)}>+</button>
                  </div>
                </div>
                <div className={styles.priceCell}>
                  <span>Đơn giá</span>
                  {canPriceOverride ? (
                    <input
                      ref={(node) => {
                        if (node) priceRefs.current.set(line.clientLineId, node);
                        else priceRefs.current.delete(line.clientLineId);
                      }}
                      className={styles.directPriceInput}
                      aria-label={`Đơn giá ${line.sku}`}
                      inputMode="numeric"
                      value={formatVndInput(line.manualUnitPriceMinor || (priceReady ? finalUnitPrice(line) : ''))}
                      placeholder={line.pricingErrorCode === 'BASE_PRICE_NOT_FOUND' ? 'Nhập giá' : undefined}
                      onFocus={(event) => event.currentTarget.select()}
                      onClick={(event) => event.currentTarget.select()}
                      onChange={(event) => {
                        const value = event.target.value.replace(/\D/g, '');
                        setLines((current) => current.map((item, itemIndex) => itemIndex === index ? {
                          ...item,
                          manualUnitPriceMinor: value,
                          // Retain the persisted context while the user replaces a manual price.
                          // resetManualPrice prevents the old final price from being reused while empty.
                          resetManualPrice: value === '',
                        } : item));
                        markDirty();
                      }}
                    />
                  ) : (
                    <strong>{priceReady ? vnd(finalUnitPrice(line)) : '—'}</strong>
                  )}
                  {line.manualUnitPriceMinor && <small className={styles.manualBadge}>Giá đã sửa</small>}
                  {line.manualUnitPriceMinor && line.pricingFingerprint && canPriceOverride && (
                    <button type="button" className={styles.linkButton} aria-label={`Dùng lại giá hệ thống cho ${line.sku}`} onClick={() => useSystemPrice(index)}>Giá hệ thống</button>
                  )}
                </div>
                <div className={styles.discountCell}>
                  <span>CK</span>
                  {canDiscountOverride ? (
                    <div className={styles.discountControls}>
                      <select
                        aria-label={`Cách CK ${line.sku}`}
                        value={line.discountMode}
                        disabled={estimate.documentDiscountTotal > 0n}
                        onChange={(event) => {
                          const mode = event.target.value as SalesOrderLineDiscountMode;
                          setLines((current) => current.map((item, itemIndex) => itemIndex === index ? { ...item, discountMode: mode } : item));
                          markDirty();
                        }}
                      >
                        <option value="PERCENT">%</option>
                        <option value="PER_UNIT">đ/ĐVT</option>
                        <option value="TOTAL_AMOUNT">Tổng đ</option>
                      </select>
                      <input
                        aria-label={`Chiết khấu ${line.sku}`}
                        inputMode="decimal"
                        value={line.discountValue}
                        disabled={estimate.documentDiscountTotal > 0n}
                        onFocus={(event) => event.currentTarget.select()}
                        onClick={(event) => event.currentTarget.select()}
                        onChange={(event) => {
                          const raw = event.target.value;
                          const value = line.discountMode === 'PERCENT'
                            ? raw.replace(/[^0-9.]/g, '')
                            : raw.replace(/\D/g, '');
                          setLines((current) => current.map((item, itemIndex) => itemIndex === index ? { ...item, discountValue: value } : item));
                          markDirty();
                        }}
                      />
                    </div>
                  ) : (
                    <strong>{discountValueText(line)}</strong>
                  )}
                </div>
                <div className={styles.priceCell}><span>Thành tiền</span><strong>{priceReady ? vnd(estimate.details[index]?.total ?? 0n) : '—'}</strong></div>
                <button type="button" className={styles.removeLineButton} onClick={() => { setLines((current) => current.filter((_, itemIndex) => itemIndex !== index)); markDirty(); }}>Xóa</button>
                <div
                  id={`sales-order-line-details-${index + 1}`}
                  className={styles.lineDetails}
                  hidden={expandedLineId !== line.clientLineId}
                >
                  <div className={styles.priceTrace}>
                    <div><span>Giá nền</span><b>{automaticPriceText(line, line.baseUnitPriceMinor)}</b></div>
                    <div><span>Giá hệ thống</span><b>{automaticPriceText(line, line.systemUnitPriceMinor)}</b></div>
                    {line.priceSteps.length === 0 && <span>{line.pricingErrorCode === 'BASE_PRICE_NOT_FOUND' ? 'Dòng này đang chờ giá nhập tay.' : 'Công Ty sẽ tính lại giá khi lưu.'}</span>}
                    {line.priceSteps.filter((step) => step.kind !== 'RESOLUTION').map((step, stepIndex) => <div key={`${step.kind}-${stepIndex}`}><span>{pricingLabel(step)}</span><b>{step.afterUnitPriceMinor ? vnd(step.afterUnitPriceMinor) : '—'}</b></div>)}
                    <div><span>Ngữ cảnh</span><b>{priceSelectionMode === 'LAST_PURCHASE' ? 'Giá lần mua trước' : (entrySettings?.salesChannels.find((channel) => channel.id === salesChannelId)?.name ?? 'Chưa chọn giá')}</b></div>
                    <div><span>Thuế Công Ty · {line.taxMode === 'INCLUSIVE' ? 'Giá đã gồm thuế' : 'Giá chưa gồm thuế'} · {line.taxRate}%</span><b>Tính lại sau phân bổ chiết khấu đơn</b></div>
                  </div>
                </div>
              </article>
              );
            })}
            {lines.length === 0 && comboDrafts.length === 0 && <p className={styles.empty}>Chưa có hàng hóa. Dùng ô tìm nhanh phía trên để thêm hàng.</p>}
          </section>
          <div data-testid="sales-order-scroll-sentinel" className={styles.scrollSentinel}>Cuối danh sách hàng hóa</div>
        </div>

        <footer className={styles.orderEditorFooter}>
          <section className={styles.documentDiscountPanel} aria-label="Chiết khấu bổ sung toàn đơn">
            <div><span>Khuyến mãi / bảng giá</span><strong>Đã phản ánh trong giá hệ thống</strong></div>
            {canDiscountOverride ? (
              <>
                <label><span>Chiết khấu bổ sung toàn đơn</span><select data-testid="document-discount-mode" value={documentDiscountMode} disabled={hasLineDiscount} onChange={(event) => { const mode = event.target.value as SalesOrderDocumentDiscountMode; setDocumentDiscountMode(mode); if (mode === 'NONE') { setDocumentDiscountValue('0'); setDocumentDiscountReason(''); } markDirty(); }}><option value="NONE">Không áp dụng</option><option value="PERCENT">Phần trăm</option><option value="TOTAL_AMOUNT">Tổng tiền VND</option></select></label>
                {documentDiscountMode !== 'NONE' && <label><span>{documentDiscountMode === 'PERCENT' ? 'Tỷ lệ %' : 'Số tiền VND'}</span><input inputMode="decimal" value={documentDiscountValue} onChange={(event) => { setDocumentDiscountValue(event.target.value); markDirty(); }} /></label>}
                {documentDiscountMode !== 'NONE' && <label className={styles.documentDiscountReason}><span>Lý do *</span><input value={documentDiscountReason} maxLength={1000} onChange={(event) => { setDocumentDiscountReason(event.target.value); markDirty(); }} /></label>}
              </>
            ) : (
              <p>Không có quyền nhập chiết khấu bổ sung.</p>
            )}
          </section>
          <section className={styles.taxSummary} aria-label="Tổng kết thuế và thanh toán">
            <div><span>Tiền hàng theo giá cuối</span><strong>{(unresolvedPriceLines.length || comboStale || comboPending || comboAddPending) ? '—' : vnd(estimate.gross - estimate.comboRounding)}</strong></div>
            <div><span>Chiết khấu</span><strong>{(unresolvedPriceLines.length || comboStale || comboPending || comboAddPending) ? '—' : `- ${vnd(estimate.discount - estimate.comboRounding)}`}</strong></div>
            <div><span>Thuế sau phân bổ</span><strong>{(unresolvedPriceLines.length || comboStale || comboPending || comboAddPending) ? '—' : vnd(estimate.tax)}</strong></div>
            <div className={styles.grandTotal}><span>Tổng thanh toán dự kiến</span><strong>{(unresolvedPriceLines.length || comboStale || comboPending || comboAddPending) ? 'Chưa đủ giá' : vnd(estimate.total)}</strong></div>
          </section>
          <div className={styles.footerActions}>
            <button type="button" onClick={requestClose}>Đóng</button>
            {props.mode === 'manual-edit' ? (
              <button type="button" className={styles.primaryButton} disabled={busy} onClick={() => void save(false)}>{busy ? 'Đang lưu…' : 'Lưu thay đổi'}</button>
            ) : (
              <>
                <button type="button" className={styles.primaryButton} disabled={busy} onClick={() => void save(false)}>{busy ? 'Đang lưu…' : 'Lưu nháp'}</button>
                {props.canConfirm && (!comboDrafts.length || props.comboSalesEnabled) && !version?.comboSnapshotInvalid && <button type="button" className={styles.confirmButton} disabled={busy} onClick={() => void save(true)}>Lưu và xác nhận</button>}
              </>
            )}
          </div>
        </footer>
      </section>
    </div>
  );
}
