import test from 'node:test';
import assert from 'node:assert/strict';
import { companyComboSalesEnabled, companyComboPreviewEnabled } from '../src/services/company-combo-policy.js';

test('Company release requires explicit server capability, never grants other channels',()=>{
  const company={sourceApp:'npp-operations-web'};
  for(const NODE_ENV of ['production','test']){
    const env={NODE_ENV,NPP_COMPANY_COMBO_SALES_ENABLED:'true'};
    assert.equal(companyComboSalesEnabled(company,env),true);
    assert.equal(companyComboSalesEnabled(company,{NODE_ENV}),false);
    for(const sourceApp of ['retail-web','mcp','customer-ordering','npp-core-api']){
      assert.equal(companyComboSalesEnabled({sourceApp,roles:['bootstrap']},env),false);
    }
  }
  assert.equal(companyComboSalesEnabled(company,{NODE_ENV:'development',NPP_COMPANY_COMBO_SALES_ENABLED:'true'}),false);
  assert.equal(companyComboPreviewEnabled(company,{NODE_ENV:'production',NPP_COMBO_LOT_B_PREVIEW:'true'}),false);
  assert.equal(companyComboPreviewEnabled(company,{NODE_ENV:'test',NPP_COMBO_LOT_B_PREVIEW:'true'}),true);
});
