import { randomUUID } from 'node:crypto';
import { COMBO_LINE_MARKER, comboLineTrace as traceOf } from './sales-order-combo-marker.js';
export { hasComboLine } from './sales-order-combo-marker.js';
import { previewCombo } from './product-combos.js';
import { parseScaledDecimal, halfUp, taxAfterDiscount } from './sales-order-commercial.js';
import { storedVnd } from './sales-order-saved-price.js';
import { validateComboMoneyPrecision } from './product-combo-math.js';
import { retailComboPreviewEnabled } from './retail-combos.js';
import { getSalesChannelByCode } from '../db/repositories/system-sales-channel.js';

// Version-local, server-owned group metadata on the existing commercial trace.
// The physical order line is the only financial/stock line. No synthetic SKU.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const HASH = /^[0-9a-f]{64}$/;
const COUNT = /^[1-9]\d{0,13}$/;
const SCALE = 1_000_000n;
const failure = (code,message,details={}) => ({ok:false,code,message,retryable:false,details});
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const amount = value => { const normalized=storedVnd(value); return normalized===null?null:BigInt(normalized); };
const sameDecimal = (a,b) => {
  const left=parseScaledDecimal(a),right=parseScaledDecimal(b);
  return left!==null && right!==null && left===right;
};

function enabled(requestContext) {
  // Company-only gate. Retail must use its own Lot D gate even when a
  // bootstrap test principal is supplied. Neither gate enables production.
  return requestContext?.sourceApp !== 'retail-web'
    && ['development','test'].includes(process.env.NODE_ENV)
    && process.env.NPP_COMBO_LOT_B_PREVIEW === 'true'
    && (requestContext?.sourceApp === 'npp-operations-web'
      || (process.env.NODE_ENV === 'test' && requestContext?.roles?.includes('bootstrap')));
}
// Lot C may exercise confirmation in isolated tests only. Neither flag
// enables production, and the Lot B switch alone cannot authorize confirm.
export function comboLifecyclePreviewEnabled(requestContext) {
  return process.env.NODE_ENV === 'test'
    && process.env.NPP_COMBO_LOT_C_PREVIEW === 'true'
    && (requestContext?.sourceApp === 'retail-web'
      ? retailComboPreviewEnabled(requestContext) && process.env.NPP_COMBO_LOT_D_CHECKOUT_PREVIEW === 'true'
      : enabled(requestContext))
    && ['core.product.read','core.price.read','core.inventory.read','core.sales-order.confirm']
      .every(permission => requestContext.permissions?.includes(permission));
}
// The authenticated Retail principal may confirm only its canonical pickup
// channel. Called with the locked persisted version, never a request body.
export async function retailComboConfirmationAllowed(client, requestContext, version) {
  if (requestContext?.sourceApp !== 'retail-web') return true;
  if (version.delivery_mode !== 'PICKUP') return false;
  const channel = await getSalesChannelByCode(client, {
    installationId: requestContext.installationId, code: 'RETAIL',
  });
  return channel?.is_active === true && channel.id === version.sales_channel_id;
}
function orderContext(payload) {
  const customerMode=String(payload?.customerMode??'EXISTING').toUpperCase();
  return {
    customerMode, customerId:customerMode==='WALK_IN'?null:payload?.customerId??null,
    warehouseId:payload?.warehouseId??null, channelId:payload?.salesChannelId??null,
    priceSelectionMode:payload?.priceSelectionMode??'STANDARD',
    currency:payload?.currency??'VND',
  };
}
const equalContext = (left,right) => Object.keys(left).every(key=>left[key]===right[key]);

/** Validate persisted group completeness and financial identity against actual
 * line rows. Call only with server-read versions, never request payload rows. */
