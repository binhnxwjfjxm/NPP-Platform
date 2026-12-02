import type { SalesOrderComboGroup, ComboSelection } from './sales-order-combo-types';

export type SalesOrderStatus = 'draft' | 'confirmed' | 'cancelled' | 'closed';
export type SalesOrderVersionStatus = 'draft' | 'confirmed' | 'superseded' | 'cancelled';
export type SalesOrderCollectionPolicy = 'PREPAID' | 'COLLECT_ON_DELIVERY' | 'COLLECT_AFTER_DELIVERY' | 'CREDIT_TERMS';
export type SalesOrderDeliveryMode = 'DELIVERY' | 'PICKUP';
export type SalesOrderDeliveryExecutionMode = 'TRIP' | 'MANUAL';
export type SalesOrderDeliveryChoice = SalesOrderDeliveryExecutionMode | 'PICKUP';
export type SalesOrderSourceType = 'MANUAL' | 'IMPORT' | 'API' | 'MCP';
export type SalesOrderCustomerMode = 'EXISTING' | 'WALK_IN';
export type SalesOrderPriceSelectionMode = 'STANDARD' | 'LAST_PURCHASE';
export type SalesOrderTaxMode = 'EXCLUSIVE' | 'INCLUSIVE';
export type SalesOrderDocumentDiscountMode = 'NONE' | 'PERCENT' | 'TOTAL_AMOUNT';
export type SalesOrderLineDiscountMode = 'TOTAL_AMOUNT' | 'PER_UNIT' | 'PERCENT';
export type SalesOrderFulfillmentStatus =
  | 'unallocated'
  | 'backordered'
  | 'partially_reserved'
  | 'reserved'
  | 'partially_allocated'
  | 'allocated'
  | 'partially_fulfilled'
  | 'fulfilled'
  | 'cancelled';

export type SalesOrderChannel = {
  id: string;
  code: string;
  name: string;
};

export type SalesPriceStep = {
  kind: 'RESOLUTION' | 'BASE' | 'RULE' | 'SKIPPED' | 'MANUAL_OVERRIDE' | 'HISTORY_REFERENCE' | 'SAVED_LINE_PRICE' | 'COMBO_COMPONENT_V1';
  reason?: string;
  resolutionFingerprint?: string;
  channelId?: string | null;
  priceListId?: string;
  priceListCode?: string;
  priceListType?: string;
  itemId?: string;
  adjustmentType?: string;
  amountMinor?: string | null;
  rateBps?: number | null;
  beforeUnitPriceMinor?: string | null;
  afterUnitPriceMinor?: string;
  priority?: number;
  stackingMode?: string;
  sourceKind?: string;
  sourceKey?: string | null;
  externalRuleCode?: string | null;
  sourceSalesOrderId?: string;
  sourceSalesOrderNumber?: string | null;
  sourceVersionNumber?: string;
  sourceLineId?: string;
  sourceConfirmedAt?: string;
  sourceUnitPriceMinor?: string;
};

export type SalesOrderLine = {
  id: string;
  lineNumber: number;
  variantId: string;
  sku: string;
  itemName: string;
  unitId: string;
  unitCode: string;
  unitName: string | null;
  conversionToBase: string;
  quantity: string;
  baseQuantity: string;
  unitWeightKg: string | null;
  lineWeightKg: string | null;
  priceListId: string | null;
  priceRuleId: string | null;
  priceSource: 'PRICE_ENGINE' | 'MANUAL_OVERRIDE' | 'HISTORY_REFERENCE';
  baseUnitPrice: string;
  systemUnitPrice: string;
  unitPrice: string;
  manualOverrideReason: string | null;
  pricingTrace: SalesPriceStep[];
  discountMode: SalesOrderLineDiscountMode;
  discountValue: string;
  discountAmount: string;
  taxMode: SalesOrderTaxMode;
  taxRate: string;
  taxAmount: string;
  lineSubtotal: string;
  lineTotal: string;
  note: string | null;
};

