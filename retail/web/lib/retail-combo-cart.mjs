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

// Explicit operator-selected conflict recovery is different from strict ACK.
// Keep existing identity only when it still belongs to the same combo. A
// deleted/replaced group must be quoted anew, never reuse a historic snapshot
// as the quote for a new group. Do not assign another actor's group by SKU.
export function rebaseRetailComboCart(groups, cart, localContextKey, savedContextKey) {
  const byId = new Map(groups.map(group => [group.groupId, group]));
  const used = new Set();
  return cart.map(row => {
    if (!row.combo?.sourceGroupId) return row;
    const facts = row.combo;
    const group = byId.get(facts.sourceGroupId);
    if (!group || group.comboId !== facts.comboId || used.has(group.groupId)) {
      return { ...row, combo: { kind: 'COMBO', comboId: facts.comboId } };
    }
    used.add(group.groupId);
    const quote = retailComboQuoteCurrent(row, localContextKey);
    // A count or context change forces the Company to resolve a fresh quote.
    // Keep the valid group ID, but never trust the old preview for the change.
    if (row.quantity !== group.bundleCount || localContextKey !== savedContextKey) {
      return { ...row, combo: { kind: 'COMBO', comboId: facts.comboId, sourceGroupId: group.groupId } };
    }
    // An unchanged group is reconstructed from its saved price on the server.
    // A changed saved fingerprint cannot be overwritten with the old price.
    // Recreate this group using the current Company quote instead.
    if (!quote || quote.fingerprint !== group.fingerprint
        || quote.unitPriceMinor !== group.price.finalUnitPriceMinor
        || quote.totalMinor !== group.totals.total) {
      return { ...row, combo: { kind: 'COMBO', comboId: facts.comboId } };
    }
    return row;
  });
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


// Verify the complete canonical line set and order revision before using
// the aggregate stock hint. Never accept a stale per-SKU preview.
export function retailComboStockStatus(order, rows) {
  const version = currentRetailOrderVersion(order);
  const split = version && splitRetailSavedVersion(version);
  if (!split || !split.groups.length || !Array.isArray(rows)
    || rows.length !== version.lines.length) return 'UNAVAILABLE';
  const ids = new Set(version.lines.map(line => line.id));
  let status;
  for (const row of rows) {
    if (!ids.delete(row?.salesOrderLineId)) return 'UNAVAILABLE';
    const fact = row.comboCheckoutStock;
    if (!fact || fact.revision !== String(order.revision)
      || !['READY', 'SHORTAGE', 'UNAVAILABLE'].includes(fact.status)
      || (status !== undefined && fact.status !== status)) return 'UNAVAILABLE';
    status = fact.status;
  }
  return ids.size === 0 && status ? status : 'UNAVAILABLE';
}

function storedReceiptVnd(value) {
  const match = /^(\d{1,19})(?:\.0+)?$/.exec(String(value ?? ''));
  return match ? BigInt(match[1]) : null;
}

// Presentation rows ONLY. Never send these to order, stock, or accounting
// endpoints. The actual group amount is the exact sum of stored member
// lineTotal (after allocation, discount and tax), not quote totals.
export function retailReceiptLines(order) {
  const version = currentRetailOrderVersion(order);
  if (!version || !Array.isArray(version.lines) || !version.lines.length) return null;
  const split = splitRetailSavedVersion(version);
  if (!split) return null;
  if (!split.groups.length) return version.lines;
  const byMember = new Map();
  for (const group of split.groups) {
    for (const member of group.components) byMember.set(member.lineId, group);
  }
  const rows = [];
  const seen = new Set();
  let total = 0n;
  for (const line of version.lines) {
    const actual = storedReceiptVnd(line.lineTotal);
    if (actual === null) return null;
    total += actual;
    const group = byMember.get(line.id);
    if (!group) { rows.push(line); continue; }
    if (seen.has(group.groupId)) continue;
    seen.add(group.groupId);
    let groupTotal = 0n;
    for (const member of group.components) {
      const stored = version.lines.find(row => row.id === member.lineId);
      const amount = storedReceiptVnd(stored?.lineTotal);
      if (amount === null) return null;
      groupTotal += amount;
    }
    rows.push({
      id: 'combo:' + group.groupId,
      sku: group.sku, itemName: group.name + (group.taxBasis === 'INCLUSIVE'
        ? ' (Combo, giá bộ gồm thuế)' : ' (Combo, giá bộ chưa thuế)'),
      unitCode: '', unitName: group.unitName, quantity: group.bundleCount,
      unitPrice: group.price.finalUnitPriceMinor, lineTotal: groupTotal.toString(),
    });
  }
  if (storedReceiptVnd(version.total) !== total || storedReceiptVnd(order.total) !== total) return null;
  return rows;
}
