import 'server-only';
import { resolveComboCatalogMode } from './combo-catalog-policy.mjs';
import { getCompanyComboCapability } from './product-gateway';

// The unfinished Lot B workspace is deliberately unavailable in production builds.
// Enable in an isolated development/test environment only; never set a public flag.
export function comboLotBPreviewEnabled(): boolean {
  return process.env.NODE_ENV !== 'production'
    && process.env.VERCEL_ENV !== 'production'
    && process.env.NPP_COMBO_LOT_B_PREVIEW === 'true';
}

// Only the authenticated Company API advertises release availability. Older
// backends or failed capability checks stay in trial mode, never fail open.
export async function comboCatalogMode(requestId: string) {
  const env={
    nodeEnv: process.env.NODE_ENV,
    vercelEnv: process.env.VERCEL_ENV,
    preview: process.env.NPP_COMBO_LOT_B_PREVIEW,
    disabled: process.env.NPP_COMBO_CATALOG_DISABLED,
  };
  const baseline=resolveComboCatalogMode(env);
  if(baseline==='off')return baseline;
  const capability=await getCompanyComboCapability(requestId).catch(()=>null);
  return resolveComboCatalogMode({...env,salesEnabled:capability?.salesEnabled===true});
}