export function readSavedComboGroups(version) {
  const groups=new Map();
  const lineIds=new Set();
  const bad=()=>failure('COMBO_SNAPSHOT_INVALID','Nhóm combo đã lưu không đầy đủ hoặc không khớp dòng hàng. Hãy tải lại đơn.');
  for (const line of version?.lines??[]) {
    const marks=traceOf(line).filter(step=>step?.kind===COMBO_LINE_MARKER);
    if (!marks.length) continue;
    if (marks.length!==1) return bad();
    const { groupId, header, component }=marks[0];
    if (!UUID.test(groupId??'') || !UUID.test(header?.comboId??'') || header.schemaVersion!==1
      || !COUNT.test(header.bundleCount??'') || !HASH.test(header.fingerprint??'')
      || !Number.isInteger(header.componentCount) || header.componentCount<1 || header.componentCount>50
      || !object(component) || !Number.isInteger(component.position) || component.position<1
      || component.position>header.componentCount || !UUID.test(line.id??'')
      || lineIds.has(line.id) || line.variantId!==component.variantId || line.unitId!==component.unitId
      || !sameDecimal(line.quantity,component.quantity) || !sameDecimal(line.baseQuantity,component.baseQuantity)
      || !sameDecimal(line.conversionToBase,component.conversionToBase)
      || !sameDecimal(line.unitPrice,component.unitPriceMinor)
      || line.taxMode!==component.taxMode || !sameDecimal(line.taxRate,component.taxRate)
      || line.priceSource!=='PRICE_ENGINE' || line.discountMode!=='TOTAL_AMOUNT') return bad();
    const rounding=amount(component.roundingDiscountMinor),discount=amount(line.discountAmount),basis=amount(component.allocatedBasisMinor);
    const qty=parseScaledDecimal(line.quantity,{allowZero:false}),price=amount(line.unitPrice);
    if (rounding===null||discount===null||basis===null||qty===null||price===null
      || discount<rounding||halfUp(qty*price,SCALE)-rounding!==basis) return bad();
    const prior=groups.get(groupId);
    if (prior && JSON.stringify(prior.header)!==JSON.stringify(header)) return bad();
    const group=prior??{groupId,header,rows:new Map()};
    if (group.rows.has(component.position)) return bad();
    group.rows.set(component.position,{component,line});
    groups.set(groupId,group); lineIds.add(line.id);
  }
  for (const group of groups.values()) {
    if (group.rows.size!==group.header.componentCount) return bad();
    group.members=[...group.rows.values()].sort((a,b)=>a.component.position-b.component.position);
    const basis=group.members.reduce((sum,row)=>sum+BigInt(row.component.allocatedBasisMinor),0n);
    if (amount(group.header.basisTotalMinor)!==basis) return bad();
  }
  return {ok:true,groups,lineIds};
}

// Called under the order/version lock with persisted PostgreSQL rows.
// Never reprice a combo from its live catalog or accept a client snapshot.
export function validateComboConfirmation(version, lines) {
  const bad = () => failure('COMBO_SNAPSHOT_INVALID','Dữ liệu giá, thuế hoặc thành phần combo đã lưu không khớp.');
  const saved = readSavedComboGroups({
    lines: lines.map(line => ({
      id:line.id, variantId:line.variant_id, unitId:line.unit_id,
      quantity:line.ordered_quantity, baseQuantity:line.base_quantity,
      conversionToBase:line.conversion_to_base, unitPrice:line.unit_price,
      taxMode:line.tax_mode, taxRate:line.tax_rate, priceSource:line.price_source,
      discountMode:line.discount_mode, discountAmount:line.discount_amount,
      lineSubtotal:line.line_subtotal, taxAmount:line.tax_amount,
      lineTotal:line.line_total, pricingTrace:line.pricing_trace_snapshot,
    })),
  });
  if (!saved.ok) return saved;
  if (!saved.groups.size) return {ok:true};
  const context = orderContext({
    customerMode:version.customer_mode_snapshot, customerId:version.customer_id,
    warehouseId:version.warehouse_id, salesChannelId:version.sales_channel_id,
    priceSelectionMode:version.price_selection_mode, currency:version.currency_code,
  });
  if (version.source_type !== 'MANUAL' || context.priceSelectionMode !== 'STANDARD'
    || context.currency !== 'VND') return bad();
  for (const group of saved.groups.values()) {
    const {header,members} = group;
    const price = amount(header.price?.finalUnitPriceMinor);
    const basis = amount(header.basisTotalMinor);
    if (price===null || basis===null || price*BigInt(header.bundleCount)!==basis
      || !object(header.orderContext) || !equalContext(context,header.orderContext)
      || header.warehouseId!==context.warehouseId
      || !['INCLUSIVE','EXCLUSIVE'].includes(header.taxBasis)) return bad();
    for (const {component,line} of members) {
      const quantity = parseScaledDecimal(line.quantity,{allowZero:false});
      const perBundle = parseScaledDecimal(component.quantityPerBundle,{allowZero:false});
      const conversion = parseScaledDecimal(line.conversionToBase,{allowZero:false});
      const rate = parseScaledDecimal(line.taxRate);
      if (quantity===null || perBundle===null || conversion===null
        || rate===null || rate>100n*SCALE || !UUID.test(component.baseVariantId??'')
        || quantity!==perBundle*BigInt(header.bundleCount)
        || parseScaledDecimal(line.baseQuantity)!==halfUp(quantity*conversion,SCALE)
        || line.taxMode!==header.taxBasis) return bad();
      const tax = taxAfterDiscount({
        grossMinor:halfUp(quantity*amount(line.unitPrice),SCALE),
        discountMinor:amount(line.discountAmount),taxMode:line.taxMode,taxRateScaled:rate,
      });
      if (!tax.ok || amount(line.lineSubtotal)!==tax.lineSubtotalMinor
        || amount(line.taxAmount)!==tax.taxMinor || amount(line.lineTotal)!==tax.lineTotalMinor) return bad();
    }
  }
  const totals = [0n,0n,0n,0n];
  for (const line of lines) {
    const amounts = [line.line_subtotal,line.discount_amount,line.tax_amount,line.line_total].map(amount);
    if (amounts.some(value=>value===null) || amounts[0]-amounts[1]+amounts[2]!==amounts[3]) return bad();
    amounts.forEach((value,index)=>{totals[index]+=value;});
  }
  if (!validateComboMoneyPrecision(...totals).ok
    || [version.subtotal,version.discount_total,version.tax_total,version.total]
      .map(amount).some((value,index)=>value!==totals[index])) return bad();
  return {ok:true};
}

