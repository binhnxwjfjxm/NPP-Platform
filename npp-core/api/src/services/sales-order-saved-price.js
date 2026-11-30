import { createHash } from 'node:crypto';

const SAVED_PRICE_KIND = 'SAVED_LINE_PRICE';
const supplied = (value) => value !== undefined && value !== null && value !== '';
const field = (value, camel, snake) => value?.[camel] ?? value?.[snake] ?? null;

// PostgreSQL numeric values can contain a zero fraction. Never round a price.
export function storedVnd(value) {
  const match = /^(0|[1-9]\d{0,18})(?:\.0{1,6})?$/.exec(String(value ?? '').trim());
  return match ? match[1] : null;
}

function quantityKey(value) {
  const match = /^(0|[1-9]\d{0,13})(?:\.(\d{1,6}))?$/.exec(String(value ?? '').trim());
  if (!match) return null;
  const scaled = BigInt(match[1]) * 1_000_000n + BigInt((match[2] ?? '').padEnd(6, '0'));
  return scaled > 0n ? scaled.toString() : null;
}

function context(version) {
  const mode = String(field(version, 'customerMode', 'customer_mode_snapshot') ?? 'EXISTING').toUpperCase();
  return [
    mode,
    mode === 'WALK_IN' ? null : field(version, 'customerId', 'customer_id'),
    field(version, 'salesChannelId', 'sales_channel_id'),
    String(field(version, 'priceSelectionMode', 'price_selection_mode') ?? 'STANDARD').toUpperCase(),
    String(field(version, 'currency', 'currency_code') ?? 'VND').toUpperCase(),
  ];
}

function signature(version, line) {
  const price = storedVnd(field(line, 'unitPrice', 'unit_price'));
  const quantity = quantityKey(field(line, 'quantity', 'ordered_quantity'));
  if (price === null || quantity === null) return null;
  return createHash('sha256').update(JSON.stringify([
    'saved-sales-line-v1', ...context(version),
    field(line, 'variantId', 'variant_id'), field(line, 'unitId', 'unit_id'), quantity,
    price, storedVnd(field(line, 'baseUnitPrice', 'base_unit_price')),
    storedVnd(field(line, 'systemUnitPrice', 'system_unit_price')),
    field(line, 'priceSource', 'price_source'),
    field(line, 'priceListId', 'price_list_id'), field(line, 'priceRuleId', 'price_rule_id'),
    field(line, 'manualOverrideReason', 'manual_override_reason'),
  ])).digest('hex');
}

// Only server-owned snapshot writers call this. Request payload traces are never used.
export function savedPriceTrace(version, line, source = {}) {
  const trace = field(line, 'pricingTrace', 'pricing_trace_snapshot');
  const fingerprint = signature(version, line);
  if (!fingerprint) return null;
  return [
    ...(Array.isArray(trace) ? trace : []).filter((step) => step?.kind !== SAVED_PRICE_KIND),
    { kind: SAVED_PRICE_KIND, fingerprint, ...source },
  ];
}

export function hasSavedPriceSnapshot(version, line) {
  const trace = field(line, 'pricingTrace', 'pricing_trace_snapshot');
  const markers = (Array.isArray(trace) ? trace : []).filter((step) => step?.kind === SAVED_PRICE_KIND);
  const fingerprint = signature(version, line);
  return fingerprint !== null && markers.length === 1 && markers[0].fingerprint === fingerprint;
}

// sourceVersion must have been selected from the locked order, never from the payload.
export function savedLinePricing(sourceVersion, previous, payload, input) {
  if (!sourceVersion || !previous || previous.variantId !== input.variantId
    || input.resetManualPrice === true) return null;
  const manual = previous.priceSource === 'MANUAL_OVERRIDE';
  if (manual) {
    if (supplied(input.manualUnitPriceMinor)
      && storedVnd(input.manualUnitPriceMinor) !== storedVnd(previous.unitPrice)) return null;
    if (supplied(input.manualReason)
      && String(input.manualReason).trim() !== String(previous.manualOverrideReason ?? '').trim()) return null;
  } else if (supplied(input.manualUnitPriceMinor)
    || JSON.stringify(context(sourceVersion)) !== JSON.stringify(context(payload))
    || quantityKey(previous.quantity) !== quantityKey(input.quantity)) {
    return null;
  }
  const finalUnitPriceMinor = storedVnd(previous.unitPrice);
  const baseUnitPriceMinor = storedVnd(previous.baseUnitPrice);
  const systemUnitPriceMinor = storedVnd(previous.systemUnitPrice);
  if (finalUnitPriceMinor === null
    || (supplied(previous.baseUnitPrice) && baseUnitPriceMinor === null)
    || (supplied(previous.systemUnitPrice) && systemUnitPriceMinor === null)) {
    return { errorCode: 'SAVED_PRICE_INVALID' };
  }
  const trace = savedPriceTrace(payload, { ...previous, quantity: input.quantity }, {
    sourceLineId: previous.id, sourceVersionNumber: String(sourceVersion.versionNumber),
  });
  if (!trace) return { errorCode: 'SAVED_PRICE_INVALID' };
  return {
    baseUnitPriceMinor, systemUnitPriceMinor, finalUnitPriceMinor,
    priceSource: previous.priceSource,
    fingerprint: (previous.pricingTrace ?? []).find((step) => step?.kind === 'RESOLUTION')?.resolutionFingerprint ?? null,
    systemTrace: Array.isArray(previous.pricingTrace) ? previous.pricingTrace : [],
    manualOverride: manual, manualReason: previous.manualOverrideReason ?? null,
    savedSnapshot: { trace, priceListId: previous.priceListId ?? null, priceRuleId: previous.priceRuleId ?? null },
  };
}
