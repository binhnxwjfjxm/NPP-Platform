'use client';

import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { createIdempotencyKey } from '@npp/contracts';
import Modal from '../components/modal';
import ProductComboImageControl from './product-combo-image-control';
import type { UnitOfMeasure } from '../../lib/product-types';
import type { PriceAdjustmentType, PriceList, PricingResolution } from '../../lib/pricing-types';
import type { ComboComponent, ComboComponentOption, ComboPriceItem, ProductCombo } from '../../lib/product-combo-types';
import styles from './products.module.css';
import layout from './product-combo-workspace.module.css';

const PATH = '/api/products/combos';
const PAGE_SIZE = 50;
const COMPONENT_SEARCH_DELAY_MS = 250;
const ADJUSTMENTS: Record<PriceAdjustmentType, string> = {
  FIXED_PRICE: 'Giá cố định', AMOUNT_DISCOUNT: 'Giảm theo số tiền', PERCENT_DISCOUNT: 'Giảm theo tỷ lệ',
  AMOUNT_MARKUP: 'Tăng theo số tiền', PERCENT_MARKUP: 'Tăng theo tỷ lệ',
};
type Definition = { sku: string; name: string; barcode: string; unitId: string; taxBasis: '' | ProductCombo['taxBasis']; isActive: boolean; components: ComboComponent[] };
type RuleForm = { priceListId: string; adjustmentType: PriceAdjustmentType; value: string; min: string; max: string; from: string; to: string; isActive: boolean };
const blankDefinition = (): Definition => ({ sku:'', name:'', barcode:'', unitId:'', taxBasis:'', isActive:false, components:[] });
const blankRule = (priceListId = ''): RuleForm => ({ priceListId, adjustmentType:'FIXED_PRICE', value:'', min:'0', max:'', from:'', to:'', isActive:true });
const displayQuantity = (value: string) => value.includes('.') ? value.replace(/0+$/,'').replace(/\.$/,'') : value;
const displayComponents = (rows: ComboComponent[] | undefined) => (rows ?? []).map(row=>({...row,quantityPerBundle:displayQuantity(row.quantityPerBundle)}));
const money = (value: string) => new Intl.NumberFormat('vi-VN').format(BigInt(value)) + ' ₫';
const whole = (value: string) => /^(?:0|[1-9]\d*)$/.test(value);
const positiveQuantity = (value: string) => /^\d{1,14}(?:\.\d{1,6})?$/.test(value) && /[1-9]/.test(value);
const isPercent = (kind: PriceAdjustmentType) => kind.startsWith('PERCENT_');
const toVnTime = (value: string | null) => value ? new Date(Date.parse(value) + 7 * 3600000).toISOString().slice(0,19) : '';
const fromVnTime = (value: string) => value ? (value.length === 16 ? value + ':00' : value) + '+07:00' : null;
const percentValue = (bps: number | null) => bps === null ? '' : String(bps / 100);

async function json<T>(url: string, init?: RequestInit): Promise<T> {
  let response: Response;
  try { response = await fetch(url, { cache:'no-store', ...init }); }
  catch { throw new Error('Mất kết nối tới Công Ty. Thử lại cùng thao tác, không tạo yêu cầu mới.'); }
  const payload = await response.json().catch(() => null) as { data?: T; error?: { message?: string } } | null;
  if (!response.ok || !payload || !Object.hasOwn(payload,'data')) throw new Error(payload?.error?.message || 'Không thể tải hoặc lưu dữ liệu combo');
  return payload.data as T;
}
async function priceLists(): Promise<PriceList[]> {
  const all: PriceList[] = [];
  for (let offset = 0; offset <= 100000; offset += 100) {
    const rows = await json<PriceList[]>('/api/price-lists?limit=100&offset=' + offset);
    all.push(...rows.filter(row => row.currency_code === 'VND'));
    if (rows.length < 100) return all;
  }
  throw new Error('Danh sách bảng giá vượt giới hạn, vui lòng liên hệ quản trị');
}

