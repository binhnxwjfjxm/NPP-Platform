import 'server-only';
import { resolveComboCatalogMode } from './combo-catalog-policy.mjs';

// The unfinished Lot B workspace is deliberately unavailable in production builds.
// Enable in an isolated development/test environment only; never set a public flag.
export function comboLotBPreviewEnabled(): boolean {
  return process.env.NODE_ENV !== 'production'
    && process.env.VERCEL_ENV !== 'production'
    && process.env.NPP_COMBO_LOT_B_PREVIEW === 'true';
}

// Owner-authorized catalog-only production trial; no sales or image activation.
export function comboCatalogMode() {
  return resolveComboCatalogMode({
    nodeEnv: process.env.NODE_ENV,
    vercelEnv: process.env.VERCEL_ENV,
    preview: process.env.NPP_COMBO_LOT_B_PREVIEW,
    disabled: process.env.NPP_COMBO_CATALOG_DISABLED,
  });
}
