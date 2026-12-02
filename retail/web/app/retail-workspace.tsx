'use client';
import { createIdempotencyKey } from '@npp/contracts';
import { clearRetailLocalDraft, readRetailLocalDraft, writeRetailLocalDraft, validRetailDraftIdentity, type RetailLocalDraft } from '../lib/retail-local-draft';
import { enqueueRetailDraftIntent, readRetailDraftIntent, updateRetailDraftIntent, validRetailDraftIntent, type RetailDraftIntent } from '../lib/retail-draft-outbox';
import { activeDraftRevision, retailSavedCartMatches, draftMatchesRetailContext, draftMatchesQueuedIntent, projectedRetailDraftTotal, sameSavedDraft } from '../lib/retail-order-consistency.mjs';
import { retailComboContextKey, retailComboQuoteCurrent, retailComboSelection, currentRetailOrderVersion, splitRetailSavedVersion, comboCartFromSavedGroup, matchRetailComboGroups, rebaseRetailComboCart, retailComboStockStatus, retailReceiptLines, type RetailComboStockStatus, type RetailComboCartFacts, type RetailSavedComboGroup } from '../lib/retail-combo-cart.mjs';
import { RetailComboPicker, type RetailComboOption } from './retail-combo-picker';
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { PrinterSettingsPanel } from './printer-settings-panel';
import { captureReceiptPng, shareReceiptPng } from '../lib/retail-receipt-image';
import { RetailPrintTemplatePreview } from './retail-print-template-preview';
import { requestRetailPwaInstall } from './pwa-registration';
import {
    getRetailNotificationState,
    requestRetailNotificationPermission,
    retailNotificationStatusLabel,
    RETAIL_NOTIFICATION_FOREGROUND_EVENT,
    sendRetailNotificationTest,
    subscribeRetailNotificationState,
    unregisterRetailNotificationForLogout,
    type RetailForegroundNotification,
    type RetailNotificationState,
} from './retail-notification-runtime';
import {
    DEFAULT_PRINTER_SETTINGS,
    PRINTER_SETTINGS_STORAGE_KEY,
    RetailPrinterError,
    buildSalesOrderPrintPayload,
    loadPrinterSettings,
    printWithConfiguredPrinter,
    printerSettingsSummary,
    savePrinterSettings,
    type PrinterPaper,
    type PrinterSettings,
} from '../lib/printer-bridge';
type Product = {
    id: string;
    productCode: string;
    imageKey?: string | null;
    productName: string;
    sku: string;
    barcode?: string | null;
    unitCode: string;
    unitName: string;
    allowsFractional: boolean | null;
};
type Customer = {
    id: string;
    code?: string | null;
    name: string;
};
type PriceRule = {
    priceListCode?: string | null;
    priceListType?: string | null;
    adjustmentType?: string | null;
    beforeUnitPriceMinor?: string | null;
    afterUnitPriceMinor?: string | null;
};
type OrderLine = {
    id: string;
    variantId: string;
    sku: string;
    itemName: string;
    unitCode: string;
    unitName: string;
    allowsFractional?: boolean | null;
    quantity: string;
    unitPrice: string;
    lineTotal: string;
    priceSource?: 'PRICE_ENGINE' | 'MANUAL_OVERRIDE';
    taxMode: 'EXCLUSIVE' | 'INCLUSIVE';
    taxRate: string;
};
type Order = {
    id: string;
    number: string | null;
    status: 'draft' | 'confirmed' | 'closed' | 'cancelled';
    currentVersionNumber: string;
    deliveryMode: string;
    fulfillmentStatus: string;
    settlementStatus: string;
    collectionPolicy: string;
    customerMode: 'WALK_IN' | 'EXISTING';
    customerId: string;
    customerName: string;
    customerPhone?: string | null;
    total: string;
    revision: string;
    warehouseId: string;
    warehouseName: string;
    salesChannelCode?: string | null;
    salesChannelName?: string | null;
    createdAt: string;
    updatedAt: string;
    receivableRemainingAmount?: string;
    subtotal?: string;
    discountTotal?: string;
    note?: string | null;
    documentDiscountMode?: 'NONE' | 'TOTAL_AMOUNT' | 'PERCENT';
    documentDiscountValue?: string;
    documentDiscountReason?: string | null;
    versions?: {
        versionNumber: string;
        revision: string;
        status?: string;
        total?: string;
        lines?: OrderLine[];
        comboGroups?: RetailSavedComboGroup[];
        comboSnapshotInvalid?: boolean;
    }[];
};
type CartLine = Product & {
    combo?: RetailComboCartFacts;
    quantity: string;
    taxMode: 'EXCLUSIVE' | 'INCLUSIVE';
    taxRate: string;
};
type Availability = {
    variantId: string;
    salesOrderLineId?: string;
    comboCheckoutStock?: { revision: string; status: RetailComboStockStatus };
    availabilityStatus: 'AVAILABLE' | 'UNAVAILABLE' | 'NOT_APPLICABLE';
    availableQuantity: string | null;
};
type Bootstrap = {
    comboPreviewEnabled?: boolean;
    comboCheckoutPreviewEnabled?: boolean;
    settings: {
        defaultTaxMode: 'EXCLUSIVE' | 'INCLUSIVE';
        defaultTaxRate: string;
        defaultWarehouseId?: string | null;
        permissions?: {
            canPriceOverride?: boolean;
            canDiscountOverride?: boolean;
            canConfirm?: boolean;
            canCancel?: boolean;
            canNegativeStockIssue?: boolean;
        };
    };
    warehouses: {
        id: string;
        code: string;
        name: string;
    }[];
    canBrowseCompanyCustomers: boolean;
    recentCustomers: Customer[];
    categories: {
        id: string;
        code: string;
        name: string;
    }[];
    orders: Order[];
};
type PricePreview = {
    finalUnitPriceMinor: string;
    lineTotalMinor: string;
    resolutionFingerprint?: string;
    channelCode?: string;
    appliedRules?: PriceRule[];
};
type PriceBatchResult = {
    variantId: string;
    quantity: string;
    status: 'OK' | 'MANUAL_PRICE_REQUIRED' | 'NOT_PRICEABLE' | 'ERROR';
    code?: string;
    message?: string;
    retryable?: boolean;
    finalUnitPriceMinor?: string;
    lineTotalMinor?: string;
    resolutionFingerprint?: string;
    channelCode?: string;
    appliedRules?: PriceRule[];
};
type CachedPricePreview = PricePreview & {
    inputKey: string;
};
type CachedPriceFailure = {
    inputKey: string;
    code: string;
    message?: string;
};
export type RetailTab = 'home' | 'entry' | 'orders' | 'settings';
type RetailWorkspaceProps = {
    activeTab: RetailTab;
    onTabChange: (tab: RetailTab) => void;
};
type PaymentMethod = 'CASH' | 'BANK_TRANSFER';
type PrintPaper = PrinterPaper;
const SALES_ORDER_PRINT_LINE_FIELDS = ['line_no', 'line_item', 'line_sku', 'line_quantity', 'line_unit', 'line_unit_price', 'line_total'] as const;
type SettingsPanel = 'account' | 'notifications' | 'printer' | 'template' | 'logout' | null;
function settingsPanelTitle(panel: Exclude<SettingsPanel, null>) {
    if (panel === 'account') return 'Tài khoản';
    if (panel === 'notifications') return 'Thông báo';
    if (panel === 'printer') return 'Thiết lập in';
    if (panel === 'template') return 'Mẫu phiếu';
    return 'Đăng xuất';
}
type PrintTemplate = {
    documentType: string;
    templateCode: string;
    name: string;
    pageSize: 'A4' | 'A5';
    fontSizePercent?: number;
    visibleFieldKeys: string[];
    fields?: {
        key: string;
        label: string;
        defaultSelected: boolean;
    }[];
    heading?: string | null;
    title?: string | null;
    subtitle?: string | null;
    isCustomized?: boolean;
    updatedAt?: string | null;
};
type ApiErrorShape = {
    code?: string;
    message?: string;
    retryable?: boolean;
    details?: Record<string, unknown>;
};
declare global {
    interface Window {
        BarcodeDetector?: new (options?: {
            formats?: string[];
        }) => {
            detect(source: HTMLVideoElement): Promise<Array<{
                rawValue: string;
            }>>;
        };
    }
}
class RetailApiError extends Error {
    readonly code: string;
    readonly retryable: boolean;
    readonly details: Record<string, unknown>;
    readonly status: number;
    constructor(error: ApiErrorShape | undefined, status: number) {
        super(error?.message ?? 'Không thể thực hiện thao tác');
        this.name = 'RetailApiError';
        this.code = error?.code ?? 'RETAIL_REQUEST_FAILED';
        this.retryable = error?.retryable === true;
        this.details = error?.details ?? {};
        this.status = status;
    }
}
const money = new Intl.NumberFormat('vi-VN', { style: 'currency', currency: 'VND', maximumFractionDigits: 0 });
const moneyNumber = new Intl.NumberFormat('vi-VN', { maximumFractionDigits: 0 });
const quantityNumber = new Intl.NumberFormat('vi-VN', { maximumFractionDigits: 6 });
const pickerQuantityNumber = new Intl.NumberFormat('vi-VN', { maximumFractionDigits: 1 });
const displayUnit = (unitName?: string | null, unitCode?: string | null) => unitName?.trim() || unitCode?.trim() || '—';
const PRODUCT_IMAGE_BASE = 'https://pub-7d2987fab97d4e3ebb2021a823973862.r2.dev/app-customer/products';
const PRODUCT_PAGE_SIZE = 30;
const ORDER_VISIBLE_STEP = 30;
const ORDER_BATCH_SIZE = 100;
const ORDER_BATCH_FETCH_SIZE = ORDER_BATCH_SIZE + 1;
const PRINT_PAPER_STORAGE_KEY = 'retail.print.paper';
const PRINT_TEMPLATE_STORAGE_KEY = 'retail.print.template';
const STOCK_ISSUED_FULFILLMENT_STATUSES = new Set(['partially_issued', 'issued', 'partially_fulfilled', 'fulfilled']);
const linesOf = (order: Order | null) => order?.versions?.find((item) => item.versionNumber === order.currentVersionNumber)?.lines ?? order?.versions?.find((item) => item.status === 'draft')?.lines ?? order?.versions?.[0]?.lines ?? [];
function normalizeQuantityInput(value: string | number | null | undefined) {
    const text = String(value ?? '').trim();
    const match = /^(\d+)(?:\.(\d+))?$/.exec(text);
    if (!match)
        return text;
    const whole = match[1].replace(/^0+(?=\d)/, '') || '0';
    const fraction = (match[2] ?? '').replace(/0+$/, '');
    return fraction ? `${whole}.${fraction}` : whole;
}
function savedOrderHasCombo(order: Order | null) {
    const version = currentRetailOrderVersion(order);
    return Boolean(version ? version.comboSnapshotInvalid || version.comboGroups?.length
        : order?.versions?.some(row => row.comboSnapshotInvalid || row.comboGroups?.length));
}
function cartFromOrder(order: Order): CartLine[] {
    const version = currentRetailOrderVersion(order);
    const split = !version && savedOrderHasCombo(order) ? null : splitRetailSavedVersion(version, linesOf(order));
    if (!split) throw new Error('Dữ liệu nhóm combo chưa đầy đủ. Không thể mở để sửa đơn.');
    const key = retailComboContextKey(order.warehouseId, order.customerMode, order.customerId);
    return [
        ...split.looseLines.map((line) => ({ id: line.variantId, productCode: line.sku, imageKey: null, productName: line.itemName, sku: line.sku, unitCode: line.unitCode, unitName: line.unitName, allowsFractional: line.allowsFractional ?? null, quantity: normalizeQuantityInput(line.quantity), taxMode: line.taxMode, taxRate: line.taxRate })),
        ...split.groups.map(group => comboCartFromSavedGroup(group, key)),
    ];
}
const manualPricesFromOrder = (order: Order): Record<string, string> => Object.fromEntries((splitRetailSavedVersion(currentRetailOrderVersion(order), linesOf(order))?.looseLines ?? []).filter((line) => line.priceSource === 'MANUAL_OVERRIDE').map((line) => [line.variantId, normalizeVndInput(line.unitPrice)]));
async function api<T>(path: string, init?: RequestInit) {
    // The Company gateway has a 15-second upstream limit, but a disconnected
    // browser can hang before reaching it. Bound the entire client request and
    // preserve callers' AbortSignal so unmounted searches do not report errors.
    const controller = new AbortController();
    const externalSignal = init?.signal;
    const abort = () => controller.abort();
    if (externalSignal?.aborted) abort();
    else externalSignal?.addEventListener('abort', abort, { once: true });
    const timeout = window.setTimeout(abort, 20_000);
    try {
        const response = await fetch(path, {
            cache: 'no-store', ...init, signal: controller.signal,
            headers: { Accept: 'application/json', ...(init?.headers ?? {}) },
        });
        const payload = await response.json().catch(() => null) as {
            data?: T;
            error?: ApiErrorShape;
        } | null;
        if (!response.ok || payload?.error)
            throw new RetailApiError(payload?.error, response.status);
        return payload?.data as T;
    } catch (reason) {
        if (controller.signal.aborted && !externalSignal?.aborted) {
            throw new RetailApiError({ code: 'RETAIL_CLIENT_TIMEOUT', message: 'Kết nối quá lâu, chưa xác minh được kết quả. Hãy kiểm tra trạng thái đơn và thử lại.', retryable: true }, 504);
        }
        if (reason instanceof TypeError) {
            throw new RetailApiError({ code: 'RETAIL_CONNECTION_UNAVAILABLE', message: 'Không kết nối được hệ thống Công Ty. Dữ liệu đang chọn chưa được xác nhận lưu.', retryable: true }, 503);
        }
        throw reason;
    } finally {
        window.clearTimeout(timeout);
        externalSignal?.removeEventListener('abort', abort);
    }
}
function loadRetailComboOptions(search: string, signal: AbortSignal) {
    return api<RetailComboOption[]>('/api/retail/combos?' + new URLSearchParams({ search, limit: '30' }), { signal });
}
type RetailComboQuoteResponse = {
    comboId: string; bundleCount: string; warehouseId: string; taxBasis: 'INCLUSIVE' | 'EXCLUSIVE';
    finalUnitPriceMinor: string; totals: { total: string }; availableBundles: string; fingerprint: string;
};
function normalizedQuantity(value: string, fractional: boolean | null) {
    const n = Number(value);
    if (!Number.isFinite(n) || n <= 0)
        return '0';
    return fractional ? String(Math.min(n, 999999)) : String(Math.max(1, Math.trunc(n)));
}
function productImage(key?: string | null) { const value = String(key ?? '').trim(); return value ? `${PRODUCT_IMAGE_BASE}/${encodeURIComponent(value)}.webp` : ''; }
function orderLabel(order: Order) { if (order.status === 'closed')
    return order.settlementStatus === 'paid' ? 'Đã hoàn thành · Đã thu đủ' : 'Đã hoàn thành · Còn phải thu'; if (order.status === 'confirmed')
    return STOCK_ISSUED_FULFILLMENT_STATUSES.has(order.fulfillmentStatus) ? 'Đã xuất kho' : 'Đã chốt'; if (order.status === 'cancelled')
    return 'Đã hủy'; return 'Đang lập'; }
function formatQuantity(value: string | number | null | undefined) { const number = Number(value); return Number.isFinite(number) ? quantityNumber.format(number) : '—'; }
function availabilityLabel(row: Availability | undefined, loading = false) { if (loading)
    return 'Đang tính'; if (!row)
    return 'Đang tải'; if (row.availabilityStatus === 'NOT_APPLICABLE')
    return 'Không áp dụng'; if (row.availabilityStatus === 'UNAVAILABLE')
    return 'Không đủ'; return formatQuantity(row.availableQuantity); }
function pickerAvailabilityLabel(row: Availability | undefined) {
    if (!row || row.availabilityStatus !== 'AVAILABLE') return '—';
    const value = Number(row.availableQuantity);
    return Number.isFinite(value) ? pickerQuantityNumber.format(value) : '—';
}
function progressStage(order: Order | null) { if (!order)
    return 0; if (order.status === 'closed')
    return 3; if (order.status === 'confirmed' && STOCK_ISSUED_FULFILLMENT_STATUSES.has(order.fulfillmentStatus))
    return 2; if (order.status === 'confirmed')
    return 1; return 0; }
function dateLabel(value?: string) { if (!value)
    return '—'; const date = new Date(value); return Number.isNaN(date.getTime()) ? '—' : date.toLocaleString('vi-VN', { dateStyle: 'short', timeStyle: 'short' }); }
function orderStageLabel(order: Order) {
    if (order.status === 'closed') return 'Đã hoàn thành';
    if (order.status === 'confirmed' && STOCK_ISSUED_FULFILLMENT_STATUSES.has(order.fulfillmentStatus)) return 'Đã xuất kho';
    if (order.status === 'confirmed') return 'Đã chốt';
    if (order.status === 'cancelled') return 'Đã hủy';
    return 'Đang lập';
}
function orderPaymentLabel(order: Order) {
    const settlement = String(order.settlementStatus ?? '').toLowerCase();
    if (settlement === 'paid') return 'Đã thu đủ';
    if (settlement === 'partially_paid' || settlement === 'partial') return 'Đã thu một phần';
    if (order.status === 'closed') return 'Còn phải thu';
    return null;
}
function orderListDateLabel(value?: string) {
    if (!value) return '—';
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return '—';
    const day = String(date.getDate()).padStart(2, '0');
    const month = String(date.getMonth() + 1).padStart(2, '0');
    const year = String(date.getFullYear()).slice(-2);
    const hour = String(date.getHours()).padStart(2, '0');
    const minute = String(date.getMinutes()).padStart(2, '0');
    return `${hour}:${minute} ${day}/${month}/${year}`;
}
function localDateKey(value?: string) {
    if (!value) return '';
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return '';
    const year = String(date.getFullYear());
    const month = String(date.getMonth() + 1).padStart(2, '0');
    const day = String(date.getDate()).padStart(2, '0');
    return `${year}-${month}-${day}`;
}
function displayFilterDate(value: string) {
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
    return match ? `${match[3]}/${match[2]}/${match[1]}` : value;
}
function errorMessage(reason: unknown, fallback: string) { return reason instanceof Error ? reason.message : fallback; }
function isRevisionConflict(reason: unknown) { return reason instanceof RetailApiError && (reason.code.includes('CONFLICT') || typeof reason.details.currentRevision === 'string'); }
function isShortage(row: Availability | undefined, requested: string) { if (!row || row.availabilityStatus === 'NOT_APPLICABLE')
    return false; if (row.availabilityStatus === 'UNAVAILABLE')
    return true; const available = Number(row.availableQuantity); const quantity = Number(requested); return Number.isFinite(available) && Number.isFinite(quantity) && available < quantity; }
