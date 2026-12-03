// Catalog setup is independent of order/checkout and image preview.
export function resolveComboCatalogMode(env) {
  if (env.disabled === 'true') return 'off';
  if (env.nodeEnv !== 'production' && env.vercelEnv !== 'production' && env.preview === 'true') return env.salesEnabled === true ? 'sales' : 'preview';
  if (env.nodeEnv === 'production' && env.vercelEnv === 'production') return env.salesEnabled === true ? 'sales' : 'catalog-only';
  return 'off';
}

// The existing gateway still validates paths and authenticated Company
// permissions. Production trial never activates a definition or quotes an order.
export function allowsComboCatalogRequest(mode, method, segments, body) {
  if (mode === 'preview' || mode === 'sales') return true; // The explicit product gateway still validates the route and payload.
  if (mode !== 'catalog-only' || !Array.isArray(segments)) return false;
  const [id, sub, item] = segments;
  if (method === 'GET') return segments.length === 0 || segments.length === 1 || (segments.length === 2 && sub === 'prices');
  if (method === 'POST' && segments.length === 0 || method === 'PATCH' && segments.length === 1 && id !== 'components') {
    return body !== null && typeof body === 'object' && !Array.isArray(body) && body.isActive === false;
  }
  return Boolean(id && id !== 'components' && sub === 'prices' &&
    (method === 'POST' && segments.length === 2 || method === 'PATCH' && segments.length === 3 && item));
}