export type SalesOrderVersion = {
  id: string;
  versionNumber: string;
  status: SalesOrderVersionStatus;
  customerMode: SalesOrderCustomerMode;
  customerId: string;
  customerCode: string;
  customerName: string;
  walkInDisplayName: string | null;
  walkInPhone: string | null;
  customerAddressId: string | null;
  customerAddress: Record<string, unknown> | null;
  warehouseId: string;
  warehouseCode: string;
  warehouseName: string;
  salesChannelId: string | null;
  salesChannelCode: string | null;
  salesChannelName: string | null;
  priceSelectionMode: SalesOrderPriceSelectionMode;
  deliveryMode: SalesOrderDeliveryMode;
  deliveryExecutionMode?: SalesOrderDeliveryExecutionMode | null;
  sourceType: SalesOrderSourceType;
  sourceId: string | null;
  sourceOutletId: string | null;
  collectionPolicy: SalesOrderCollectionPolicy;
  currency: 'VND';
  requestedDeliveryDate: string | null;
  note: string | null;
  subtotal: string;
  discountTotal: string;
  taxTotal: string;
  total: string;
  totalWeightKg: string | null;
  missingWeightLineCount: number;
  documentDiscountMode: SalesOrderDocumentDiscountMode;
  documentDiscountValue: string;
  documentDiscountReason: string | null;
  amendmentReason: string | null;
  basedOnVersionNumber: string | null;
  priceOverrideReason: string | null;
  revision: string;
  createdAt: string;
  createdBy: string;
  confirmedAt: string | null;
  confirmedBy: string | null;
  lines?: SalesOrderLine[];
  comboGroups?: SalesOrderComboGroup[];
  comboSnapshotInvalid?: boolean;
};

export type SalesOrderFulfillmentLine = {
  id: string;
  salesOrderVersionId: string;
  salesOrderLineId: string;
  lineNumber: number;
  warehouseId: string;
  salesVariantId: string;
  baseVariantId: string;
  sku: string;
  baseUnitCode: string;
  baseUnitName?: string | null;
  orderedBaseQuantity: string;
  reservedBaseQuantity: string;
  backorderedBaseQuantity: string;
  allocatedBaseQuantity: string;
  pickedBaseQuantity: string;
  packedBaseQuantity: string;
  issuedBaseQuantity: string;
  cancelledBaseQuantity: string;
  warehouseOnHandBaseQuantity: string | null;
  warehouseHeldByOthersBaseQuantity: string | null;
  warehouseAvailableBaseQuantity: string | null;
  state: 'ACTIVE' | 'SUPERSEDED' | 'CANCELLED' | 'COMPLETED';
  createdAt: string;
  updatedAt: string;
};

export type SalesOrderFulfillmentProjection = {
  status: SalesOrderFulfillmentStatus;
  allowBackorder: boolean;
  totals: {
    orderedBaseQuantity: string;
    reservedBaseQuantity: string;
    backorderedBaseQuantity: string;
    allocatedBaseQuantity: string;
    pickedBaseQuantity: string;
    packedBaseQuantity: string;
    issuedBaseQuantity: string;
    cancelledBaseQuantity: string;
  };
  lines: SalesOrderFulfillmentLine[];
};

export type SalesOrder = {
  id: string;
  number: string | null;
  status: SalesOrderStatus;
  currentVersionNumber: string;
  sourceType: SalesOrderSourceType;
  sourceId: string | null;
  sourceOutletId: string | null;
  customerMode: SalesOrderCustomerMode;
  customerId: string;
  customerCode: string;
  customerName: string;
  walkInDisplayName: string | null;
  walkInPhone: string | null;
  customerAddressId: string | null;
  warehouseId: string;
  warehouseCode: string;
  warehouseName: string;
  salesChannelId: string | null;
  salesChannelCode: string | null;
  salesChannelName: string | null;
  priceSelectionMode: SalesOrderPriceSelectionMode;
  deliveryMode: SalesOrderDeliveryMode;
  deliveryExecutionMode?: SalesOrderDeliveryExecutionMode | null;
  collectionPolicy: SalesOrderCollectionPolicy;
  fulfillmentStatus: SalesOrderFulfillmentStatus;
  fulfillment?: SalesOrderFulfillmentProjection | null;
  deliveryStatus: string;
  settlementStatus: string;
  receivableRemainingAmount: string;
  currency: 'VND';
  requestedDeliveryDate: string | null;
  note: string | null;
  revision: string;
  confirmedAt: string | null;
  confirmedBy: string | null;
  cancelledAt: string | null;
  cancelledBy: string | null;
  cancellationReason: string | null;
  createdAt: string;
  updatedAt: string;
  createdBy: string;
  updatedBy: string;
  versions?: SalesOrderVersion[];
};

export type ListSalesOrdersParams = {
  scope?: 'month' | 'range' | 'pending' | 'history';
  dateFrom?: string;
  dateTo?: string;
  beforeDate?: string;
  cursorId?: string;
  compact?: boolean;
  limit?: number;
  offset?: number;
  status?: SalesOrderStatus | 'all';
  customerId?: string;
  warehouseId?: string;
  search?: string;
  source?: 'all' | 'internal' | 'mcp' | 'customer';
  lane?: 'all' | 'counter' | 'manual' | 'trip';
  stage?: 'all' | 'active' | 'preparing' | 'waiting_delivery' | 'completed' | 'cancelled';
};

export type SalesOrderSkuEligibility = {
  selectable: boolean;
  code: string;
  message: string;
};