function safePaper(value: string | null): PrintPaper | null { return value === 'A4' || value === 'A5' || value === '80mm' || value === '58mm' ? value : null; }
function printPageCss(paper: PrintPaper) { return `@page { size: ${paper === '80mm' ? '80mm 120mm' : paper === '58mm' ? '58mm 100mm' : paper}; margin: ${paper === '80mm' || paper === '58mm' ? '4mm' : '10mm'}; }`; }
function printPaperClass(paper: PrintPaper) { return paper === 'A4' ? 'a4' : paper === 'A5' ? 'a5' : paper === '80mm' ? '80' : '58'; }
function normalizePrintFontSizePercent(value: unknown) { const percent = Number(value); return Number.isInteger(percent) ? Math.max(80, Math.min(140, percent)) : 100; }
function normalizeVndInput(value: string | number | null | undefined) {
    const text = String(value ?? '').trim();
    const serializedVnd = text.match(/^(\d+)\.0{6}$/);
    const digits = serializedVnd?.[1] ?? text.replace(/\D/g, '');
    return digits.replace(/^0+(?=\d)/, '');
}
function statusTone(order: Order) {
    if (order.status === 'cancelled')
        return 'cancelled';
    if (order.status === 'closed')
        return order.settlementStatus === 'paid' ? 'paid' : 'debt';
    if (order.status === 'confirmed' && STOCK_ISSUED_FULFILLMENT_STATUSES.has(order.fulfillmentStatus))
        return 'issued';
    if (order.status === 'confirmed')
        return 'confirmed';
    return 'draft';
}
function isToday(value?: string) {
    if (!value)
        return false;
    const date = new Date(value);
    const now = new Date();
    return !Number.isNaN(date.getTime()) && date.getFullYear() === now.getFullYear() && date.getMonth() === now.getMonth() && date.getDate() === now.getDate();
}
function isNotificationOrderId(value: string | null) {
    return Boolean(value && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value));
}
export default function RetailWorkspace({ activeTab, onTabChange }: RetailWorkspaceProps) {
    const [boot, setBoot] = useState<Bootstrap | null>(null);
    const [orders, setOrders] = useState<Order[]>([]);
    const [ordersHasMore, setOrdersHasMore] = useState(false);
    const [ordersLoadingMore, setOrdersLoadingMore] = useState(false);
    const [orderVisibleCount, setOrderVisibleCount] = useState(ORDER_VISIBLE_STEP);
    const [order, setOrder] = useState<Order | null>(null);
    const [cart, setCart] = useState<CartLine[]>([]);
    const [comboPickerOpen, setComboPickerOpen] = useState(false);
    const [comboQuoteErrors, setComboQuoteErrors] = useState<Record<string, { inputKey: string; message: string }>>({});
    const [deviceDraftUserId, setDeviceDraftUserId] = useState<string | null>(null);
    const [deviceDraftReady, setDeviceDraftReady] = useState(false);
    const [deviceDraftOffer, setDeviceDraftOffer] = useState<RetailLocalDraft | null>(null);
    const [deviceDraftHold, setDeviceDraftHold] = useState<{ orderId: string | null; draftRevision: string | null } | null>(null);
    const [deviceDraftStatus, setDeviceDraftStatus] = useState<'checking' | 'saving' | 'saved' | 'unavailable' | 'none'>('checking');
    const deviceDraftWriteQueue = useRef<Promise<void>>(Promise.resolve());
    const deviceDraftSerial = useRef(0);
    const deviceDraftWritable = useRef(true);
    const [draftOutbox, setDraftOutbox] = useState<RetailDraftIntent | null>(null);
    const draftOutboxRef = useRef<RetailDraftIntent | null>(null);
    const draftOutboxReplaying = useRef(false);
    const [quantityInputs, setQuantityInputs] = useState<Record<string, string>>({});
    const [available, setAvailable] = useState<Availability[]>([]);
    const [availabilityLoading, setAvailabilityLoading] = useState(false);
    const [availabilityError, setAvailabilityError] = useState<string | null>(null);
    const [comboStock, setComboStock] = useState<{key: string; status: RetailComboStockStatus; message?: string} | null>(null);
    const [availabilityRetryEpoch, setAvailabilityRetryEpoch] = useState(0);
    const [open, setOpen] = useState(false);
    const [search, setSearch] = useState('');
    const [categoryId, setCategoryId] = useState('');
    const [products, setProducts] = useState<Product[]>([]);
    const [productsHasMore, setProductsHasMore] = useState(false);
    const [productsLoading, setProductsLoading] = useState(false);
    const [productAvailability, setProductAvailability] = useState<Availability[]>([]);
    const [productAvailabilityLoading, setProductAvailabilityLoading] = useState(false);
    const [selected, setSelected] = useState<Map<string, {
        product: Product;
        quantity: string;
    }>>(new Map());
    const [multiSelect, setMultiSelect] = useState(true);
    const multiSelectRef = useRef(true);
    const [customerPickerOpen, setCustomerPickerOpen] = useState(false);
    const [customerSearch, setCustomerSearch] = useState('');
    const [customerResults, setCustomerResults] = useState<Customer[]>([]);
    const [customerLoading, setCustomerLoading] = useState(false);
    const [customerMode, setCustomerMode] = useState<'WALK_IN' | 'EXISTING'>('WALK_IN');
    const [customerId, setCustomerId] = useState('');
    const [customerName, setCustomerName] = useState('Khách lẻ');
    const [warehouseId, setWarehouseId] = useState('');
    const [warehousePickerOpen, setWarehousePickerOpen] = useState(false);
    const [priceDetailsOpen, setPriceDetailsOpen] = useState(false);
    const [discountOpen, setDiscountOpen] = useState(false);
    const [documentDiscountMode, setDocumentDiscountMode] = useState<'NONE' | 'TOTAL_AMOUNT' | 'PERCENT'>('NONE');
    const [documentDiscountValue, setDocumentDiscountValue] = useState('0');
    const [documentDiscountReason, setDocumentDiscountReason] = useState('');
    const [discountDraftMode, setDiscountDraftMode] = useState<'NONE' | 'TOTAL_AMOUNT' | 'PERCENT'>('TOTAL_AMOUNT');
    const [discountDraftValue, setDiscountDraftValue] = useState('');
    const [discountDraftReason, setDiscountDraftReason] = useState('');
    const [noteOpen, setNoteOpen] = useState(false);
    const [note, setNote] = useState('');
    const [noteDraft, setNoteDraft] = useState('');
    const [policy, setPolicy] = useState('COLLECT_ON_DELIVERY');
    const [notice, setNotice] = useState<string | null>(null);
    const [error, setError] = useState<string | null>(null);
    const [busy, setBusy] = useState<string | null>(null);
    const [payment, setPayment] = useState(false);
    const [cancelOpen, setCancelOpen] = useState(false);
    const [cancelReason, setCancelReason] = useState('');
    const [paid, setPaid] = useState('');
    const [paymentMethod, setPaymentMethod] = useState<PaymentMethod>('CASH');
    const setActiveTab = onTabChange;
    const [orderSearch, setOrderSearch] = useState('');
    const [orderDateFrom, setOrderDateFrom] = useState('');
    const [orderDateTo, setOrderDateTo] = useState('');
    const [printSourceOrder, setPrintSourceOrder] = useState<Order | null>(null);
    const [editPickup, setEditPickup] = useState(false);
    const [prices, setPrices] = useState<Record<string, CachedPricePreview>>({});
    const [priceFailures, setPriceFailures] = useState<Record<string, CachedPriceFailure>>({});
    const [priceRetryEpoch, setPriceRetryEpoch] = useState(0);
    const [draftSaveError, setDraftSaveError] = useState<string | null>(null);
    const [checkoutStage, setCheckoutStage] = useState<string | null>(null);
    const [manualPrices, setManualPrices] = useState<Record<string, string>>({});
    const [lineImages, setLineImages] = useState<Record<string, string>>({});
    const [scannerOpen, setScannerOpen] = useState(false);
    const [scannerMessage, setScannerMessage] = useState<string | null>(null);
    const [printTemplates, setPrintTemplates] = useState<PrintTemplate[]>([]);
    const [printTemplate, setPrintTemplate] = useState<PrintTemplate | null>(null);
    const [printOpen, setPrintOpen] = useState(false);
    const receiptDocumentRef = useRef<HTMLElement | null>(null);
    const [receiptImage, setReceiptImage] = useState<{ key: string; blob: Blob } | null>(null);
    const [receiptImagePending, setReceiptImagePending] = useState(false);
    const [receiptImageError, setReceiptImageError] = useState<string | null>(null);
    const [printPaper, setPrintPaper] = useState<PrintPaper>('A4');
    const [draftPrintPaper, setDraftPrintPaper] = useState<PrintPaper>('A4');
    const [printerSettings, setPrinterSettings] = useState<PrinterSettings>(DEFAULT_PRINTER_SETTINGS);
    const [settingsPanel, setSettingsPanel] = useState<SettingsPanel>(null);
    const [notificationState, setNotificationState] = useState<RetailNotificationState>(() => getRetailNotificationState());
    const [foregroundNotification, setForegroundNotification] = useState<RetailForegroundNotification | null>(null);
    const notificationTestKey = useRef<string | null>(null);
    const [templateHeading, setTemplateHeading] = useState('');
    const [templateTitle, setTemplateTitle] = useState('');
    const [templateSubtitle, setTemplateSubtitle] = useState('');
    const [templateFontSizePercent, setTemplateFontSizePercent] = useState(100);
    const [draftSyncEpoch, setDraftSyncEpoch] = useState(0);
    const keys = useRef(new Map<string, string>());
    const operationKeys = useRef(new Map<string, string>());
    const priceRequests = useRef(new Set<string>());
    const lastDraftFingerprint = useRef('');
    const draftSyncInFlight = useRef<string | null>(null);
    const draftSyncPending = useRef(false);
    const draftSyncRecoveryAttempts = useRef(new Map<string, number>());
    const entrySessionRef = useRef(0);
    const checkoutLockRef = useRef(false);
    const videoRef = useRef<HTMLVideoElement>(null);
    // Restore only after the authenticated user identity has been verified.
    // A different login must never see a previous operator's local draft.
    useEffect(() => {
        const controller = new AbortController();
        const load = async () => {
            try {
                const response = await fetch('/api/auth/me', {
                    cache: 'no-store', signal: controller.signal,
                    headers: { Accept: 'application/json' },
                });
                if (!response.ok) throw new Error('Chưa xác minh được tài khoản.');
                const payload = await response.json() as { data?: { userId?: string } };
                const userId = String(payload.data?.userId ?? '');
                if (!validRetailDraftIdentity(userId)) throw new Error('Tài khoản không hợp lệ.');
                const [saved, pending] = await Promise.all([
                    readRetailLocalDraft(userId), readRetailDraftIntent(userId),
                ]);
                if (controller.signal.aborted) return;
                setDeviceDraftUserId(userId);
                draftOutboxRef.current = pending;
                setDraftOutbox(pending);
                if (saved || pending?.snapshot) setDeviceDraftOffer(saved ?? pending!.snapshot);
                else setDeviceDraftReady(true);
                setDeviceDraftStatus('none');
            } catch {
                if (!controller.signal.aborted) setDeviceDraftStatus('unavailable');
            }
        };
        void load();
        return () => controller.abort();
    }, []);
    function currentDeviceDraftSnapshot(): RetailLocalDraft | null {
        return cart.length && !editPickup && (!order || order.status === 'draft')
            ? {
                version: 1, updatedAt: Date.now(), orderId: order?.id ?? null,
                draftRevision: activeDraftRevision(order), cart: cart.map((line) => ({
                    id: line.id, productCode: line.productCode, productName: line.productName,
                    sku: line.sku, unitCode: line.unitCode, unitName: line.unitName,
                    imageKey: line.imageKey ?? null, barcode: line.barcode ?? null,
                    allowsFractional: line.allowsFractional, quantity: line.quantity,
                    taxMode: line.taxMode, taxRate: line.taxRate,
                    ...(line.combo ? { combo: line.combo } : {}),
                })),
                warehouseId, customerMode, customerId, customerName, policy, note,
                manualPrices, documentDiscountMode, documentDiscountValue, documentDiscountReason,
            }
            : null;
    }
    // Serialize IndexedDB writes. An old async transaction must not overwrite
    // a more recent cart, and the label "Đã lưu trên máy" requires tx.complete.
    useEffect(() => {
        if (!deviceDraftReady || !deviceDraftUserId || !deviceDraftWritable.current) return;
        const snapshot = currentDeviceDraftSnapshot();
        const serial = ++deviceDraftSerial.current;
        setDeviceDraftStatus(snapshot ? 'saving' : 'none');
        deviceDraftWriteQueue.current = deviceDraftWriteQueue.current.catch(() => undefined)
            .then(() => snapshot
                ? writeRetailLocalDraft(deviceDraftUserId, snapshot)
                : clearRetailLocalDraft(deviceDraftUserId))
            .then(() => {
                if (serial === deviceDraftSerial.current && deviceDraftWritable.current)
                    setDeviceDraftStatus(snapshot ? 'saved' : 'none');
            }).catch(() => {
                if (serial === deviceDraftSerial.current && deviceDraftWritable.current)
                    setDeviceDraftStatus('unavailable');
            });
    }, [deviceDraftReady, deviceDraftUserId, cart, order, editPickup, warehouseId, customerMode,
        customerId, customerName, policy, note, manualPrices, documentDiscountMode,
        documentDiscountValue, documentDiscountReason]);
    function restoreDeviceDraft() {
        const saved = deviceDraftOffer;
        if (!saved || checkoutLockRef.current) return;
        entrySessionRef.current += 1;
        resetDraftSyncSession();
        setOrder(null);
        setCart(saved.cart);
        setQuantityInputs({});
        setPrices({});
        setPriceFailures({});
        setManualPrices(saved.manualPrices);
        setWarehouseId(saved.warehouseId);
        setCustomerMode(saved.customerMode);
        setCustomerId(saved.customerId);
        setCustomerName(saved.customerName);
        setPolicy(saved.policy);
        setNote(saved.note);
        setDocumentDiscountMode(saved.documentDiscountMode);
        setDocumentDiscountValue(saved.documentDiscountValue);
        setDocumentDiscountReason(saved.documentDiscountReason);
        setDraftSaveError(null);
        setEditPickup(false);
        setDeviceDraftHold({ orderId: saved.orderId, draftRevision: saved.draftRevision });
        setDeviceDraftOffer(null);
        setDeviceDraftReady(true);
        setActiveTab('entry');
        setNotice('Đã khôi phục giỏ từ thiết bị. Chưa xác nhận lưu ở Công Ty; hãy đối chiếu trước khi gửi.');
    }
    async function discardDeviceDraft() {
        const identity = deviceDraftUserId;
        if (!identity) return;
        if (draftOutboxRef.current) {
            setError('Còn thao tác lưu chưa xác minh trên Công Ty. Hãy khôi phục và đối chiếu trước khi xóa giỏ.');
            return;
        }
        setDeviceDraftOffer(null);
        setDeviceDraftReady(true);
        try { await clearRetailLocalDraft(identity); }
        catch { setDeviceDraftStatus('unavailable'); }
    }
    async function reconcileDeviceDraft() {
        const held = deviceDraftHold;
        if (!held || busy !== null) return;
        if (draftOutboxRef.current) {
            if (draftOutboxRef.current.state === 'review') {
                setDraftSaveError('Cần xử lý xung đột trước khi đồng bộ tiếp.');
                return;
            }
            await retryQueuedDraft(true, true);
            return;
        }
        if (!held.orderId) {
            if (!window.confirm('Giỏ khôi phục có thể đã tạo đơn ở Công Ty trước khi mất kết nối. Hãy kiểm tra danh sách Đơn hàng để tránh trùng. Bạn xác nhận muốn tiếp tục tạo một đơn mới?')) return;
            setDeviceDraftHold(null);
            setDraftSyncEpoch((value) => value + 1);
            return;
        }
        setBusy('device-reconcile');
        try {
            const latest = await api<Order>(`/api/retail/orders/${held.orderId}`);
            const revision = activeDraftRevision(latest);
            if (latest.status !== 'draft' || !revision) {
                setError('Đơn trên Công Ty không còn là bản nháp. Giỏ trên máy vẫn được giữ nguyên.');
                return;
            }
            if (revision !== held.draftRevision && !window.confirm('Đơn trên Công Ty đã thay đổi sau khi lưu trên máy. Tiếp tục có thể thay thế nội dung hiện tại bằng giỏ khôi phục. Bạn có chắc không?')) return;
            if (revision === held.draftRevision && isSavedCartCurrent(latest)) bindSavedComboCart(latest, cart);
            else prepareLocalComboRebase(latest)();
            setOrder(latest);
            setDeviceDraftHold(null);
            setDraftSaveError(null);
            setDraftSyncEpoch((value) => value + 1);
            setNotice('Đã đối chiếu phiên bản đơn Công Ty. Hãy kiểm tra giá và tồn kho trước khi chốt.');
        } catch {
            setError('Chưa đọc được đơn trên Công Ty. Giỏ vẫn giữ trên máy, không tự tạo đơn trùng.');
        } finally {
            setBusy((value) => value === 'device-reconcile' ? null : value);
        }
    }
    function intentMatchesCompanyDraft(saved: Order, intent: RetailDraftIntent) {
        return (!intent.orderId || saved.id === intent.orderId)
            && draftMatchesQueuedIntent(saved, intent.snapshot, JSON.parse(intent.payloadJson), linesOf(saved));
    }
    function bindSavedComboCart(saved: Order, sentCart: CartLine[]) {
        const split = splitRetailSavedVersion(currentRetailOrderVersion(saved), linesOf(saved));
        const bindings = split && matchRetailComboGroups(split.groups, sentCart);
        if (!bindings?.size) return;
        setCart(current => current.map(line => {
            const groupId = bindings.get(line.id);
            return line.combo && groupId && line.combo.sourceGroupId !== groupId
                ? { ...line, combo: { ...line.combo, sourceGroupId: groupId } } : line;
        }));
    }
    // Validate the canonical version before discarding a queued operation.
    // Strict ACK binding is intentionally not used for a partial conflict.
    function prepareLocalComboRebase(saved: Order) {
        if (!savedOrderHasCombo(saved) && !cart.some(line => line.combo)) return () => {};
        const version = currentRetailOrderVersion(saved);
        const split = version && splitRetailSavedVersion(version);
        if (!split) throw new Error('Dữ liệu nhóm combo của Công Ty chưa đầy đủ; chưa thể đồng bộ lại.');
        const savedKey = retailComboContextKey(saved.warehouseId, saved.customerMode, saved.customerId);
        return () => {
            setCart(current => rebaseRetailComboCart(split.groups, current, comboContextKey, savedKey));
            // Removing a stale quote does not change row ID/count/context.
            // Explicitly restart the quote effect before scheduling a save.
            setPriceRetryEpoch(value => value + 1);
        };
    }
    async function acknowledgeDraftIntent(intent: RetailDraftIntent, saved: Order) {
        if (!intentMatchesCompanyDraft(saved, intent)) return false;
        bindSavedComboCart(saved, intent.snapshot.cart);
        await updateRetailDraftIntent(deviceDraftUserId!, intent.idempotencyKey, 'ack');
        if (draftOutboxRef.current?.idempotencyKey === intent.idempotencyKey) {
            draftOutboxRef.current = null;
            setDraftOutbox(null);
        }
        setOrder(saved);
        setDeviceDraftHold(null);
        setDraftSaveError(null);
        setError(null);
        if (isSavedCartCurrent(saved)) {
            lastDraftFingerprint.current = currentDraftFingerprint;
        } else {
            lastDraftFingerprint.current = '';
            draftSyncPending.current = true;
            setDraftSyncEpoch((value) => value + 1);
        }
        return true;
    }
    async function deferDraftIntent(intent: RetailDraftIntent, review: boolean, message: string, confirmedRejected = false) {
        if (!deviceDraftUserId) return;
        try {
            const queued = await updateRetailDraftIntent(deviceDraftUserId, intent.idempotencyKey, confirmedRejected ? 'reject' : review ? 'review' : 'retry');
            if (queued) {
                draftOutboxRef.current = queued;
                setDraftOutbox(queued);
            }
        } catch {
            // Retain the in-memory reference and stop automatic sending until
            // the durable queue can be checked on the next authenticated open.
            draftOutboxRef.current = { ...intent, state: 'review' };
            setDraftOutbox(draftOutboxRef.current);
            setDeviceDraftStatus('unavailable');
        }
        setDraftSaveError(message);
    }
    async function retryQueuedDraft(allowRestored = false, manual = false) {
        const intent = draftOutboxRef.current;
        const userId = deviceDraftUserId;
        if (!intent || !userId || draftOutboxReplaying.current
            || draftSyncInFlight.current !== null || checkoutLockRef.current
            || (deviceDraftHold && !allowRestored) || (deviceDraftOffer && !allowRestored)
            || intent.state === 'review'
            || (!manual && Date.now() < intent.retryAfter)
            || !window.navigator.onLine) return;
        draftOutboxReplaying.current = true;
        draftSyncInFlight.current = intent.fingerprint;
        setBusy('draft-sync');
        setDraftSaveError(null);
        try {
            if (intent.kind === 'update') {
                // Never replay an update without first reading the canonical
                // version. A different revision means another actor changed it.
                const latest = await api<Order>(`/api/retail/orders/${intent.orderId}`);
                if (await acknowledgeDraftIntent(intent, latest)) return;
                if (latest.status !== 'draft' || activeDraftRevision(latest) !== intent.expectedDraftRevision) {
                    await deferDraftIntent(intent, true,
                        'Đơn Công Ty đã thay đổi. Không tự ghi đè; hãy chọn cách xử lý bản trên máy.');
                    return;
                }
            }
            // Create cannot be read by ID until the first ACK; replay the exact
            // original payload/key against the canonical PostgreSQL idempotency record.
            const path = intent.kind === 'create'
                ? '/api/retail/orders'
                : `/api/retail/orders/${intent.orderId}/draft`;
            const response = await api<Order>(path, {
                method: intent.kind === 'create' ? 'POST' : 'PUT',
                headers: { 'Content-Type': 'application/json', 'Idempotency-Key': intent.idempotencyKey },
                body: intent.payloadJson,
            });
            if (!(await acknowledgeDraftIntent(intent, response))) {
                await deferDraftIntent(intent, true, 'Công Ty trả kết quả khác với giỏ đã gửi. Cần đối chiếu trước khi tiếp tục.');
            }
        } catch (reason) {
            const definitive = reason instanceof RetailApiError
                && reason.status >= 400 && reason.status < 500
                && reason.code !== 'IDEMPOTENCY_IN_PROGRESS';
            await deferDraftIntent(intent, definitive,
                definitive
                    ? 'Công Ty từ chối thao tác hoặc phát hiện xung đột. Kiểm tra đơn trước khi xử lý.'
                    : 'Đang chờ đồng bộ Công Ty. Giỏ và khóa thao tác vẫn giữ trên thiết bị; hệ thống sẽ thử lại khi kết nối ổn định.',
                definitive && intent.kind === 'create' && reason instanceof RetailApiError
                    && reason.status !== 409 && !reason.code.startsWith('IDEMPOTENCY_'));
        } finally {
            draftOutboxReplaying.current = false;
            draftSyncInFlight.current = null;
            setBusy((value) => value === 'draft-sync' ? null : value);
            if (draftSyncPending.current && !draftOutboxRef.current) {
                draftSyncPending.current = false;
                setDraftSyncEpoch((value) => value + 1);
            }
        }
    }
    function forgetAbandonedDraftKey(intent: RetailDraftIntent) {
        // Only an explicitly abandoned, definitively rejected intent may rotate
        // its key. Keep all unrelated checkout/payment idempotency keys intact.
        for (const [slot, key] of keys.current) {
            if (key === intent.idempotencyKey) keys.current.delete(slot);
        }
    }
    async function discardRejectedCreateIntent() {
        const intent = draftOutboxRef.current;
        if (!intent || intent.kind !== 'create' || intent.reviewReason !== 'rejected' || !deviceDraftUserId) return;
        if (!window.confirm('Công Ty đã từ chối yêu cầu tạo đơn. Bỏ thao tác cũ khỏi hàng đợi để sửa giỏ và thử lưu lại? Giỏ trên máy sẽ được giữ nguyên.')) return;
        try {
            await updateRetailDraftIntent(deviceDraftUserId, intent.idempotencyKey, 'discard');
            forgetAbandonedDraftKey(intent);
            draftOutboxRef.current = null;
            setDraftOutbox(null);
            setDeviceDraftHold(null);
            setDraftSaveError('Hãy kiểm tra, sửa giá hoặc thông tin đơn rồi bấm Thử lưu lại.');
            setNotice('Đã bỏ thao tác Công Ty từ chối; giỏ trên máy vẫn giữ nguyên.');
        } catch {
            setError('Chưa cập nhật được hàng đợi. Không tạo yêu cầu mới.');
        }
    }
    async function resolveDraftReview(keepLocal: boolean) {
        const intent = draftOutboxRef.current;
        if (!intent || intent.state !== 'review' || !intent.orderId || !deviceDraftUserId || busy) return;
        setBusy('device-reconcile');
        try {
            const latest = await api<Order>(`/api/retail/orders/${intent.orderId}`);
            if (latest.status !== 'draft' || !activeDraftRevision(latest)) {
                if (keepLocal) {
                    setError('Đơn Công Ty đã được chốt hoặc hủy. Không thể ghi đè bằng giỏ trên máy.');
                    return;
                }
                if (!window.confirm('Đơn Công Ty không còn là nháp. Giữ trạng thái Công Ty và bỏ các thay đổi chưa đồng bộ trên máy?')) return;
                await updateRetailDraftIntent(deviceDraftUserId, intent.idempotencyKey, 'discard');
                forgetAbandonedDraftKey(intent);
                draftOutboxRef.current = null;
                setDraftOutbox(null);
                setDeviceDraftHold(null);
                setOrder(latest);
                setCart([]);
                setQuantityInputs({});
                setManualPrices({});
                setPrices({});
                setPriceFailures({});
                setDraftSaveError(null);
                setNotice('Đã giữ trạng thái Công Ty, không gửi lại thao tác nháp cũ.');
                return;
            }
            if (keepLocal && !window.confirm(
                'Đơn đã thay đổi trên Công Ty. Giữ giỏ trên máy sẽ thay nội dung phiên bản mới. Bạn xác nhận tiếp tục?'
            )) return;
            const rebaseLocal = keepLocal ? prepareLocalComboRebase(latest) : null;
            const companyCart = keepLocal ? null : cartFromOrder(latest);
            await updateRetailDraftIntent(deviceDraftUserId, intent.idempotencyKey, 'discard');
            forgetAbandonedDraftKey(intent);
            draftOutboxRef.current = null;
            setDraftOutbox(null);
            setDeviceDraftHold(null);
            setOrder(latest);
            if (keepLocal) {
                rebaseLocal?.();
                lastDraftFingerprint.current = '';
                setDraftSaveError(null);
                setDraftSyncEpoch((value) => value + 1);
                setNotice('Đã chọn giữ giỏ trên máy. Công Ty sẽ kiểm tra lại giá, tồn và phiên bản khi lưu.');
            } else {
                setCart(companyCart ?? []);
                setManualPrices(manualPricesFromOrder(latest));
                setCustomerMode(latest.customerMode);
                setCustomerId(latest.customerId);
                setCustomerName(latest.customerMode === 'EXISTING' ? latest.customerName : 'Khách lẻ');
                setWarehouseId(latest.warehouseId);
                setPolicy(latest.collectionPolicy);
                setNote(latest.note ?? '');
                setDocumentDiscountMode(latest.documentDiscountMode ?? 'NONE');
                setDocumentDiscountValue(latest.documentDiscountValue ?? '0');
                setDocumentDiscountReason(latest.documentDiscountReason ?? '');
                setPrices({});
                setPriceFailures({});
                lastDraftFingerprint.current = '';
                setDraftSaveError(null);
                setNotice('Đã chọn dữ liệu Công Ty, bỏ phần thay đổi nháp chưa đồng bộ trên máy.');
            }
        } catch {
            setError('Không đọc được dữ liệu Công Ty. Không được xóa hàng đợi đồng bộ.');
        } finally {
            setBusy((value) => value === 'device-reconcile' ? null : value);
        }
    }
    useEffect(() => {
        if (!draftOutbox || draftOutbox.state !== 'pending'
            || !deviceDraftReady || deviceDraftHold || deviceDraftOffer) return;
        const tryAgain = () => { void retryQueuedDraft(false, false); };
        const delay = Math.max(0, draftOutbox.retryAfter - Date.now());
        const timer = window.setTimeout(tryAgain, delay);
        window.addEventListener('online', tryAgain);
        return () => {
            window.clearTimeout(timer);
            window.removeEventListener('online', tryAgain);
        };
    }, [draftOutbox, deviceDraftReady, deviceDraftHold, deviceDraftOffer, deviceDraftUserId]);
    const keyFor = useCallback((action: string, fingerprint = '') => {
        const slot = `${action}:${order?.id ?? 'new'}:${order?.revision ?? 'draft'}:${fingerprint}`;
        const current = keys.current.get(slot);
        if (current)
            return current;
        const next = createIdempotencyKey(`retail-${action}`);
        keys.current.set(slot, next);
        return next;
    }, [order?.id, order?.revision]);
    const operationKeyFor = useCallback((action: string, intent = 'default') => {
        const slot = `${action}:${order?.id ?? 'new'}:${intent}`;
        const current = operationKeys.current.get(slot);
        if (current)
            return current;
        const next = createIdempotencyKey(`retail-${action}`);
        operationKeys.current.set(slot, next);
        return next;
    }, [order?.id]);
    const forgetOperationKey = useCallback((action: string, intent = 'default') => { operationKeys.current.delete(`${action}:${order?.id ?? 'new'}:${intent}`); }, [order?.id]);
    const refreshOrders = useCallback(async () => {
        const list = await api<Order[]>(`/api/retail/orders?limit=${ORDER_BATCH_FETCH_SIZE}&offset=0`);
        setOrders(list.slice(0, ORDER_BATCH_SIZE));
        setOrdersHasMore(list.length > ORDER_BATCH_SIZE);
        setOrderVisibleCount(ORDER_VISIBLE_STEP);
    }, []);
    useEffect(() => {
        if (activeTab !== 'orders')
            return;
        void refreshOrders().catch(() => undefined);
    }, [activeTab, refreshOrders]);
    async function loadMoreOrders() {
        if (ordersLoadingMore) return;
        if (filteredOrders.length > orderVisibleCount) {
            setOrderVisibleCount((current) => current + ORDER_VISIBLE_STEP);
            return;
        }
        if (!ordersHasMore) return;
        setOrdersLoadingMore(true);
        setError(null);
        try {
            const page = await api<Order[]>(`/api/retail/orders?limit=${ORDER_BATCH_FETCH_SIZE}&offset=${orders.length}`);
            const nextRows = page.slice(0, ORDER_BATCH_SIZE);
            setOrders((current) => {
                const seen = new Set(current.map((item) => item.id));
                return [...current, ...nextRows.filter((item) => !seen.has(item.id))];
            });
            setOrdersHasMore(page.length > ORDER_BATCH_SIZE);
            setOrderVisibleCount((current) => current + ORDER_VISIBLE_STEP);
        }
        catch (reason) {
            setError(errorMessage(reason, 'Chưa thể tải thêm đơn hàng.'));
        }
        finally {
            setOrdersLoadingMore(false);
        }
    }
    const loadPrintTemplates = useCallback(async () => { const templates = await api<PrintTemplate[]>('/api/retail/print-templates'); setPrintTemplates(templates); return templates; }, []);
    useEffect(() => subscribeRetailNotificationState(setNotificationState), []);
    useEffect(() => {
        const handleForeground = (event: Event) => {
            const detail = (event as CustomEvent<RetailForegroundNotification>).detail;
            if (detail)
                setForegroundNotification(detail);
        };
        window.addEventListener(RETAIL_NOTIFICATION_FOREGROUND_EVENT, handleForeground);
        const deepLinkOrderId = new URLSearchParams(window.location.search).get('order');
        if (isNotificationOrderId(deepLinkOrderId)) {
            void openNotificationOrder(deepLinkOrderId!);
            const nextUrl = new URL(window.location.href);
            nextUrl.searchParams.delete('order');
            window.history.replaceState({}, '', `${nextUrl.pathname}${nextUrl.search}${nextUrl.hash}`);
        }
        return () => {
            window.removeEventListener(RETAIL_NOTIFICATION_FOREGROUND_EVENT, handleForeground);
        };
    }, []);
    useEffect(() => { setOrderVisibleCount(ORDER_VISIBLE_STEP); }, [orderSearch, orderDateFrom, orderDateTo]);
    const canPriceOverride = Boolean(boot?.settings.permissions?.canPriceOverride);
    const canDiscountOverride = Boolean(boot?.settings.permissions?.canDiscountOverride);
    const canCancel = Boolean(boot?.settings.permissions?.canCancel);
    const canNegativeStockIssue = Boolean(boot?.settings.permissions?.canNegativeStockIssue);
    function priceInputKey(variantId: string, quantity: string) { return [customerMode, customerMode === 'EXISTING' ? customerId : '', variantId, quantity].join(':'); }
    function manualPriceFor(variantId: string) { return String(manualPrices[variantId] ?? '').trim(); }
    const comboContextKey = retailComboContextKey(warehouseId, customerMode, customerId);
    const comboCartRows = cart.filter(line => line.combo);
    const comboQuoteWantedKey = JSON.stringify(comboCartRows.map(line => [line.id, line.quantity, comboContextKey]));
    const comboQuoteReady = comboCartRows.every(line => Boolean(retailComboQuoteCurrent(line, comboContextKey)));
    function effectiveLineTotal(line: CartLine) {
        if (line.combo) return Number(retailComboQuoteCurrent(line, comboContextKey)?.totalMinor ?? 0);
        const manual = canPriceOverride ? manualPriceFor(line.id) : '';
        if (/^\d+$/.test(manual)) {
            const quantity = Number(line.quantity);
            const unitPrice = Number(manual);
            if (!Number.isFinite(quantity) || !Number.isFinite(unitPrice)) return 0;
            const gross = quantity * unitPrice;
            const rate = Number(line.taxRate || 0);
            return line.taxMode === 'EXCLUSIVE' && Number.isFinite(rate) ? Math.round(gross * (1 + rate / 100)) : gross;
        }
        const preview = prices[line.id];
        return preview?.inputKey === priceInputKey(line.id, line.quantity) ? Number(preview.lineTotalMinor || 0) : 0;
    }
    function productQuery(offset: number) {
        const params = new URLSearchParams({ search, limit: String(PRODUCT_PAGE_SIZE), offset: String(offset) });
        if (categoryId)
            params.set('categoryId', categoryId);
        return params;
    }
    async function loadMoreProducts() {
        if (productsLoading || !productsHasMore)
            return;
        setProductsLoading(true);
        setError(null);
        try {
            const page = await api<Product[]>(`/api/retail/products?${productQuery(products.length)}`);
            setProducts((current) => {
                const known = new Set(current.map((item) => item.id));
                return [...current, ...page.filter((item) => !known.has(item.id))];
            });
            setProductsHasMore(page.length === PRODUCT_PAGE_SIZE);
        }
        catch (reason) {
            setError(errorMessage(reason, 'Chưa thể tải thêm sản phẩm.'));
        }
        finally {
            setProductsLoading(false);
        }
    }
    function orderPayload(revision = order?.revision) {
        if (!warehouseId)
            throw new Error('Hãy chọn kho bán.');
        if (!cart.length)
            throw new Error('Hãy chọn ít nhất một sản phẩm.');
        const selections = comboCartRows.map(line => retailComboSelection(line, comboContextKey));
        if (selections.some(selection => !selection)) throw new Error('Chưa xác nhận được giá combo.');
        return {
            sourceType: 'MANUAL', customerMode, ...(customerMode === 'EXISTING' ? { customerId } : {}), warehouseId,
            deliveryMode: 'PICKUP', collectionPolicy: policy, currency: 'VND',
            note: note.trim() || null,
            documentDiscountMode,
            documentDiscountValue: documentDiscountMode === 'NONE' ? '0' : documentDiscountValue,
            ...(documentDiscountMode !== 'NONE' ? { documentDiscountReason: documentDiscountReason.trim() } : {}),
            ...(revision ? { expectedRevision: revision } : {}),
            ...(selections.length || savedOrderHasCombo(order) ? { comboGroups: selections } : {}),
            lines: cart.filter(line => !line.combo).map((line) => {
                const preview = prices[line.id];
                const manualPrice = manualPriceFor(line.id);
                return { variantId: line.id, quantity: line.quantity, taxMode: line.taxMode, taxRate: line.taxRate, ...(preview?.inputKey === priceInputKey(line.id, line.quantity) ? { expectedSystemUnitPriceMinor: preview.finalUnitPriceMinor } : {}), ...(canPriceOverride && /^\d+$/.test(manualPrice) ? { manualUnitPriceMinor: manualPrice } : {}) };
            }),
        };
    }
    function draftInputFingerprint() {
        return JSON.stringify({
            customerMode,
            customerId: customerMode === 'EXISTING' ? customerId : '',
            warehouseId,
            policy,
            note,
            documentDiscountMode,
            documentDiscountValue,
            documentDiscountReason,
            lines: cart.map((line) => line.combo
                ? [line.id, line.combo.comboId, line.quantity, retailComboQuoteCurrent(line, comboContextKey)?.fingerprint ?? '']
                : [line.id, line.quantity, prices[line.id]?.finalUnitPriceMinor ?? '', manualPriceFor(line.id)]),
        });
    }
    const currentDraftFingerprint = draftInputFingerprint();
    const retailContext = { customerMode, customerId, warehouseId, documentDiscountMode, documentDiscountValue };
    function isSavedCartCurrent(saved: Order) {
        return draftMatchesRetailContext(saved, retailContext)
            && retailSavedCartMatches(saved, cart, manualPrices, linesOf(saved));
    }
    function retryPriceChecks() {
        setPriceFailures((current) => Object.fromEntries(
            Object.entries(current).filter(([, failure]) => failure.code !== 'PRICE_PREVIEW_FAILED'),
        ));
        setPriceRetryEpoch((value) => value + 1);
        setError(null);
    }
    function retryAvailability() {
        setAvailabilityError(null);
        setAvailabilityRetryEpoch((value) => value + 1);
        setError(null);
    }
    async function retryDraftSave() {
        if (busy !== null || draftSyncInFlight.current !== null) return;
        if (draftOutboxRef.current) {
            await retryQueuedDraft(Boolean(deviceDraftHold), true);
            return;
        }
        if (!order) {
            // A create timeout has no known order ID: retry the original
            // idempotency key instead of creating a second draft.
            setDraftSaveError(null);
            lastDraftFingerprint.current = '';
            setDraftSyncEpoch((value) => value + 1);
            return;
        }
        if (order.status !== 'draft') return;
        const session = entrySessionRef.current;
        setBusy('draft-reconcile');
        try {
            const latest = await api<Order>(`/api/retail/orders/${order.id}?verify=1`);
            if (entrySessionRef.current !== session) return;
            if (latest.status !== 'draft' || !activeDraftRevision(latest)) {
                setDraftSaveError('Đơn không còn là bản nháp có thể sửa. Hãy kiểm tra đơn trong danh sách.');
                return;
            }
            const alreadySaved = isSavedCartCurrent(latest);
            if (!alreadySaved && !sameSavedDraft(order, latest)
                && !window.confirm('Đơn nháp đã được sửa ở nơi khác. Lưu lại sẽ thay thế nội dung đang có trên Công Ty bằng giỏ hàng trên máy này. Bạn có muốn tiếp tục?')) {
                return;
            }
            if (alreadySaved) bindSavedComboCart(latest, cart);
            else prepareLocalComboRebase(latest)();
            setOrder(latest);
            lastDraftFingerprint.current = alreadySaved ? currentDraftFingerprint : '';
            setDraftSaveError(null);
            setError(null);
            setDraftSyncEpoch((value) => value + 1);
        } catch {
            if (entrySessionRef.current === session)
                setDraftSaveError('Chưa đọc được đơn mới nhất từ Công Ty. Giỏ hàng vẫn được giữ trên màn hình; hãy thử lại khi có kết nối.');
        } finally {
            if (entrySessionRef.current === session)
                setBusy((value) => value === 'draft-reconcile' ? null : value);
        }
    }
    function resetDraftSyncSession() {
        draftSyncInFlight.current = null;
        draftSyncPending.current = false;
        draftSyncRecoveryAttempts.current.clear();
        lastDraftFingerprint.current = '';
    }
    useEffect(() => {
        const loadedPrinterSettings = loadPrinterSettings();
        const legacyPaper = safePaper(window.localStorage.getItem(PRINT_PAPER_STORAGE_KEY));
        const migratedPrinterSettings = window.localStorage.getItem(PRINTER_SETTINGS_STORAGE_KEY)
            ? loadedPrinterSettings
            : { ...loadedPrinterSettings, paper: legacyPaper ?? loadedPrinterSettings.paper };
        const persistedPrinterSettings = savePrinterSettings(migratedPrinterSettings);
        setPrinterSettings(persistedPrinterSettings);
        setPrintPaper(persistedPrinterSettings.paper);
        setDraftPrintPaper(persistedPrinterSettings.paper);
        void api<Bootstrap>('/api/retail/bootstrap').then((data) => {
            setBoot(data);
            setOrders(data.orders.slice(0, ORDER_BATCH_SIZE));
            setOrdersHasMore(data.orders.length > ORDER_BATCH_SIZE);
            setOrderVisibleCount(ORDER_VISIBLE_STEP);
            const preferredWarehouse = data.settings.defaultWarehouseId
                && data.warehouses.some((warehouse) => warehouse.id === data.settings.defaultWarehouseId)
                ? data.settings.defaultWarehouseId
                : data.warehouses[0]?.id ?? '';
            setWarehouseId((current) => current || preferredWarehouse);
        }).catch((reason: Error) => setError(reason.message));
    }, []);
    useEffect(() => {
        if (!customerPickerOpen || !boot?.canBrowseCompanyCustomers) {
            setCustomerResults([]);
            setCustomerLoading(false);
            return;
        }
        const needle = customerSearch.trim();
        if (needle.length < 2) {
            setCustomerResults([]);
            setCustomerLoading(false);
            return;
        }
        const controller = new AbortController();
        const timer = window.setTimeout(() => {
            setCustomerLoading(true);
            const params = new URLSearchParams({ search: needle, active: 'true', limit: '20', offset: '0' });
            void api<Customer[]>(`/api/retail/customers?${params}`, { signal: controller.signal })
                .then((rows) => { if (!controller.signal.aborted) setCustomerResults(rows); })
                .catch((reason: unknown) => { if (!controller.signal.aborted) setError(errorMessage(reason, 'Chưa thể tìm khách hàng.')); })
                .finally(() => { if (!controller.signal.aborted) setCustomerLoading(false); });
        }, 180);
        return () => {
            controller.abort();
            window.clearTimeout(timer);
        };
    }, [boot?.canBrowseCompanyCustomers, customerPickerOpen, customerSearch]);
    useEffect(() => {
        if (!open)
            return;
        const controller = new AbortController();
        setProducts([]);
        setProductsHasMore(false);
        setProductsLoading(true);
        const timer = window.setTimeout(() => {
            void api<Product[]>(`/api/retail/products?${productQuery(0)}`, { signal: controller.signal }).then((page) => {
                setProducts(page);
                setProductsHasMore(page.length === PRODUCT_PAGE_SIZE);
            }).catch((reason: Error) => !controller.signal.aborted && setError(reason.message)).finally(() => { if (!controller.signal.aborted)
                setProductsLoading(false); });
        }, 180);
        return () => { controller.abort(); window.clearTimeout(timer); };
    }, [open, search, categoryId]);
    useEffect(() => {
        if (!open || !warehouseId || !products.length) {
            setProductAvailability([]);
            setProductAvailabilityLoading(false);
            return;
        }
        const controller = new AbortController();
        const variantIds = products.map((product) => product.id);
        const batches: string[][] = [];
        for (let index = 0; index < variantIds.length; index += 100)
            batches.push(variantIds.slice(index, index + 100));
        setProductAvailabilityLoading(true);
        void Promise.all(batches.map((batch) => api<Availability[]>('/api/retail/availability', {
            method: 'POST', signal: controller.signal, headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ ...(order?.id && order.warehouseId === warehouseId ? { salesOrderId: order.id } : {}), warehouseId, variantIds: batch }),
        }))).then((rows) => { if (!controller.signal.aborted)
            setProductAvailability(rows.flat()); }).catch(() => { if (!controller.signal.aborted)
            setProductAvailability([]); }).finally(() => { if (!controller.signal.aborted)
            setProductAvailabilityLoading(false); });
        return () => controller.abort();
    }, [open, order?.id, order?.warehouseId, products, warehouseId]);
    useEffect(() => {
        const wanted = new Map<string, {
            product: Product;
            quantity: string;
        }>();
        for (const product of open ? products : [])
            wanted.set(product.id, { product, quantity: selected.get(product.id)?.quantity ?? '1' });
        for (const row of selected.values())
            wanted.set(row.product.id, row);
        for (const row of cart)
            if (!row.combo) wanted.set(row.id, { product: row, quantity: row.quantity });

        const pending: Array<{ variantId: string; quantity: string; inputKey: string }> = [];
        for (const row of wanted.values()) {
            const inputKey = priceInputKey(row.product.id, row.quantity);
            if (prices[row.product.id]?.inputKey === inputKey
                || priceFailures[row.product.id]?.inputKey === inputKey
                || priceRequests.current.has(inputKey))
                continue;
            priceRequests.current.add(inputKey);
            pending.push({ variantId: row.product.id, quantity: row.quantity, inputKey });
        }
        if (!pending.length)
            return;

        void api<PriceBatchResult[]>('/api/retail/prices', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                items: pending.map(({ variantId, quantity }) => ({ variantId, quantity })),
                ...(customerMode === 'EXISTING' && customerId ? { customerId } : {}),
            }),
        }).then((results) => {
            const byVariant = new Map(results.map((result) => [result.variantId, result]));
            const missing = pending.find((item) => !byVariant.has(item.variantId));
            if (missing) {
                throw new Error('Kết quả tính giá chưa đầy đủ.');
            }
            setPrices((current) => {
                const next = { ...current };
                for (const item of pending) {
                    const result = byVariant.get(item.variantId)!;
                    if (result.status === 'OK' && result.finalUnitPriceMinor !== undefined && result.lineTotalMinor !== undefined) {
                        next[item.variantId] = {
                            finalUnitPriceMinor: result.finalUnitPriceMinor,
                            lineTotalMinor: result.lineTotalMinor,
                            resolutionFingerprint: result.resolutionFingerprint,
                            channelCode: result.channelCode,
                            appliedRules: result.appliedRules ?? [],
                            inputKey: item.inputKey,
                        };
                    } else {
                        delete next[item.variantId];
                    }
                }
                return next;
            });
            setPriceFailures((current) => {
                const next = { ...current };
                for (const item of pending) {
                    const result = byVariant.get(item.variantId)!;
                    if (result.status === 'OK') {
                        delete next[item.variantId];
                    } else {
                        next[item.variantId] = {
                            inputKey: item.inputKey,
                            code: result.code ?? result.status,
                            message: result.message,
                        };
                    }
                }
                return next;
            });
        }).catch((reason: unknown) => {
            setPriceFailures((current) => {
                const next = { ...current };
                for (const item of pending) {
                    next[item.variantId] = {
                        inputKey: item.inputKey,
                        code: 'PRICE_PREVIEW_FAILED',
                        message: errorMessage(reason, 'Không thể tải giá sản phẩm.'),
                    };
                }
                return next;
            });
            setError('Không thể cập nhật giá bán. Hãy bấm Thử lại; sản phẩm chưa có giá không được tự động tính thành 0đ.');
        }).finally(() => {
            for (const item of pending)
                priceRequests.current.delete(item.inputKey);
        });
    }, [cart, customerId, customerMode, open, priceFailures, prices, products, selected, priceRetryEpoch]);
    useEffect(() => {
        if (!boot?.comboPreviewEnabled || !warehouseId || (customerMode === 'EXISTING' && !customerId)) return;
        const pending = comboCartRows.filter(line => !retailComboQuoteCurrent(line, comboContextKey));
        if (!pending.length) return;
        const controller = new AbortController();
        const timer = window.setTimeout(() => {
            // Sequential bounded quotes keep large carts from flooding the Company.
            void (async () => {
                for (const line of pending) {
                    if (controller.signal.aborted || !line.combo) return;
                    const inputKey = JSON.stringify([line.id, line.quantity, comboContextKey]);
                    setComboQuoteErrors(current => { const next = { ...current }; delete next[line.id]; return next; });
                    try {
                        const quote = await api<RetailComboQuoteResponse>('/api/retail/combos/' + line.combo.comboId + '/preview', {
                            method: 'POST', signal: controller.signal, headers: { 'Content-Type': 'application/json' },
                            body: JSON.stringify({ warehouseId, bundleCount: line.quantity, ...(customerMode === 'EXISTING' ? { customerId } : {}) }),
                        });
                        if (controller.signal.aborted) return;
                        if (quote.comboId !== line.combo.comboId || quote.bundleCount !== line.quantity || quote.warehouseId !== warehouseId)
                            throw new Error('Kết quả giá combo không khớp yêu cầu.');
                        setCart(current => current.map(row => row.id === line.id && row.combo?.comboId === line.combo?.comboId && row.quantity === line.quantity
                            ? { ...row, taxMode: quote.taxBasis, combo: { ...row.combo!, quote: {
                                contextKey: comboContextKey, bundleCount: quote.bundleCount, fingerprint: quote.fingerprint,
                                unitPriceMinor: quote.finalUnitPriceMinor, totalMinor: quote.totals.total, availableBundles: quote.availableBundles,
                            } } } : row));
                    } catch (reason) {
                        if (!controller.signal.aborted)
                            setComboQuoteErrors(current => ({ ...current, [line.id]: { inputKey, message: errorMessage(reason, 'Chưa tính được giá combo.') } }));
                    }
                }
            })();
        }, 180);
        return () => { controller.abort(); window.clearTimeout(timer); };
    }, [boot?.comboPreviewEnabled, comboQuoteWantedKey, comboContextKey, customerId, customerMode, warehouseId, priceRetryEpoch]);
    useEffect(() => {
        if ((comboCartRows.length || savedOrderHasCombo(order)) && (!boot?.comboPreviewEnabled || !comboQuoteReady || currentRetailOrderVersion(order)?.comboSnapshotInvalid)) return;
        if (!deviceDraftReady || deviceDraftStatus === 'unavailable' || deviceDraftOffer || deviceDraftHold || !cart.length || !warehouseId || editPickup || draftSaveError || (order && order.status !== 'draft'))
            return;
        if (draftOutboxRef.current) {
            draftSyncPending.current = true;
            void retryQueuedDraft(false, false);
            return;
        }
        const pricingReady = cart.every((line) => {
            if (line.combo) return Boolean(retailComboQuoteCurrent(line, comboContextKey));
            const manualPrice = canPriceOverride ? manualPriceFor(line.id) : '';
            if (/^\d+$/.test(manualPrice)) return true;
            return prices[line.id]?.inputKey === priceInputKey(line.id, line.quantity);
        });
        if (!pricingReady)
            return;
        const fingerprint = currentDraftFingerprint;
        if (lastDraftFingerprint.current === fingerprint)
            return;
        if (draftSyncInFlight.current !== null) {
            if (draftSyncInFlight.current !== fingerprint)
                draftSyncPending.current = true;
            return;
        }
        const timer = window.setTimeout(() => {
            if (draftSyncInFlight.current !== null) {
                if (draftSyncInFlight.current !== fingerprint)
                    draftSyncPending.current = true;
                return;
            }
            draftSyncInFlight.current = fingerprint;
            draftSyncPending.current = false;
            const entrySession = entrySessionRef.current;
            setBusy('draft-sync');
            setError(null);
            const currentOrder = order;
            const draftRevision = activeDraftRevision(currentOrder);
            if (currentOrder && !draftRevision) {
                draftSyncInFlight.current = null;
                setBusy((value) => value === 'draft-sync' ? null : value);
                setDraftSaveError('Không xác định được phiên bản hàng hóa của đơn. Giỏ hàng chưa được lưu; hãy bấm Thử lưu lại.');
                return;
            }
            const idempotencyKey = currentOrder
                ? keyFor('draft-sync', `${fingerprint}:${draftRevision}`)
                : keyFor('create-draft', fingerprint);
            const payloadJson = currentOrder
                ? JSON.stringify(orderPayload(draftRevision ?? undefined))
                : JSON.stringify(orderPayload(undefined));
            const request = (async () => {
                if (deviceDraftUserId && deviceDraftReady) {
                    const snapshot = currentDeviceDraftSnapshot();
                    if (!snapshot) throw new Error('Không thể ghi giỏ vào hàng đợi đồng bộ.');
                    const intent: RetailDraftIntent = {
                        version: 1, kind: currentOrder ? 'update' : 'create',
                        orderId: currentOrder?.id ?? null,
                        expectedDraftRevision: draftRevision, fingerprint, idempotencyKey,
                        payloadJson, snapshot, createdAt: Date.now(), attempts: 0,
                        retryAfter: 0, state: 'pending',
                    };
                    if (!validRetailDraftIntent(intent))
                        throw new Error('Thông tin thao tác lưu không hợp lệ; chưa gửi Công Ty.');
                    const stored = await enqueueRetailDraftIntent(deviceDraftUserId, intent);
                    draftOutboxRef.current = stored;
                    setDraftOutbox(stored);
                    if (stored.state !== 'pending') throw new Error('Thao tác cũ cần đối chiếu trước khi gửi.');
                }
                if (!window.navigator.onLine) throw new Error('Thiết bị mất mạng, đang giữ đơn trong hàng đợi đồng bộ.');
                return currentOrder
                    ? api<Order>(`/api/retail/orders/${currentOrder.id}/draft`, { method: 'PUT', headers: { 'Content-Type': 'application/json', 'Idempotency-Key': idempotencyKey }, body: payloadJson })
                    : api<Order>('/api/retail/orders', { method: 'POST', headers: { 'Content-Type': 'application/json', 'Idempotency-Key': idempotencyKey }, body: payloadJson });
            })();
            void request.then(async (next) => {
                if (entrySessionRef.current !== entrySession) return;
                const queued = draftOutboxRef.current;
                if (queued?.idempotencyKey === idempotencyKey) {
                    if (!(await acknowledgeDraftIntent(queued, next))) {
                        await deferDraftIntent(queued, true, 'Danh sách sản phẩm từ Công Ty chưa khớp với thao tác gửi. Cần đối chiếu.');
                    }
                    return;
                }
                setOrder(next);
                if (!isSavedCartCurrent(next)) {
                    // Never advertise that a partial server response is saved.
                    lastDraftFingerprint.current = '';
                    setDraftSaveError('Đơn đã nhận phản hồi lưu nhưng danh sách hàng chưa khớp. Hãy bấm Thử lưu lại.');
                    return;
                }
                bindSavedComboCart(next, cart);
                lastDraftFingerprint.current = fingerprint;
                draftSyncRecoveryAttempts.current.delete(fingerprint);
                setDraftSaveError(null);
            }).catch(async (reason: Error) => {
                if (entrySessionRef.current !== entrySession) return;
                const queued = draftOutboxRef.current;
                if (queued?.idempotencyKey === idempotencyKey) {
                    const definitive = reason instanceof RetailApiError
                        && reason.status >= 400 && reason.status < 500
                        && reason.code !== 'IDEMPOTENCY_IN_PROGRESS';
                    await deferDraftIntent(queued, definitive, definitive
                        ? 'Công Ty từ chối lưu hoặc dữ liệu đã thay đổi. Hãy đối chiếu, không tự ghi đè.'
                        : 'Đang chờ đồng bộ Công Ty. Giỏ và khóa thao tác được giữ trên máy; hệ thống sẽ thử lại.',
                    definitive && queued.kind === 'create' && reason instanceof RetailApiError
                        && reason.status !== 409 && !reason.code.startsWith('IDEMPOTENCY_'));
                    return;
                }
                // Resolve a conflict or ambiguous timeout by reading the
                // canonical draft. Never blindly replay a stale revision.
                if (currentOrder && (isRevisionConflict(reason)
                    || (reason instanceof RetailApiError && reason.retryable))) {
                    try {
                        const latest = await api<Order>(`/api/retail/orders/${currentOrder.id}?verify=1`);
                        if (entrySessionRef.current !== entrySession) return;
                        if (latest.status === 'draft' && activeDraftRevision(latest)) {
                            if (isSavedCartCurrent(latest)) {
                                setOrder(latest);
                                lastDraftFingerprint.current = fingerprint;
                                draftSyncRecoveryAttempts.current.delete(fingerprint);
                                setDraftSaveError(null);
                                setError(null);
                                return;
                            }
                            const attempts = draftSyncRecoveryAttempts.current.get(fingerprint) ?? 0;
                            if (attempts < 1 && sameSavedDraft(currentOrder, latest)) {
                                // Only the revision changed, not the persisted
                                // facts: continue the newest local cart once.
                                draftSyncRecoveryAttempts.current.set(fingerprint, attempts + 1);
                                setOrder(latest);
                                lastDraftFingerprint.current = '';
                                draftSyncPending.current = true;
                                return;
                            }
                        }
                    } catch {
                        // Cannot verify the canonical state: keep the cart and
                        // require an explicit read-before-retry.
                    }
                }
                setDraftSaveError(isRevisionConflict(reason)
                    ? 'Đơn đã thay đổi trong lúc lưu. Giỏ hàng trên máy vẫn giữ nguyên; hãy bấm Thử lưu lại để đối chiếu.'
                    : reason instanceof RetailApiError && reason.retryable
                        ? 'Chưa xác minh được kết quả lưu. Giỏ hàng vẫn giữ nguyên; hãy bấm Thử lưu lại để kiểm tra đơn.'
                        : errorMessage(reason, 'Không thể lưu đơn nháp.'));
                setError('Lưu nháp chưa thành công. Các sản phẩm đang chọn vẫn giữ trên màn hình; hãy bấm Thử lưu lại.');
            }).finally(() => {
                if (entrySessionRef.current !== entrySession) return;
                draftSyncInFlight.current = null;
                setBusy((value) => value === 'draft-sync' ? null : value);
                if (draftSyncPending.current && !draftOutboxRef.current) {
                    draftSyncPending.current = false;
                    setDraftSyncEpoch((value) => value + 1);
                }
            });
        }, 360);
        return () => window.clearTimeout(timer);
    }, [cart, canPriceOverride, customerId, customerMode, documentDiscountMode, documentDiscountReason, documentDiscountValue, draftSyncEpoch, draftSaveError, deviceDraftStatus, deviceDraftReady, deviceDraftUserId, deviceDraftOffer, deviceDraftHold, draftOutbox, editPickup, keyFor, manualPrices, note, order, policy, prices, warehouseId, currentDraftFingerprint, boot?.comboPreviewEnabled, comboQuoteReady]);
    useEffect(() => {
        if (!order?.id || order.status !== 'confirmed' || editPickup)
            return;
        const controller = new AbortController();
        setAvailabilityLoading(true);
        setAvailabilityError(null);
        void api<Availability[]>(`/api/retail/orders/${order.id}/availability`, { signal: controller.signal }).then((rows) => {
            if (controller.signal.aborted) return;
            const expected = new Set(linesOf(order).map((line) => line.variantId));
            if (!Array.isArray(rows) || [...expected].some((id) => !rows.some((row) => row.variantId === id))) {
                throw new Error('Kết quả kiểm tra tồn chưa đầy đủ.');
            }
            setAvailable(rows);
        }).catch((reason: unknown) => {
            if (!controller.signal.aborted)
                setAvailabilityError(errorMessage(reason, 'Không kiểm tra được Khả dụng.'));
        }).finally(() => {
            if (!controller.signal.aborted)
                setAvailabilityLoading(false);
        });
        return () => controller.abort();
    }, [editPickup, order?.id, order?.status, availabilityRetryEpoch]);
    useEffect(() => {
        if (!cart.length || !warehouseId || (order && order.status !== 'draft' && !editPickup))
            return;
        const variantIds = cart.filter(line => !line.combo).map(line => line.id);
        if (!variantIds.length) { setAvailable([]); setAvailabilityLoading(false); setAvailabilityError(null); return; }
        const controller = new AbortController();
        setAvailabilityLoading(true);
        setAvailabilityError(null);
        setAvailable([]);
        const timer = window.setTimeout(() => {
            const salesOrderId = order?.id && order.warehouseId === warehouseId ? order.id : null;
            void api<Availability[]>('/api/retail/availability', {
                method: 'POST',
                signal: controller.signal,
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ ...(salesOrderId ? { salesOrderId } : {}), warehouseId, variantIds }),
            }).then((rows) => {
                if (controller.signal.aborted) return;
                if (!Array.isArray(rows) || variantIds.some((id) => !rows.some((row) => row.variantId === id))) {
                    throw new Error('Kết quả kiểm tra tồn chưa đầy đủ.');
                }
                setAvailable(rows);
            }).catch((reason: unknown) => {
                if (!controller.signal.aborted)
                    setAvailabilityError(errorMessage(reason, 'Không kiểm tra được Khả dụng.'));
            }).finally(() => {
                if (!controller.signal.aborted)
                    setAvailabilityLoading(false);
            });
        }, 120);
        return () => {
            controller.abort();
            window.clearTimeout(timer);
        };
    }, [cart, editPickup, order?.id, order?.status, order?.warehouseId, warehouseId, availabilityRetryEpoch]);
    useEffect(() => {
        const lines = linesOf(order);
        if (!lines.length)
            return;
        let cancelled = false;
        void Promise.all(lines.map(async (line) => {
            const params = new URLSearchParams({ search: line.sku, limit: '5', offset: '0' });
            const options = await api<Product[]>(`/api/retail/products?${params}`).catch(() => []);
            const match = options.find((item) => item.sku.toUpperCase() === line.sku.toUpperCase()) ?? options[0];
            return [line.variantId, match?.imageKey ?? match?.productCode ?? ''] as const;
        })).then((pairs) => { if (!cancelled)
            setLineImages(Object.fromEntries(pairs)); });
        return () => { cancelled = true; };
    }, [order?.id]);
    useEffect(() => {
        if (!scannerOpen)
            return;
        let stream: MediaStream | null = null;
        let timer: number | null = null;
        let cancelled = false;
        const stop = () => { if (timer !== null)
            window.clearInterval(timer); stream?.getTracks().forEach((track) => track.stop()); };
        const start = async () => {
            if (!navigator.mediaDevices?.getUserMedia || !window.BarcodeDetector) {
                setScannerMessage('Thiết bị chưa hỗ trợ quét mã trong trình duyệt này. Hãy dùng ô tìm kiếm SKU.');
                return;
            }
            try {
                stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: 'environment' } }, audio: false });
                if (cancelled || !videoRef.current)
                    return stop();
                videoRef.current.srcObject = stream;
                const detector = new window.BarcodeDetector({ formats: ['ean_13', 'ean_8', 'code_128', 'qr_code'] });
                timer = window.setInterval(() => {
                    const video = videoRef.current;
                    if (!video || video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA)
                        return;
                    void detector.detect(video).then((codes) => {
                        const value = codes[0]?.rawValue?.trim();
                        if (!value)
                            return;
                        setSearch(value);
                        setScannerOpen(false);
                        setNotice(`Đã tìm theo mã ${value}.`);
                    }).catch(() => undefined);
                }, 350);
            }
            catch {
                setScannerMessage('Không thể mở camera. Hãy kiểm tra quyền camera hoặc tìm theo SKU.');
            }
        };
        void start();
        return () => { cancelled = true; stop(); };
    }, [scannerOpen]);
    const byVariant = useMemo(() => new Map(available.map((item) => [item.variantId, item])), [available]);
    const lineItems = linesOf(order);
    const hasCombo = comboCartRows.length > 0 || savedOrderHasCombo(order);
    const editable = !order || order.status === 'draft' || editPickup;
    const editingDraft = editable && (!order || order.status === 'draft' || editPickup);
    const total = order ? Number(order.total || 0) : 0;
    const cartTotal = cart.reduce((sum, line) => sum + effectiveLineTotal(line), 0);
    const projectedGrandTotal = projectedRetailDraftTotal(cartTotal, documentDiscountMode, documentDiscountValue);
    const syncedDraft = Boolean(order?.status === 'draft'
        && !draftOutbox
        && !deviceDraftHold
        && lastDraftFingerprint.current
        && lastDraftFingerprint.current === currentDraftFingerprint
        && draftSyncInFlight.current === null
        && !draftSyncPending.current
        && isSavedCartCurrent(order));
    const comboCheckoutLocked = hasCombo && !boot?.comboCheckoutPreviewEnabled;
    const comboPrintLocked = hasCombo && !boot?.comboPreviewEnabled;
    const comboStockKey = hasCombo && syncedDraft && order?.status === 'draft' && boot?.comboCheckoutPreviewEnabled
        ? JSON.stringify([order.id, order.revision, availabilityRetryEpoch]) : '';
    useEffect(() => {
        if (!comboStockKey || !order) { setComboStock(null); return; }
        const controller = new AbortController();
        const source = order;
        void api<Availability[]>(`/api/retail/orders/${source.id}/availability`, { signal: controller.signal }).then(rows => {
            if (!controller.signal.aborted) setComboStock({ key: comboStockKey, status: retailComboStockStatus(source, rows) });
        }).catch((reason: unknown) => {
            if (!controller.signal.aborted) setComboStock({ key: comboStockKey, status: 'UNAVAILABLE', message: errorMessage(reason, 'Chưa kiểm tra được tổng nhu cầu kho của đơn combo.') });
        });
        return () => controller.abort();
    }, [comboStockKey]);
    const totalLabel = editingDraft
        ? hasCombo && !syncedDraft && (!comboQuoteReady || documentDiscountMode !== 'NONE') ? 'Chờ Công Ty tính' : money.format(cart.length ? (syncedDraft ? total : projectedGrandTotal) : 0)
        : money.format(total);
    const subtotalLabel = editingDraft
        ? hasCombo && !syncedDraft && !comboQuoteReady ? 'Chờ tính giá' : money.format(cart.length ? (syncedDraft ? Number(order?.subtotal ?? total) : cartTotal) : 0)
        : money.format(Number(order?.subtotal ?? total));
    const discountTotal = Number(order?.discountTotal ?? 0);
    const discountDisplayLabel = editingDraft && !cart.length
        ? money.format(0)
        : syncedDraft || !editingDraft
            ? money.format(discountTotal)
            : documentDiscountMode === 'PERCENT' && Number(documentDiscountValue) > 0
                ? `${documentDiscountValue}%`
                : money.format(Number(documentDiscountValue || 0));
    const currentCustomerName = customerMode === 'EXISTING' ? customerName : 'Khách lẻ';
    const selectedWarehouseName = boot?.warehouses.find((warehouse) => warehouse.id === warehouseId)?.name ?? 'Chọn kho';
    const customerOptions = customerSearch.trim().length >= 2 ? customerResults : (boot?.recentCustomers ?? []);
    const promotionCount = cart.reduce((count, line) => {
        const preview = prices[line.id];
        if (!preview || preview.inputKey !== priceInputKey(line.id, line.quantity)) return count;
        return count + (preview.appliedRules ?? []).filter((rule) => rule.priceListType === 'PROMOTION').length;
    }, 0);
    const stage = progressStage(order);
    const canEditPickup = !hasCombo && order?.status === 'confirmed' && !STOCK_ISSUED_FULFILLMENT_STATUSES.has(order.fulfillmentStatus);
    const orderDateRangeInvalid = Boolean(orderDateFrom && orderDateTo && orderDateFrom > orderDateTo);
    const normalizedOrderSearch = orderSearch.trim().toLocaleLowerCase('vi-VN');
    const filteredOrders = [...orders].filter((item) => {
        if (orderDateRangeInvalid) return false;
        const itemDate = localDateKey(item.createdAt);
        if (orderDateFrom && itemDate < orderDateFrom) return false;
        if (orderDateTo && itemDate > orderDateTo) return false;
        if (!normalizedOrderSearch) return true;
        return [item.number, item.customerName, item.customerPhone, item.warehouseName, item.note]
            .some((value) => String(value ?? '').toLocaleLowerCase('vi-VN').includes(normalizedOrderSearch));
    }).sort((left, right) => Date.parse(right.createdAt) - Date.parse(left.createdAt));
    const filteredOrderRevenue = filteredOrders
        .filter((item) => item.status === 'closed')
        .reduce((sum, item) => sum + Number(item.total || 0), 0);
    const visibleOrders = filteredOrders.slice(0, orderVisibleCount);
    const canShowMoreOrders = filteredOrders.length > orderVisibleCount || ordersHasMore;
    const todayOrders = orders.filter((item) => item.status !== 'cancelled' && isToday(item.createdAt));
    const todayRevenue = todayOrders.filter((item) => item.status === 'closed').reduce((sum, item) => sum + Number(item.total || 0), 0);
    const pendingOrders = orders.filter((item) => item.status === 'draft' || item.status === 'confirmed');
    const recentOrders = [...orders].sort((left, right) => Date.parse(right.createdAt) - Date.parse(left.createdAt)).slice(0, 4);
    const stockRows = editingDraft ? cart.filter(line => !line.combo).map((line) => ({ variantId: line.id, quantity: line.quantity, name: line.productName })) : lineItems.map((line) => ({ variantId: line.variantId, quantity: line.quantity, name: line.itemName }));
    const shortageRows = stockRows.filter((line) => isShortage(byVariant.get(line.variantId), line.quantity));
    const comboStockCurrent = comboStock?.key === comboStockKey ? comboStock : null;
    const comboStockError = comboStockKey && comboStockCurrent?.status === 'UNAVAILABLE'
        ? comboStockCurrent.message ?? 'Chưa xác minh được tổng nhu cầu kho của đơn combo.' : null;
    const comboStockShortage = Boolean(comboStockKey && comboStockCurrent?.status === 'SHORTAGE');
    // Draft combo uses the aggregate canonical check (all physical members
    // plus loose rows), never the independent per-SKU hints. Confirmed combo
    // uses the locked canonical issue transaction, not a duplicate-SKU map.
    const stockGatePending = hasCombo
        ? Boolean(comboStockKey && !comboStockCurrent)
        : Boolean(order && !['closed', 'cancelled'].includes(order.status)
            && (availabilityLoading || (!availabilityError && stockRows.some((line) => !byVariant.has(line.variantId)))));
    const stockGateError = hasCombo ? Boolean(comboStockError)
        : Boolean(order && !['closed', 'cancelled'].includes(order.status) && availabilityError);
    const pricePreviewFailed = cart.some((line) =>
        priceFailures[line.id]?.inputKey === priceInputKey(line.id, line.quantity)
        && priceFailures[line.id]?.code === 'PRICE_PREVIEW_FAILED'
        && !/^\d+$/.test(canPriceOverride ? manualPriceFor(line.id) : ''));
    const pickerPricePreviewFailed = open && products.some((product) =>
        priceFailures[product.id]?.inputKey === priceInputKey(product.id, selected.get(product.id)?.quantity ?? '1')
        && priceFailures[product.id]?.code === 'PRICE_PREVIEW_FAILED');
    const stockBlocked = (hasCombo ? comboStockShortage : shortageRows.length > 0) && !canNegativeStockIssue;
    const stockGateText = comboStockShortage ? 'Tổng nhu cầu combo và hàng lẻ vượt Khả dụng của kho. Công Ty sẽ kiểm tra chính sách xuất kho.' : hasCombo ? stockGatePending ? 'Đang kiểm tra tổng nhu cầu kho của đơn combo.' : null : shortageRows.length > 0
        ? canNegativeStockIssue
            ? `Khả dụng chưa đủ: ${shortageRows.map((line) => line.name).join(', ')}. Khi Xuất kho, Công Ty sẽ kiểm tra quyền xuất vượt tồn và chính sách kho.`
            : `Chưa đủ Khả dụng: ${shortageRows.map((line) => line.name).join(', ')}.`
        : stockGatePending ? 'Đang kiểm tra Khả dụng trước khi xử lý.' : null;
    const visiblePrintFields = new Set(printTemplate?.visibleFieldKeys ?? ['line_no', 'line_item', 'line_quantity', 'line_unit', 'line_unit_price', 'line_total', 'total_total']);
    const showPrintLineTable = SALES_ORDER_PRINT_LINE_FIELDS.some((key) => visiblePrintFields.has(key));
    const showPrintProductColumn = visiblePrintFields.has('line_item') || visiblePrintFields.has('line_sku');
    const printOrder = printSourceOrder ?? order;
    const printLines = retailReceiptLines(printOrder) ?? [];
    // Both order details and order history already use this single print preview.
    // Capture the existing document once, ahead of the user's gesture, so iOS
    // can open its native file Share Sheet immediately when the icon is tapped.
    const receiptImageKey = JSON.stringify({
        orderId: printOrder?.id,
        revision: printOrder?.revision,
        paper: printPaper,
        template: printTemplate,
    });
    useEffect(() => {
        if (!printOpen || !printOrder || !receiptDocumentRef.current) {
            setReceiptImage(null);
            setReceiptImageError(null);
            setReceiptImagePending(false);
            return;
        }
        let active = true;
        const element = receiptDocumentRef.current;
        setReceiptImage(null);
        setReceiptImageError(null);
        setReceiptImagePending(true);
        void captureReceiptPng(element).then((blob) => {
            if (active) setReceiptImage({ key: receiptImageKey, blob });
        }).catch(() => {
            if (active) setReceiptImageError('Không thể tạo phiếu dạng ảnh trên thiết bị này.');
        }).finally(() => {
            if (active) setReceiptImagePending(false);
        });
        return () => { active = false; };
    }, [printOpen, receiptImageKey]);
    async function sharePrintReceipt() {
        if (!printOrder) return;
        const image = receiptImage?.key === receiptImageKey ? receiptImage : null;
        if (!image) {
            setReceiptImageError('Phiếu chưa sẵn sàng để chia sẻ. Hãy thử mở lại xem trước phiếu.');
            return;
        }
        setReceiptImageError(null);
        try {
            const result = await shareReceiptPng(image.blob, printOrder.number);
            if (result === 'downloaded') {
                setNotice('Thiết bị không hỗ trợ chia sẻ tệp trực tiếp. Phiếu PNG đã được tải về.');
            }
        } catch {
            setReceiptImageError('Không thể chia sẻ phiếu. Anh/chị vui lòng thử lại.');
        }
    }
    const canCancelCurrentOrder = Boolean(
        order
        && canCancel
        && ['draft', 'confirmed'].includes(order.status)
        && !STOCK_ISSUED_FULFILLMENT_STATUSES.has(order.fulfillmentStatus),
    );
    function clearQuantityInput(id: string) {
        setQuantityInputs((current) => {
            if (!(id in current))
                return current;
            const next = { ...current };
            delete next[id];
            return next;
        });
    }
    function addComboToCart(option: RetailComboOption) {
        if (!boot?.comboPreviewEnabled || checkoutLockRef.current || editPickup || (order && order.status !== 'draft')) return;
        if (comboCartRows.length >= 50) { setError('Một đơn không được có quá 50 nhóm combo.'); return; }
        const id = 'combo:' + crypto.randomUUID();
        lastDraftFingerprint.current = '';
        setCart(current => [...current, { id, productCode: option.sku, productName: option.name, sku: option.sku, unitCode: '', unitName: option.unitName, allowsFractional: false, quantity: '1', taxMode: boot.settings.defaultTaxMode, taxRate: boot.settings.defaultTaxRate, combo: { kind: 'COMBO', comboId: option.comboId } }]);
        setComboPickerOpen(false);
    }
    function removeCartLine(id: string) {
        if (checkoutLockRef.current) return;
        lastDraftFingerprint.current = '';
        clearQuantityInput(id);
        setSelected((current) => { const next = new Map(current); next.delete(id); return next; });
        setManualPrices((current) => { const next = { ...current }; delete next[id]; return next; });
        setPriceFailures((current) => { if (!current[id]) return current; const next = { ...current }; delete next[id]; return next; });
        setCart((rows) => rows.filter((row) => row.id !== id));
    }
    function updateCartQuantity(id: string, value: string, fractional: boolean | null) {
        if (checkoutLockRef.current) return;
        const raw = String(value ?? '').trim().replace(',', '.');
        setQuantityInputs((current) => ({ ...current, [id]: raw }));
        if (!raw)
            return;
        const normalized = normalizedQuantity(raw, fractional);
        if (normalized === '0')
            return;
        lastDraftFingerprint.current = '';
        setCart((rows) => rows.map((row) => row.id === id ? { ...row, quantity: normalized } : row));
    }
    function stepCartQuantity(id: string, value: string, fractional: boolean | null) {
        if (checkoutLockRef.current) return;
        const normalized = normalizedQuantity(value, fractional);
        clearQuantityInput(id);
        if (normalized === '0')
            return;
        lastDraftFingerprint.current = '';
        setCart((rows) => rows.map((row) => row.id === id ? { ...row, quantity: normalized } : row));
    }
    function setMultiSelectMode(enabled: boolean) {
        if (checkoutLockRef.current) return;
        multiSelectRef.current = enabled;
        setMultiSelect(enabled);
        if (!enabled)
            setSelected((current) => new Map([...current.entries()].slice(0, 1)));
    }
    function toggleProduct(product: Product) {
        if (checkoutLockRef.current) return;
        setSelected((current) => {
            const row = current.get(product.id);
            if (multiSelectRef.current) {
                const next = new Map(current);
                const nextQuantity = row
                    ? normalizedQuantity(String(Number(row.quantity) + 1), product.allowsFractional)
                    : '1';
                next.set(product.id, { product, quantity: nextQuantity });
                return next;
            }
            if (row) {
                const next = new Map(current);
                next.delete(product.id);
                return next;
            }
            return new Map([[product.id, { product, quantity: '1' }]]);
        });
    }
    function adjustSelected(product: Product, direction: -1 | 1) { if (checkoutLockRef.current) return; setSelected((current) => { const next = new Map(current); const row = next.get(product.id); if (!row && direction > 0)
        next.set(product.id, { product, quantity: '1' });
    else if (row) {
        const value = Number(row.quantity) + direction;
        if (value <= 0)
            next.delete(product.id);
        else
            next.set(product.id, { ...row, quantity: normalizedQuantity(String(value), product.allowsFractional) });
    } return next; }); }
    function addSelected() {
        if (checkoutLockRef.current) return;
        lastDraftFingerprint.current = '';
        setCart((current) => {
            const next = new Map(current.map((line) => [line.id, line]));
            for (const row of selected.values()) {
                const previous = next.get(row.product.id);
                next.set(row.product.id, previous
                    ? { ...previous, quantity: normalizedQuantity(String(Number(previous.quantity) + Number(row.quantity)), row.product.allowsFractional) }
                    : { ...row.product, quantity: row.quantity, taxMode: boot?.settings.defaultTaxMode ?? 'EXCLUSIVE', taxRate: boot?.settings.defaultTaxRate ?? '0' });
            }
            return [...next.values()];
        });
        setSelected(new Map());
        setOpen(false);
        setNotice('Đã thêm sản phẩm vào đơn. Khả dụng sẽ cập nhật theo kho đang chọn.');
    }
    function chooseWalkInCustomer() {
        if (checkoutLockRef.current) return;
        lastDraftFingerprint.current = '';
        setCustomerMode('WALK_IN');
        setCustomerId('');
        setCustomerName('Khách lẻ');
        setPrices({});
        setPriceFailures({});
        priceRequests.current.clear();
        setCustomerPickerOpen(false);
    }
    function chooseCompanyCustomer(customer: Customer) {
        if (checkoutLockRef.current) return;
        lastDraftFingerprint.current = '';
        setCustomerMode('EXISTING');
        setCustomerId(customer.id);
        setCustomerName(customer.name);
        setPrices({});
        setPriceFailures({});
        priceRequests.current.clear();
        setCustomerPickerOpen(false);
    }
    function saveDocumentDiscount() {
        const mode = discountDraftMode === 'NONE' ? 'TOTAL_AMOUNT' : discountDraftMode;
        const value = mode === 'TOTAL_AMOUNT'
            ? normalizeVndInput(discountDraftValue)
            : discountDraftValue.trim().replace(',', '.').replace(/[^0-9.]/g, '');
        const numeric = Number(value || 0);
        if (!Number.isFinite(numeric) || numeric < 0 || (mode === 'PERCENT' && numeric > 100)) {
            setError(mode === 'PERCENT' ? 'Chiết khấu phần trăm phải từ 0 đến 100.' : 'Số tiền chiết khấu không hợp lệ.');
            return;
        }
        if (numeric === 0) {
            lastDraftFingerprint.current = '';
            setDocumentDiscountMode('NONE');
            setDocumentDiscountValue('0');
            setDocumentDiscountReason('');
            setDiscountOpen(false);
            return;
        }
        if (!discountDraftReason.trim()) {
            setError('Hãy nhập lý do chiết khấu.');
            return;
        }
        lastDraftFingerprint.current = '';
        setDocumentDiscountMode(mode);
        setDocumentDiscountValue(value);
        setDocumentDiscountReason(discountDraftReason.trim());
        setDiscountOpen(false);
    }
    function saveOrderNote() {
        lastDraftFingerprint.current = '';
        setNote(noteDraft.trim());
        setNoteOpen(false);
    }
    function assertStockGate(actionLabel: string) {
        if (stockGateError) {
            setError(`${comboStockError ?? availabilityError} Hãy bấm Thử lại tồn kho trước khi ${actionLabel.toLowerCase()}.`);
            return false;
        }
        if (stockGatePending) {
            setError(`Chưa thể ${actionLabel.toLowerCase()}. Hệ thống đang kiểm tra Khả dụng.`);
            return false;
        }
        if (stockBlocked) {
            setError(`${stockGateText} Tài khoản chưa có quyền xuất vượt tồn; hãy giảm số lượng hoặc chọn SKU khác trước khi ${actionLabel.toLowerCase()}.`);
            return false;
        }
        return true;
    }
    async function savePickupEdit() {
        if (!order || !editPickup)
            return;
        if (!assertStockGate('Lưu thay đổi'))
            return;
        setBusy('save');
        setError(null);
        try {
            const fingerprint = JSON.stringify(cart.map((line) => [line.id, line.quantity, manualPriceFor(line.id)]));
            const next = await api<Order>(`/api/retail/orders/${order.id}/pickup-edit`, { method: 'PUT', headers: { 'Content-Type': 'application/json', 'Idempotency-Key': keyFor('pickup-edit', fingerprint) }, body: JSON.stringify(orderPayload(order.revision)) });
            setOrder(next);
            setCart([]);
            setQuantityInputs({});
            setPrices({});
            setPriceFailures({});
            setManualPrices({});
            setEditPickup(false);
            setNotice('Đã lưu thay đổi đơn và giữ nguyên trạng thái Đã chốt.');
            void api<Order>(`/api/retail/orders/${next.id}`).then(setOrder).catch(() => undefined);
            void refreshOrders().catch(() => undefined);
        }
        catch (reason) {
            if (isRevisionConflict(reason))
                void api<Order>(`/api/retail/orders/${order.id}`).then((next) => { setOrder(next); setCart(cartFromOrder(next)); setManualPrices(manualPricesFromOrder(next)); setNotice('Đơn vừa thay đổi ở nơi khác. Đã nạp dữ liệu mới nhất để kiểm tra lại.'); }).catch(() => undefined);
            setError(errorMessage(reason, 'Chưa thể lưu đơn.'));
        }
        finally {
            setBusy(null);
        }
    }
    async function action(kind: 'confirm' | 'issue-stock' | 'complete') {
        if (!order) return;
        if (draftOutboxRef.current || deviceDraftHold) {
            setError('Đơn chưa được Công Ty xác minh đủ; không thể chốt, xuất kho hoặc hoàn thành.');
            return;
        }
        if ((kind === 'confirm' || kind === 'issue-stock') && !assertStockGate(kind === 'confirm' ? 'Chốt đơn' : 'Xuất kho'))
            return;
        setBusy(kind);
        setError(null);
        try {
            let source = order;
            let idempotencyKey = keyFor(kind);
            if (kind === 'issue-stock') {
                idempotencyKey = operationKeyFor('issue-stock', 'current-order');
                const latest = await api<Order>(`/api/retail/orders/${order.id}`);
                setOrder(latest);
                if (latest.revision !== order.revision) {
                    setNotice('Đơn vừa có thay đổi mới. Đã đồng bộ dữ liệu; kiểm tra lại rồi bấm Xuất kho.');
                    return;
                }
                source = latest;
            }
            const body = kind === 'confirm' ? {} : { expectedRevision: source.revision };
            const next = await api<Order>(`/api/retail/orders/${source.id}/${kind}`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'Idempotency-Key': idempotencyKey }, body: JSON.stringify(body) });
            setOrder(next);
            if (kind === 'confirm') {
                setCart([]);
                setQuantityInputs({});
                setManualPrices({});
            }
            if (kind === 'issue-stock')
                forgetOperationKey('issue-stock', 'current-order');
            setNotice(kind === 'confirm' ? 'Đơn đã được chốt.' : kind === 'issue-stock' ? 'Đã xuất kho.' : 'Đơn đã hoàn thành.');
            void refreshOrders().catch(() => undefined);
        }
        catch (reason) {
            if (kind === 'issue-stock' && isRevisionConflict(reason))
                void api<Order>(`/api/retail/orders/${order.id}`).then((next) => { setOrder(next); setNotice('Đơn vừa thay đổi. Đã nạp dữ liệu mới nhất; kiểm tra lại rồi bấm Xuất kho.'); }).catch(() => undefined);
            setError(errorMessage(reason, 'Chưa thể thực hiện thao tác.'));
        }
        finally {
            setBusy(null);
        }
    }
    function openCancelDialog() {
        if (draftOutboxRef.current || deviceDraftHold) {
            setError('Đơn còn thao tác chưa xác minh với Công Ty. Hãy đối chiếu trước khi hủy đơn.');
            return;
        }
        setCancelReason('');
        setError(null);
        setCancelOpen(true);
    }
    function closeCancelDialog() {
        if (busy === 'cancel')
            return;
        setCancelOpen(false);
        setCancelReason('');
        forgetOperationKey('cancel', 'current-order');
    }
    async function cancelOrder() {
        if (!order) return;
        if (draftOutboxRef.current || deviceDraftHold || draftSyncInFlight.current !== null) {
            setError('Không thể hủy khi đơn còn đang đồng bộ hoặc chờ Công Ty xác minh.');
            return;
        }
        const reason = cancelReason.trim();
        if (!reason) {
            setError('Hãy nhập lý do hủy đơn.');
            return;
        }
        setBusy('cancel');
        setError(null);
        try {
            const intent = 'current-order';
            const next = await api<Order>(`/api/retail/orders/${order.id}/cancel`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'Idempotency-Key': operationKeyFor('cancel', intent) },
                body: JSON.stringify({ reason }),
            });
            forgetOperationKey('cancel', intent);
            setOrder(next);
            setCancelOpen(false);
            setCancelReason('');
            setEditPickup(false);
            setCart([]);
            setQuantityInputs({});
            setNotice('Đã hủy đơn.');
            void refreshOrders().catch(() => undefined);
        }
        catch (reason) {
            setError(errorMessage(reason, 'Chưa thể hủy đơn.'));
        }
        finally {
            setBusy(null);
        }
    }
    async function settle(amount = paid) {
        if (!order || checkoutLockRef.current)
            return;
        setBusy('settlement');
        setError(null);
        try {
            const normalizedAmount = normalizeVndInput(amount);
            if (!normalizedAmount)
                throw new Error('Hãy nhập số tiền nhận.');
            const debtOnly = normalizedAmount === '0';
            const paymentIntent = `${normalizedAmount}-${paymentMethod}`;
            const next = await api<Order>(`/api/retail/orders/${order.id}/settlement`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'Idempotency-Key': operationKeyFor('settlement', paymentIntent) }, body: JSON.stringify({ expectedRevision: order.revision, paidAmount: normalizedAmount, ...(debtOnly ? {} : { paymentMethod }) }) });
            forgetOperationKey('settlement', paymentIntent);
            setOrder(next);
            setPayment(false);
            setNotice(debtOnly ? 'Đã ghi nhận nợ.' : 'Đã ghi nhận tiền thu và cập nhật công nợ.');
            void refreshOrders().catch(() => undefined);
        }
        catch (reason) {
            setError(errorMessage(reason, 'Chưa thể ghi nhận thanh toán.'));
            void api<Order>(`/api/retail/orders/${order.id}`).then((next) => {
                setOrder(next);
                const beforeRemaining = Number(order.receivableRemainingAmount ?? order.total);
                const afterRemaining = Number(next.receivableRemainingAmount ?? next.total);
                if (next.settlementStatus === 'paid' || (Number.isFinite(beforeRemaining) && Number.isFinite(afterRemaining)
                    && afterRemaining < beforeRemaining)) {
                    setPayment(false);
                    setNotice('Đã xác minh tiền thu/công nợ đã được cập nhật ở Công Ty. Không tự ghi nhận lần hai.');
                }
            }).catch(() => setNotice('Chưa xác minh được tiền thu; hãy mở lại đơn trước khi bấm thanh toán tiếp.'));
        }
        finally {
            setBusy(null);
        }
    }
    async function checkout() {
        if (!order || checkoutLockRef.current || busy !== null) return;
        if (comboCheckoutLocked) { setError('Đơn combo đang thử nghiệm; chưa mở thanh toán.'); return; }
        if (draftOutboxRef.current || deviceDraftHold) {
            setError('Đơn vẫn đang chờ đồng bộ Công Ty. Chưa thể chốt, xuất kho hoặc thanh toán.');
            return;
        }
        if (order.status === 'draft' && (!syncedDraft || draftSaveError)) {
            setError('Đơn chưa lưu xong mọi sản phẩm. Hãy lưu nháp thành công trước khi thanh toán.');
            return;
        }
        if ((order.status === 'draft' || order.status === 'confirmed') && !assertStockGate('Thanh toán')) return;
        if (order.status === 'closed') {
            if (order.settlementStatus !== 'paid') {
                setPaid(normalizeVndInput(order.receivableRemainingAmount ?? order.total));
                setPayment(true);
            }
            return;
        }
        if (order.status === 'cancelled') return;
        checkoutLockRef.current = true;
        setBusy('checkout');
        setError(null);
        let confirmationInFlight = false;
        try {
            let current = order;
            if (current.status === 'draft') {
                setCheckoutStage('Đang kiểm tra đơn đã lưu…');
                // Persisted lines, not the in-memory cart, are the only source
                // we allow through canonical confirmation.
                const latest = await api<Order>(`/api/retail/orders/${current.id}`);
                if (!syncedDraft || latest.status !== 'draft'
                    || latest.revision !== current.revision || !isSavedCartCurrent(latest)) {
                    throw new Error('Đơn đã thay đổi hoặc chưa lưu đủ SKU/số lượng/giá. Chưa chốt đơn; hãy kiểm tra và lưu lại.');
                }
                if (savedOrderHasCombo(latest)) {
                    const stock = retailComboStockStatus(latest, await api<Availability[]>(`/api/retail/orders/${latest.id}/availability`));
                    if (stock === 'UNAVAILABLE' || (stock === 'SHORTAGE' && !canNegativeStockIssue))
                        throw new Error('Tổng nhu cầu kho của đơn combo chưa đủ hoặc chưa xác minh được. Chưa chốt đơn.');
                }
                current = latest;
                setCheckoutStage('Đang chốt đơn…');
                const intent = 'current-order';
                confirmationInFlight = true;
                current = await api<Order>(`/api/retail/orders/${current.id}/confirm`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json', 'Idempotency-Key': operationKeyFor('checkout-confirm', intent) },
                    body: JSON.stringify({ expectedRevision: latest.revision }),
                });
                confirmationInFlight = false;
                forgetOperationKey('checkout-confirm', intent);
                setOrder(current);
                setCart([]);
                setQuantityInputs({});
                setManualPrices({});
            }
            if (current.status === 'confirmed' && !STOCK_ISSUED_FULFILLMENT_STATUSES.has(current.fulfillmentStatus)) {
                const intent = 'current-order';
                setCheckoutStage('Đang xuất kho…');
                const latest = await api<Order>(`/api/retail/orders/${current.id}`);
                current = await api<Order>(`/api/retail/orders/${latest.id}/issue-stock`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json', 'Idempotency-Key': operationKeyFor('checkout-issue-stock', intent) },
                    body: JSON.stringify({ expectedRevision: latest.revision }),
                });
                forgetOperationKey('checkout-issue-stock', intent);
                setOrder(current);
            }
            if (current.status === 'confirmed' && STOCK_ISSUED_FULFILLMENT_STATUSES.has(current.fulfillmentStatus)) {
                if ((hasCombo || savedOrderHasCombo(current)) && ['partially_issued', 'partially_fulfilled'].includes(current.fulfillmentStatus))
                    throw new Error('Đơn combo chưa xuất kho đầy đủ; chưa thể hoàn thành để thu tiền.');
                const intent = 'current-order';
                setCheckoutStage('Đang hoàn thành đơn…');
                current = await api<Order>(`/api/retail/orders/${current.id}/complete`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json', 'Idempotency-Key': operationKeyFor('checkout-complete', intent) },
                    body: JSON.stringify({ expectedRevision: current.revision }),
                });
                forgetOperationKey('checkout-complete', intent);
                setOrder(current);
            }
            void refreshOrders().catch(() => undefined);
            if (current.status === 'closed' && current.settlementStatus !== 'paid') {
                setPaid(normalizeVndInput(current.receivableRemainingAmount ?? current.total));
                setPayment(true);
            }
        } catch (reason) {
            // A definitive rejection ends that confirmation attempt: the next
            // checked draft revision must not reuse a key bound to old payload.
            // Retain the key on transport/5xx ambiguity for safe identical retries.
            if (confirmationInFlight && (isRevisionConflict(reason)
                || (reason instanceof RetailApiError && !reason.retryable
                    && reason.status >= 400 && reason.status < 500))) {
                forgetOperationKey('checkout-confirm', 'current-order');
            }
            setError(errorMessage(reason, 'Chưa thể chuyển sang thanh toán.'));
            // A timed-out mutation may have committed. Read the server once;
            // never repeat stock, settlement, or completion blindly.
            try {
                const latest = await api<Order>(`/api/retail/orders/${order.id}`);
                setOrder(latest);
                if (latest.status === 'draft' && !isSavedCartCurrent(latest)) {
                    setDraftSaveError('Dữ liệu đơn đã thay đổi. Giỏ hàng đang được giữ để kiểm tra; nếu muốn lưu lại danh sách đang chọn, bấm Thử lưu lại.');
                }
                if (latest.status !== 'draft') {
                    setCart([]);
                    setQuantityInputs({});
                    setManualPrices({});
                }
                if (latest.status !== order.status || isRevisionConflict(reason)) {
                    setNotice('Đã tải trạng thái đơn thực tế từ Công Ty. Hãy kiểm tra trước khi bấm tiếp.');
                }
            } catch {
                setNotice('Chưa xác minh được trạng thái sau lỗi kết nối. Hãy mở lại đơn trong danh sách trước khi thao tác tiếp.');
            }
        } finally {
            checkoutLockRef.current = false;
            setCheckoutStage(null);
            setBusy(null);
        }
    }
    function canLeaveLocalDraft() {
        if (draftOutboxRef.current) {
            setError('Còn thao tác đang chờ Công Ty xác minh. Hãy đồng bộ hoặc đối chiếu trước khi rời đơn.');
            return false;
        }
        if (!cart.length || (order?.status === 'draft' && syncedDraft && !deviceDraftHold)) return true;
        return window.confirm('Giỏ đang có thay đổi chưa xác nhận trên Công Ty. Chuyển sang đơn khác sẽ bỏ giỏ đang lưu trên máy. Bạn có muốn tiếp tục?');
    }
    async function openOrder(id: string, options: { resetScroll?: boolean } = {}) {
        if (checkoutLockRef.current || !canLeaveLocalDraft()) return;
        entrySessionRef.current += 1;
        resetDraftSyncSession();
        setError(null);
        try {
            const next = await api<Order>(`/api/retail/orders/${id}`);
            const nextCart = next.status === 'draft' ? cartFromOrder(next) : [];
            setDeviceDraftHold(null);
            setOrder(next);
            setAvailable([]);
            setAvailabilityError(null);
            setDraftSaveError(null);
            setCustomerMode(next.customerMode);
            setCustomerId(next.customerId);
            setCustomerName(next.customerMode === 'EXISTING' ? next.customerName : 'Khách lẻ');
            setWarehouseId(next.warehouseId);
            setNote(next.note ?? '');
            setDocumentDiscountMode(next.documentDiscountMode ?? 'NONE');
            setDocumentDiscountValue(next.documentDiscountValue ?? '0');
            setDocumentDiscountReason(next.documentDiscountReason ?? '');
            setPolicy(next.collectionPolicy);
            setCart(nextCart);
            setQuantityInputs({});
            setPrices({});
            setPriceFailures({});
            setManualPrices(next.status === 'draft' ? manualPricesFromOrder(next) : {});
            setEditPickup(false);
            setActiveTab('entry');
            lastDraftFingerprint.current = '';
            if (options.resetScroll) {
                window.requestAnimationFrame(() => window.scrollTo({ top: 0, left: 0, behavior: 'auto' }));
            }
        }
        catch (reason) {
            setError(errorMessage(reason, 'Không thể tải đơn.'));
        }
    }
    function openNotificationOrder(id: string) {
        return openOrder(id, { resetScroll: true });
    }
    function beginPickupEdit() { if (!order || checkoutLockRef.current)
        return; entrySessionRef.current += 1; resetDraftSyncSession(); setDeviceDraftHold(null); setCart(cartFromOrder(order)); setQuantityInputs({}); setManualPrices(manualPricesFromOrder(order)); setCustomerMode(order.customerMode); setCustomerId(order.customerId); setCustomerName(order.customerMode === 'EXISTING' ? order.customerName : 'Khách lẻ'); setWarehouseId(order.warehouseId); setPolicy(order.collectionPolicy); setNote(order.note ?? ''); setDocumentDiscountMode(order.documentDiscountMode ?? 'NONE'); setDocumentDiscountValue(order.documentDiscountValue ?? '0'); setDocumentDiscountReason(order.documentDiscountReason ?? ''); setEditPickup(true); setNotice('Có thể sửa đơn đến trước khi xuất kho.'); }
    function resetEntry() { if (checkoutLockRef.current || !canLeaveLocalDraft()) return; entrySessionRef.current += 1; resetDraftSyncSession(); setDeviceDraftHold(null); setDraftSaveError(null); setAvailabilityError(null); setOrder(null); setCart([]); setQuantityInputs({}); setPrices({}); setPriceFailures({}); setManualPrices({}); setEditPickup(false); setAvailable([]); setCustomerMode('WALK_IN'); setCustomerId(''); setCustomerName('Khách lẻ'); setNote(''); setDocumentDiscountMode('NONE'); setDocumentDiscountValue('0'); setDocumentDiscountReason(''); setNotice(null); setError(null); setActiveTab('entry'); lastDraftFingerprint.current = ''; }
    function applyTemplate(template: PrintTemplate) {
        setPrintTemplate(template);
        setTemplateHeading(template.heading ?? '');
        setTemplateTitle(template.title ?? template.name);
        setTemplateSubtitle(template.subtitle ?? '');
        setTemplateFontSizePercent(normalizePrintFontSizePercent(template.fontSizePercent));
    }
    function changePaper(value: PrintPaper) {
        setPrintPaper(value);
        setDraftPrintPaper(value);
        setPrinterSettings((current) => {
            const next = { ...current, paper: value, profile: current.profile ? { ...current.profile, paper: value } : null };
            savePrinterSettings(next);
            return next;
        });
        window.localStorage.setItem(PRINT_PAPER_STORAGE_KEY, value);
    }
    function buildOrderPrintPayload(sourceOrder: Order, template: PrintTemplate | null, settings: PrinterSettings) {
        const visibleFields = new Set(template?.visibleFieldKeys ?? ['line_no', 'line_item', 'line_quantity', 'line_unit', 'line_unit_price', 'line_total', 'total_total']);
        const receiptLines = retailReceiptLines(sourceOrder);
        if (!receiptLines) throw new Error('Dữ liệu phiếu không khớp đơn đã lưu.');
        return buildSalesOrderPrintPayload({
            paper: settings.paper,
            copies: settings.copies,
            fontSizePercent: normalizePrintFontSizePercent(template?.fontSizePercent),
            heading: template?.heading,
            title: template?.title ?? template?.name ?? 'Đơn bán hàng',
            subtitle: template?.subtitle,
            documentNumber: sourceOrder.number ?? 'Đơn bán hàng',
            customer: sourceOrder.customerName,
            warehouse: sourceOrder.warehouseName,
            date: dateLabel(sourceOrder.updatedAt),
            visibleFields,
            lines: receiptLines.map((line) => ({
                itemName: line.itemName,
                sku: line.sku,
                quantity: formatQuantity(line.quantity),
                unitCode: line.unitCode,
                unitName: line.unitName,
                unitPrice: money.format(Number(line.unitPrice)),
                lineTotal: money.format(Number(line.lineTotal)),
            })),
            total: money.format(Number(sourceOrder.total ?? 0)),
        });
    }
    function printBySystem(paper: PrintPaper) {
        const style = document.createElement('style');
        style.dataset.retailPrintPage = 'true';
        style.textContent = printPageCss(paper);
        document.head.appendChild(style);
        let cleaned = false;
        let fallbackTimer = 0;
        const cleanup = () => {
            if (cleaned)
                return;
            cleaned = true;
            window.removeEventListener('afterprint', cleanup);
            if (fallbackTimer)
                window.clearTimeout(fallbackTimer);
            style.remove();
        };
        window.addEventListener('afterprint', cleanup, { once: true });
        fallbackTimer = window.setTimeout(cleanup, 120000);
        window.requestAnimationFrame(() => {
            window.requestAnimationFrame(() => window.print());
        });
    }
    async function printConfiguredOrder(sourceOrder: Order, template: PrintTemplate | null, settings: PrinterSettings, allowSystemFallback: boolean) {
        if (settings.method === 'SYSTEM') {
            printBySystem(settings.paper);
            return true;
        }
        try {
            await printWithConfiguredPrinter(settings, buildOrderPrintPayload(sourceOrder, template, settings));
            setNotice(`Đã gửi ${settings.copies} bản tới ${settings.profile?.name ?? 'máy in Wi‑Fi'}.`);
            return true;
        }
        catch (reason) {
            const message = errorMessage(reason, 'Không kết nối được máy in.');
            if (allowSystemFallback && reason instanceof RetailPrinterError && reason.safeToFallback) {
                setNotice(`${message} Đang mở In bằng hệ thống để anh/chị chọn máy in.`);
                printBySystem(settings.paper);
                return false;
            }
            setError(message);
            return false;
        }
    }
    async function prepareOrderPrint(sourceOrder: Order) {
        const currentVersion = sourceOrder.versions?.find(
            (version) => String(version.versionNumber) === String(sourceOrder.currentVersionNumber),
        );
        if (!currentVersion || !Array.isArray(currentVersion.lines) || currentVersion.lines.length === 0) {
            throw new Error('Không có dòng hàng của phiên bản đơn đã lưu; chưa thể in phiếu.');
        }
        if (savedOrderHasCombo(sourceOrder) && !boot?.comboPreviewEnabled)
            throw new Error('Mẫu phiếu combo chưa được mở.');
        if (!retailReceiptLines(sourceOrder)) throw new Error('Dữ liệu nhóm hàng hoặc tổng tiền đã lưu không khớp; chưa thể in phiếu.');
        setError(null);
        setPrintSourceOrder(sourceOrder);
        try {
            const templates = await loadPrintTemplates();
            const savedCode = window.localStorage.getItem(PRINT_TEMPLATE_STORAGE_KEY);
            const template = templates.find((item) => item.templateCode === savedCode && item.documentType === 'SALES_ORDER')
                ?? templates.find((item) => item.documentType === 'SALES_ORDER')
                ?? templates[0]
                ?? null;
            if (template)
                applyTemplate(template);
            const settings = loadPrinterSettings();
            setPrinterSettings(settings);
            setPrintPaper(settings.paper);
            setDraftPrintPaper(settings.paper);
            if (settings.method === 'DIRECT_WIFI' && settings.profile && !settings.previewBeforePrint) {
                const printed = await printConfiguredOrder(sourceOrder, template, settings, false);
                if (!printed)
                    setPrintOpen(true);
                else
                    setPrintSourceOrder(null);
                return;
            }
            setPrintOpen(true);
        }
        catch (reason) {
            setPrintSourceOrder(null);
            setError(errorMessage(reason, 'Chưa thể tải cấu hình Mẫu phiếu.'));
        }
    }
    async function openPrintPreview() {
        if (!order || checkoutLockRef.current) return;
        if (comboPrintLocked) { setError('Mẫu phiếu combo chưa được mở.'); return; }
        if (order.status === 'draft' && !syncedDraft) {
            setError('Đơn chưa lưu đủ sản phẩm. Hãy kiểm tra việc lưu nháp trước khi in phiếu.');
            return;
        }
        setBusy('print-current');
        setError(null);
        try {
            const latest = await api<Order>(`/api/retail/orders/${order.id}`);
            if (latest.status === 'draft' && (!isSavedCartCurrent(latest) || latest.revision !== order.revision)) {
                throw new Error('Phiếu chưa khớp danh sách hàng đã lưu. Hãy thử lưu nháp và mở in lại.');
            }
            await prepareOrderPrint(latest);
        } catch (reason) {
            setError(errorMessage(reason, 'Không tải được đơn đã lưu để in.'));
        } finally {
            setBusy((current) => current === 'print-current' ? null : current);
        }
    }
    async function printOrderFromHistory(id: string) {
        const busyKey = `list-print:${id}`;
        setBusy(busyKey);
        setError(null);
        try {
            const sourceOrder = await api<Order>(`/api/retail/orders/${id}`);
            await prepareOrderPrint(sourceOrder);
        }
        catch (reason) {
            setError(errorMessage(reason, 'Không thể tải đơn để in.'));
        }
        finally {
            setBusy((current) => current === busyKey ? null : current);
        }
    }
    async function enableRetailNotifications() {
        setBusy('notification-enable');
        setError(null);
        try {
            const next = await requestRetailNotificationPermission();
            setNotice(next.subscribed ? 'Đã bật thông báo đơn hàng trên thiết bị này.' : 'Đã cấp quyền thông báo. Hệ thống đang hoàn tất đăng ký thiết bị.');
        }
        catch (reason) {
            setError(errorMessage(reason, 'Chưa thể bật thông báo.'));
        }
        finally {
            setBusy(null);
        }
    }
    async function sendNotificationTest() {
        if (!notificationState.subscribed) {
            setError('Hãy bật thông báo trên thiết bị này trước khi gửi thử.');
            return;
        }
        const key = notificationTestKey.current ?? createIdempotencyKey('retail-notification-test');
        notificationTestKey.current = key;
        setBusy('notification-test');
        setError(null);
        try {
            await sendRetailNotificationTest(key);
            notificationTestKey.current = null;
            setNotice('Đã gửi thông báo thử tới thiết bị Owner đang đăng ký.');
        }
        catch (reason) {
            setError(errorMessage(reason, 'Chưa thể gửi thông báo thử.'));
        }
        finally {
            setBusy(null);
        }
    }
    async function logoutRetail() {
        if (draftOutboxRef.current) {
            setError('Đơn đang chờ xác minh. Hãy xử lý hàng đợi đồng bộ trước khi đăng xuất để không mất dấu thao tác.');
            setActiveTab('entry');
            return;
        }
        if (cart.length && (!syncedDraft || deviceDraftHold)
            && !window.confirm('Đăng xuất sẽ xóa giỏ chưa xác nhận trên Công Ty khỏi thiết bị. Bạn có chắc muốn đăng xuất?')) return;
        setBusy('logout');
        setError(null);
        try {
            await unregisterRetailNotificationForLogout().catch(() => undefined);
            const response = await fetch('/api/auth/logout', { method: 'POST', cache: 'no-store', credentials: 'same-origin' });
            if (!response.ok) throw new Error('Chưa thể đăng xuất khỏi Công Ty.');
            deviceDraftWritable.current = false;
            await deviceDraftWriteQueue.current.catch(() => undefined);
            if (deviceDraftUserId) await clearRetailLocalDraft(deviceDraftUserId).catch(() => undefined);
            window.location.assign('/login');
        }
        catch (reason) {
            deviceDraftWritable.current = true;
            setError(errorMessage(reason, 'Chưa thể đăng xuất.'));
            setBusy(null);
        }
    }
    function openSettings(panel: Exclude<SettingsPanel, null>) {
        setError(null);
        if (panel === 'printer') {
            const settings = loadPrinterSettings();
            setPrinterSettings(settings);
            setDraftPrintPaper(settings.paper);
        }
        if (panel === 'template') {
            void loadPrintTemplates().then((templates) => {
                const savedCode = window.localStorage.getItem(PRINT_TEMPLATE_STORAGE_KEY);
                const selectedTemplate = templates.find((item) => item.documentType === 'SALES_ORDER' && item.templateCode === savedCode) ?? templates.find((item) => item.documentType === 'SALES_ORDER');
                if (selectedTemplate)
                    applyTemplate(selectedTemplate);
            }).catch((reason) => setError(errorMessage(reason, 'Chưa thể tải Mẫu phiếu.')));
        }
        setSettingsPanel(panel);
    }
    async function savePrintTemplate() {
        if (!printTemplate)
            return;
        setBusy('print-template');
        setError(null);
        try {
            const next = await api<PrintTemplate>(`/api/retail/print-templates/${printTemplate.documentType}/${printTemplate.templateCode}`, {
                method: 'PATCH',
                headers: { 'Content-Type': 'application/json', 'Idempotency-Key': keyFor('print-template', `${printTemplate.documentType}-${printTemplate.templateCode}-${printTemplate.updatedAt ?? 'default'}`) },
                body: JSON.stringify({ pageSize: printTemplate.pageSize, fontSizePercent: templateFontSizePercent, visibleFieldKeys: printTemplate.visibleFieldKeys, heading: templateHeading.trim() || null, title: templateTitle.trim() || null, subtitle: templateSubtitle.trim() || null, expectedUpdatedAt: printTemplate.updatedAt ?? null }),
            });
            window.localStorage.setItem(PRINT_TEMPLATE_STORAGE_KEY, next.templateCode);
            const refreshedTemplates = await loadPrintTemplates();
            const persisted = refreshedTemplates.find((item) => item.documentType === next.documentType && item.templateCode === next.templateCode) ?? next;
            applyTemplate(persisted);
            setNotice('Đã lưu và áp dụng Mẫu phiếu dùng chung cho Công Ty.');
        }
        catch (reason) {
            setError(errorMessage(reason, 'Chưa thể lưu Mẫu phiếu.'));
        }
        finally {
            setBusy(null);
        }
    }
    function togglePrintField(key: string) {
        if (!printTemplate)
            return;
        const current = new Set(printTemplate.visibleFieldKeys);
        if (current.has(key))
            current.delete(key);
        else
            current.add(key);
        setPrintTemplate({ ...printTemplate, visibleFieldKeys: [...current] });
    }
    async function printNow() {
        const sourceOrder = printSourceOrder ?? order;
        if (!sourceOrder)
            return;
        const settings = loadPrinterSettings();
        setPrinterSettings(settings);
        await printConfiguredOrder(sourceOrder, printTemplate, settings, true);
    }
    const productPicture = (imageKey: string | undefined, label: string) => <span className="product-visual"><span className="product-symbol product-symbol-large product-fallback" aria-hidden="true">{label.slice(0, 1)}</span>{imageKey ? <img className="product-photo" src={productImage(imageKey)} alt="" onError={(event) => { event.currentTarget.hidden = true; }}/> : null}</span>;
    const title = activeTab === 'home' ? 'Trang chủ' : activeTab === 'orders' ? 'Đơn hàng' : activeTab === 'settings' ? 'Cài đặt' : order ? 'Chi tiết đơn' : 'Lên đơn';
    return <>
  <main className={`retail-shell retail-lot7 retail-issue675${activeTab === 'entry' ? ' retail-entry-active' : ''}`}>
    <header className="retail-header retail-topbar">
      {activeTab === 'home' ? <span className="topbar-spacer" aria-hidden="true"/> : <button className="round-icon" type="button" aria-label="Quay lại" onClick={() => setActiveTab(activeTab === 'entry' && order ? 'orders' : 'home')}>‹</button>}
      <div className="retail-title"><h1>{title}</h1></div>
      <span className="topbar-spacer" aria-hidden="true"/>
    </header>
    {error ? <p className="notice error" role="alert">{error}</p> : null}{notice ? <p className="notice" role="status">{notice}</p> : null}
    {deviceDraftOffer ? <section className="notice device-draft-banner" role="status">
      <strong>Trên máy có giỏ hàng chưa hoàn tất ({deviceDraftOffer.cart.length} sản phẩm).</strong>
      <p>Chỉ khôi phục cho tài khoản đã đăng nhập. Giỏ này chưa được xác nhận trên Công Ty.</p>
      <button type="button" onClick={restoreDeviceDraft}>Khôi phục giỏ</button>
      <button type="button" disabled={Boolean(draftOutbox)} onClick={() => void discardDeviceDraft()}>Bỏ bản trên máy</button>
    </section> : null}
    {activeTab === 'entry' && cart.length > 0 && (deviceDraftReady || deviceDraftStatus === 'unavailable') ? <section className="notice device-draft-banner" role="status">
      {draftOutbox ? 'Giỏ trên máy đang có thao tác chờ đồng bộ — chưa xác nhận lưu Công Ty.' :
       deviceDraftStatus === 'saved' ? 'Đã lưu giỏ trên máy này — không phải đã lưu trên Công Ty.' :
       deviceDraftStatus === 'saving' ? 'Đang lưu giỏ trên máy…' :
       deviceDraftStatus === 'unavailable' ? 'Bộ nhớ thiết bị chưa sẵn sàng. Chưa thể gửi đơn mới an toàn; hãy kiểm tra trình duyệt hoặc thử lại.' :
       'Giỏ đang được theo dõi trên thiết bị.'}
      {draftOutbox ? <div className="device-sync-status" role="status">
        <strong>{draftOutbox.state === 'review' ? 'Cần đối chiếu đơn Công Ty' : 'Đang chờ đồng bộ Công Ty'}</strong>
        <p>{draftOutbox.state === 'review'
          ? 'Có xung đột hoặc phản hồi chưa khớp. Không tự ghi đè và không tạo đơn mới.'
          : 'Hàng đợi giữ nguyên thao tác và mã chống trùng; kết nối trở lại sẽ thử lại an toàn.'}</p>
        {draftOutbox.state === 'review' && draftOutbox.kind === 'create'
          && draftOutbox.reviewReason === 'rejected' ?
          <button type="button" disabled={busy !== null} onClick={() => void discardRejectedCreateIntent()}>
            Sửa giỏ và bỏ thao tác bị từ chối
          </button> : null}
        {draftOutbox.state === 'review' && draftOutbox.orderId ? <>
          <button type="button" disabled={busy !== null} onClick={() => void resolveDraftReview(false)}>Giữ dữ liệu Công Ty</button>
          <button type="button" disabled={busy !== null} onClick={() => void resolveDraftReview(true)}>Giữ giỏ trên máy</button>
        </> : draftOutbox.state === 'pending' ? <button
          type="button" disabled={busy !== null || draftSyncInFlight.current !== null}
          onClick={() => void retryQueuedDraft(Boolean(deviceDraftHold), true)}>Thử đồng bộ lại</button>
        : <p>{draftOutbox.reviewReason === 'rejected'
          ? 'Công Ty đã từ chối tạo đơn. Có thể giữ giỏ để sửa lại; không dùng khóa cũ cho yêu cầu mới.'
          : 'Không xác minh được thao tác tạo đơn; cần kiểm tra đơn Công Ty trước khi thử tạo mới.'}</p>}
      </div> : null}
      {deviceDraftHold ? <div>
        <p>Giỏ khôi phục đang chờ đối chiếu Công Ty. Hệ thống chưa tự gửi đơn để tránh ghi trùng.</p>
        <button type="button" disabled={busy !== null} onClick={() => void reconcileDeviceDraft()}>
          {busy === 'device-reconcile' ? 'Đang đối chiếu…' : 'Đối chiếu và tiếp tục'}
        </button>
      </div> : null}
      <small>Xóa dữ liệu trình duyệt hoặc đổi thiết bị có thể làm mất bản lưu này.</small>
    </section> : null}
    {foregroundNotification ? <aside className="retail-notification-banner" role="status" aria-live="polite"><span aria-hidden="true">🔔</span><span><strong>{foregroundNotification.title}</strong><small>{foregroundNotification.body}</small></span>{foregroundNotification.orderId ? <button className="notification-open" type="button" onClick={() => { const id = foregroundNotification.orderId; setForegroundNotification(null); if (id) void openNotificationOrder(id); }}>Xem đơn</button> : null}<button className="notification-close" type="button" aria-label="Đóng thông báo" onClick={() => setForegroundNotification(null)}>×</button></aside> : null}

    {activeTab === 'home' ? <section className="retail-home compact-home retail-page">
      {notificationState.ready && notificationState.isOwner && notificationState.status !== 'subscribed' ? <button className="retail-notification-warning" type="button" onClick={() => { setActiveTab('settings'); setSettingsPanel('notifications'); }}><span aria-hidden="true">🔔</span><span><strong>Thông báo đơn hàng chưa hoạt động</strong><small>{retailNotificationStatusLabel(notificationState)}</small></span><b>Thiết lập ›</b></button> : null}
      <article className="home-feature">
        <img className="home-feature-art" src="/01-hero-nganh-hang.webp" alt="" onError={(event) => { event.currentTarget.hidden = true; }}/>
        <div className="home-feature-copy"><p className="section-kicker">BÁN TẠI QUẦY</p><h2>Điều hành quầy bán hôm nay</h2><p>Tạo đơn, theo dõi xử lý và kiểm tra doanh số hoàn thành trong một màn hình.</p></div>
      </article>
      <div className="home-actions compact-home-actions">
        <button type="button" onClick={() => { resetEntry(); setActiveTab('entry'); }}><span aria-hidden="true">＋</span><strong>Lên đơn</strong><small>Tạo đơn mới</small></button>
        <button type="button" onClick={() => setActiveTab('orders')}><span aria-hidden="true">▤</span><strong>Đơn hàng</strong><small>Theo dõi xử lý</small></button>
        <button type="button" onClick={() => setActiveTab('settings')}><span aria-hidden="true">⚙</span><strong>Cài đặt</strong><small>In và tài khoản</small></button>
      </div>
      <section className="home-overview" aria-label="Tổng quan hôm nay"><header><div><p className="section-kicker">HÔM NAY</p><h3>Tổng quan quầy bán</h3></div><button className="text-action" type="button" onClick={() => void refreshOrders()}>Cập nhật</button></header><div className="home-metrics"><article><span>Đơn hôm nay</span><strong>{todayOrders.length}</strong></article><article><span>Cần xử lý</span><strong>{pendingOrders.length}</strong></article><article><span>Doanh số hoàn thành</span><strong>{money.format(todayRevenue)}</strong></article></div></section>
      <section className="home-recent" aria-label="Đơn gần đây"><header><div><p className="section-kicker">GẦN ĐÂY</p><h3>Đơn cần theo dõi</h3></div><button className="text-action" type="button" onClick={() => setActiveTab('orders')}>Xem tất cả</button></header><div className="home-recent-list">{recentOrders.map((item) => <button type="button" className="home-recent-row" key={item.id} onClick={() => void openOrder(item.id)}><span><strong>{item.number ?? 'Đơn nháp'}</strong><small>{item.customerName} · {dateLabel(item.updatedAt)}</small></span><b className={`order-status status-${statusTone(item)}`}>{orderLabel(item)}</b></button>)}{recentOrders.length === 0 ? <p className="empty-cart">Chưa có đơn gần đây.</p> : null}</div></section>
    </section> : null}

    {activeTab === 'orders' ? <section className="orders-workspace retail-page" aria-label="Đơn Giao tại quầy">
      <label className="orders-search-field">
        <span aria-hidden="true">⌕</span>
        <input type="search" value={orderSearch} onChange={(event) => setOrderSearch(event.target.value)} placeholder="Nhập mã đơn, khách hàng, số điện thoại" aria-label="Tìm đơn hàng" />
      </label>
      <div className="order-date-range" aria-label="Lọc đơn theo ngày">
        <label className={`order-date-field ${orderDateFrom ? 'has-value' : ''}`}>
          <span aria-hidden="true">▣</span><strong>{orderDateFrom ? displayFilterDate(orderDateFrom) : 'Từ ngày'}</strong>
          <input type="date" value={orderDateFrom} max={orderDateTo || undefined} onChange={(event) => setOrderDateFrom(event.target.value)} aria-label="Từ ngày" />
        </label>
        <label className={`order-date-field ${orderDateTo ? 'has-value' : ''}`}>
          <span aria-hidden="true">▣</span><strong>{orderDateTo ? displayFilterDate(orderDateTo) : 'Đến ngày'}</strong>
          <input type="date" value={orderDateTo} min={orderDateFrom || undefined} onChange={(event) => setOrderDateTo(event.target.value)} aria-label="Đến ngày" />
        </label>
      </div>
      {orderDateRangeInvalid ? <p className="order-date-error" role="alert">Từ ngày không được sau Đến ngày.</p> : null}
      <div className="order-summary" aria-label="Tổng hợp đơn theo bộ lọc">
        <article className="order-summary-card orders"><span>Đơn</span><strong>{filteredOrders.length}</strong></article>
        <article className="order-summary-card revenue"><span>Doanh thu</span><strong>{moneyNumber.format(filteredOrderRevenue)}</strong></article>
      </div>
      <div className="order-history">{visibleOrders.map((item) => {
        const paymentStatus = orderPaymentLabel(item);
        return <article className="retail-order-history-card" key={item.id}>
          <button className="order-history-main" type="button" onClick={() => void openOrder(item.id)} aria-label={`Mở ${item.number ?? 'đơn nháp'}`}>
            <div className="order-history-top">
              <span className="order-history-identity"><strong>{item.number ?? 'Đơn nháp'}</strong><b>{moneyNumber.format(Number(item.total || 0))}</b></span>
              <span className="order-history-state"><span className={`order-status status-${statusTone(item)}`}>{orderStageLabel(item)}</span>{paymentStatus ? <span className={`order-payment-status ${item.settlementStatus === 'paid' ? 'paid' : 'debt'}`}>{paymentStatus}</span> : null}<time dateTime={item.createdAt}>{orderListDateLabel(item.createdAt)}</time></span>
            </div>
            <span className="order-history-facts">
              <span><i aria-hidden="true">♙</i><small>Khách hàng</small><strong>{item.customerName}</strong></span>
              <span><i aria-hidden="true">⌂</i><small>Kho</small><strong>{item.warehouseName}</strong></span>
              <span><i aria-hidden="true">✎</i><small>Ghi chú</small><strong>{item.note?.trim() || '—'}</strong></span>
            </span>
          </button>
          <button className="order-history-print" type="button" disabled={busy === `list-print:${item.id}`} onClick={() => void printOrderFromHistory(item.id)}><span aria-hidden="true">⎙</span>{busy === `list-print:${item.id}` ? 'Đang chuẩn bị…' : 'In đơn hàng'}</button>
        </article>;
      })}{filteredOrders.length === 0 ? <p className="empty-cart">{orderDateRangeInvalid ? 'Hãy chọn lại khoảng ngày.' : 'Chưa có đơn phù hợp.'}</p> : null}{canShowMoreOrders ? <button className="orders-load-more" type="button" disabled={ordersLoadingMore} onClick={() => void loadMoreOrders()}>{ordersLoadingMore ? 'Đang tải thêm…' : 'Xem thêm đơn hàng'}</button> : null}</div>
    </section> : null}

    {activeTab === 'settings' ? <section className="settings-workspace retail-page">
      <header className="settings-heading"><p className="section-kicker">CÀI ĐẶT</p><h2>Thiết lập bán tại quầy</h2><p>Chọn từng mục để thiết lập. Thay đổi chỉ được áp dụng khi xác nhận.</p></header>
      <div className="settings-list">
        <button className="settings-row" type="button" onClick={() => openSettings('account')}><span className="settings-icon" aria-hidden="true">◎</span><span><strong>Tài khoản</strong><small>Phiên đăng nhập và quyền nhân sự Công Ty</small></span><b aria-hidden="true">›</b></button>
        {notificationState.ready && notificationState.isOwner ? <button className="settings-row" type="button" onClick={() => openSettings('notifications')}><span className="settings-icon" aria-hidden="true">🔔</span><span><strong>Thông báo</strong><small>{retailNotificationStatusLabel(notificationState)} · Chỉ Owner nhận thông báo đơn cần kiểm tra</small></span><b aria-hidden="true">›</b></button> : null}
        <button className="settings-row" type="button" onClick={() => openSettings('printer')}><span className="settings-icon" aria-hidden="true">▣</span><span><strong>Thiết lập in</strong><small>{printerSettingsSummary(printerSettings)}</small></span><b aria-hidden="true">›</b></button>
        <button className="settings-row" type="button" onClick={() => openSettings('template')}><span className="settings-icon" aria-hidden="true">≡</span><span><strong>Mẫu phiếu</strong><small>Tiêu đề, cỡ chữ và các mục hiển thị</small></span><b aria-hidden="true">›</b></button>
        <button className="settings-row" type="button" onClick={requestRetailPwaInstall}><span className="settings-icon" aria-hidden="true">⇩</span><span><strong>Cài ứng dụng</strong><small>Android/iPhone: thêm Bán tại quầy ra màn hình chính</small></span><b aria-hidden="true">›</b></button>
        <button className="settings-row danger-row" type="button" onClick={() => openSettings('logout')}><span className="settings-icon" aria-hidden="true">↪</span><span><strong>Đăng xuất</strong><small>Kết thúc phiên làm việc trên thiết bị này</small></span><b aria-hidden="true">›</b></button>
      </div>
    </section> : null}

    {activeTab === 'entry' ? <>
      <section className="order-card retail-order-card">
        {order ? <div className="order-identity"><span className="order-document">▤</span><div><p className="section-kicker">ĐƠN BÁN HÀNG</p><h2>{order.number ?? 'Đơn đang lập'}</h2><p>{orderLabel(order)} · {dateLabel(order.updatedAt)}</p></div><div className="order-badges"><span className="mode-pill">{order.salesChannelName ?? order.salesChannelCode ?? 'Retail'}</span><span className="mode-pill">Giao tại quầy</span></div></div> : null}
        {order && order.status !== 'cancelled' ? <ol className="order-timeline">{['Lên đơn', 'Đã chốt', 'Xuất kho', 'Hoàn thành'].map((step, index) => <li className={index <= stage ? 'complete' : ''} key={step}><span>{index < stage ? '✓' : index + 1}</span><strong>{step}</strong></li>)}</ol> : null}
        {editable ? <>
          <button className="pos-product-search-trigger" type="button" disabled={busy === 'checkout'} onClick={() => { setSelected(new Map()); setMultiSelectMode(true); setSearch(''); setOpen(true); }}>
            <span aria-hidden="true">⌕</span><strong>Tìm và thêm sản phẩm vào đơn</strong><b aria-hidden="true">▦</b>
          </button>
          {boot?.comboPreviewEnabled && !editPickup ? <button className="pos-product-search-trigger" type="button" disabled={!warehouseId || busy !== null} onClick={() => setComboPickerOpen(true)}><span aria-hidden="true">＋</span><strong>Tìm và thêm combo</strong><b aria-hidden="true">›</b></button> : null}
          <div className="pos-option-list">
            <button className="pos-option-row" type="button" disabled={!boot?.canBrowseCompanyCustomers || busy === 'checkout'} onClick={() => { setCustomerSearch(''); setCustomerResults([]); setCustomerPickerOpen(true); }}>
              <span className="pos-option-icon" aria-hidden="true">♙</span><span><small>Khách hàng</small><strong>{currentCustomerName}</strong></span>{boot?.canBrowseCompanyCustomers ? <b aria-hidden="true">›</b> : <em>Khách lẻ</em>}
            </button>
            {(boot?.warehouses.length ?? 0) > 1 ? <button className="pos-option-row" type="button" disabled={busy === 'checkout'} onClick={() => setWarehousePickerOpen(true)}>
              <span className="pos-option-icon" aria-hidden="true">⌂</span><span><small>Kho bán</small><strong>{selectedWarehouseName}</strong></span><b aria-hidden="true">›</b>
            </button> : null}
            <button className="pos-option-row" type="button" disabled={!cart.length} onClick={() => setPriceDetailsOpen(true)}>
              <span className="pos-option-icon" aria-hidden="true">◇</span><span><small>Giá bán</small><strong>{customerMode === 'EXISTING' ? 'Theo khách hàng' : 'Giá bán lẻ'}</strong></span><b aria-hidden="true">›</b>
            </button>
            <button className="pos-option-row" type="button" disabled={!canDiscountOverride || busy === 'checkout'} onClick={() => { setDiscountDraftMode(documentDiscountMode === 'NONE' ? 'TOTAL_AMOUNT' : documentDiscountMode); setDiscountDraftValue(documentDiscountMode === 'NONE' ? '' : documentDiscountValue); setDiscountDraftReason(documentDiscountReason); setDiscountOpen(true); }}>
              <span className="pos-option-icon" aria-hidden="true">%</span><span><small>Chiết khấu</small><strong>{discountDisplayLabel}</strong></span>{canDiscountOverride ? <b aria-hidden="true">›</b> : <em>Chỉ xem</em>}
            </button>
            <button className="pos-option-row" type="button" disabled={busy === 'checkout'} onClick={() => { setNoteDraft(note); setNoteOpen(true); }}>
              <span className="pos-option-icon" aria-hidden="true">✎</span><span><small>Ghi chú</small><strong>{note || 'Thêm ghi chú'}</strong></span><b aria-hidden="true">›</b>
            </button>
          </div>
        </> : <div className="order-facts"><span>Khách hàng <strong>{order?.customerName}</strong></span><span>Kho bán <strong>{order?.warehouseName}</strong></span>{order?.note ? <span>Ghi chú <strong>{order.note}</strong></span> : null}</div>}
        {hasCombo ? <p className="edit-hint">{comboCheckoutLocked ? 'Đơn combo đang thử nghiệm. Có thể lưu nháp; chưa mở thanh toán.' : 'Đơn combo thử nghiệm. Công Ty kiểm tra tổng nhu cầu kho và tiền theo đơn đã lưu.'}</p> : null}
        {editPickup ? <p className="edit-hint">Đơn đang được điều chỉnh. Lưu thay đổi sẽ giữ trạng thái Đã chốt.</p> : null}
        {stockGateText ? <p className={`stock-gate ${stockBlocked ? 'blocked' : ''}`} role={stockBlocked ? 'alert' : 'status'}>{stockGateText}</p> : null}
        {stockGateError ? <p className="stock-gate blocked" role="alert">{comboStockError ?? availabilityError} <button type="button" onClick={retryAvailability}>Thử lại tồn kho</button></p> : null}
        {pricePreviewFailed ? <p className="stock-gate blocked" role="alert">Không tải được giá bán. <button type="button" onClick={retryPriceChecks}>Thử lại giá bán</button></p> : null}
        {draftSaveError && editingDraft ? <p className="stock-gate blocked" role="alert">{draftSaveError} <button type="button" disabled={busy !== null} onClick={() => void retryDraftSave()}>{busy === 'draft-reconcile' ? 'Đang kiểm tra đơn…' : 'Thử lưu lại'}</button></p> : null}
        {editingDraft && cart.length > 0 && syncedDraft ? <p className="stock-gate" role="status">Đã lưu đủ {cart.length} sản phẩm trên Công Ty.</p> : null}
        {checkoutStage ? <p className="stock-gate" role="status">{checkoutStage}</p> : null}
        {order?.status === 'draft' && cart.length && !syncedDraft && !draftSaveError ? <p className="stock-gate" role="status">Đơn đang cập nhật; chưa thể thanh toán hoặc in cho tới khi lưu đủ sản phẩm.</p> : null}
        <div className="cart-list" aria-live="polite">
          {order && !editingDraft ? lineItems.map((line) => {
                const availability = byVariant.get(line.variantId);
                return <article className={`cart-row cart-row-saved compact-product-card ${isShortage(availability, line.quantity) ? 'stock-shortage' : ''}`} key={line.id}>{productPicture(lineImages[line.variantId], line.itemName)}<div className="line-main"><strong>{line.itemName}</strong><span>SKU: {line.sku}</span><em>{displayUnit(line.unitName, line.unitCode)}</em><small>Khả dụng {availabilityLabel(availability, availabilityLoading)}</small>{isShortage(availability, line.quantity) ? <small className="shortage-text">Cần {formatQuantity(line.quantity)} · hiện có {availabilityLabel(availability)}</small> : null}</div><dl><div><dt>SL</dt><dd>{formatQuantity(line.quantity)}</dd></div><div><dt>Đơn giá</dt><dd>{money.format(Number(line.unitPrice))}</dd></div><div><dt>Thành tiền</dt><dd>{money.format(Number(line.lineTotal))}</dd></div></dl></article>;
            }) : cart.map((line) => {
                if (line.combo) {
                    const quote = retailComboQuoteCurrent(line, comboContextKey);
                    const failure = comboQuoteErrors[line.id];
                    const failed = !quote && failure?.inputKey === JSON.stringify([line.id, line.quantity, comboContextKey]);
                    return <article className="cart-row editable compact-product-card" key={line.id}>{productPicture(undefined, line.productName)}<div className="line-main"><strong>{line.productName}</strong><span>Combo · {line.sku}</span><em>{line.unitName}</em><small>{quote?.availableBundles != null ? 'Khả dụng riêng combo: ' + quote.availableBundles + ' bộ' : quote ? 'Giá đã lưu; tồn kiểm tra khi chốt' : 'Đang kiểm tra giá và tồn'}</small>{failed ? <small className="shortage-text" role="alert">{failure.message} <button type="button" onClick={() => setPriceRetryEpoch(value => value + 1)}>Thử lại</button></small> : null}</div><div className="quantity-stepper"><button type="button" aria-label={'Giảm ' + line.productName} disabled={!boot?.comboPreviewEnabled} onClick={() => stepCartQuantity(line.id, String(Number(line.quantity) - 1), false)}>−</button><input inputMode="numeric" aria-label={'Số bộ ' + line.productName} disabled={!boot?.comboPreviewEnabled} value={quantityInputs[line.id] ?? line.quantity} onChange={event => updateCartQuantity(line.id, event.target.value, false)} onBlur={() => clearQuantityInput(line.id)}/><button type="button" aria-label={'Tăng ' + line.productName} disabled={!boot?.comboPreviewEnabled} onClick={() => stepCartQuantity(line.id, String(Number(line.quantity) + 1), false)}>+</button></div><dl><div><dt>Giá bộ</dt><dd>{quote ? money.format(Number(quote.unitPriceMinor)) : '—'}</dd></div><div><dt>Thành tiền</dt><dd>{quote ? money.format(Number(quote.totalMinor)) : '—'}</dd></div></dl><button className="remove-line" type="button" disabled={!boot?.comboPreviewEnabled} aria-label={'Xóa ' + line.productName} onClick={() => removeCartLine(line.id)}>Xóa</button></article>;
                }
                const availability = byVariant.get(line.id);
                const inputKey = priceInputKey(line.id, line.quantity);
                const preview = prices[line.id]?.inputKey === inputKey ? prices[line.id] : null;
                const priceFailure = priceFailures[line.id]?.inputKey === inputKey ? priceFailures[line.id] : null;
                const manualPrice = manualPriceFor(line.id);
                return <article className={`cart-row editable compact-product-card ${isShortage(availability, line.quantity) ? 'stock-shortage' : ''}`} key={line.id}>{productPicture(line.imageKey ?? line.productCode, line.productName)}<div className="line-main"><strong>{line.productName}</strong><span>SKU: {line.sku}</span><em>{displayUnit(line.unitName, line.unitCode)}</em><small>Khả dụng {order ? availabilityLabel(availability, availabilityLoading) : 'Đang chuẩn bị'}</small>{isShortage(availability, line.quantity) ? <small className="shortage-text">Cần {formatQuantity(line.quantity)} · hiện có {availabilityLabel(availability)}</small> : null}</div><div className="quantity-stepper"><button type="button" aria-label={`Giảm ${line.productName}`} onClick={() => stepCartQuantity(line.id, String(Number(line.quantity) - 1), line.allowsFractional)}>−</button><input inputMode="decimal" disabled={busy === 'checkout'} aria-label={`Nhập số lượng ${line.productName}`} value={quantityInputs[line.id] ?? line.quantity} onFocus={(event) => event.currentTarget.select()} onChange={(event) => updateCartQuantity(line.id, event.target.value, line.allowsFractional)} onBlur={() => clearQuantityInput(line.id)}/><button type="button" aria-label={`Tăng ${line.productName}`} onClick={() => stepCartQuantity(line.id, String(Number(line.quantity) + 1), line.allowsFractional)}>+</button></div><dl><div><dt>Đơn giá</dt><dd>{canPriceOverride ? <><input inputMode="numeric" disabled={busy === 'checkout'} aria-label={`Đơn giá ${line.sku}`} value={manualPrice || preview?.finalUnitPriceMinor || ''} placeholder={priceFailure ? 'Nhập giá' : 'Nhập giá'} onFocus={(event) => event.currentTarget.select()} onChange={(event) => { if (checkoutLockRef.current) return; lastDraftFingerprint.current = ''; setManualPrices((current) => ({ ...current, [line.id]: normalizeVndInput(event.target.value) })); }}/>{manualPrice ? <small>Giá đã sửa</small> : priceFailure ? <small>Chưa có giá Công Ty</small> : null}</> : preview ? money.format(Number(preview.finalUnitPriceMinor)) : priceFailure ? 'Chưa có giá' : 'Đang tính'}</dd></div><div><dt>Thành tiền</dt><dd>{preview || manualPrice ? money.format(effectiveLineTotal(line)) : '—'}</dd></div></dl><button className="remove-line" type="button" disabled={busy === 'checkout'} aria-label={`Xóa ${line.productName} khỏi đơn`} onClick={() => removeCartLine(line.id)}>Xóa</button></article>;
            })}
          {editingDraft && !cart.length ? <p className="empty-cart">Chưa có sản phẩm. Chọn sản phẩm để tiếp tục.</p> : null}
        </div>
        <footer className="order-total lot7-total pos-order-total">
          <button className="pos-promotion-row" type="button" disabled={!cart.length} onClick={() => setPriceDetailsOpen(true)}><span aria-hidden="true">🎁</span><strong>Khuyến mãi</strong><em>{promotionCount > 0 ? `${promotionCount} đang áp dụng` : 'Tự động theo chính sách'}</em><b aria-hidden="true">›</b></button>
          <div><span>Tổng tiền hàng</span><strong>{subtotalLabel}</strong></div>
          <div><span>Chiết khấu</span><strong>{discountDisplayLabel}</strong></div>
          <div className="grand-total"><span>Tạm tính</span><strong>{totalLabel}</strong></div>
        </footer>
      </section>
      <section className="order-action-bar pos-checkout-bar" aria-label="Thao tác đơn">
        {editPickup ? <button className="primary-action" type="button" disabled={busy !== null || stockBlocked || stockGatePending || stockGateError || !cart.length} onClick={() => void savePickupEdit()}>{busy === 'save' ? 'Đang lưu…' : 'Lưu thay đổi'}</button> : order ? <>
          {canEditPickup ? <button className="secondary-action" type="button" disabled={busy !== null} onClick={beginPickupEdit}>Sửa đơn</button> : null}
          {canCancelCurrentOrder ? <button className="retail-cancel-action" type="button" disabled={busy !== null} onClick={openCancelDialog}>Hủy đơn</button> : null}
          <button className="secondary-action" type="button" disabled={comboPrintLocked || busy !== null || (order.status === 'draft' && !syncedDraft)} onClick={() => void openPrintPreview()}>{busy === 'print-current' ? 'Đang tải phiếu…' : 'In phiếu'}</button>
          <button className="primary-action pos-checkout-action" type="button" disabled={comboCheckoutLocked || busy !== null || order.status === 'cancelled' || (order.status === 'closed' && order.settlementStatus === 'paid') || (editingDraft && !cart.length) || (order.status === 'draft' && (!syncedDraft || Boolean(draftSaveError))) || stockBlocked || stockGatePending || stockGateError || pricePreviewFailed} onClick={() => void checkout()}>{busy === 'checkout' ? 'Đang xử lý…' : order.status === 'draft' && !syncedDraft ? 'Đang lưu đơn…' : order.status === 'cancelled' ? 'Đơn đã hủy' : order.status === 'closed' && order.settlementStatus === 'paid' ? 'Đã thanh toán' : 'Thanh toán'}</button>
        </> : cart.length ? <button className="primary-action pos-checkout-action" type="button" disabled>{pricePreviewFailed ? 'Chưa tải được giá' : 'Đang chuẩn bị đơn…'}</button> : <button className="primary-action pos-checkout-action" type="button" disabled>Thanh toán</button>}
      </section>
    </> : null}

    

    {cancelOpen && order ? <section className="dialog-backdrop cancel-dialog-backdrop" role="dialog" aria-modal="true" aria-labelledby="retail-cancel-title"><div className="cancel-dialog sheet-enter">
      <header><div><p className="section-kicker">ĐƠN HÀNG</p><h2 id="retail-cancel-title">Hủy đơn</h2></div><button className="text-action" type="button" disabled={busy === 'cancel'} onClick={closeCancelDialog}>Đóng</button></header>
      <p className="cancel-dialog-copy">Xác nhận hủy <strong>{order.number ?? 'đơn đang lập'}</strong>. Thao tác này sẽ dùng đúng quy trình hủy đơn của Công Ty.</p>
      <label className="cancel-reason-field">Lý do hủy<textarea autoFocus rows={3} maxLength={1000} value={cancelReason} placeholder="Nhập lý do hủy đơn" onChange={(event) => setCancelReason(event.target.value)}/></label>
      <div className="cancel-dialog-actions"><button className="secondary-action" type="button" disabled={busy === 'cancel'} onClick={closeCancelDialog}>Giữ đơn</button><button className="cancel-confirm-action" type="button" disabled={busy === 'cancel' || !cancelReason.trim()} onClick={() => void cancelOrder()}>{busy === 'cancel' ? 'Đang hủy…' : 'Xác nhận hủy'}</button></div>
    </div></section> : null}

    {settingsPanel ? <section className="dialog-backdrop settings-sheet-backdrop" role="dialog" aria-modal="true" aria-label={settingsPanelTitle(settingsPanel)}><div className="settings-sheet sheet-enter">
      <header><div><p className="section-kicker">CÀI ĐẶT</p><h2>{settingsPanelTitle(settingsPanel)}</h2></div><button className="text-action" type="button" onClick={() => setSettingsPanel(null)}>Đóng</button></header>
      {settingsPanel === 'account' ? <><div className="settings-sheet-copy"><span className="settings-icon" aria-hidden="true">◎</span><div><strong>Phiên nhân sự Công Ty</strong><p>Ứng dụng sử dụng quyền của tài khoản đang đăng nhập để thực hiện nghiệp vụ bán tại quầy.</p></div></div><div className="settings-sheet-actions"><button className="secondary-action" type="button" onClick={() => setSettingsPanel(null)}>Hủy</button></div></> : null}
      {settingsPanel === 'notifications' ? <div className="notification-settings-card"><div className={`notification-state status-${notificationState.status}`}><span><strong>Thông báo đơn hàng</strong><small>Thiết bị Owner hiện tại</small></span><b>{retailNotificationStatusLabel(notificationState)}</b></div><p className="notification-help">{notificationState.status === 'subscribed' ? 'Thiết bị này đã đăng ký nhận thông báo. Khi Bán tại quầy chạy nền, đóng hoặc khóa màn hình, thông báo sẽ dùng âm thanh do thiết bị quản lý.' : notificationState.status === 'blocked' ? 'Quyền thông báo đang bị chặn. Hãy mở Cài đặt của điện thoại hoặc trình duyệt và cho phép thông báo cho Bán tại quầy.' : notificationState.status === 'needs-install' ? 'Trên iPhone/iPad, hãy thêm Bán tại quầy vào Màn hình chính, mở lại từ biểu tượng vừa tạo rồi bật thông báo.' : notificationState.status === 'unsupported' ? 'Thiết bị hoặc trình duyệt này chưa hỗ trợ Web Push cho Bán tại quầy.' : notificationState.status === 'not-configured' || notificationState.status === 'error' ? 'Kênh thông báo chưa sẵn sàng. Nghiệp vụ bán hàng vẫn hoạt động bình thường.' : 'Bấm Bật thông báo để thiết bị hỏi quyền một lần. Bán tại quầy không tự xin quyền khi vừa mở ứng dụng.'}</p><div className="notification-actions">{notificationState.status === 'needs-install' ? <button className="primary-action" type="button" onClick={requestRetailPwaInstall}>Cách cài ứng dụng</button> : null}{notificationState.status === 'not-enabled' || notificationState.status === 'not-subscribed' ? <button className="primary-action" type="button" disabled={busy === 'notification-enable'} onClick={() => void enableRetailNotifications()}>{busy === 'notification-enable' ? 'Đang bật…' : 'Bật thông báo'}</button> : null}{notificationState.status === 'subscribed' ? <button className="secondary-action" type="button" disabled={busy === 'notification-test'} onClick={() => void sendNotificationTest()}>{busy === 'notification-test' ? 'Đang gửi…' : 'Gửi thông báo thử'}</button> : null}</div></div> : null}
      {settingsPanel === 'printer' ? <PrinterSettingsPanel initialSettings={printerSettings} onSaved={(next) => { setPrinterSettings(next); setPrintPaper(next.paper); setDraftPrintPaper(next.paper); setSettingsPanel(null); setNotice('Đã lưu thiết lập in trên thiết bị này.'); }} onClose={() => setSettingsPanel(null)} onNotice={(message) => setNotice(message)} onError={(message) => setError(message || null)}/> : null}
      {settingsPanel === 'template' ? <>{printTemplate ? <div className="template-editor"><label className="settings-control">Mẫu<select value={printTemplate.templateCode} onChange={(event) => { const next = printTemplates.find((item) => item.documentType === 'SALES_ORDER' && item.templateCode === event.target.value); if (next)
            applyTemplate(next); }}>{printTemplates.filter((item) => item.documentType === 'SALES_ORDER').map((item) => <option key={`${item.documentType}-${item.templateCode}`} value={item.templateCode}>{item.name}</option>)}</select></label><label>Tiêu đề đầu phiếu<input value={templateHeading} maxLength={160} placeholder="Ví dụ: NGUYÊN LIỆU TRÀ SỮA" onChange={(event) => setTemplateHeading(event.target.value)}/></label><label>Tên chứng từ<input value={templateTitle} maxLength={160} placeholder={printTemplate.name} onChange={(event) => setTemplateTitle(event.target.value)}/></label><label>Dòng phụ<input value={templateSubtitle} maxLength={240} placeholder="Không bắt buộc" onChange={(event) => setTemplateSubtitle(event.target.value)}/></label><div className="template-font-size-control"><span>Cỡ chữ phiếu</span><div className="template-font-size-stepper"><button type="button" aria-label="Giảm cỡ chữ" disabled={templateFontSizePercent <= 80} onClick={() => setTemplateFontSizePercent((current) => normalizePrintFontSizePercent(current - 5))}>−</button><output aria-live="polite">{templateFontSizePercent}%</output><button type="button" aria-label="Tăng cỡ chữ" disabled={templateFontSizePercent >= 140} onClick={() => setTemplateFontSizePercent((current) => normalizePrintFontSizePercent(current + 5))}>+</button></div><small>Chỉnh từ 80% đến 140%. Xem trước bên dưới thay đổi ngay.</small></div><fieldset><legend>Mục hiển thị</legend><div className="field-checks">{printTemplate.fields?.map((field) => <label key={field.key}><input type="checkbox" checked={printTemplate.visibleFieldKeys.includes(field.key)} onChange={() => togglePrintField(field.key)}/>{field.label}</label>)}</div></fieldset><RetailPrintTemplatePreview paper={printerSettings.paper} visibleFieldKeys={printTemplate.visibleFieldKeys} heading={templateHeading} title={templateTitle} subtitle={templateSubtitle} fallbackTitle={printTemplate.name} fontSizePercent={templateFontSizePercent}/><div className="settings-sheet-actions"><button className="secondary-action" type="button" onClick={() => setSettingsPanel(null)}>Hủy</button><button className="primary-action" type="button" disabled={busy === 'print-template' || !printTemplate.visibleFieldKeys.length} onClick={() => void savePrintTemplate()}>{busy === 'print-template' ? 'Đang lưu…' : 'Lưu'}</button></div></div> : <p className="settings-help">Đang tải Mẫu phiếu…</p>}</> : null}
      {settingsPanel === 'logout' ? <><p className="settings-help">Đăng xuất sẽ kết thúc phiên làm việc trên thiết bị này và ngừng nhận thông báo cho tài khoản hiện tại.</p><div className="settings-sheet-actions"><button className="secondary-action" type="button" disabled={busy === 'logout'} onClick={() => setSettingsPanel(null)}>Hủy</button><form action="/api/auth/logout" method="post" onSubmit={(event) => { event.preventDefault(); void logoutRetail(); }}><button className="primary-action logout-action" type="submit" disabled={busy === 'logout'}>{busy === 'logout' ? 'Đang đăng xuất…' : 'Đăng xuất'}</button></form></div></> : null}
    </div></section> : null}

    {customerPickerOpen && boot?.canBrowseCompanyCustomers ? <section className="dialog-backdrop pos-dialog-backdrop" role="dialog" aria-modal="true" aria-label="Chọn khách hàng"><div className="pos-sheet sheet-enter">
      <header><div><p className="section-kicker">KHÁCH HÀNG</p><h2>Chọn khách hàng</h2></div><button className="text-action" type="button" onClick={() => setCustomerPickerOpen(false)}>Đóng</button></header>
      <button className={`customer-choice ${customerMode === 'WALK_IN' ? 'selected' : ''}`} type="button" onClick={chooseWalkInCustomer}><span><strong>Khách lẻ</strong><small>Không lưu tên khách</small></span><b>{customerMode === 'WALK_IN' ? '✓' : '›'}</b></button>
      <label className="pos-search-field"><span>⌕</span><input autoFocus value={customerSearch} onChange={(event) => setCustomerSearch(event.target.value)} placeholder="Tìm tên, mã khách hàng" /></label>
      <div className="pos-sheet-section-title">{customerSearch.trim().length >= 2 ? 'Kết quả tìm kiếm' : 'Khách mua gần đây'}</div>
      <div className="customer-choice-list">{customerOptions.map((customer) => <button className={`customer-choice ${customerId === customer.id ? 'selected' : ''}`} type="button" key={customer.id} onClick={() => chooseCompanyCustomer(customer)}><span><strong>{customer.name}</strong>{customer.code ? <small>{customer.code}</small> : <small>Khách hàng Công Ty</small>}</span><b>{customerId === customer.id ? '✓' : '›'}</b></button>)}{customerLoading ? <p className="empty-cart">Đang tìm khách hàng…</p> : null}{!customerLoading && customerOptions.length === 0 ? <p className="empty-cart">{customerSearch.trim().length >= 2 ? 'Không tìm thấy khách hàng phù hợp.' : 'Chưa có khách mua gần đây.'}</p> : null}</div>
    </div></section> : null}

    {warehousePickerOpen ? <section className="dialog-backdrop pos-dialog-backdrop" role="dialog" aria-modal="true" aria-label="Chọn kho bán"><div className="pos-sheet sheet-enter">
      <header><div><p className="section-kicker">KHO BÁN</p><h2>Chọn kho</h2></div><button className="text-action" type="button" onClick={() => setWarehousePickerOpen(false)}>Đóng</button></header>
      <div className="customer-choice-list">{boot?.warehouses.map((warehouse) => <button className={`customer-choice ${warehouseId === warehouse.id ? 'selected' : ''}`} type="button" key={warehouse.id} onClick={() => { lastDraftFingerprint.current = ''; setWarehouseId(warehouse.id); setWarehousePickerOpen(false); }}><span><strong>{warehouse.name}</strong><small>{warehouse.code}</small></span><b>{warehouseId === warehouse.id ? '✓' : '›'}</b></button>)}</div>
    </div></section> : null}

    {comboPickerOpen && boot?.comboPreviewEnabled ? <RetailComboPicker load={loadRetailComboOptions} onSelect={addComboToCart} onClose={() => setComboPickerOpen(false)} /> : null}
    {priceDetailsOpen ? <section className="dialog-backdrop pos-dialog-backdrop" role="dialog" aria-modal="true" aria-label="Giá bán và khuyến mãi"><div className="pos-sheet sheet-enter">
      <header><div><p className="section-kicker">GIÁ BÁN</p><h2>Giá & khuyến mãi</h2></div><button className="text-action" type="button" onClick={() => setPriceDetailsOpen(false)}>Đóng</button></header>
      <p className="pos-sheet-help">Giá được Công Ty tự tính theo kênh Retail{customerMode === 'EXISTING' ? ', nhóm khách và khách hàng đã chọn' : ''}. Khuyến mãi phù hợp được áp dụng tự động.</p>
      <div className="price-rule-list">{cart.map((line) => { if (line.combo) { const quote = retailComboQuoteCurrent(line, comboContextKey); return <article className="price-rule-card" key={line.id}><header><strong>{line.productName} · Combo</strong><b>{quote ? money.format(Number(quote.unitPriceMinor)) : 'Chưa có giá'}</b></header><small>Giá trọn bộ do Công Ty xác định.</small></article>; } const cached = prices[line.id]; const preview = cached?.inputKey === priceInputKey(line.id, line.quantity) ? cached : null; const rules = preview?.appliedRules ?? []; return <article className="price-rule-card" key={line.id}><header><strong>{line.productName}</strong><b>{preview ? money.format(Number(preview.finalUnitPriceMinor)) : 'Đang tính'}</b></header>{rules.length ? <ul>{rules.map((rule, index) => <li key={`${line.id}-${rule.priceListCode ?? 'rule'}-${index}`}><span>{rule.priceListType === 'PROMOTION' ? 'Khuyến mãi' : rule.priceListType === 'CUSTOMER' ? 'Giá riêng khách' : rule.priceListType === 'CUSTOMER_GROUP' ? 'Giá nhóm khách' : rule.priceListType === 'CHANNEL' ? 'Giá kênh' : 'Chính sách giá'}</span><strong>{rule.priceListCode ?? 'Đang áp dụng'}</strong></li>)}</ul> : <small>Giá bán lẻ theo chính sách Retail.</small>}</article>; })}{cart.length === 0 ? <p className="empty-cart">Chọn sản phẩm để xem giá đang áp dụng.</p> : null}</div>
    </div></section> : null}

    {discountOpen ? <section className="dialog-backdrop pos-dialog-backdrop" role="dialog" aria-modal="true" aria-label="Chiết khấu đơn"><div className="pos-sheet sheet-enter">
      <header><div><p className="section-kicker">CHIẾT KHẤU</p><h2>Chiết khấu đơn</h2></div><button className="text-action" type="button" onClick={() => setDiscountOpen(false)}>Đóng</button></header>
      <label className="pos-form-field"><span>Kiểu chiết khấu</span><select value={discountDraftMode === 'NONE' ? 'TOTAL_AMOUNT' : discountDraftMode} onChange={(event) => setDiscountDraftMode(event.target.value as 'TOTAL_AMOUNT' | 'PERCENT')}><option value="TOTAL_AMOUNT">Số tiền</option><option value="PERCENT">Phần trăm</option></select></label>
      <label className="pos-form-field"><span>{discountDraftMode === 'PERCENT' ? 'Phần trăm (%)' : 'Số tiền (₫)'}</span><input inputMode="decimal" value={discountDraftValue} onChange={(event) => setDiscountDraftValue(event.target.value)} placeholder="0" /></label>
      <label className="pos-form-field"><span>Lý do</span><textarea value={discountDraftReason} onChange={(event) => setDiscountDraftReason(event.target.value)} maxLength={1000} placeholder="Nhập lý do chiết khấu" /></label>
      <div className="pos-sheet-actions"><button className="secondary-action" type="button" onClick={() => { setDiscountDraftMode('TOTAL_AMOUNT'); setDiscountDraftValue(''); setDiscountDraftReason(''); setDocumentDiscountMode('NONE'); setDocumentDiscountValue('0'); setDocumentDiscountReason(''); lastDraftFingerprint.current = ''; setDiscountOpen(false); }}>Bỏ chiết khấu</button><button className="primary-action" type="button" onClick={saveDocumentDiscount}>Áp dụng</button></div>
    </div></section> : null}

    {noteOpen ? <section className="dialog-backdrop pos-dialog-backdrop" role="dialog" aria-modal="true" aria-label="Ghi chú đơn"><div className="pos-sheet sheet-enter">
      <header><div><p className="section-kicker">GHI CHÚ</p><h2>Ghi chú đơn hàng</h2></div><button className="text-action" type="button" onClick={() => setNoteOpen(false)}>Đóng</button></header>
      <label className="pos-form-field"><span>Nội dung</span><textarea autoFocus value={noteDraft} onChange={(event) => setNoteDraft(event.target.value)} maxLength={2000} placeholder="Nhập ghi chú cho đơn hàng" /></label>
      <div className="pos-sheet-actions"><button className="secondary-action" type="button" onClick={() => setNoteOpen(false)}>Hủy</button><button className="primary-action" type="button" onClick={saveOrderNote}>Lưu ghi chú</button></div>
    </div></section> : null}

    {open ? <section className="product-sheet sheet-enter pos-product-picker" role="dialog" aria-modal="true" aria-label="Chọn sản phẩm">
      <header className="sheet-header pos-picker-header"><button className="round-icon" type="button" onClick={() => setOpen(false)}>‹</button><div className="search-box picker-search"><span>⌕</span><input className="product-search" autoFocus placeholder="Nhập tên, SKU, Barcode" value={search} onChange={(event) => setSearch(event.target.value)}/><button className="picker-scan" type="button" aria-label="Quét mã" onClick={() => { setScannerMessage(null); setScannerOpen(true); }}>▦</button></div></header>
      <div className="picker-mode-row">
        <label className="picker-category-field"><span className="sr-only">Loại sản phẩm</span><select value={categoryId} onChange={(event) => setCategoryId(event.target.value)}><option value="">Tất cả loại sản phẩm</option>{(boot?.categories ?? []).map((category) => <option key={category.id} value={category.id}>{category.name}</option>)}</select></label>
        <label className="multi-select-toggle"><span>Chọn nhiều</span><input type="checkbox" checked={multiSelect} onChange={(event) => setMultiSelectMode(event.target.checked)}/><i aria-hidden="true"/></label>
      </div>
      <div className="product-list pos-product-list">{products.map((product) => { const row = selected.get(product.id); const preview = prices[product.id]; const expectedKey = priceInputKey(product.id, row?.quantity ?? '1'); const price = preview?.inputKey === expectedKey ? preview : null; const priceFailure = priceFailures[product.id]?.inputKey === expectedKey ? priceFailures[product.id] : null; const availability = productAvailability.find((item) => item.variantId === product.id); const blocked = Boolean(priceFailure && priceFailure.code !== 'PRICE_PREVIEW_FAILED') && !canPriceOverride; return <article className={`product-row lot7-product-row pos-product-row ${row ? 'selected' : ''} ${blocked ? 'disabled' : ''}`} key={product.id} role="option" aria-selected={Boolean(row)} aria-disabled={blocked} tabIndex={blocked ? -1 : 0} onClick={() => { if (!blocked) toggleProduct(product); }} onKeyDown={(event) => { if (!blocked && (event.key === 'Enter' || event.key === ' ')) { event.preventDefault(); toggleProduct(product); } }}>{productPicture(product.imageKey ?? product.productCode, product.productName)}<div className="product-copy"><strong>{product.productName}</strong><small>SKU: {product.sku}</small><em><span className="product-unit">{displayUnit(product.unitName, product.unitCode)}</span><span className="product-availability">{!warehouseId ? '—' : productAvailabilityLoading ? '…' : pickerAvailabilityLabel(availability)}</span></em><b>{price ? money.format(Number(price.finalUnitPriceMinor)) : priceFailure ? (priceFailure.code === 'PRICE_PREVIEW_FAILED' ? 'Không tải được giá' : 'Chưa có giá') : 'Đang tính giá'}</b></div>{row ? multiSelect ? <span className="multi-selection-count" onClick={(event) => event.stopPropagation()}><button type="button" aria-label={`Giảm ${product.productName}`} onClick={() => adjustSelected(product, -1)}>−</button><output aria-label={`Đã chọn ${row.quantity}`}>×{row.quantity}</output></span> : <span className="selection-mark" aria-hidden="true">✓</span> : <span className="selection-mark empty" aria-hidden="true"/>}</article>; })}{productsLoading && products.length === 0 ? <p className="empty-cart">Đang tải sản phẩm…</p> : null}{!productsLoading && products.length === 0 ? <p className="empty-cart">Không có sản phẩm phù hợp.</p> : null}{productsHasMore ? <button className="secondary-action" type="button" disabled={productsLoading} onClick={() => void loadMoreProducts()}>{productsLoading ? 'Đang tải thêm…' : 'Tải thêm sản phẩm'}</button> : null}</div>
      {pickerPricePreviewFailed ? <button className="secondary-action" type="button" onClick={retryPriceChecks}>Thử lại giá sản phẩm</button> : null}
      <button className="sheet-submit primary-action pos-picker-done" type="button" disabled={!selected.size} onClick={addSelected}>Xong{selected.size ? ` · ${selected.size} sản phẩm` : ''}</button>
    </section> : null}
    {scannerOpen ? <section className="dialog-backdrop" role="dialog" aria-modal="true"><div className="scanner-dialog sheet-enter"><header><div><p className="section-kicker">QUÉT MÃ</p><h2>Đưa mã vào khung hình</h2></div><button className="text-action" type="button" onClick={() => setScannerOpen(false)}>Đóng</button></header>{scannerMessage ? <p className="notice error">{scannerMessage}</p> : <video className="scanner-video" ref={videoRef} autoPlay muted playsInline/>}</div></section> : null}
    {payment ? <section className="dialog-backdrop payment-screen" role="dialog" aria-modal="true"><div className="payment-dialog sheet-enter lot7-payment"><header><button className="round-icon" type="button" onClick={() => setPayment(false)}>‹</button><div><p className="section-kicker">THANH TOÁN</p><h2>Thu tiền / Nợ</h2></div><span /></header><div className="payment-summary"><span>Tổng thanh toán</span><strong>{money.format(Number(order?.receivableRemainingAmount ?? total))}</strong><div className="payment-balance"><span>Đã thu</span><b>{money.format(Math.max(0, total - Number(order?.receivableRemainingAmount ?? total)))}</b><span>Còn lại</span><b>{money.format(Number(order?.receivableRemainingAmount ?? total))}</b></div></div><div className="payment-methods"><button type="button" className={paymentMethod === 'CASH' ? 'active' : ''} onClick={() => setPaymentMethod('CASH')}>Tiền mặt</button><button type="button" className={paymentMethod === 'BANK_TRANSFER' ? 'active' : ''} onClick={() => setPaymentMethod('BANK_TRANSFER')}>Chuyển khoản</button></div><label>Nhập số tiền nhận<input inputMode="numeric" value={paid} onChange={(event) => setPaid(normalizeVndInput(event.target.value))}/></label><div className="payment-footer"><button className="secondary-action" type="button" disabled={busy === 'settlement'} onClick={() => void settle('0')}>Ghi nợ</button><button className="primary-action" type="button" disabled={busy === 'settlement' || !paid.trim()} onClick={() => void settle()}>{busy === 'settlement' ? 'Đang ghi nhận…' : 'Hoàn tất thu tiền'}</button></div></div></section> : null}
    {printOpen && printOrder ? <section className={`print-screen paper-${printPaperClass(printPaper)}`} role="dialog" aria-modal="true"><div className="print-toolbar"><button className="round-icon" type="button" onClick={() => { setPrintOpen(false); setPrintSourceOrder(null); }}>‹</button><div><h2>Xem trước phiếu</h2><small>{printTemplate?.name ?? 'Mẫu phiếu'}</small></div><div className="print-toolbar-actions"><button className="receipt-share-action" type="button" aria-label="Chia sẻ phiếu dưới dạng ảnh" title={receiptImageError ?? (receiptImagePending ? 'Đang chuẩn bị phiếu dạng ảnh' : 'Chia sẻ phiếu')} disabled={receiptImagePending} onClick={() => void sharePrintReceipt()}><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><rect x="5" y="8" width="14" height="13" rx="2"/><path d="M12 16V3m-4 4 4-4 4 4"/></svg></button><button className="primary-action" type="button" onClick={() => void printNow()}>In</button></div></div>{receiptImageError ? <p className="receipt-share-error" role="alert">{receiptImageError}</p> : null}<div className="print-paper-picker"><label>Khổ in<select value={printPaper} onChange={(event) => changePaper(event.target.value as PrintPaper)}><option value="A4">A4</option><option value="A5">A5</option><option value="80mm">80 mm</option><option value="58mm">58 mm</option></select></label><p>{printerSettings.method === 'DIRECT_WIFI' && printerSettings.profile ? `Máy mặc định: ${printerSettings.profile.name}.` : 'Khi bấm In, chọn máy in trong giao diện in của điện thoại.'}</p></div><article ref={receiptDocumentRef} className="print-document" style={{ '--retail-print-font-scale': String(normalizePrintFontSizePercent(printTemplate?.fontSizePercent) / 100) } as CSSProperties}><header>{printTemplate?.heading ? <p>{printTemplate.heading}</p> : null}<h1>{printTemplate?.title ?? printTemplate?.name ?? 'Đơn bán hàng'}</h1>{printTemplate?.subtitle ? <p>{printTemplate.subtitle}</p> : null}<small>{printOrder.number ?? 'Đơn bán hàng'}</small></header><div className="print-meta">{visiblePrintFields.has('customer') ? <p><span>Khách hàng</span><strong>{printOrder.customerName}</strong></p> : null}{visiblePrintFields.has('warehouse') ? <p><span>Kho bán</span><strong>{printOrder.warehouseName}</strong></p> : null}{visiblePrintFields.has('document_date') ? <p><span>Ngày</span><strong>{dateLabel(printOrder.updatedAt)}</strong></p> : null}</div>{showPrintLineTable ? <table><thead><tr>{visiblePrintFields.has('line_no') ? <th>STT</th> : null}{showPrintProductColumn ? <th>{visiblePrintFields.has('line_item') ? 'Sản phẩm' : 'SKU'}</th> : null}{visiblePrintFields.has('line_quantity') ? <th>SL</th> : null}{visiblePrintFields.has('line_unit') ? <th>ĐVT</th> : null}{visiblePrintFields.has('line_unit_price') ? <th>Đơn giá</th> : null}{visiblePrintFields.has('line_total') ? <th>Thành tiền</th> : null}</tr></thead><tbody>{printLines.map((line, index) => <tr key={line.id}>{visiblePrintFields.has('line_no') ? <td>{index + 1}</td> : null}{showPrintProductColumn ? <td>{visiblePrintFields.has('line_item') ? <strong>{line.itemName}</strong> : null}{visiblePrintFields.has('line_sku') ? <small>{line.sku}</small> : null}</td> : null}{visiblePrintFields.has('line_quantity') ? <td>{formatQuantity(line.quantity)}</td> : null}{visiblePrintFields.has('line_unit') ? <td>{displayUnit(line.unitName, line.unitCode)}</td> : null}{visiblePrintFields.has('line_unit_price') ? <td>{money.format(Number(line.unitPrice))}</td> : null}{visiblePrintFields.has('line_total') ? <td className="print-money-value">{money.format(Number(line.lineTotal))}</td> : null}</tr>)}</tbody></table> : null}<footer>{visiblePrintFields.has('total_total') ? <p className="print-grand-total"><span>Tổng cộng</span><strong>{money.format(Number(printOrder.total))}</strong></p> : null}{visiblePrintFields.has('note') ? <p className="print-note"><span>Ghi chú</span><strong>{printOrder.note?.trim() || '—'}</strong></p> : null}{visiblePrintFields.has('signatures') ? <div className="print-signatures"><span>Người lập</span><span>Khách hàng</span></div> : null}</footer></article></section> : null}
  </main>
  </>;
}
