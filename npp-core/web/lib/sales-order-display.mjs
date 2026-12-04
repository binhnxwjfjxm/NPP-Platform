// Presentation-only projection. The saved version's physical lines remain authoritative.
function money(value) {
  const text = String(value);
  if (!/^\d+(?:\.0+)?$/.test(text)) throw new Error('invalid saved money');
  return BigInt(text.replace(/\.0+$/, ''));
}

export function projectSalesDisplay(version) {
  if (version.comboSnapshotInvalid) return null;
  const lines = version.lines ?? [];
  const groups = version.comboGroups ?? [];
  if (!groups.length) {
    return { rows: lines.map(line => ({ kind: 'SKU', line })), subtotal: version.subtotal, discount: version.discountTotal };
  }
  try {
    const byId = new Map(lines.map(line => [line.id, line]));
    if (byId.size !== lines.length) return null;
    const byLine = new Map();
    const groupIds = new Set();
    let roundingTotal = 0n;
    for (const group of groups) {
      if (groupIds.has(group.groupId) || !group.components.length) return null;
      groupIds.add(group.groupId);
      money(group.price.finalUnitPriceMinor);
      const members = [];
      let total = 0n, discount = 0n, tax = 0n, rounding = 0n;
      for (const component of group.components) {
        const line = byId.get(component.lineId);
        if (!line || byLine.has(line.id)) return null;
        byLine.set(line.id, group.groupId);
        members.push(line);
        total += money(line.lineTotal);
        discount += money(line.discountAmount);
        tax += money(line.taxAmount);
        rounding += money(component.roundingDiscountMinor);
      }
      if (rounding > discount) return null;
      roundingTotal += rounding;
      // Replace only display amounts; internal allocation rounding is not a customer discount.
      const row = {
        kind: 'COMBO', group, lines: members, total: total.toString(),
        discount: (discount - rounding).toString(), tax: tax.toString(),
      };
      for (const line of members) byLine.set(line.id, row);
    }
    const rows = [];
    const emitted = new Set();
    for (const line of lines) {
      const combo = byLine.get(line.id);
      if (!combo) rows.push({ kind: 'SKU', line });
      else if (!emitted.has(combo.group.groupId)) {
        emitted.add(combo.group.groupId);
        rows.push(combo);
      }
    }
    const subtotal = money(version.subtotal);
    const discount = money(version.discountTotal);
    if (roundingTotal > subtotal || roundingTotal > discount) return null;
    return {
      rows,
      subtotal: (subtotal - roundingTotal).toString(),
      discount: (discount - roundingTotal).toString(),
    };
  } catch {
    return null;
  }
}