export type SalesOrderSkuPricePreview = {
  status: 'PENDING' | 'RESOLVED' | 'MISSING' | 'UNAVAILABLE';
  unitPriceMinor: string | null;
  message: string | null;
};

export type SalesOrderSkuInventoryPreview = {
  status: 'PENDING' | 'TRACKED' | 'NOT_MANAGED' | 'UNAVAILABLE';
  onHandQuantity: string | null;
  availableQuantity: string | null;
  heldQuantity?: string | null;
  unitCode: string | null;
  unitName?: string | null;
  packageUnitName?: string | null;
  packageConversionToBase?: string | null;
};

export type SalesOrderSkuSearchOption = {
  id: string;
  productId: string;
  productCode: string;
  productName: string;
  sku: string;
  variantName: string;
  barcode: string | null;
  unitId: string | null;
  unitCode: string | null;
  unitName: string | null;
  conversionToBase: string | null;
  allowsFractional: boolean | null;
  defaultTaxMode: SalesOrderTaxMode;
  defaultTaxRate: string;
  eligibility: SalesOrderSkuEligibility;
  pricePreview: SalesOrderSkuPricePreview;
  inventoryPreview: SalesOrderSkuInventoryPreview;
};

export type SalesOrderSkuSearchPreview = {
  id: string;
  pricePreview: SalesOrderSkuPricePreview;
  inventoryPreview: SalesOrderSkuInventoryPreview;
  eligibilityMessage: string;
};

export type SalesPriceResolution = {
  variant: Record<string, unknown>;
  currencyCode: string;
  quantity: string;
  priceAt: string;
  channelId: string | null;
  customerId: string | null;
  customerGroupId: string | null;
  baseUnitPriceMinor: string;
  systemUnitPriceMinor: string;
  finalUnitPriceMinor: string;
  lineTotalMinor: string;
  resolutionFingerprint: string;
  priceSource?: 'PRICE_ENGINE' | 'HISTORY_REFERENCE';
  steps: SalesPriceStep[];
};

export type SalesOrderLineDraft = {
  variantId: string;
  quantity: string;
  taxMode?: SalesOrderTaxMode;
  taxRate?: string;
  manualUnitPriceMinor?: string;
  resetManualPrice?: boolean;
  manualReason?: string;
  discountMode?: SalesOrderLineDiscountMode;
  discountValue?: string;
  expectedSystemUnitPriceMinor?: string;
  expectedPricingFingerprint?: string;
  sourceLineId?: string;
  note?: string;
};

export type SalesOrderDeliveryAddressDraft = {
  label?: string;
  recipientName?: string;
  phone?: string;
  addressLine1: string;
  addressLine2?: string;
  ward?: string;
  district?: string;
  province?: string;
  postalCode?: string;
  countryCode?: string;
};

export type SalesOrderEntrySettingsUpdate = {
  warehouseId: string | null;
  deliveryChoice: SalesOrderDeliveryChoice | null;
};

export type SalesOrderDraftPayload = {
  comboGroups?: ComboSelection[];
  sourceType?: SalesOrderSourceType;
  sourceId?: string;
  sourceOutletId?: string;
  customerMode?: SalesOrderCustomerMode;
  customerId?: string;
  walkInDisplayName?: string;
  walkInPhone?: string;
  customerAddressId?: string;
  deliveryAddress?: SalesOrderDeliveryAddressDraft;
  warehouseId: string;
  salesChannelId: string;
  priceSelectionMode: SalesOrderPriceSelectionMode;
  pricingAt?: string;
  deliveryMode: SalesOrderDeliveryMode;
  deliveryExecutionMode?: SalesOrderDeliveryExecutionMode;
  collectionPolicy: SalesOrderCollectionPolicy;
  currency: 'VND';
  requestedDeliveryDate?: string;
  note?: string;
  expectedRevision?: string;
  expectedOrderRevision?: string;
  priceChangeAcknowledged?: boolean;
  creditOverrideReason?: string;
  documentDiscountMode?: SalesOrderDocumentDiscountMode;
  documentDiscountValue?: string;
  documentDiscountReason?: string;
  lines: SalesOrderLineDraft[];
};

export type SalesOrderEntrySettings = {
  walkInConfigured: boolean;
  walkInBootstrapSupported: boolean;
  defaultTaxMode: SalesOrderTaxMode;
  defaultTaxRate: string;
  salesChannels: SalesOrderChannel[];
  defaultSalesChannelId: string | null;
  defaultWarehouseId: string | null;
  defaultDeliveryChoice: SalesOrderDeliveryChoice;
  savedWarehouseId: string | null;
  savedDeliveryChoice: SalesOrderDeliveryChoice | null;
  permissions: {
    canPriceOverride: boolean;
    canDiscountOverride: boolean;
    canConfirm: boolean;
    canNegativeStockIssue?: boolean;
  };
};