export default function ProductComboWorkspace({ mode, units, onClose, catalogOnly = false, imagesEnabled = false, salesEnabled = false }: {
  mode: 'list' | 'create' | null; units: UnitOfMeasure[]; onClose: () => void; catalogOnly?: boolean; imagesEnabled?: boolean; salesEnabled?: boolean;
}) {
  const [screen, setScreen] = useState<'list'|'definition'|'prices'>('list');
  const [rows, setRows] = useState<ProductCombo[]>([]);
  const [search, setSearch] = useState('');
  const [appliedSearch, setAppliedSearch] = useState('');
  const [offset, setOffset] = useState(0);
  const [selected, setSelected] = useState<ProductCombo | null>(null);
  const [form, setForm] = useState<Definition>(blankDefinition);
  const [componentTerm, setComponentTerm] = useState('');
  const [componentSearch, setComponentSearch] = useState<{ term: string | null; rows: ComboComponentOption[]; loading: boolean; error: string }>({term:null,rows:[],loading:false,error:''});
  const [componentSearchOpen, setComponentSearchOpen] = useState(false);
  const [componentSearchAttempt, setComponentSearchAttempt] = useState(0);
  const [activeComponentIndex, setActiveComponentIndex] = useState(0);
  const componentInputRef = useRef<HTMLInputElement>(null);
  const [reference, setReference] = useState<Record<string, PricingResolution>>({});
  const [referenceAt, setReferenceAt] = useState('');
  const [lists, setLists] = useState<PriceList[]>([]);
  const [rules, setRules] = useState<ComboPriceItem[]>([]);
  const [editingRule, setEditingRule] = useState<ComboPriceItem|null>(null);
  const [ruleForm, setRuleForm] = useState<RuleForm>(blankRule);
  const [busy,setBusy] = useState(false);
  const [error,setError] = useState('');
  const [notice,setNotice] = useState('');
  const running = useRef(false);
  const pendingKeys = useRef(new Map<string,string>());
  const validUnits = units.filter(row => row.is_active && row.allows_fractional === false && ['COUNT','PACKAGE'].includes(row.unit_kind));
  const matchingOptions = componentSearch.term === componentTerm.trim() ? componentSearch.rows : [];
  const options = matchingOptions.filter(row => !form.components.some(item => item.variantId === row.variantId));
  const showComponentSearch = componentSearchOpen && form.components.length < 50;
  const componentLoading = showComponentSearch && (componentSearch.term !== componentTerm.trim() || componentSearch.loading);
  const componentSearchError = componentSearch.term === componentTerm.trim() ? componentSearch.error : '';
  const canSave = Boolean((!catalogOnly || (!form.isActive && (!selected || selected.isActive === false))) && form.name.trim() && /^[A-Za-z0-9._-]{1,96}$/.test(form.sku.trim()) && form.unitId && form.taxBasis &&
    form.components.length > 0 && form.components.every(row => positiveQuantity(row.quantityPerBundle)));

  async function run(action: () => Promise<void>) {
    if (running.current) return;
    running.current = true;
    setBusy(true); setError(''); setNotice('');
    try { await action(); }
    catch (cause) { setError(cause instanceof Error ? cause.message : 'Thao tác combo không thành công'); }
    finally { running.current = false; setBusy(false); }
  }
  async function mutate<T>(url: string, method: 'POST'|'PATCH', payload: unknown): Promise<T> {
    const body = JSON.stringify(payload);
    const signature = method + ':' + url + ':' + body;
    const key = pendingKeys.current.get(signature) ?? createIdempotencyKey('product-combo-save');
    pendingKeys.current.set(signature, key);
    const result = await json<T>(url,{ method, body, headers:{ 'Content-Type':'application/json', 'Idempotency-Key':key } });
    pendingKeys.current.delete(signature);
    return result;
  }
  function clearReference() { setReference({}); setReferenceAt(''); }
  function resetComponentSearch() {
    setComponentTerm(''); setComponentSearchOpen(false); setActiveComponentIndex(0);
    setComponentSearch({term:null,rows:[],loading:false,error:''});
  }
  function startCreate() {
    setSelected(null); setForm(blankDefinition()); resetComponentSearch(); clearReference(); setScreen('definition');
  }
  async function loadRows(term: string, nextOffset: number) {
    const data = await json<ProductCombo[]>(PATH + '?' + new URLSearchParams({ search:term, limit:String(PAGE_SIZE), offset:String(nextOffset) }));
    setRows(data); setAppliedSearch(term); setOffset(nextOffset); setScreen('list');
  }
  useEffect(() => {
    if (mode === null) return;
    setError(''); setNotice('');
    if (mode === 'create') startCreate();
    else { setRows([]); setSearch(''); setAppliedSearch(''); setOffset(0); setScreen('list'); void run(() => loadRows('',0)); }
    // The parent opens this modal explicitly; form updates must not reset it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  },[mode]);
  function close() { if (!running.current) onClose(); }
  async function openDefinition(id: string) {
    const combo = await json<ProductCombo>(PATH + '/' + id);
    if (catalogOnly && combo.isActive !== false) throw new Error('Combo đang kinh doanh, không được sửa trong đợt thiết lập thử.');
    setSelected(combo);
    setForm({ sku:combo.sku, name:combo.name, barcode:combo.barcode ?? '', unitId:combo.unitId, taxBasis:combo.taxBasis, isActive:combo.isActive, components:displayComponents(combo.components) });
    resetComponentSearch(); clearReference(); setScreen('definition');
  }
  useEffect(() => {
    const term=componentTerm.trim();
    if (mode===null || screen!=='definition' || !showComponentSearch) return;
    const controller=new AbortController();
    setComponentSearch({term,rows:[],loading:true,error:''});
    setActiveComponentIndex(0);
    const timer=window.setTimeout(async()=>{
      try {
        const rows=await json<ComboComponentOption[]>(PATH+'/components?'+new URLSearchParams({search:term,limit:'50'}),{signal:controller.signal});
        if (!controller.signal.aborted) setComponentSearch({term,rows,loading:false,error:''});
      } catch (cause) {
        if (!controller.signal.aborted) setComponentSearch({term,rows:[],loading:false,error:cause instanceof Error?cause.message:'Không tìm được hàng hóa.'});
      }
    },COMPONENT_SEARCH_DELAY_MS);
    return ()=>{window.clearTimeout(timer);controller.abort();};
  },[mode,screen,componentTerm,showComponentSearch,componentSearchAttempt]);
  const activeComponentId=options[activeComponentIndex]?.variantId;
  useEffect(()=>{
    if (showComponentSearch && activeComponentId) document.getElementById('combo-component-option-'+activeComponentId)?.scrollIntoView({block:'nearest'});
  },[showComponentSearch,activeComponentId]);
  function addComponent(row: ComboComponentOption) {
    if (form.components.some(item => item.variantId === row.variantId) || form.components.length >= 50) return;
    setForm(current => current.components.some(item=>item.variantId===row.variantId)||current.components.length>=50
      ? current : ({ ...current, components:[...current.components,{ ...row, quantityPerBundle:'1' }] }));
    componentInputRef.current?.focus();
    resetComponentSearch();
    clearReference();
  }
  function handleComponentKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    // Composition shortcuts belong to the input method, not the picker.
    // Prevent Escape from bubbling to the modal's window-level close handler.
    if (event.nativeEvent.isComposing || event.keyCode===229) {event.stopPropagation();return;}
    if (event.key==='Escape' && showComponentSearch) {
      event.preventDefault(); event.stopPropagation(); setComponentSearchOpen(false);
    } else if (event.key==='ArrowDown' || event.key==='ArrowUp') {
      if (form.components.length>=50) return;
      event.preventDefault();
      if (!showComponentSearch) {setComponentSearchOpen(true);setActiveComponentIndex(0);return;}
      setActiveComponentIndex(current=>Math.max(0,Math.min(options.length-1,current+(event.key==='ArrowDown'?1:-1))));
    } else if (event.key==='Enter' && showComponentSearch && !componentLoading && options[activeComponentIndex]) {
      event.preventDefault(); addComponent(options[activeComponentIndex]);
    }
  }
  function changeQuantity(id: string, value: string) {
    setForm(current => ({ ...current, components:current.components.map(row => row.variantId === id ? {...row,quantityPerBundle:value}:row) }));
    clearReference();
  }
  async function loadReference() {
    clearReference();
    const at = new Date().toISOString();
    const resolved: Record<string,PricingResolution> = {};
    // Bound concurrency. Never infer a zero price for an unpriced SKU.
    for (let index=0; index<form.components.length; index+=5) {
      const chunk = form.components.slice(index,index+5);
      const result = await Promise.allSettled(chunk.map(row => json<PricingResolution>('/api/pricing/resolve',{
        method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({variantId:row.variantId,quantity:row.quantityPerBundle,currencyCode:'VND',priceAt:at}),
      })));
      result.forEach((value,i) => { if (value.status === 'fulfilled' && whole(value.value.lineTotalMinor) && whole(value.value.finalUnitPriceMinor)) resolved[chunk[i].variantId]=value.value; });
    }
    setReference(resolved); setReferenceAt(at);
    if (Object.keys(resolved).length !== form.components.length) throw new Error('Một số thành phần chưa có giá tham chiếu hoặc anh/chị không có quyền xem giá');
  }
  async function saveDefinition() {
    if (!canSave) return;
    const payload = {
      sku:form.sku.trim().toUpperCase(), name:form.name.trim(), barcode:form.barcode.trim() || null,
      unitId:form.unitId, taxBasis:form.taxBasis, isActive:form.isActive,
      components:form.components.map(row => ({ variantId:row.variantId, quantityPerBundle:row.quantityPerBundle })),
      ...(selected ? {expectedRevision:selected.revision}:{}),
    };
    const saved = await mutate<ProductCombo>(selected ? PATH+'/'+selected.id : PATH, selected?'PATCH':'POST',payload);
    setSelected(saved);
    setForm({ sku:saved.sku,name:saved.name,barcode:saved.barcode??'',unitId:saved.unitId,taxBasis:saved.taxBasis,isActive:saved.isActive,components:displayComponents(saved.components) });
    setNotice('Đã lưu thông tin combo. Chọn chính sách giá để cấu hình giá bán.');
  }
  async function toggleCombo(combo: ProductCombo) {
    const active=!combo.isActive;
    if (catalogOnly || !window.confirm((active?'Đưa vào kinh doanh combo ':'Ngừng kinh doanh combo ') + combo.sku + '?')) return;
    const saved = await mutate<ProductCombo>(PATH+'/'+combo.id,'PATCH',{expectedRevision:combo.revision,isActive:active});
    setRows(current => current.map(row => row.id===saved.id?saved:row));
    setNotice(active?'Đã đưa combo vào kinh doanh. Giá bán phụ thuộc thời gian hiệu lực và phạm vi bảng giá.':'Đã ngừng kinh doanh combo');
  }
  function newRule(available: PriceList[]) {
    const base = available.filter(row=>row.is_active && row.list_type==='BASE' && !row.channel_id && !row.customer_id && !row.customer_group_id && !row.channel_ids?.length && !row.customer_group_ids?.length);
    setEditingRule(null); setRuleForm(blankRule(base.length===1?base[0].id:''));
  }
  async function openPrices(id: string) {
    const [combo, nextLists, nextRules] = await Promise.all([
      json<ProductCombo>(PATH+'/'+id), priceLists(), json<ComboPriceItem[]>(PATH+'/'+id+'/prices'),
    ]);
    if (catalogOnly && combo.isActive !== false) throw new Error('Combo đang kinh doanh, không được sửa giá trong đợt thiết lập thử.');
    setSelected(combo); setLists(nextLists); setRules(nextRules); newRule(nextLists); setScreen('prices');
  }
  function editRule(row: ComboPriceItem) {
    setEditingRule(row);
    setRuleForm({priceListId:row.priceListId,adjustmentType:row.adjustmentType,value:isPercent(row.adjustmentType)?percentValue(row.rateBps):row.amountMinor??'',min:row.minQuantity.split('.')[0],max:row.maxQuantity?.split('.')[0]??'',from:toVnTime(row.effectiveFrom),to:toVnTime(row.effectiveTo),isActive:row.isActive});
  }
  async function saveRule() {
    if (!selected || !ruleForm.priceListId) return;
    if (catalogOnly && selected.isActive !== false) throw new Error('Chỉ được thiết lập giá cho combo chưa kinh doanh.');
    const percent = isPercent(ruleForm.adjustmentType);
    const rate = percent && /^\d{1,3}(?:\.\d{1,2})?$/.test(ruleForm.value) ? Math.round(Number(ruleForm.value)*100) : null;
    if ((percent ? rate === null : !whole(ruleForm.value)) || !whole(ruleForm.min) || (ruleForm.max && !whole(ruleForm.max))) throw new Error('Nhập giá và số bộ áp dụng hợp lệ');
    const payload = {
      priceListId:ruleForm.priceListId, adjustmentType:ruleForm.adjustmentType,
      amountMinor:percent?null:ruleForm.value,rateBps:percent?rate:null,minQuantity:ruleForm.min,maxQuantity:ruleForm.max||null,
      effectiveFrom:editingRule && ruleForm.from===toVnTime(editingRule.effectiveFrom)?editingRule.effectiveFrom:fromVnTime(ruleForm.from),
      effectiveTo:editingRule && ruleForm.to===toVnTime(editingRule.effectiveTo)?editingRule.effectiveTo:fromVnTime(ruleForm.to),
      isActive:ruleForm.isActive,...(editingRule?{expectedRevision:editingRule.revision}:{}),
    };
    const saved = await mutate<ComboPriceItem>(PATH+'/'+selected.id+'/prices'+(editingRule?'/'+editingRule.id:''),editingRule?'PATCH':'POST',payload);
    setRules(current => editingRule?current.map(row=>row.id===saved.id?saved:row):[...current,saved]);
    newRule(lists); setNotice('Đã lưu chính sách giá combo');
  }
  const completeReference = Boolean(referenceAt && form.components.length && form.components.every(row=>reference[row.variantId]));
  const referenceTotal = completeReference?form.components.reduce((sum,row)=>sum+BigInt(reference[row.variantId].lineTotalMinor),0n).toString():null;
  const chosenList = lists.find(row=>row.id===ruleForm.priceListId);
  const priceTime=Date.now();
  function ruleStatus(row: ComboPriceItem) {
    if(!row.isActive)return 'Ngừng áp dụng';
    const list=lists.find(item=>item.id===row.priceListId);
    if(!list?.is_active)return 'Bảng giá chưa hoạt động';
    const starts=[row.effectiveFrom,list.effective_from].filter(Boolean).map(value=>new Date(value!).getTime());
    const ends=[row.effectiveTo,list.effective_to].filter(Boolean).map(value=>new Date(value!).getTime());
    if(ends.some(value=>priceTime>=value))return 'Hết hạn';
    if(starts.some(value=>priceTime<value))return 'Chưa đến hạn';
    return 'Có hiệu lực';
  }
  const field = (key: 'sku'|'name'|'barcode'|'unitId'|'taxBasis', value: string) => setForm(current=>({...current,[key]:value}));
  return <Modal open={mode!==null} onClose={close} title={screen==='list'?'Danh sách combo':screen==='prices'?'Chính sách giá — '+selected?.sku:selected?'Sửa combo — '+selected.sku:'Thêm combo'} size="workspace" testId="combo-workspace"
    description={catalogOnly ? "Thiết lập thử combo và giá. Chưa mở bán, xuất kho hoặc tải ảnh." : salesEnabled ? "Thiết lập combo từ hàng hóa thực tế. Bật kinh doanh để tìm trên đơn bán; giá phụ thuộc hiệu lực bảng giá." : "Thiết lập combo trong môi trường thử nghiệm."}>
    <div className={layout.workspace} aria-busy={busy}>
      {error?<div className={styles.errorBanner} role="alert">{error}</div>:null}
      {notice?<div className={styles.noticeBanner} role="status">{notice}</div>:null}
      {screen!=='list'?<div className={layout.actions}><button type="button" className={styles.secondaryButton} disabled={busy} onClick={()=>void run(()=>loadRows(appliedSearch,offset))}>Về danh sách</button>
        {selected && screen==='definition'?<button type="button" className={styles.secondaryButton} disabled={busy || (catalogOnly && selected.isActive)} onClick={()=>void run(()=>openPrices(selected.id))}>Chính sách giá</button>:null}
        {selected && screen==='prices'?<button type="button" className={styles.secondaryButton} disabled={busy} onClick={()=>void run(()=>openDefinition(selected.id))}>Thông tin combo</button>:null}</div>:null}
      {screen==='list'?<>
        <form className={layout.actions} onSubmit={event=>{event.preventDefault();void run(()=>loadRows(search.trim(),0));}}>
          <label>Tìm combo<input type="search" maxLength={256} value={search} onChange={event=>setSearch(event.target.value)} /></label>
          <button type="submit" className={styles.secondaryButton} disabled={busy}>Tìm</button>
          <button type="button" className={styles.primaryButton} disabled={busy} onClick={()=>{setError('');setNotice('');startCreate();}}>Thêm combo</button>
        </form>
        <div className={styles.tableWrapper}><table className={layout.table}><thead><tr><th>Mã combo</th><th>Tên</th><th>ĐVT</th><th>Trạng thái</th><th>Thao tác</th></tr></thead><tbody>
          {rows.map(row=><tr key={row.id} data-testid={'combo-row-'+row.sku}><td>{row.sku}</td><td>{row.name}</td><td>{row.unitName}</td><td>{row.isActive?'Đang kinh doanh':catalogOnly?'Chưa mở bán':'Ngừng kinh doanh'}</td><td className={layout.actions}>
            <button type="button" disabled={busy || (catalogOnly && row.isActive)} className={styles.secondaryButton} onClick={()=>void run(()=>openDefinition(row.id))}>Sửa</button>
            <button type="button" disabled={busy || (catalogOnly && row.isActive)} className={styles.secondaryButton} onClick={()=>void run(()=>openPrices(row.id))}>Giá</button>
            {!catalogOnly?<button type="button" disabled={busy} className={styles.secondaryButton} onClick={()=>void run(()=>toggleCombo(row))}>{row.isActive?'Ngừng kinh doanh':'Đưa vào kinh doanh'}</button>:null}
          </td></tr>)}
          {!rows.length?<tr><td colSpan={5}>{busy?'Đang tải…':'Không có combo phù hợp'}</td></tr>:null}
        </tbody></table></div>
        <div className={layout.actions}><button type="button" className={styles.secondaryButton} disabled={busy||offset===0} onClick={()=>void run(()=>loadRows(appliedSearch,Math.max(0,offset-PAGE_SIZE)))}>Trang trước</button><span>Trang {offset/PAGE_SIZE+1}</span><button type="button" className={styles.secondaryButton} disabled={busy||rows.length<PAGE_SIZE} onClick={()=>void run(()=>loadRows(appliedSearch,offset+PAGE_SIZE))}>Trang sau</button></div>
      </>:null}
      {screen==='definition'?<>
        <fieldset disabled={busy} className={layout.section}>
          <legend>Thông tin chung</legend>
          <div className={styles.formGrid}>
            <label>Mã combo<input data-testid="combo-code" maxLength={96} value={form.sku} disabled={Boolean(selected)||busy} onChange={event=>field('sku',event.target.value)} /></label>
            <label>Tên combo<input data-testid="combo-name" maxLength={256} value={form.name} onChange={event=>field('name',event.target.value)} /></label>
            <label>Mã vạch<input maxLength={128} value={form.barcode} onChange={event=>field('barcode',event.target.value)} /></label>
            <label>Đơn vị bộ<select data-testid="combo-unit" value={form.unitId} onChange={event=>field('unitId',event.target.value)}><option value="">Chọn đơn vị</option>{validUnits.map(row=><option key={row.id} value={row.id}>{row.code} — {row.name}</option>)}</select><small>Chỉ hiển thị đơn vị đang hoạt động, loại Đếm hoặc Bao gói, không cho phép số lẻ. Thêm hoặc sửa tại Đơn vị và quy đổi.</small></label>
            <label>Cơ sở giá<select data-testid="combo-tax" value={form.taxBasis} onChange={event=>field('taxBasis',event.target.value)}><option value="">Chọn cơ sở giá</option><option value="INCLUSIVE">Giá đã gồm thuế</option><option value="EXCLUSIVE">Giá chưa gồm thuế</option></select></label>
            {catalogOnly ? <label>Trạng thái<input readOnly value="Chưa mở bán (thiết lập thử)" /><small>Vẫn lưu được combo và giá. Chức năng bán hàng sẽ mở sau khi nghiệm thu.</small></label> : <label>Trạng thái<select value={form.isActive?'active':'inactive'} onChange={event=>setForm(current=>({...current,isActive:event.target.value==='active'}))}><option value="inactive">Ngừng kinh doanh</option><option value="active">Đang kinh doanh</option></select></label>}
          </div>
        </fieldset>
        {!imagesEnabled ? <p>Ảnh combo sẽ mở sau khi nghiệm thu kho ảnh.</p> : <ProductComboImageControl key={selected?.id ?? 'new'} combo={selected} busy={busy} run={run}
          onSaved={combo=>{setSelected(combo);setRows(current=>current.map(row=>row.id===combo.id?combo:row));setNotice('Đã cập nhật ảnh combo');}} />}
        <fieldset disabled={busy} className={layout.section}><legend>Thành phần trong một bộ</legend>
          <div className={layout.componentSearch} onBlur={event=>{if (!event.currentTarget.contains(event.relatedTarget)) setComponentSearchOpen(false);}}>
            <label htmlFor="combo-component-input">Tìm mã hàng, tên hoặc mã vạch</label>
            <input id="combo-component-input" ref={componentInputRef} type="search" role="combobox" aria-autocomplete="list" aria-expanded={showComponentSearch} aria-controls={showComponentSearch ? "combo-component-results" : undefined}
              aria-activedescendant={showComponentSearch && options[activeComponentIndex] ? 'combo-component-option-'+options[activeComponentIndex].variantId : undefined}
              data-testid="combo-component-search" autoComplete="off" placeholder="Nhập để tìm hàng..." value={componentTerm} maxLength={256} disabled={form.components.length>=50}
              onFocus={()=>setComponentSearchOpen(true)} onClick={()=>setComponentSearchOpen(true)} onChange={event=>{setComponentTerm(event.target.value);setActiveComponentIndex(0);setComponentSearchOpen(true);setComponentSearch({term:null,rows:[],loading:false,error:''});}} onKeyDown={handleComponentKeyDown} />
            {showComponentSearch ? <div className={layout.componentDropdown}>
              {componentLoading ? <p role="status">Đang tìm hàng…</p> : componentSearchError ? <div role="alert">{componentSearchError} <button type="button" onClick={()=>{componentInputRef.current?.focus();setComponentSearchAttempt(value=>value+1);}}>Thử lại</button></div> : !options.length ? <p role="status">{matchingOptions.length?'Các hàng phù hợp đã có trong combo.':'Không tìm thấy hàng phù hợp.'}</p> : null}
              <div id="combo-component-results" role="listbox" aria-label="Hàng hóa phù hợp" className={layout.options} aria-busy={componentLoading}>
                {options.map((row,index)=><button key={row.variantId} id={'combo-component-option-'+row.variantId} type="button" role="option" aria-selected={index===activeComponentIndex} tabIndex={-1} onMouseDown={event=>event.preventDefault()} onClick={()=>addComponent(row)}><strong>{row.sku}</strong> — {row.name} ({row.unitName})</button>)}
              </div>
              {matchingOptions.length===50?<small>Đang hiển thị 50 kết quả đầu. Nhập cụ thể hơn để tìm tiếp.</small>:null}
            </div>:null}
          </div>
          <div className={styles.tableWrapper}><table className={layout.table}><thead><tr><th>Mã / Tên hàng</th><th>ĐVT</th><th>SL / bộ</th><th>Giá tham chiếu</th><th>Thành tiền</th><th></th></tr></thead><tbody>
            {form.components.map(row=><tr key={row.variantId}><td>{row.sku}<br />{row.name}</td><td>{row.unitName}</td><td><input aria-label={'Số lượng '+row.sku} inputMode="decimal" value={row.quantityPerBundle} onChange={event=>changeQuantity(row.variantId,event.target.value)} /></td><td>{reference[row.variantId]?money(reference[row.variantId].finalUnitPriceMinor):'—'}</td><td>{reference[row.variantId]?money(reference[row.variantId].lineTotalMinor):'—'}</td><td><button type="button" className={styles.secondaryButton} aria-label={'Bỏ '+row.sku} onClick={()=>{setForm(current=>({...current,components:current.components.filter(item=>item.variantId!==row.variantId)}));clearReference();}}>Bỏ</button></td></tr>)}
            {!form.components.length?<tr><td colSpan={6}>Chưa chọn thành phần</td></tr>:null}
          </tbody></table></div>
          <div className={layout.actions}><button type="button" className={styles.secondaryButton} disabled={!form.components.length||!form.components.every(row=>positiveQuantity(row.quantityPerBundle))} onClick={()=>void run(loadReference)}>Xem giá tham chiếu</button><strong>Tổng tham chiếu: {referenceTotal===null?'Chưa đủ dữ liệu':money(referenceTotal)}</strong></div>
          <small>Giá tham chiếu theo bảng giá Công Ty tại thời điểm xem, không phải giá bán combo và không áp theo khách cụ thể.</small>
        </fieldset>
        <div className={layout.actions}><button type="button" data-testid="save-combo" className={styles.primaryButton} disabled={busy||!canSave} onClick={()=>void run(saveDefinition)}>{busy?'Đang xử lý…':'Lưu combo'}</button></div>
      </>:null}
      {screen==='prices'?<>
        <p>Giá nền chung áp dụng cho mọi kênh và khách nếu không có quy tắc riêng. Bật chính sách không có nghĩa là đã đến hạn. Giá thực tế còn phụ thuộc phạm vi, thời hạn và ưu tiên của bảng giá Công Ty.</p>
        <div className={styles.tableWrapper}><table className={layout.table}><thead><tr><th>Bảng giá</th><th>Chính sách</th><th>Mức giá</th><th>Số bộ</th><th>Hiệu lực (giờ VN)</th><th>Trạng thái</th><th></th></tr></thead><tbody>
          {rules.map(row=><tr key={row.id}><td>{lists.find(list=>list.id===row.priceListId)?.name??'Bảng giá không còn hiển thị'}</td><td>{ADJUSTMENTS[row.adjustmentType]}</td><td>{isPercent(row.adjustmentType)?percentValue(row.rateBps)+'%':row.amountMinor===null?'—':money(row.amountMinor)}</td><td>Từ {displayQuantity(row.minQuantity)}{row.maxQuantity===null?' (không giới hạn)': ' đến '+displayQuantity(row.maxQuantity)+' (bao gồm)'}</td><td>{toVnTime(row.effectiveFrom).replace('T',' ')||'Không giới hạn'} — {toVnTime(row.effectiveTo).replace('T',' ')||'Không giới hạn'}</td><td>{ruleStatus(row)}</td><td><button type="button" className={styles.secondaryButton} disabled={busy} onClick={()=>editRule(row)}>Sửa</button></td></tr>)}
          {!rules.length?<tr><td colSpan={7}>Chưa có chính sách giá</td></tr>:null}
        </tbody></table></div>
        <fieldset disabled={busy} className={layout.section}><legend>{editingRule?'Sửa chính sách giá':'Thêm chính sách giá'}</legend><div className={styles.formGrid}>
          <label>Bảng giá<select data-testid="combo-price-list" disabled={busy||Boolean(editingRule)} value={ruleForm.priceListId} onChange={event=>setRuleForm(current=>({...current,priceListId:event.target.value,adjustmentType:'FIXED_PRICE',value:''}))}><option value="">Chọn bảng giá Công Ty</option>{lists.map(row=><option key={row.id} value={row.id} disabled={!row.is_active&&!editingRule}>{row.code} — {row.name}{row.list_type==='BASE'?' (Giá nền)':''}{!row.is_active?' (Ngừng áp dụng)':''}</option>)}</select></label>
          <label>Cách tính giá<select disabled={busy||Boolean(editingRule)} value={ruleForm.adjustmentType} onChange={event=>setRuleForm(current=>({...current,adjustmentType:event.target.value as PriceAdjustmentType,value:''}))}>{(Object.keys(ADJUSTMENTS) as PriceAdjustmentType[]).filter(kind=>chosenList?.list_type!=='BASE'||kind==='FIXED_PRICE').map(kind=><option key={kind} value={kind}>{ADJUSTMENTS[kind]}</option>)}</select></label>
          <label>{isPercent(ruleForm.adjustmentType)?'Tỷ lệ (%)':'Mức giá (₫)'}<input data-testid="combo-price-value" inputMode="decimal" value={ruleForm.value} onChange={event=>setRuleForm(current=>({...current,value:event.target.value}))} /></label>
          <label>Từ số bộ<input inputMode="numeric" value={ruleForm.min} onChange={event=>setRuleForm(current=>({...current,min:event.target.value}))} /></label>
          <label>Tối đa số bộ (bao gồm)<input inputMode="numeric" value={ruleForm.max} placeholder="Không giới hạn" onChange={event=>setRuleForm(current=>({...current,max:event.target.value}))} /></label>
          <label>Từ thời điểm (giờ VN)<input type="datetime-local" step="1" value={ruleForm.from} onChange={event=>setRuleForm(current=>({...current,from:event.target.value}))} /></label>
          <label>Đến trước thời điểm (giờ VN)<input type="datetime-local" step="1" value={ruleForm.to} onChange={event=>setRuleForm(current=>({...current,to:event.target.value}))} /></label>
          <label>Trạng thái<select value={ruleForm.isActive?'active':'inactive'} onChange={event=>setRuleForm(current=>({...current,isActive:event.target.value==='active'}))}><option value="active">Bật chính sách giá</option><option value="inactive">Ngừng áp dụng</option></select></label>
        </div><div className={layout.actions}><button type="button" className={styles.primaryButton} data-testid="save-combo-price" disabled={(catalogOnly && selected?.isActive !== false)||!ruleForm.priceListId||!ruleForm.value.trim()} onClick={()=>void run(saveRule)}>Lưu chính sách giá</button>{editingRule?<button type="button" className={styles.secondaryButton} onClick={()=>newRule(lists)}>Thêm quy tắc khác</button>:null}</div></fieldset>
      </>:null}
    </div>
  </Modal>;
}
