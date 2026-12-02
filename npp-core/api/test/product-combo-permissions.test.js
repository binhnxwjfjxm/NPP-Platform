import test from 'node:test';
import assert from 'node:assert/strict';
import { handleProductComboRoutes } from '../src/routes/product-combos.js';

test('combo routes use existing product, price, inventory permissions and deny before DB access',async()=>{
  const permissions={coreProductRead:'product.read',coreProductWrite:'product.write',corePriceRead:'price.read',corePriceWrite:'price.write',coreInventoryRead:'inventory.read'};
  for(const [method,url,granted] of [
    ['GET','/api/products/combos',[]],
    ['GET','/api/products/combos/components',[]],
    ['POST','/api/products/combos',['product.read']],
    ['GET','/api/products/combos/x/prices',['product.read']],
    ['POST','/api/products/combos/x/prices',['product.read','price.read']],
    ['POST','/api/products/combos/catalog-trial',['product.read']],
    ['POST','/api/products/combos/catalog-trial/x/prices',['product.read','price.read']],
    ['PATCH','/api/products/combos/catalog-trial/x/prices/y',['product.read','price.read']],
    ['POST','/api/products/combos/x/preview',['product.read','price.read']],
  ]){
    let status;
    const res={setHeader(){},writeHead(code){status=code;},end(){},set statusCode(value){status=value;},get statusCode(){return status;}};
    const options={PERMISSIONS:permissions,authenticate:()=>({ok:true,principal:{}}),createContext:()=>({installationId:'test',actorId:'user'}),
      authorize:(_ctx,p)=>({ok:granted.includes(p)}),getPool(){assert.fail('denied request touched DB');},requestId:'req-combo-test',receivedAt:'2026-12-01T00:00:00.000Z'};
    assert.equal(await handleProductComboRoutes({method,url,headers:{}},res,options),true);
    assert.equal(status,403);
  }
});
