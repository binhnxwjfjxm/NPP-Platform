// Combo groups have their own cart identity. Only the Company may expand
// their physical members, allocate money, or produce an order snapshot.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const COUNT = /^[1-9]\d{0,13}$/;
const HASH = /^[a-f0-9]{64}$/;
const MONEY = /^\d{1,19}$/;
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const uuid = value => typeof value === 'string' && UUID.test(value);
const count = value => typeof value === 'string' && COUNT.test(value);
const money = value => typeof value === 'string' && MONEY.test(value);

export function retailComboContextKey(warehouseId, customerMode, customerId) {
  return JSON.stringify([warehouseId, customerMode, customerMode === 'EXISTING' ? customerId : '']);
}

export function validRetailComboCartFacts(value) {
  if (!object(value) || value.kind !== 'COMBO' || !uuid(value.comboId)
      || (value.sourceGroupId !== undefined && !uuid(value.sourceGroupId))) return false;
  if (value.quote === undefined) return true;
  const q = value.quote;
  return object(q) && typeof q.contextKey === 'string' && q.contextKey.length <= 512
    && count(q.bundleCount) && typeof q.fingerprint === 'string' && HASH.test(q.fingerprint)
    && money(q.unitPriceMinor) && money(q.totalMinor)
    && (q.availableBundles === null || (typeof q.availableBundles === 'string' && /^\d{1,19}$/.test(q.availableBundles)));
}

export function validRetailComboCartIdentity(row) {
  return !!row && typeof row.id === 'string' && row.id.startsWith('combo:')
    && uuid(row.id.slice(6)) && count(row.quantity) && validRetailComboCartFacts(row.combo)
    && row.allowsFractional === false;
}

export function retailComboQuoteCurrent(row, contextKey) {
  return validRetailComboCartIdentity(row) && row.combo.quote?.bundleCount === row.quantity
    && row.combo.quote.contextKey === contextKey ? row.combo.quote : null;
}

export function retailComboSelection(row, contextKey) {
  const quote = retailComboQuoteCurrent(row, contextKey);
  if (!quote) return null;
  return {
    comboId: row.combo.comboId, bundleCount: row.quantity,
    expectedFingerprint: quote.fingerprint,
    ...(row.combo.sourceGroupId ? { sourceGroupId: row.combo.sourceGroupId } : {}),
  };
}

export function currentRetailOrderVersion(order) {
  return Array.isArray(order?.versions)
    ? order.versions.find(version => String(version.versionNumber) === String(order.currentVersionNumber))
    : undefined;
}

// Fail closed for malformed group projections. Never silently convert
// a member into a loose item or allow one line to appear in two groups.
export function splitRetailSavedVersion(version, fallbackLines = []) {
  if (version?.comboSnapshotInvalid) return null;
  const lines = version?.lines ?? fallbackLines;
  if (!Array.isArray(lines)) return null;
  const groups = version?.comboGroups ?? [];
  if (!Array.isArray(groups)) return null;
  if (!groups.length) return { groups, looseLines: lines };
  const linesById = new Map();
  for (const line of lines) {
    if (!uuid(line?.id) || linesById.has(line.id)) return null;
    linesById.set(line.id, line);
  }
  const used = new Set();
  const groupIds = new Set();
  for (const g of groups) {
    if (!uuid(g?.groupId) || groupIds.has(g.groupId) || !uuid(g.comboId)
      || !count(g.bundleCount) || typeof g.fingerprint !== 'string' || !HASH.test(g.fingerprint)
      || typeof g.sku !== 'string' || typeof g.name !== 'string'
      || typeof g.unitName !== 'string' || !['INCLUSIVE', 'EXCLUSIVE'].includes(g.taxBasis)
      || !money(g.price?.finalUnitPriceMinor) || !money(g.totals?.total)
      || !Array.isArray(g.components) || !Number.isInteger(g.componentCount)
      || g.componentCount < 1 || g.componentCount > 50 || g.components.length !== g.componentCount) return null;
    groupIds.add(g.groupId);
    for (const member of g.components) {
      const actual = linesById.get(member?.lineId);
      if (!actual || used.has(member.lineId)
        || (member.variantId !== undefined && member.variantId !== actual.variantId)) return null;
      used.add(member.lineId);
    }
  }
  return { groups, looseLines: lines.filter(line => !used.has(line.id)) };
}

export function comboCartFromSavedGroup(group, contextKey) {
  return {
    id: 'combo:' + group.groupId, productCode: group.sku, productName: group.name,
    sku: group.sku, unitCode: '', unitName: group.unitName,
    allowsFractional: false, quantity: group.bundleCount, taxMode: group.taxBasis, taxRate: '0',
    combo: { kind: 'COMBO', comboId: group.comboId, sourceGroupId: group.groupId,
      quote: { contextKey, bundleCount: group.bundleCount, fingerprint: group.fingerprint,
        unitPriceMinor: group.price.finalUnitPriceMinor, totalMinor: group.totals.total, availableBundles: null } },
  };
}

// Explicit saved identities take priority; new groups match a multiset of
// server-issued quotes. Match each group once, even with repeated combo IDs.
export function matchRetailComboGroups(groups, cart) {
  const rows = cart.filter(row => row.combo !== undefined);
  if (rows.length !== groups.length || rows.some(row => !validRetailComboCartIdentity(row))) return null;
  const unmatched = [...groups];
  const bindings = new Map();
  for (const row of [...rows.filter(row => row.combo.sourceGroupId), ...rows.filter(row => !row.combo.sourceGroupId)]) {
    const facts = row.combo;
    const index = unmatched.findIndex(group => (!facts.sourceGroupId || facts.sourceGroupId === group.groupId)
      && facts.comboId === group.comboId && row.quantity === group.bundleCount
      && facts.quote?.bundleCount === row.quantity && facts.quote?.fingerprint === group.fingerprint
      && facts.quote?.unitPriceMinor === group.price.finalUnitPriceMinor
      && facts.quote?.totalMinor === group.totals.total);
    if (index < 0 || bindings.has(row.id)) return null;
    bindings.set(row.id, unmatched.splice(index, 1)[0].groupId);
  }
  return bindings;
}

export function retailComboPayloadMatchesCart(payload, snapshot) {
  const rows = snapshot.cart.filter(row => row.combo !== undefined);
  if (!rows.length) return payload.comboGroups === undefined
    || (Array.isArray(payload.comboGroups) && payload.comboGroups.length === 0);
  if (!Array.isArray(payload.comboGroups) || payload.comboGroups.length !== rows.length) return false;
  const contextKey = retailComboContextKey(snapshot.warehouseId, snapshot.customerMode, snapshot.customerId);
  const sourceIds = new Set();
  return rows.every((row, index) => {
    const expected = retailComboSelection(row, contextKey);
    const actual = payload.comboGroups[index];
    if (!expected || !object(actual) || Object.keys(actual).some(key => !['comboId', 'bundleCount', 'expectedFingerprint', 'sourceGroupId'].includes(key))
      || actual.comboId !== expected.comboId || actual.bundleCount !== expected.bundleCount
      || actual.expectedFingerprint !== expected.expectedFingerprint || actual.sourceGroupId !== expected.sourceGroupId) return false;
    if (expected.sourceGroupId) {
      if (sourceIds.has(expected.sourceGroupId)) return false;
      sourceIds.add(expected.sourceGroupId);
    }
    return true;
  });
}