export function projectComboGroups(version) {
  const stored=readSavedComboGroups(version);
  if (!stored.ok) return {...version,comboSnapshotInvalid:true};
  if (!stored.groups.size) return version;
  return {...version,comboGroups:[...stored.groups.values()].map(group=>({
    groupId:group.groupId,...group.header,
    components:group.members.map(({component,line})=>({...component,lineId:line.id,lineSubtotal:line.lineSubtotal,discountAmount:line.discountAmount,taxAmount:line.taxAmount,lineTotal:line.lineTotal})),
  }))};
}

function fromPreview(preview, context, groupId) {
  const { components, availableBundles:_available, sufficientStock:_sufficient, ...header }=preview;
  return { groupId, header:{...header,componentCount:components.length,orderContext:context},
    members:components.map(component=>({component,line:null})) };
}

// Accept identity/count/expected fingerprint only. Re-resolve new or changed
// groups at the server clock; unchanged groups are reconstructed from locked
// persisted lines, including after a catalog or promotion change.
export async function prepareComboDraftGroups(client,{requestContext,payload,sourceVersion=null,allowCombo=true}) {
  const prior=readSavedComboGroups(sourceVersion);
  if (!prior.ok) return prior;
  const explicit=Object.hasOwn(payload,'comboGroups');
  if (prior.groups.size&&!explicit) return failure('COMBO_GROUPS_REQUIRED','Đơn có combo. Hãy mở bằng giao diện quản lý combo để sửa.');
  if (!explicit) return {ok:true,lines:[],groupCount:0};
  if (!Array.isArray(payload.comboGroups)||payload.comboGroups.length>50) return failure('INVALID_COMBO_GROUPS','Danh sách combo không hợp lệ');
  if (!payload.comboGroups.length&&!prior.groups.size) return {ok:true,lines:[],groupCount:0};
  const retail = requestContext?.sourceApp === 'retail-web';
  const draftEnabled = retail ? retailComboPreviewEnabled(requestContext) : enabled(requestContext);
  if (!allowCombo || !draftEnabled || String(payload.sourceType??'MANUAL').toUpperCase()!=='MANUAL'
    || (sourceVersion && sourceVersion.sourceType!=='MANUAL')
    || (sourceVersion && sourceVersion.status!=='draft')) {
    return failure('COMBO_DRAFT_FORBIDDEN','Chức năng lưu combo chỉ được mở trong môi trường thử nghiệm được cấp phép');
  }
  if (!['core.product.read','core.price.read','core.inventory.read'].every(permission=>requestContext.permissions?.includes(permission))) {
    return failure('COMBO_DRAFT_FORBIDDEN','Không có quyền xem hàng hóa, giá hoặc tồn kho của combo');
  }
  if (payload.lines.some(line=>prior.lineIds.has(String(line?.sourceLineId??'')))) {
    return failure('COMBO_COMPONENT_EDIT_FORBIDDEN','Chỉ được sửa hoặc bỏ cả nhóm combo, không sửa riêng hàng thành phần');
  }
  const context=orderContext(payload);
  if (retail) {
    // Restrict the new channel path to the existing pickup workflow.
    // Match the same canonical channel as Retail quote, even if a client
    // supplied a different active salesChannelId to the generic order API.
    if (String(payload.deliveryMode ?? '').toUpperCase() !== 'PICKUP'
      || (sourceVersion && sourceVersion.deliveryMode !== 'PICKUP')) {
      return failure('COMBO_DRAFT_FORBIDDEN','Combo Bán Lẻ chỉ hỗ trợ đơn nhận tại quầy.');
    }
    const channel = await getSalesChannelByCode(client, {
      installationId: requestContext.installationId, code: 'RETAIL',
    });
    if (!channel || channel.is_active !== true || context.channelId !== channel.id) {
      return failure('COMBO_RETAIL_CHANNEL_MISMATCH','Đơn combo phải sử dụng kênh bán lẻ của Công Ty.');
    }
  }
  if (payload.comboGroups.length && (context.priceSelectionMode!=='STANDARD'||context.currency!=='VND')) {
    return failure('COMBO_PRICE_MODE_UNSUPPORTED','Combo sử dụng chính sách giá hiện hành của Công Ty, không dùng giá lần mua trước');
  }
  const used=new Set();
  const lines=[];
  for (const input of payload.comboGroups) {
    if (!object(input)||Object.keys(input).some(key=>!['comboId','bundleCount','sourceGroupId','expectedFingerprint'].includes(key))
      || !UUID.test(input.comboId??'') || typeof input.bundleCount!=='string'||!COUNT.test(input.bundleCount)
      || !HASH.test(input.expectedFingerprint??'')) return failure('INVALID_COMBO_GROUP','Thông tin chọn combo không hợp lệ');
    let group;
    if (Object.hasOwn(input,'sourceGroupId')) {
      if (!UUID.test(input.sourceGroupId??'')||used.has(input.sourceGroupId)) return failure('COMBO_GROUP_CONFLICT','Nhóm combo bị trùng hoặc không hợp lệ');
      used.add(input.sourceGroupId);
      const saved=prior.groups.get(input.sourceGroupId);
      if (!saved||saved.header.comboId!==input.comboId) return failure('COMBO_GROUP_CONFLICT','Nhóm combo không thuộc bản nháp đang sửa');
      if (saved.header.bundleCount===input.bundleCount&&equalContext(context,orderContext(sourceVersion))) {
        if (input.expectedFingerprint!==saved.header.fingerprint) return failure('COMBO_PRICE_CHANGED','Giá combo đã lưu không khớp. Hãy tải lại đơn.');
        group=saved;
      }
    }
    if (!group) {
      const quoted=await previewCombo(client,{requestContext,id:input.comboId,payload:{
        warehouseId:context.warehouseId,bundleCount:input.bundleCount,channelId:context.channelId,
        customerId:context.customerId,priceAt:requestContext.receivedAt,
      }});
      if (!quoted.ok) return quoted;
      if (quoted.preview.fingerprint!==input.expectedFingerprint) return failure('COMBO_PRICE_CHANGED','Giá hoặc thành phần combo đã thay đổi. Hãy xem lại giá combo trước khi lưu.',{comboId:input.comboId});
      group=fromPreview(quoted.preview,context,input.sourceGroupId??randomUUID());
    }
    if (payload.lines.length+lines.length+group.members.length>1000) return failure('INVALID_LINES','Đơn không được vượt quá 1.000 dòng hàng thực tế');
    for (const {component,line} of group.members) {
      const unitPrice=amount(component.unitPriceMinor),rounding=amount(component.roundingDiscountMinor),basis=amount(component.allocatedBasisMinor);
      if (unitPrice===null||rounding===null||basis===null||!validateComboMoneyPrecision(unitPrice,rounding,basis).ok) return failure('COMBO_SNAPSHOT_INVALID','Giá thành phần combo không hợp lệ');
      lines.push({
        input:{variantId:component.variantId,quantity:component.quantity,taxMode:component.taxMode,taxRate:component.taxRate},
        unitPrice:unitPrice.toString(), rounding, basis,
        marker:{kind:COMBO_LINE_MARKER,groupId:group.groupId,header:group.header,component},
        savedLine:line,
      });
    }
  }
  return {ok:true,lines,groupCount:payload.comboGroups.length};
}
