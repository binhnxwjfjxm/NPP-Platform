import type { SalesOrderLine, SalesOrderVersion } from './sales-order-types';
import type { SalesOrderComboGroup } from './sales-order-combo-types';

export type SalesDisplayRow =
  | { kind: 'SKU'; line: SalesOrderLine }
  | { kind: 'COMBO'; group: SalesOrderComboGroup; lines: SalesOrderLine[]; total: string; discount: string; tax: string };

export function projectSalesDisplay(version: SalesOrderVersion): {
  rows: SalesDisplayRow[];
  subtotal: string;
  discount: string;
} | null;
