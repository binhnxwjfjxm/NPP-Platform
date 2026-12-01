import 'server-only';

// The unfinished Lot B workspace is deliberately unavailable in production builds.
// Enable in an isolated development/test environment only; never set a public flag.
export function comboLotBPreviewEnabled(): boolean {
  return process.env.NODE_ENV !== 'production'
    && process.env.VERCEL_ENV !== 'production'
    && process.env.NPP_COMBO_LOT_B_PREVIEW === 'true';
}
