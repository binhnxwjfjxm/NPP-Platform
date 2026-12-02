import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolveComboCatalogMode, allowsComboCatalogRequest } from '../lib/combo-catalog-policy.mjs';
const prod={nodeEnv:'production',vercelEnv:'production'};
test('Production catalog trial is separate from local preview and can be disabled',()=>{
  assert.equal(resolveComboCatalogMode(prod),'catalog-only');
  assert.equal(resolveComboCatalogMode({...prod,salesEnabled:true}),'sales');
  assert.equal(resolveComboCatalogMode({...prod,salesEnabled:true,disabled:'true'}),'off');
  assert.equal(resolveComboCatalogMode({...prod,preview:'true'}),'catalog-only');
  assert.equal(resolveComboCatalogMode({...prod,disabled:'true'}),'off');
  assert.equal(resolveComboCatalogMode({nodeEnv:'production',vercelEnv:'preview',preview:'true'}),'off');
  assert.equal(resolveComboCatalogMode({nodeEnv:'development',preview:'true'}),'preview');
  assert.equal(resolveComboCatalogMode({nodeEnv:'development'}),'off');
});
test('Production BFF allows inactive definitions and price setup, not activation or order quotes',()=>{
  const allow=(method,segments,body)=>allowsComboCatalogRequest('catalog-only',method,segments,body);
  assert.equal(allow('GET',[]),true);
  assert.equal(allow('GET',['components']),true);
  assert.equal(allow('GET',['id','prices']),true);
  assert.equal(allow('POST',[],{isActive:false}),true);
  assert.equal(allow('PATCH',['id'],{isActive:false}),true);
  for(const body of [{isActive:true},{},null,[],{isActive:'false'}]){
    assert.equal(allow('POST',[],body),false);
    assert.equal(allow('PATCH',['id'],body),false);
  }
  assert.equal(allow('POST',['id','prices'],{isActive:true}),true);
  assert.equal(allow('PATCH',['id','prices','rule'],{}),true);
  assert.equal(allow('POST',['id','preview'],{}),false);
  assert.equal(allow('POST',['id','image'],{}),false);
  assert.equal(allowsComboCatalogRequest('off','GET',[]),false);
  assert.equal(allowsComboCatalogRequest('preview','POST',['id','preview'],{}),true);
  assert.equal(allow('POST',['sale-search'],{}),false);
  assert.equal(allowsComboCatalogRequest('sales','POST',['sale-search'],{}),true);
});
test('Catalog UI, gateway, image and sales use separate capability wiring',()=>{
  const read=p=>readFileSync(new URL(p,import.meta.url),'utf8');
  assert.match(read('../app/products/page.tsx'),/comboCatalogOnly=\{catalogMode === 'catalog-only'\}/);
  const ui=read('../app/products/product-combo-workspace.tsx');
  assert.match(ui,/!catalogOnly \|\| \(!form\.isActive && \(!selected \|\| selected\.isActive === false\)\)/);
  assert.match(ui,/disabled=\{busy \|\| \(catalogOnly && row\.isActive\)\}[^>]*onClick=\{\(\)=>void run\(\(\)=>openPrices\(row\.id\)\)\}/);
  assert.match(ui,/catalogOnly && selected\.isActive !== false/);
  assert.match(read('../lib/product-gateway.ts'),/path = '\/api\/products\/combos\/catalog-trial' \+ path\.slice/);
  assert.match(read('../app/api/products/combos/[[...segments]]/route.ts'),/requestProductCombo\([^\n]+catalogMode === 'catalog-only', catalogMode === 'sales'\)/);
  assert.match(read('../app/products/product-combo-workspace.tsx'),/!imagesEnabled \? <p>Ảnh combo/);
  assert.match(read('../app/api/products/combos/[[...segments]]/route.ts'),/allowsComboCatalogRequest\(catalogMode, method, segments, body\)/);
  assert.match(read('../app/sales/sales-orders/page.tsx'),/comboSalesEnabled=\{mode==='sales'\}/);
  assert.match(read('../app/api/products/combo-images/route.ts'),/!comboLotBPreviewEnabled\(\)/);
});
