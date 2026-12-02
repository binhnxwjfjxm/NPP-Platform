import ProductWorkspace from './product-workspace';
import { comboCatalogMode } from '../../lib/combo-lot-b-preview';
import type { Product, ProductBrand, ProductCategory, UnitOfMeasure } from '../../lib/product-types';
import {
  listProductCategories,
  listProductBrands,
  listUnits,
  normalizeProductGatewayError,
  resolveProductRequestId,
} from '../../lib/product-gateway';
import { listAllProducts } from '../../lib/product-catalog-pagination';

export const dynamic = 'force-dynamic';

export default async function ProductsPage() {
  const requestId = resolveProductRequestId(null);
  let initialProducts: Product[] = [];
  let initialCategories: ProductCategory[] = [];
  let initialBrands: ProductBrand[] = [];
  let initialUnits: UnitOfMeasure[] = [];
  let initialError: string | null = null;

  try {
    [initialProducts, initialCategories, initialBrands, initialUnits] = await Promise.all([
      listAllProducts<Product>(requestId),
      listProductCategories<ProductCategory>(requestId, new URLSearchParams({ limit: '1000' })),
      listProductBrands<ProductBrand>(requestId, new URLSearchParams({ limit: '1000' })),
      listUnits<UnitOfMeasure>(requestId, new URLSearchParams({ limit: '1000' })),
    ]);
  } catch (error) {
    initialError = normalizeProductGatewayError(error).publicMessage;
  }

  const catalogMode = await comboCatalogMode(requestId);
  return (
    <ProductWorkspace
      initialProducts={initialProducts}
      initialCategories={initialCategories}
      initialBrands={initialBrands}
      initialUnits={initialUnits}
      initialError={initialError}
      comboPreviewEnabled={catalogMode !== 'off'}
      comboCatalogOnly={catalogMode === 'catalog-only'}
      comboImagesEnabled={catalogMode === 'preview'}
      comboSalesEnabled={catalogMode === 'sales'}
    />
  );
}
