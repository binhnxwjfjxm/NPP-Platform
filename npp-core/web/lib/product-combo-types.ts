import type { PriceAdjustmentType } from './pricing-types';

export type ComboComponent = {
  variantId: string; baseVariantId: string; sku: string; name: string;
  unitId: string; unitCode: string; unitName: string; conversionToBase: string;
  quantityPerBundle: string;
};
export type ComboComponentOption = Omit<ComboComponent, 'quantityPerBundle'> & { allowsFractional: boolean };
export type ProductCombo = {
  id: string; sku: string; barcode: string | null; name: string; unitId: string;
  unitName: string; taxBasis: 'INCLUSIVE' | 'EXCLUSIVE'; revision: string;
  isActive: boolean; imageKey: string | null; components?: ComboComponent[];
};
export type ComboPriceItem = {
  id: string; priceListId: string; adjustmentType: PriceAdjustmentType;
  amountMinor: string | null; rateBps: number | null; minQuantity: string; maxQuantity: string | null;
  effectiveFrom: string | null; effectiveTo: string | null; isActive: boolean; revision: string;
};
