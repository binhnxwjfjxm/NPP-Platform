// One backend capability controls Company catalog activation, search, draft
// and confirmation. It must be explicitly enabled on the reviewed release.
// No flag here enables Retail, MCP or Customer Ordering.
export function companyComboSalesEnabled(context, env = process.env) {
  return context?.sourceApp === 'npp-operations-web'
    && ['production', 'test'].includes(env.NODE_ENV)
    && env.NPP_COMPANY_COMBO_SALES_ENABLED === 'true';
}
export function companyComboPreviewEnabled(context, env = process.env) {
  return context?.sourceApp !== 'retail-web'
    && ['development', 'test'].includes(env.NODE_ENV)
    && env.NPP_COMBO_LOT_B_PREVIEW === 'true'
    && (context?.sourceApp === 'npp-operations-web'
      || (env.NODE_ENV === 'test' && context?.roles?.includes('bootstrap')));
}
