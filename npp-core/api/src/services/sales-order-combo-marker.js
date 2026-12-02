export const COMBO_LINE_MARKER = 'COMBO_COMPONENT_V1';
export const comboLineTrace = line => Array.isArray(line?.pricingTrace) ? line.pricingTrace
  : Array.isArray(line?.pricing_trace_snapshot) ? line.pricing_trace_snapshot : [];
export const hasComboLine = line => comboLineTrace(line).some(step=>step?.kind===COMBO_LINE_MARKER);
