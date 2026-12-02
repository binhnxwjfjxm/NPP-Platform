import type { SalesOrderCustomerMode, SalesOrderPriceSelectionMode, SalesOrderTaxMode } from './sales-order-types';

export type ComboOrderContext = {
  customerMode: SalesOrderCustomerMode;
  customerId: string | null;
  warehouseId: string;
  channelId: string;
  priceSelectionMode: SalesOrderPriceSelectionMode;
  currency: 'VND';
};

export type ComboQuoteComponent = {
  variantId: string;
  sku: string;
  name: string;
  unitCode: string;
  unitName?: string;
  quantity: string;
  allocatedBasisMinor: string;
  roundingDiscountMinor: string;
  unitPriceMinor: string;
  taxMode: SalesOrderTaxMode;
  taxRate: string;
  lineTotalMinor: string;
};

export type ComboQuote = {
  comboId: string;
  comboRevision: string;
  sku: string;
  name: string;
  unitId: string;
  unitName?: string;
  bundleCount: string;
  fingerprint: string;
  price: { finalUnitPriceMinor: string };
  totals: { gross: string; discount: string; subtotal: string; tax: string; total: string };
  components: ComboQuoteComponent[];
  availableBundles?: string;
  sufficientStock?: boolean;
};

// Persisted components extend the quote with the actual version-line identity.
// Replace the array property, rather than intersecting two array types whose
// map/reduce overloads can expose only the unpersisted component type.
export type SalesOrderComboGroup = Omit<ComboQuote, 'components'> & {
  groupId: string;
  orderContext: ComboOrderContext;
  components: (ComboQuoteComponent & { lineId: string; lineTotal: string })[];
};

export type ComboSaleSearchOption = {
  kind:'COMBO'; comboId:string; sku:string; name:string; unitName:string;
  priceMinor:string|null; availableBundles:string|null; selectable:boolean; message:string|null; code:string|null;
};

export type ComboDraft = {
  key: string;
  sourceGroupId?: string;
  original?: SalesOrderComboGroup;
  bundleCount: string;
  contextKey: string;
  quote: ComboQuote;
};

export type ComboSelection = {
  comboId: string;
  bundleCount: string;
  expectedFingerprint: string;
  sourceGroupId?: string;
};

export function comboContextKey(context: ComboOrderContext): string {
  return JSON.stringify([context.customerMode, context.customerId, context.warehouseId, context.channelId, context.priceSelectionMode, context.currency]);
}

export function initialComboDrafts(groups: SalesOrderComboGroup[] = []): ComboDraft[] {
  return groups.map(group => ({
    key: group.groupId, sourceGroupId: group.groupId, original: group,
    bundleCount: group.bundleCount, contextKey: comboContextKey(group.orderContext), quote: group,
  }));
}

export function currentComboQuote(group: ComboDraft, context: ComboOrderContext): boolean {
  return group.bundleCount === group.quote.bundleCount && group.contextKey === comboContextKey(context);
}
