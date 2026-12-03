import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { loadConfig } from '../src/config.js';
import { getPool, closePool } from '../src/db/pool.js';
import { CORE_API_MIGRATIONS, runMigrations } from '../src/migrations/index.js';
import { migrationVerifyWithAdapter } from '../src/migrations/cli.js';
import { startServer } from '../src/server.js';
import { createSharedComboImageStorage, sharedComboImageKey } from '../src/storage/product-images.js';
import { PERMISSIONS } from '../src/access/permissions.js';
import * as service from '../src/services/product-combos.js';
import * as retailCombos from '../src/services/retail-combos.js';
import { getRetailOrderAvailability } from '../src/services/retail-catalog.js';
import { comboLifecyclePreviewEnabled, retailComboConfirmationAllowed } from '../src/services/sales-order-combo-draft.js';
import { ensureSystemSalesChannel } from '../src/db/repositories/system-sales-channel.js';
import * as orders from '../src/services/sales-order.js';
import { normalizeSalesOrderEntryPayload, getSalesOrderEntrySettings } from '../src/services/sales-order-entry.js';
import * as pricing from '../src/services/pricing.js';
import { executeInventoryPost, postInventoryMovement } from '../src/services/inventory-ledger.js';
import { upsertInventoryTrackingPolicy } from '../src/services/inventory-lots.js';
import { issueDirectSalesOrderStock } from '../src/services/sales-direct-stock-issue.js';
import { completeDirectSalesOrder, settleDirectSalesOrder } from '../src/services/sales-manual-completion.js';
import { getManualReturnEligibility, receiveManualOrderReturn } from '../src/services/sales-manual-return.js';
import { rebuildCosting } from '../src/services/inventory-costing.js';
import { rebuildOpenCosting } from '../src/services/inventory-costing-periods.js';
import { recordDriverDeliveryAttempt } from '../src/services/logistics-driver-delivery.js';
import { receiveTripReturn, closeReconciledTrip } from '../src/services/logistics-trip-reconciliation.js';
import { executeReceiveCustomerReturn } from '../src/services/sales-delivery-inventory.js';
import { recordCodCollection, createCodHandover, getDriverCodOverview } from '../src/services/cod-settlement-driver.js';
import { acceptCodHandover } from '../src/services/cod-settlement-reconciliation.js';
import { grossMarginReport } from '../src/routes/reporting-finance.js';
import { createGrossMarginReportingExport, normalizeGrossMarginReportingExportSelection } from '../src/services/reporting-gross-margin-export.js';

const ACTOR='test:combo';
const BEFORE='2026-12-04T23:59:59+07:00';
const START='2026-12-05T00:00:00+07:00';
const END='2026-12-21T00:00:00+07:00';
const DURING='2026-12-20T23:59:59+07:00';
const context=(installationId,warehouseIds)=>({installationId,actorId:ACTOR,sourceApp:'npp-core-api',requestId:'combo-'+randomUUID(),receivedAt:START,
  permissions:[PERMISSIONS.coreInventoryRead,PERMISSIONS.coreInventoryPost,PERMISSIONS.coreInventoryTrackingPolicyRead,PERMISSIONS.coreInventoryTrackingPolicyManage,PERMISSIONS.coreProductRead,PERMISSIONS.coreProductWrite,PERMISSIONS.corePriceRead,PERMISSIONS.corePriceWrite],
  scopes:{warehouseIds,branchIds:[],territoryIds:[]}});

async function seed(pool, installationId) {
  const branchId=randomUUID(),warehouseId=randomUUID(),warehouse2Id=randomUUID(),locationId=randomUUID();
  const each=randomUUID(),carton=randomUUID(),product=randomUUID(),teaProduct=randomUUID(),base=randomUUID(),pack=randomUUID(),tea=randomUUID();
  const channel=randomUUID(),channel2=randomUUID(),customer=randomUUID(),priceList=randomUUID();
  await pool.query('INSERT INTO shared.branches (id,installation_id,code,name,is_active,created_by,updated_by) VALUES ($1,$2,$3,$4,true,$5,$5)',[branchId,installationId,'BR','Branch',ACTOR]);
  await pool.query("INSERT INTO shared.warehouses (id,installation_id,branch_id,code,name,warehouse_type,location_management_mode,is_active,created_by,updated_by) VALUES ($1,$3,$4,'WH1','Kho 1','main','MANAGED',true,$5,$5),($2,$3,$4,'WH2','Kho 2','distribution','UNMANAGED',true,$5,$5)",[warehouseId,warehouse2Id,installationId,branchId,ACTOR]);
  await pool.query("INSERT INTO shared.warehouse_locations (id,installation_id,warehouse_id,code,name,location_type,is_active,created_by,updated_by) VALUES ($1,$2,$3,'LOC','Vị trí','storage',true,$4,$4)",[locationId,installationId,warehouseId,ACTOR]);
  await pool.query("INSERT INTO shared.units_of_measure (id,installation_id,code,name,unit_kind,allows_fractional,is_active,created_by,updated_by) VALUES ($1,$3,'EA','Cái','COUNT',false,true,$4,$4),($2,$3,'CT','Thùng','PACKAGE',false,true,$4,$4)",[each,carton,installationId,ACTOR]);
  await pool.query("INSERT INTO shared.products (id,installation_id,code,name,is_catalog_visible,is_orderable,is_inventory_managed,is_active,created_by,updated_by) VALUES ($1,$3,'MILK','Sữa',true,true,true,true,$4,$4),($2,$3,'TEA','Trà',true,true,true,true,$4,$4)",[product,teaProduct,installationId,ACTOR]);
  await pool.query("INSERT INTO shared.product_variants (id,installation_id,product_id,sku,name,variant_kind,is_inventory_base,is_sellable,is_catalog_visible,is_active,unit_id,conversion_to_base,is_purchasable,created_by,updated_by) VALUES ($1,$4,$5,'MILK-EA','Sữa lẻ','BASE',true,true,true,true,$7,1,true,$9,$9),($2,$4,$5,'MILK-CT','Sữa thùng','CARTON',false,true,true,true,$8,12,true,$9,$9),($3,$4,$6,'TEA-EA','Trà','BASE',true,true,true,true,$7,1,true,$9,$9)",[base,pack,tea,installationId,product,teaProduct,each,carton,ACTOR]);
  await pool.query("INSERT INTO shared.product_barcodes (id,installation_id,variant_id,barcode,normalized_barcode,barcode_type,is_active,created_by,updated_by) VALUES ($1,$2,$3,'TEST-BAR','TEST-BAR','INTERNAL',true,$4,$4)",[randomUUID(),installationId,base,ACTOR]);
  await pool.query("INSERT INTO shared.sales_channels (id,installation_id,code,name,is_active,created_by,updated_by) VALUES ($1,$3,'CH1','Kênh 1',true,$4,$4),($2,$3,'CH2','Kênh 2',true,$4,$4)",[channel,channel2,installationId,ACTOR]);
  await pool.query("INSERT INTO shared.customers (id,installation_id,code,name,payment_terms_days,credit_limit,is_active,created_by,updated_by) VALUES ($1,$2,'CUS','Khách',0,0,true,$3,$3)",[customer,installationId,ACTOR]);
  await pool.query("INSERT INTO shared.sales_order_settings (installation_id,default_tax_mode,default_tax_rate,created_by,updated_by) VALUES ($1,'INCLUSIVE',10,$2,$2) ON CONFLICT (installation_id) DO UPDATE SET default_tax_mode='INCLUSIVE',default_tax_rate=10",[installationId,ACTOR]);
  await pool.query("INSERT INTO shared.price_lists (id,installation_id,code,name,list_type,currency_code,priority,stacking_mode,stop_processing,is_active,created_by,updated_by) VALUES ($1,$2,'BASE','Giá chung','BASE','VND',100,'EXCLUSIVE',true,true,$3,$3)",[priceList,installationId,ACTOR]);
  for(const [variantId,amount] of [[base,'35000'],[pack,'420000'],[tea,'430000']]){
    await pool.query("INSERT INTO shared.price_list_items (id,installation_id,price_list_id,variant_id,adjustment_type,amount_minor,min_quantity,source_kind,is_active,created_by,updated_by) VALUES ($1,$2,$3,$4,'FIXED_PRICE',$5,0,'ADMIN',true,$6,$6)",[randomUUID(),installationId,priceList,variantId,amount,ACTOR]);
  }
  return {warehouseId,warehouse2Id,locationId,each,carton,product,base,pack,tea,channel,channel2,customer,priceList};
}
function definition(f,sku,overrides={}){
  return {sku,name:'Combo '+sku,barcode:'BAR-'+sku,unitId:f.each,taxBasis:'INCLUSIVE',isActive:true,
    components:[{variantId:f.pack,quantityPerBundle:'5'},{variantId:f.base,quantityPerBundle:'5'},{variantId:f.tea,quantityPerBundle:'1'}],...overrides};
}


/** Exercise the real warehouse, pickup and receivable APIs on a confirmed
 * combo order. All quantities and money below are from the immutable lines,
 * not from the current product/price list or a synthetic combo SKU. */
async function verifyComboPickupLifecycle({pool,config,server,f,order}) {
  const installationId=config.installationId;
  const version=order.versions.find(row=>row.status==='confirmed');
  assert.equal(version.comboGroups.length,1);
  const group=version.comboGroups[0];
  const loose=version.lines.find(row=>!group.components.some(component=>component.lineId===row.id));
  const carton=version.lines.find(row=>row.id!==loose.id && row.variantId===f.pack);
  assert.equal(loose.variantId,carton.variantId);
  assert.equal(Number(loose.baseQuantity),12);
  assert.equal(Number(carton.baseQuantity),60);
  const salesById=new Map(version.lines.map(row=>[row.id,row]));
  const total=Number(version.total);
  assert.equal(total,4610000);
  const baseUrl='http://127.0.0.1:'+server.address().port;
  async function api(path,{payload,key='combo-life-'+randomUUID(),status=payload===undefined?200:201}={}) {
    const response=await fetch(baseUrl+path,{
      method:payload===undefined?'GET':'POST',
      headers:{Authorization:'Bearer '+config.backendApiToken,
        ...(payload===undefined?{}:{'Content-Type':'application/json','Idempotency-Key':key})},
      ...(payload===undefined?{}:{body:JSON.stringify(payload)}),
    });
    const body=await response.json();
    assert.equal(response.status,status,path+' '+JSON.stringify(body));
    return body.data;
  }
  const stock=async()=>new Map((await pool.query(
    'SELECT base_variant_id,sum(on_hand_quantity) AS on_hand,sum(reserved_quantity) AS reserved FROM inventory.inventory_balances WHERE installation_id=$1 AND warehouse_id=$2 GROUP BY base_variant_id',
    [installationId,f.warehouseId])).rows.map(row=>[row.base_variant_id,[Number(row.on_hand),Number(row.reserved)]]));
  const checkStock=async(milk,tea,heldMilk,heldTea)=>{
    assert.deepEqual(await stock(),new Map([[f.base,[milk,heldMilk]],[f.tea,[tea,heldTea]]]));
  };
  const balance=async()=>Number((await pool.query(
    "SELECT balance FROM accounting.customer_receivable_balances WHERE installation_id=$1 AND customer_id=$2 AND currency_code='VND'",
    [installationId,f.customer])).rows[0]?.balance??0);
  const activeSales=async()=>(await pool.query(
    "SELECT d.id AS document_id,d.source_document_id,d.original_amount,l.sales_order_line_id,l.inventory_issue_line_id,l.accepted_base_quantity,l.gross_amount,l.discount_amount,l.tax_amount,l.line_amount FROM accounting.receivable_documents d JOIN accounting.receivable_document_lines l ON l.installation_id=d.installation_id AND l.receivable_document_id=d.id WHERE d.installation_id=$1 AND d.sales_order_id=$2 AND d.document_type='SALE_PICKUP' AND d.status<>'reversed'",
    [installationId,order.id])).rows;
  const checkIssue=async(issue,expected)=>{
    assert.equal(issue.status,'POSTED');
    assert.equal(issue.salesOrderId,order.id);
    assert.equal(issue.lines.length,expected.size);
    const lines=(await pool.query(
      "SELECT id,base_variant_id,base_quantity_delta,location_id,metadata FROM inventory.inventory_movement_lines WHERE installation_id=$1 AND movement_id=$2",
      [installationId,issue.inventoryMovementId])).rows;
    assert.equal(lines.length,expected.size);
    for(const row of issue.lines){
      const quantity=expected.get(row.salesOrderLineId);
      assert.ok(quantity>0);
      assert.equal(Number(row.issuedBaseQuantity),quantity);
      const movement=lines.find(line=>line.id===row.inventoryMovementLineId);
      assert.ok(movement);
      assert.equal(movement.metadata.salesOrderLineId,row.salesOrderLineId);
      assert.equal(movement.base_variant_id,row.baseVariantId);
      assert.equal(movement.base_variant_id,salesById.get(row.salesOrderLineId).variantId===f.tea?f.tea:f.base);
      assert.equal(movement.location_id,f.locationId);
      assert.equal(Number(movement.base_quantity_delta),-quantity);
    }
    const postings=(await activeSales()).filter(row=>row.source_document_id===issue.id);
    assert.equal(postings.length,expected.size);
    let amount=0;
    for(const row of postings){
      const sold=salesById.get(row.sales_order_line_id);
      const qty=expected.get(sold.id);
      const ratio=qty/Number(sold.baseQuantity);
      assert.equal(Number(row.accepted_base_quantity),qty);
      assert.equal(Number(row.gross_amount),Number(sold.lineSubtotal)*ratio);
      assert.equal(Number(row.discount_amount),Number(sold.discountAmount)*ratio);
      assert.equal(Number(row.tax_amount),Number(sold.taxAmount)*ratio);
      assert.equal(Number(row.line_amount),Number(sold.lineTotal)*ratio);
      assert.equal(row.inventory_issue_line_id,issue.lines.find(line=>line.salesOrderLineId===sold.id).id);
      amount+=Number(row.line_amount);
    }
    assert.ok(postings.every(row=>Number(row.original_amount)===amount));
    return amount;
  };
  await checkStock(120,10,0,0);
  assert.equal(await balance(),0);
  const work=(await api('/api/inventory/fulfillment-work')).filter(row=>row.salesOrderId===order.id);
  assert.equal(work.length,4);
  assert.deepEqual(new Set(work.map(row=>row.salesOrderLineId)),new Set(salesById.keys()));
  for(const demand of work){
    const result=await api('/api/inventory/fulfillment-demands/'+demand.fulfillmentDemandId+'/allocate',{payload:{mode:'AUTO'}});
    const allocations=result.allocation.allocations;
    assert.equal(allocations.length,1);
    for(const allocation of allocations){
      assert.equal(allocation.salesOrderLineId,demand.salesOrderLineId);
      assert.equal(Number(allocation.allocatedBaseQuantity),Number(demand.orderedBaseQuantity));
      assert.equal(allocation.locationId,f.locationId);
      const payload={quantity:allocation.allocatedBaseQuantity};
      const path='/api/inventory/fulfillment-allocations/'+allocation.id;
      await api(path+'/pick',{payload});
      await api(path+'/pack',{payload});
    }
  }
  await checkStock(120,10,77,1);

  const eligibility=()=>api('/api/delivery-orders/eligibility?salesOrderId='+order.id);
  async function createDelivery(expected){
    const eligible=await eligibility();
    const lines=eligible.filter(row=>expected.has(row.salesOrderLineId)).map(row=>({
      fulfillmentAllocationId:row.fulfillmentAllocationId,quantity:String(expected.get(row.salesOrderLineId)),
    }));
    assert.equal(lines.length,expected.size);
    const created=(await api('/api/delivery-orders',{payload:{lines}})).deliveryOrder;
    const confirmed=(await api('/api/delivery-orders/'+created.id+'/confirm',{payload:{}})).deliveryOrder;
    assert.equal(confirmed.status,'ready_to_dispatch');
    return confirmed.id;
  }
  const firstQuantities=new Map([[loose.id,12],[carton.id,30]]);
  const firstId=await createDelivery(firstQuantities);
  const handover={receiverName:'Kiểm thử nhận combo',handedOverAt:'2026-12-05T08:00:00+07:00'};
  const firstPath='/api/delivery-orders/'+firstId+'/pickup-handover';
  const firstKey='combo-life-pickup-'+randomUUID();
  const first=(await api(firstPath,{payload:handover,key:firstKey})).issue;
  const firstAmount=await checkIssue(first,firstQuantities);
  assert.equal(firstAmount,Number(loose.lineTotal)+Number(carton.lineTotal)/2);
  const replay=(await api(firstPath,{payload:handover,key:firstKey,status:200})).issue;
  assert.equal(replay.id,first.id);
  assert.equal(replay.inventoryMovementId,first.inventoryMovementId);
  await checkStock(78,10,35,1);
  assert.equal(await balance(),firstAmount);

  // Reverse just the first delivery and verify stock and receivables unwind
  // together. Re-issuing with a new key must not count the old sale again.
  const reversal={documentDate:'2026-12-05',reasonCode:'OPERATOR_CORRECTION',reasonNote:'Kiểm thử đảo giao combo'};
  const reversePath='/api/delivery-orders/'+firstId+'/reverse-inventory-issue';
  const reverseKey='combo-life-reverse-'+randomUUID();
  const reversed=(await api(reversePath,{payload:reversal,key:reverseKey})).issue;
  assert.equal(reversed.status,'REVERSED');
  assert.ok(reversed.inventoryReversalMovementId);
  assert.equal((await api(reversePath,{payload:reversal,key:reverseKey,status:200})).issue.inventoryReversalMovementId,reversed.inventoryReversalMovementId);
  await checkStock(120,10,77,1);
  assert.equal(await balance(),0);
  assert.deepEqual(await activeSales(),[]);
  const reversedDebit=(await pool.query(
    "SELECT status,remaining_amount FROM accounting.receivable_documents WHERE installation_id=$1 AND source_document_type='PICKUP_HANDOVER' AND source_document_id=$2",
    [installationId,first.id])).rows;
  assert.equal(reversedDebit.length,1);
  assert.equal(reversedDebit[0].status,'reversed');
  assert.equal(Number(reversedDebit[0].remaining_amount),0);

  const reissued=(await api(firstPath,{payload:handover})).issue;
  assert.notEqual(reissued.id,first.id);
  assert.equal(await checkIssue(reissued,firstQuantities),firstAmount);
  const remainingQuantities=new Map(version.lines.map(row=>[row.id,Number(row.baseQuantity)-(firstQuantities.get(row.id)??0)]).filter(([,qty])=>qty>0));
  const secondId=await createDelivery(remainingQuantities);
  const second=(await api('/api/delivery-orders/'+secondId+'/pickup-handover',{payload:handover})).issue;
  const secondAmount=await checkIssue(second,remainingQuantities);
  assert.equal(firstAmount+secondAmount,total);
  await checkStock(43,9,0,0);
  assert.equal(await balance(),total);
  const posted=await activeSales();
  assert.equal(new Set(posted.map(row=>row.document_id)).size,2);
  for(const line of version.lines){
    const rows=posted.filter(row=>row.sales_order_line_id===line.id);
    for(const [column,expected] of [
      ['accepted_base_quantity',line.baseQuantity],['gross_amount',line.lineSubtotal],
      ['discount_amount',line.discountAmount],['tax_amount',line.taxAmount],['line_amount',line.lineTotal],
    ]){
      assert.equal(rows.reduce((n,row)=>n+Number(row[column]),0),Number(expected));
    }
  }

  const returnsPath='/api/delivery-orders/customer-returns';
  const returnLine=(issueLineId,quantity)=>({issueLineId,quantity:String(quantity),reasonCode:'OTHER',reasonNote:'Kiểm thử trả thành phần combo'});
  async function receiveReturn(inputs){
    const draft=(await api(returnsPath,{payload:{lines:inputs}})).customerReturn;
    const receivePath=returnsPath+'/'+draft.id+'/receive';
    const payload={documentDate:'2026-12-05',expectedRevision:draft.revision,
      lines:draft.lines.map(row=>({customerReturnLineId:row.id,acceptedQuantity:row.requestedBaseQuantity}))};
    const key='combo-life-return-'+randomUUID();
    const received=(await api(receivePath,{payload,key})).customerReturn;
    assert.equal(received.status,'received');
    assert.equal((await api(receivePath,{payload,key,status:200})).customerReturn.inventoryMovementId,received.inventoryMovementId);
    const credit=(await pool.query(
      "SELECT a.adjustment_amount,a.accepted_base_quantity,r.sales_order_line_id,r.inventory_issue_line_id,d.original_amount FROM accounting.customer_return_adjustment_lines a JOIN accounting.receivable_document_lines r ON r.installation_id=a.installation_id AND r.id=a.source_receivable_line_id JOIN accounting.receivable_documents d ON d.installation_id=a.installation_id AND d.id=a.adjustment_receivable_document_id WHERE a.installation_id=$1 AND a.customer_return_id=$2",
      [installationId,received.id])).rows;
    assert.equal(credit.length,inputs.length);
    for(const row of credit){
      const input=inputs.find(line=>line.issueLineId===row.inventory_issue_line_id);
      assert.ok(input);
      assert.equal(Number(row.accepted_base_quantity),Number(input.quantity));
      const sold=salesById.get(row.sales_order_line_id);
      assert.equal(Number(row.adjustment_amount),Number(sold.lineTotal)*Number(input.quantity)/Number(sold.baseQuantity));
    }
    const amount=credit.reduce((n,row)=>n+Number(row.adjustment_amount),0);
    assert.ok(credit.every(row=>Number(row.original_amount)===amount));
    const movements=(await pool.query(
      'SELECT id,base_variant_id,base_quantity_delta,location_id FROM inventory.inventory_movement_lines WHERE installation_id=$1 AND movement_id=$2',
      [installationId,received.inventoryMovementId])).rows;
    assert.equal(movements.length,inputs.length);
    for(const row of received.lines){
      const movement=movements.find(line=>line.id===row.receiptInventoryMovementLineId);
      assert.ok(movement);
      assert.equal(movement.base_variant_id,row.baseVariantId);
      assert.equal(movement.location_id,f.locationId);
      assert.equal(Number(movement.base_quantity_delta),Number(row.acceptedBaseQuantity));
    }
    return amount;
  }
  const returnSource=reissued.lines.find(row=>row.salesOrderLineId===carton.id);
  const partialCredit=await receiveReturn([returnLine(returnSource.id,15)]);
  assert.equal(partialCredit,Number(carton.lineTotal)/4);
  await checkStock(58,9,0,0);
  assert.equal(await balance(),total-partialCredit);
  // A return is constrained by the exact issued line, not pooled across
  // other combo or loose rows with the same physical SKU.
  await api(returnsPath,{payload:{lines:[returnLine(returnSource.id,16)]},status:409});
  await api(reversePath,{payload:reversal,status:409});
  const remainingReturn=[...reissued.lines,...second.lines].map(row=>returnLine(row.id,Number(row.issuedBaseQuantity)-(row.id===returnSource.id?15:0)));
  assert.equal(await receiveReturn(remainingReturn),total-partialCredit);
  await checkStock(120,10,0,0);
  assert.equal(await balance(),0);
  assert.equal((await pool.query(
    "SELECT COALESCE(sum(l.amount),0) AS balance FROM accounting.receivable_ledger_entries l WHERE l.installation_id=$1 AND l.customer_id=$2 AND l.currency_code='VND'",
    [installationId,f.customer])).rows[0].balance,'0.000000');
  // Confirmation snapshots and individual line identities survived all
  // downstream actions; the catalog is not a source of new receivables.
  const final=await orders.getSalesOrder(pool,{requestContext:{...context(installationId,[f.warehouseId]),roles:['bootstrap'],permissions:[PERMISSIONS.coreSalesOrderRead]},id:order.id});
  assert.equal(final.ok,true,JSON.stringify(final));
  const finalVersion=final.salesOrder.versions.find(row=>row.status==='confirmed');
  assert.deepEqual(finalVersion.lines.map(row=>[row.id,row.lineTotal,row.taxAmount]),version.lines.map(row=>[row.id,row.lineTotal,row.taxAmount]));
  assert.deepEqual(finalVersion.comboGroups,version.comboGroups);
}


/** A different managed warehouse, two physical positions, real direct issue,
 * undelivered return, settlement and immutable MWA cost facts. Test service
 * clocks explicitly so the ledger's business dates do not depend on CI time. */
async function verifyComboDirectLifecycle({pool,config,f,draftCtx,transact,comboId,fullPayload}) {
  const installationId=config.installationId;
  const warehouseId=randomUUID(),locA=randomUUID(),locB=randomUUID(),addressId=randomUUID();
  const branchId=(await pool.query('SELECT branch_id FROM shared.warehouses WHERE installation_id=$1 AND id=$2',[installationId,f.warehouseId])).rows[0].branch_id;
  await pool.query("INSERT INTO shared.warehouses (id,installation_id,branch_id,code,name,warehouse_type,location_management_mode,is_active,created_by,updated_by) VALUES ($1,$2,$3,'WH3','Kho giao trực tiếp','main','MANAGED',true,$4,$4)",[warehouseId,installationId,branchId,ACTOR]);
  await pool.query("INSERT INTO shared.warehouse_locations (id,installation_id,warehouse_id,code,name,location_type,is_active,created_by,updated_by) VALUES ($1,$3,$4,'A','Kệ A','storage',true,$5,$5),($2,$3,$4,'B','Kệ B','storage',true,$5,$5)",[locA,locB,installationId,warehouseId,ACTOR]);
  await pool.query("INSERT INTO shared.customer_addresses (id,installation_id,customer_id,label,recipient_name,address_line1,province,country_code,is_default,is_active,created_by,updated_by) VALUES ($1,$2,$3,'Cửa hàng','Người nhận','123 Đường kiểm thử','TP HCM','VN',true,true,$4,$4)",[addressId,installationId,f.customer,ACTOR]);
  const baseContext={...draftCtx,permissions:Object.values(PERMISSIONS),scopes:{...draftCtx.scopes,warehouseIds:[warehouseId]}};
  const fresh=(receivedAt)=>({...baseContext,receivedAt,requestId:'combo-direct-'+randomUUID()});
  const key=(name)=>'combo-direct-'+name+'-'+randomUUID();
  const check=async action=>{const result=await transact(action);assert.equal(result.ok,true,JSON.stringify(result));return result;};
  const opening=async(date,at,lines)=>{
    const result=await executeInventoryPost({adapter:pool,requestContext:fresh(at),idempotencyKey:key('opening'),payload:{
      movementType:'OPENING_BALANCE',sourceDomain:'INVENTORY',sourceDocumentType:'OPENING_BALANCE_IMPORT',sourceDocumentId:key('stock'),documentDate:date,
      lines:lines.map(([locationId,sourceVariantId,sourceQuantity,unitCost])=>({warehouseId,locationId,sourceVariantId,sourceQuantity,direction:'IN',metadata:{unitCost,currencyCode:'VND'}})),
    }});
    assert.equal(result.ok,true,JSON.stringify(result));
  };
  await opening('2026-12-05','2026-12-05T02:00:00Z',[[locA,f.base,'50','1000'],[locB,f.base,'50','1000'],[locA,f.tea,'10','2000']]);
  const stock=async()=>Object.fromEntries((await pool.query(
    'SELECT base_variant_id,sum(on_hand_quantity) AS quantity,sum(reserved_quantity) AS reserved FROM inventory.inventory_balances WHERE installation_id=$1 AND warehouse_id=$2 GROUP BY base_variant_id',
    [installationId,warehouseId])).rows.map(row=>[row.base_variant_id,[Number(row.quantity),Number(row.reserved)]]));
  const checkStock=async(milk,tea)=>assert.deepEqual(await stock(),{[f.base]:[milk,0],[f.tea]:[tea,0]});
  const balance=async()=>Number((await pool.query(
    "SELECT balance FROM accounting.customer_receivable_balances WHERE installation_id=$1 AND customer_id=$2 AND currency_code='VND'",
    [installationId,f.customer])).rows[0]?.balance??0);
  const savedQuote=await service.previewCombo(pool,{requestContext:fresh(START),id:comboId,payload:{warehouseId,bundleCount:'1',channelId:f.channel,customerId:f.customer,priceAt:START}});
  assert.equal(savedQuote.ok,true,JSON.stringify(savedQuote));
  const common={...fullPayload,warehouseId,comboGroups:[{comboId,bundleCount:'1',expectedFingerprint:savedQuote.preview.fingerprint}]};
  const read=async(id,at)=>{const result=await orders.getSalesOrder(pool,{requestContext:fresh(at),id});assert.equal(result.ok,true,JSON.stringify(result));return result.salesOrder;};
  async function confirm(payload,at){
    const created=await check(client=>orders.createSalesOrder(client,{requestContext:fresh(START),payload}));
    const result=await check(client=>orders.confirmSalesOrder(client,{requestContext:fresh(at),id:created.salesOrder.id,idempotencyKey:key('confirm')}));
    const order=result.salesOrder;
    assert.equal(order.fulfillmentStatus,'reserved');
    assert.equal(Number(order.versions.find(v=>v.status==='confirmed').total),4610000);
    return order;
  }
  async function issue(order,mode,at){
    const result=await check(client=>issueDirectSalesOrderStock(client,{requestContext:fresh(at),id:order.id,expectedRevision:order.revision,idempotencyKey:key('issue'),mode}));
    assert.equal(result.salesOrder.fulfillmentStatus,'issued');
    const version=order.versions.find(v=>v.status==='confirmed');
    const movement=(await pool.query(
      'SELECT id,base_variant_id,base_quantity_delta,location_id,metadata FROM inventory.inventory_movement_lines WHERE installation_id=$1 AND movement_id=$2',
      [installationId,result.movementId])).rows;
    assert.deepEqual(new Set(movement.map(row=>row.metadata.salesOrderLineId)),new Set(version.lines.map(row=>row.id)));
    for(const line of version.lines){
      const portions=movement.filter(row=>row.metadata.salesOrderLineId===line.id);
      assert.equal(portions.reduce((n,row)=>n-Number(row.base_quantity_delta),0),Number(line.baseQuantity));
      assert.ok(portions.every(row=>row.base_variant_id===(line.variantId===f.tea?f.tea:f.base)&&[locA,locB].includes(row.location_id)));
    }
    return {order:result.salesOrder,version,movement};
  }
  async function complete(order,mode,at,expected){
    const result=await check(client=>completeDirectSalesOrder(client,{requestContext:fresh(at),id:order.id,expectedRevision:order.revision,mode}));
    assert.equal(Number(result.receivable.original_amount),expected);
    const completed=await read(order.id,at);
    assert.equal(completed.status,'closed');
    assert.equal(completed.settlementStatus,'pending');
    return {order:completed,receivableId:result.receivable.id};
  }
  async function settle(order,amount,mode,at){
    const result=await check(client=>settleDirectSalesOrder(client,{requestContext:fresh(at),id:order.id,expectedRevision:order.revision,idempotencyKey:key('settle'),mode,payload:{paidAmount:String(amount),paymentMethod:'CASH'}}));
    assert.ok(result.customerPayment);
    return read(order.id,at);
  }
  const postingLines=async(id)=>(await pool.query(
    'SELECT sales_order_line_id,accepted_base_quantity,gross_amount,discount_amount,tax_amount,line_amount FROM accounting.receivable_document_lines WHERE installation_id=$1 AND receivable_document_id=$2',
    [installationId,id])).rows;
  const expectedFor=(version,returned)=>version.lines.map(line=>{
    const qty=Number(line.baseQuantity)-(returned.get(line.id)??0);
    const ratio=qty/Number(line.baseQuantity);
    return {id:line.id,qty,gross:Number(line.lineSubtotal)*ratio,discount:Number(line.discountAmount)*ratio,tax:Number(line.taxAmount)*ratio,total:Number(line.lineTotal)*ratio};
  }).filter(row=>row.qty>0);
  async function checkPostings(id,expected){
    const rows=await postingLines(id);
    assert.equal(rows.length,expected.length);
    for(const line of expected){
      const posted=rows.find(row=>row.sales_order_line_id===line.id);
      assert.ok(posted);
      assert.deepEqual([Number(posted.accepted_base_quantity),Number(posted.gross_amount),Number(posted.discount_amount),Number(posted.tax_amount),Number(posted.line_amount)],
        [line.qty,line.gross,line.discount,line.tax,line.total]);
    }
  }

  await checkStock(100,10);
  assert.equal(await balance(),0);
  const manual=await confirm({...common,deliveryMode:'DELIVERY',deliveryExecutionMode:'MANUAL',collectionPolicy:'COLLECT_ON_DELIVERY',customerAddressId:addressId},'2026-12-06T01:00:00Z');
  const first=await issue(manual,'MANUAL','2026-12-06T02:00:00Z');
  await checkStock(23,9);
  const group=first.version.comboGroups[0];
  const carton=first.version.lines.find(row=>row.variantId===f.pack&&group.components.some(component=>component.lineId===row.id));
  const tea=first.version.lines.find(row=>row.variantId===f.tea);
  assert.ok(first.movement.filter(row=>row.metadata.salesOrderLineId===carton.id).length>1,'60 base units must span two 50-unit positions');
  const eligible=await getManualReturnEligibility(pool,{requestContext:fresh('2026-12-06T03:00:00Z'),id:manual.id});
  assert.equal(eligible.ok,true,JSON.stringify(eligible));
  assert.equal(eligible.lines.length,4);
  const returned=new Map([[carton.id,30],[tea.id,1]]);
  const receipt=await check(client=>receiveManualOrderReturn(client,{
    requestContext:fresh('2026-12-06T03:00:00Z'),id:manual.id,expectedRevision:first.order.revision,idempotencyKey:key('return'),
    payload:{mode:'PARTIAL',lines:[...returned].map(([salesOrderLineId,quantity])=>({salesOrderLineId,quantity:String(quantity)}))},
  }));
  await checkStock(53,10);
  const over=await transact(client=>receiveManualOrderReturn(client,{
    requestContext:fresh('2026-12-06T03:30:00Z'),id:manual.id,expectedRevision:receipt.salesOrder.revision,idempotencyKey:key('over-return'),
    payload:{mode:'PARTIAL',lines:[{salesOrderLineId:carton.id,quantity:'31'}]},
  }));
  assert.equal(over.code,'MANUAL_RETURN_EXCEEDS_ISSUED');
  assert.equal(await balance(),0);
  const expected=expectedFor(first.version,returned);
  const manualTotal=expected.reduce((n,row)=>n+row.total,0);
  const manualRevenue=expected.reduce((n,row)=>n+row.gross-row.discount,0);
  const completed=await complete(receipt.salesOrder,'MANUAL','2026-12-06T04:00:00Z',manualTotal);
  await checkPostings(completed.receivableId,expected);
  assert.equal(await balance(),manualTotal);
  const partPaid=await settle(completed.order,1000000,'MANUAL','2026-12-06T05:00:00Z');
  assert.equal(partPaid.settlementStatus,'partially_paid');
  assert.equal(await balance(),manualTotal-1000000);
  const excess=await transact(client=>settleDirectSalesOrder(client,{
    requestContext:fresh('2026-12-06T05:30:00Z'),id:manual.id,expectedRevision:partPaid.revision,idempotencyKey:key('overpay'),mode:'MANUAL',
    payload:{paidAmount:String(manualTotal-1000000+1),paymentMethod:'CASH'},
  }));
  assert.equal(excess.code,'PAYMENT_EXCEEDS_ORDER_TOTAL');
  const paid=await settle(partPaid,manualTotal-1000000,'MANUAL','2026-12-06T06:00:00Z');
  assert.equal(paid.settlementStatus,'paid');
  assert.equal(await balance(),0);

  await opening('2026-12-07','2026-12-07T01:00:00Z',[[locA,f.base,'100','1000']]);
  const pickup=await confirm(common,'2026-12-07T02:00:00Z');
  const second=await issue(pickup,'PICKUP','2026-12-07T03:00:00Z');
  await checkStock(76,9);
  const pickupExpected=expectedFor(second.version,new Map());
  const pickupRevenue=pickupExpected.reduce((n,row)=>n+row.gross-row.discount,0);
  const pickedUp=await complete(second.order,'PICKUP','2026-12-07T04:00:00Z',4610000);
  await checkPostings(pickedUp.receivableId,pickupExpected);
  assert.equal(await balance(),4610000);
  assert.equal((await settle(pickedUp.order,4610000,'PICKUP','2026-12-07T05:00:00Z')).settlementStatus,'paid');
  assert.equal(await balance(),0);

  // Business dates above are deterministic fixtures. Rebuild start/end
  // are actual wall-clock execution timestamps, not business dates.
  const costContext=fresh(new Date().toISOString());
  const rebuilt=await check(client=>rebuildCosting(client,{requestContext:costContext,idempotencyKey:key('cost'),payload:{warehouseIds:[warehouseId]}}));
  assert.equal(rebuilt.run.methodVersion,'MWA_V1');
  assert.ok(Date.parse(rebuilt.run.completedAt)>=Date.parse(rebuilt.run.startedAt));
  const filters={from:'2026-12-06',to:'2026-12-07',warehouseId};
  const report=await grossMarginReport(pool,costContext,filters,[warehouseId]);
  assert.deepEqual(report.exceptions,[],JSON.stringify(report.exceptions));
  assert.equal(Number(report.summary.netRevenueVnd),manualRevenue+pickupRevenue);
  // Manual: 77 issued - 30 returned milk, all tea returned.
  // Pickup: 77 milk and one tea; true cost uses original movement facts.
  assert.equal(Number(report.summary.cogsVnd),126000);
  assert.equal(Number(report.summary.grossMarginVnd),manualRevenue+pickupRevenue-126000);
  const manualRows=report.lines.filter(row=>row.accountingDocumentId===completed.receivableId);
  assert.equal(manualRows.reduce((n,row)=>n+Number(row.netRevenue),0),manualRevenue);
  assert.equal(manualRows.reduce((n,row)=>n+Number(row.cogs),0),47000);
  const selection=normalizeGrossMarginReportingExportSelection({dimension:'lines',format:'csv',columns:['documentNumber','sku','netRevenue','cogs']});
  const exported=await createGrossMarginReportingExport(pool,{requestContext:costContext,filters,warehouseIds:[warehouseId],selection});
  try{assert.equal(exported.rowCount,Number(report.summary.comparableLineCount));assert.ok(exported.size>0);}finally{await exported.cleanup();}
}


// Checkout through the actual Retail principal and canonical pickup engine.
async function verifyRetailComboCheckout({pool,config,f,draftCtx,transact,comboId,fullPayload}) {
  const installationId=config.installationId;
  const warehouseId=randomUUID(),locationId=randomUUID();
  const branchId=(await pool.query('SELECT branch_id FROM shared.warehouses WHERE installation_id=$1 AND id=$2',[installationId,f.warehouseId])).rows[0].branch_id;
  const savedD=process.env.NPP_COMBO_LOT_D_PREVIEW,savedCheckout=process.env.NPP_COMBO_LOT_D_CHECKOUT_PREVIEW;
  const fresh=(receivedAt=START)=>({...draftCtx,sourceApp:'retail-web',roles:[],permissions:Object.values(PERMISSIONS),scopes:{...draftCtx.scopes,warehouseIds:[warehouseId]},requestId:'combo-retail-checkout-'+randomUUID(),receivedAt});
  const key=name=>'combo-retail-'+name+'-'+randomUUID();
  const check=async action=>{const result=await transact(action);assert.equal(result.ok,true,JSON.stringify(result));return result;};
  try {
    process.env.NPP_COMBO_LOT_D_PREVIEW='true';
    process.env.NPP_COMBO_LOT_D_CHECKOUT_PREVIEW='false';
    await pool.query("INSERT INTO shared.warehouses (id,installation_id,branch_id,code,name,warehouse_type,location_management_mode,is_active,created_by,updated_by) VALUES ($1,$2,$3,'WH-RETAIL-COMBO','Kho thử combo Bán Lẻ','main','MANAGED',true,$4,$4)",[warehouseId,installationId,branchId,ACTOR]);
    await pool.query("INSERT INTO shared.warehouse_locations (id,installation_id,warehouse_id,code,name,location_type,is_active,created_by,updated_by) VALUES ($1,$2,$3,'LOC','Kệ thử','storage',true,$4,$4)",[locationId,installationId,warehouseId,ACTOR]);
    const channel=await ensureSystemSalesChannel(pool,{installationId,code:'RETAIL',name:'Retail',description:'Kiểm thử',actorId:ACTOR});
    assert.equal(channel.is_active,true);
    const opening=async lines=>{
      const result=await executeInventoryPost({adapter:pool,requestContext:fresh(),idempotencyKey:key('opening'),payload:{
        movementType:'OPENING_BALANCE',sourceDomain:'INVENTORY',sourceDocumentType:'OPENING_BALANCE_IMPORT',sourceDocumentId:key('stock'),documentDate:'2026-12-05',
        lines:lines.map(([sourceVariantId,sourceQuantity,unitCost])=>({warehouseId,locationId,sourceVariantId,sourceQuantity,direction:'IN',metadata:{unitCost,currencyCode:'VND'}})),
      }});
      assert.equal(result.ok,true,JSON.stringify(result));
    };
    // 65 units in combo + 12 in loose carton = 77. Each independent
    // preview is sufficient at 76; the whole-order check must be short.
    await opening([[f.base,'76','1000'],[f.tea,'2','2000']]);
    const quote=await retailCombos.previewRetailCombo(pool,{requestContext:fresh(),comboId,payload:{warehouseId,bundleCount:'1',customerId:f.customer}});
    assert.equal(quote.ok,true,JSON.stringify(quote));
    assert.equal(quote.preview.sufficientStock,true);
    const {salesChannelId:_channel,...input}=fullPayload;
    const created=await check(async client=>{
      const normalized=await normalizeSalesOrderEntryPayload(client,{requestContext:fresh(),payload:{...input,warehouseId,comboGroups:[{comboId,bundleCount:'1',expectedFingerprint:quote.preview.fingerprint}]}});
      assert.equal(normalized.ok,true,JSON.stringify(normalized));
      assert.equal(normalized.payload.salesChannelId,channel.id);
      return orders.createSalesOrder(client,{requestContext:fresh(),payload:normalized.payload});
    });
    const orderId=created.salesOrder.id;
    const draft=created.salesOrder.versions.find(v=>v.status==='draft');
    const expected=Number(quote.preview.totals.total)+420000;
    assert.equal(Number(draft.total),expected);
    assert.equal(draft.lines.length,4);
    const read=async()=> (await check(client=>orders.getSalesOrder(client,{requestContext:fresh(END),id:orderId}))).salesOrder;
    const stockHint=async status=>{
      const result=await check(client=>getRetailOrderAvailability(client,{requestContext:fresh(),salesOrderId:orderId}));
      const current=await read();
      assert.deepEqual(new Set(result.availability.map(row=>row.salesOrderLineId)),new Set(draft.lines.map(row=>row.id)));
      assert.ok(result.availability.every(row=>row.comboCheckoutStock?.status===status && row.comboCheckoutStock.revision===String(current.revision)));
    };
    const confirm=async()=>{
      const current=await read();
      return transact(client=>orders.confirmSalesOrder(client,{requestContext:fresh(END),id:orderId,expectedRevision:current.revision,idempotencyKey:key('confirm')}));
    };
    await stockHint('SHORTAGE');
    const advertised=async requestContext=>{
      const result=await getSalesOrderEntrySettings(pool,{requestContext});
      assert.equal(result.ok,true,JSON.stringify(result));
      return result.settings.comboCheckoutPreviewEnabled === true;
    };
    assert.equal(comboLifecyclePreviewEnabled(fresh()),false);
    assert.equal(await advertised(fresh()),false);
    assert.equal((await confirm()).code,'COMBO_CONFIRM_LOCKED');
    process.env.NPP_COMBO_LOT_D_CHECKOUT_PREVIEW='true';
    assert.equal(comboLifecyclePreviewEnabled(fresh()),true);
    assert.equal(await advertised(fresh()),true);
    assert.equal(await advertised({...fresh(),sourceApp:'npp-operations-web'}),false);
    assert.equal(await advertised({...fresh(),permissions:fresh().permissions.filter(p=>p!==PERMISSIONS.coreSalesOrderConfirm)}),false);
    const lotC=process.env.NPP_COMBO_LOT_C_PREVIEW;
    try {
      delete process.env.NPP_COMBO_LOT_C_PREVIEW;
      assert.equal(comboLifecyclePreviewEnabled(fresh()),false);
      assert.equal(await advertised(fresh()),false);
    } finally {
      if(lotC===undefined)delete process.env.NPP_COMBO_LOT_C_PREVIEW;
      else process.env.NPP_COMBO_LOT_C_PREVIEW=lotC;
    }
    assert.equal(comboLifecyclePreviewEnabled({...fresh(),permissions:[]}),false);
    assert.equal(comboLifecyclePreviewEnabled({...fresh(),sourceApp:'mcp-web'}),false);
    assert.equal(await retailComboConfirmationAllowed(pool,fresh(),{delivery_mode:'PICKUP',sales_channel_id:f.channel}),false);
    assert.equal(await retailComboConfirmationAllowed(pool,fresh(),{delivery_mode:'DELIVERY',sales_channel_id:channel.id}),false);
    await pool.query('UPDATE shared.sales_order_settings SET allow_backorder=false WHERE installation_id=$1',[installationId]);
    const insufficient=await confirm();
    assert.equal(insufficient.code,'SALES_ORDER_INSUFFICIENT_STOCK',JSON.stringify(insufficient));
    const afterDenied=await read();
    assert.equal(afterDenied.status,'draft');
    assert.equal(afterDenied.number,null);
    const holds=await pool.query("SELECT id FROM sales.sales_order_fulfillment_demands WHERE installation_id=$1 AND sales_order_id=$2 AND state='ACTIVE'",[installationId,orderId]);
    assert.equal(holds.rowCount,0);
    await opening([[f.base,'2','1000']]);
    await stockHint('READY');
    const confirmed=await confirm();
    assert.equal(confirmed.ok,true,JSON.stringify(confirmed));
    assert.equal(confirmed.salesOrder.status,'confirmed');
    assert.equal(confirmed.salesOrder.fulfillmentStatus,'reserved');
    const version=confirmed.salesOrder.versions.find(v=>v.status==='confirmed');
    assert.equal(Number(version.total),expected);
    assert.equal(version.comboGroups[0].fingerprint,draft.comboGroups[0].fingerprint);
    assert.equal(version.comboGroups[0].groupId,draft.comboGroups[0].groupId);
    assert.deepEqual(version.lines.map(row=>row.id),draft.lines.map(row=>row.id));
    const issueKey=key('issue');
    const issueInput={requestContext:fresh(END),id:orderId,expectedRevision:confirmed.salesOrder.revision,idempotencyKey:issueKey,mode:'PICKUP'};
    const issue=await check(client=>issueDirectSalesOrderStock(client,issueInput));
    assert.equal(issue.salesOrder.fulfillmentStatus,'issued');
    const movement=(await pool.query('SELECT id,base_variant_id,base_quantity_delta,metadata FROM inventory.inventory_movement_lines WHERE installation_id=$1 AND movement_id=$2',[installationId,issue.movementId])).rows;
    assert.deepEqual(new Set(movement.map(row=>row.metadata.salesOrderLineId)),new Set(version.lines.map(row=>row.id)));
    assert.equal(movement.filter(row=>row.base_variant_id===f.base).reduce((n,row)=>n-Number(row.base_quantity_delta),0),77);
    assert.equal(movement.filter(row=>row.base_variant_id===f.tea).reduce((n,row)=>n-Number(row.base_quantity_delta),0),1);
    const stock=async()=>Object.fromEntries((await pool.query('SELECT base_variant_id,sum(on_hand_quantity) AS quantity,sum(reserved_quantity) AS reserved FROM inventory.inventory_balances WHERE installation_id=$1 AND warehouse_id=$2 GROUP BY base_variant_id',[installationId,warehouseId])).rows.map(row=>[row.base_variant_id,[Number(row.quantity),Number(row.reserved)]]));
    assert.deepEqual(await stock(),{[f.base]:[1,0],[f.tea]:[1,0]});
    await transact(client=>issueDirectSalesOrderStock(client,issueInput));
    assert.deepEqual(await stock(),{[f.base]:[1,0],[f.tea]:[1,0]});
    const completed=await check(client=>completeDirectSalesOrder(client,{requestContext:fresh(END),id:orderId,expectedRevision:issue.salesOrder.revision,mode:'PICKUP'}));
    assert.equal(Number(completed.receivable.original_amount),expected);
    const postings=(await pool.query('SELECT sales_order_line_id,line_amount FROM accounting.receivable_document_lines WHERE installation_id=$1 AND receivable_document_id=$2',[installationId,completed.receivable.id])).rows;
    assert.deepEqual(new Set(postings.map(row=>row.sales_order_line_id)),new Set(version.lines.map(row=>row.id)));
    assert.equal(postings.reduce((n,row)=>n+Number(row.line_amount),0),expected);
    const closed=await read();
    assert.equal(closed.status,'closed');
    assert.equal(closed.versions.find(row=>row.status==='confirmed').comboGroups[0].groupId,draft.comboGroups[0].groupId);
    const settle=(order,amount,settlementKey)=>transact(client=>settleDirectSalesOrder(client,{requestContext:fresh(END),id:orderId,expectedRevision:order.revision,idempotencyKey:settlementKey,mode:'PICKUP',payload:{paidAmount:String(amount),paymentMethod:'CASH'}}));
    assert.equal((await settle(closed,expected+1,key('overpay'))).code,'PAYMENT_EXCEEDS_ORDER_TOTAL');
    const paidKey=key('pay-part'),part=await settle(closed,1000000,paidKey);
    assert.equal(part.ok,true,JSON.stringify(part));
    const partlyPaid=await read();
    assert.equal(partlyPaid.settlementStatus,'partially_paid');
    await settle(closed,1000000,paidKey);
    const remaining=async()=>Number((await pool.query('SELECT remaining_amount FROM accounting.receivable_documents WHERE installation_id=$1 AND id=$2',[installationId,completed.receivable.id])).rows[0].remaining_amount);
    assert.equal(await remaining(),expected-1000000);
    const final=await settle(partlyPaid,expected-1000000,key('pay-rest'));
    assert.equal(final.ok,true,JSON.stringify(final));
    assert.equal((await read()).settlementStatus,'paid');
    assert.equal(await remaining(),0);
    assert.deepEqual(await stock(),{[f.base]:[1,0],[f.tea]:[1,0]});
  } finally {
    if(savedD===undefined)delete process.env.NPP_COMBO_LOT_D_PREVIEW;else process.env.NPP_COMBO_LOT_D_PREVIEW=savedD;
    if(savedCheckout===undefined)delete process.env.NPP_COMBO_LOT_D_CHECKOUT_PREVIEW;else process.env.NPP_COMBO_LOT_D_CHECKOUT_PREVIEW=savedCheckout;
  }
}

/** Real trip dispatch, accepted delivery, driver custody, return and refund.
 * Dispatch/attempt/reconciliation use one deterministic business timeline.
 * Route mutations and the existing accounting services retain their own
 * transaction and authorization boundaries; no financial/stock fixtures. */
async function verifyComboTripLifecycle({pool,config,server,f,draftCtx,transact,fullPayload}) {
  const installationId=config.installationId;
  const key=(name)=>'combo-trip-'+name+'-'+randomUUID();
  // Isolate this costing timeline from the earlier pickup/reversal tests.
  // A different warehouse also proves the exact warehouse costing scope.
  const warehouseId=randomUUID(),locationId=randomUUID();
  const branchId=(await pool.query('SELECT branch_id FROM shared.warehouses WHERE installation_id=$1 AND id=$2',[installationId,f.warehouseId])).rows[0].branch_id;
  await pool.query("INSERT INTO shared.warehouses (id,installation_id,branch_id,code,name,warehouse_type,location_management_mode,is_active,created_by,updated_by) VALUES ($1,$2,$3,'WH4','Kho giao chuyến','main','MANAGED',true,$4,$4)",[warehouseId,installationId,branchId,ACTOR]);
  await pool.query("INSERT INTO shared.warehouse_locations (id,installation_id,warehouse_id,code,name,location_type,is_active,created_by,updated_by) VALUES ($1,$2,$3,'TRIP','Kệ giao chuyến','storage',true,$4,$4)",[locationId,installationId,warehouseId,ACTOR]);
  f={...f,warehouseId,locationId};
  const company=(receivedAt)=>({...draftCtx,receivedAt,requestId:key('request'),permissions:Object.values(PERMISSIONS),scopes:{...draftCtx.scopes,warehouseIds:[warehouseId]}});
  const check=async result=>{const value=await result;assert.equal(value.ok,true,JSON.stringify(value));return value;};
  const employeeId=randomUUID();
  await pool.query("INSERT INTO shared.employees (id,installation_id,code,full_name,is_active,created_by,updated_by) VALUES ($1,$2,'COMBO-DRIVER','Tài xế combo',true,$3,$3)",[employeeId,installationId,ACTOR]);
  const addressId=(await pool.query('SELECT id FROM shared.customer_addresses WHERE installation_id=$1 AND customer_id=$2 AND is_active AND is_default',[installationId,f.customer])).rows[0].id;
  const driver=(receivedAt)=>({...company(receivedAt),employeeId,actorId:'test:combo-driver',roles:[],sourceApp:'delivery-web'});
  const baseUrl='http://127.0.0.1:'+server.address().port;
  async function api(path,{payload,requestKey=key('api'),status=payload===undefined?200:201,errorCode}={}){
    const response=await fetch(baseUrl+path,{method:payload===undefined?'GET':'POST',
      headers:{Authorization:'Bearer '+config.backendApiToken,...(payload===undefined?{}:{'Content-Type':'application/json','Idempotency-Key':requestKey})},
      ...(payload===undefined?{}:{body:JSON.stringify(payload)})});
    const body=await response.json();
    assert.equal(response.status,status,path+' '+JSON.stringify(body));
    if(errorCode){assert.equal(body.error.code,errorCode);return body.error;}
    return body.data;
  }
  const stock=async()=>Object.fromEntries((await pool.query(
    'SELECT base_variant_id,sum(on_hand_quantity) AS quantity,sum(reserved_quantity) AS reserved FROM inventory.inventory_balances WHERE installation_id=$1 AND warehouse_id=$2 GROUP BY base_variant_id',
    [installationId,f.warehouseId])).rows.map(row=>[row.base_variant_id,[Number(row.quantity),Number(row.reserved)]]));
  const checkStock=async(milk,tea,heldMilk=0,heldTea=0)=>assert.deepEqual(await stock(),{[f.base]:[milk,heldMilk],[f.tea]:[tea,heldTea]});
  const balance=async()=>Number((await pool.query(
    "SELECT balance FROM accounting.customer_receivable_balances WHERE installation_id=$1 AND customer_id=$2 AND currency_code='VND'",
    [installationId,f.customer])).rows[0]?.balance??0);
  const opening=async(date,at,lines)=>check(executeInventoryPost({adapter:pool,requestContext:company(at),idempotencyKey:key('opening'),payload:{
    movementType:'OPENING_BALANCE',sourceDomain:'INVENTORY',sourceDocumentType:'OPENING_BALANCE_IMPORT',sourceDocumentId:key('stock'),documentDate:date,
    lines:lines.map(([sourceVariantId,sourceQuantity,unitCost])=>({warehouseId,locationId,sourceVariantId,sourceQuantity,direction:'IN',metadata:{unitCost,currencyCode:'VND'}})),
  }}));
  await opening('2026-12-04','2026-12-04T01:00:00Z',[[f.base,'120','1000'],[f.tea,'10','2000']]);
  await checkStock(120,10);
  assert.equal(await balance(),0);
  const comboId=fullPayload.comboGroups[0].comboId;
  const quote=await check(service.previewCombo(pool,{requestContext:company(START),id:comboId,payload:{warehouseId,bundleCount:'1',channelId:f.channel,customerId:f.customer,priceAt:START}}));
  const created=await check(transact(client=>orders.createSalesOrder(client,{requestContext:company(START),payload:{
    ...fullPayload,warehouseId,comboGroups:[{comboId,bundleCount:'1',expectedFingerprint:quote.preview.fingerprint}],
    deliveryMode:'DELIVERY',deliveryExecutionMode:'TRIP',collectionPolicy:'COLLECT_ON_DELIVERY',customerAddressId:addressId,
  }})));
  const order=(await check(transact(client=>orders.confirmSalesOrder(client,{requestContext:company(START),id:created.salesOrder.id,idempotencyKey:key('confirm')})))).salesOrder;
  const version=order.versions.find(row=>row.status==='confirmed');
  assert.equal(Number(version.total),4610000);
  const salesLines=new Map(version.lines.map(row=>[row.id,row]));
  const group=version.comboGroups[0];
  const carton=version.lines.find(row=>row.variantId===f.pack&&group.components.some(component=>component.lineId===row.id));
  assert.ok(carton);
  const work=(await api('/api/inventory/fulfillment-work')).filter(row=>row.salesOrderId===order.id);
  assert.equal(work.length,4);
  for(const demand of work){
    const allocated=await api('/api/inventory/fulfillment-demands/'+demand.fulfillmentDemandId+'/allocate',{payload:{mode:'AUTO'}});
    for(const allocation of allocated.allocation.allocations){
      const path='/api/inventory/fulfillment-allocations/'+allocation.id;
      await api(path+'/pick',{payload:{quantity:allocation.allocatedBaseQuantity}});
      await api(path+'/pack',{payload:{quantity:allocation.allocatedBaseQuantity}});
    }
  }
  await checkStock(120,10,77,1);
  const eligible=await api('/api/delivery-orders/eligibility?salesOrderId='+order.id);
  assert.equal(eligible.length,4);
  assert.ok(eligible.every(row=>row.handoverMode==='DELIVERY'));
  const delivery=(await api('/api/delivery-orders',{payload:{
    lines:eligible.map(row=>({fulfillmentAllocationId:row.fulfillmentAllocationId,quantity:String(salesLines.get(row.salesOrderLineId).baseQuantity)})),
  }})).deliveryOrder;
  assert.equal((await api('/api/delivery-orders/'+delivery.id+'/confirm',{payload:{}})).deliveryOrder.status,'ready_to_dispatch');
  const route=await api('/api/logistics/routes',{payload:{code:'COMBO-ROUTE',name:'Tuyến combo',defaultWarehouseId:f.warehouseId}});
  const vehicle=await api('/api/logistics/vehicles',{payload:{code:'COMBO-VEHICLE',licensePlate:'51C-12345',vehicleType:'Xe tải'}});
  const profile=await api('/api/logistics/drivers',{payload:{employeeId,licenseReference:'B2-TEST'}});
  const trip=(await api('/api/logistics/trips',{payload:{warehouseId:f.warehouseId,deliveryRouteId:route.id,vehicleId:vehicle.id,primaryDriverId:profile.id,plannedStartAt:'2026-12-05T01:00:00Z'}})).trip;
  const tripPath='/api/logistics/trips/'+trip.id;
  const assigned=await api(tripPath+'/assign',{payload:{deliveryOrderId:delivery.id},status:200});
  assert.equal(assigned.trip.stops.length,1);
  assert.equal((await api(tripPath+'/plan',{payload:{},status:200})).trip.status,'planned');
  assert.equal((await api(tripPath+'/lock',{payload:{},status:200})).trip.status,'locked');
  const dispatchPayload={dispatchedAt:'2026-12-05T02:00:00Z',handoverReceiverName:'Tài xế combo'};
  const dispatchKey=key('dispatch');
  const dispatched=await api(tripPath+'/dispatch',{payload:dispatchPayload,status:200,requestKey:dispatchKey});
  assert.equal(dispatched.trip.status,'dispatched');
  assert.equal(dispatched.trip.dispatchItems.length,1);
  const dispatchReplay=await api(tripPath+'/dispatch',{payload:dispatchPayload,status:200,requestKey:dispatchKey});
  assert.equal(dispatchReplay.trip.dispatchItems[0].id,dispatched.trip.dispatchItems[0].id);
  await checkStock(43,9);
  assert.equal(await balance(),0);
  const assignment=(await pool.query(
    'SELECT id FROM logistics.trip_order_assignments WHERE installation_id=$1 AND trip_id=$2 AND delivery_order_id=$3 AND unassigned_at IS NULL',
    [installationId,trip.id,delivery.id])).rows[0];
  const issued=(await pool.query(
    "SELECT line.id,line.issued_base_quantity,line.base_variant_id,line.inventory_movement_line_id,d.sales_order_line_id FROM sales.delivery_order_inventory_issue_lines line JOIN sales.delivery_order_inventory_issues issue ON issue.installation_id=line.installation_id AND issue.id=line.issue_id JOIN sales.delivery_order_lines d ON d.installation_id=line.installation_id AND d.id=line.delivery_order_line_id WHERE line.installation_id=$1 AND issue.delivery_order_id=$2 AND issue.status='POSTED'",
    [installationId,delivery.id])).rows;
  assert.equal(issued.length,4);
  assert.deepEqual(new Set(issued.map(row=>row.sales_order_line_id)),new Set(salesLines.keys()));
  const issueLine=issued.find(row=>row.sales_order_line_id===carton.id);
  assert.equal(Number(issueLine.issued_base_quantity),60);
  const attemptPayload={result:'delivered_partial',attemptedAt:'2026-12-05T03:00:00Z',
    lines:issued.map(row=>({inventoryIssueLineId:row.id,deliveredBaseQuantity:String(Number(row.issued_base_quantity)-(row.id===issueLine.id?30:0))}))};
  const attemptKey=key('attempt');
  const attemptArgs={adapter:pool,requestContext:driver(attemptPayload.attemptedAt),tripId:trip.id,assignmentId:assignment.id,payload:attemptPayload,idempotencyKey:attemptKey};
  const attempt=await check(recordDriverDeliveryAttempt(attemptArgs));
  assert.equal(attempt.attempt.result,'delivered_partial');
  assert.equal((await check(recordDriverDeliveryAttempt(attemptArgs))).attempt.id,attempt.attempt.id);
  const receivableLines=(await pool.query(
    "SELECT d.id AS document_id,d.original_amount,d.remaining_amount,l.sales_order_line_id,l.inventory_issue_line_id,l.accepted_base_quantity,l.gross_amount,l.discount_amount,l.tax_amount,l.line_amount FROM accounting.receivable_documents d JOIN accounting.receivable_document_lines l ON l.installation_id=d.installation_id AND l.receivable_document_id=d.id WHERE d.installation_id=$1 AND d.source_document_type='DELIVERY_ATTEMPT' AND d.source_document_id=$2",
    [installationId,attempt.attempt.id])).rows;
  assert.equal(receivableLines.length,4);
  let due=0;
  for(const row of receivableLines){
    const original=salesLines.get(row.sales_order_line_id);
    const fraction=original.id===carton.id?0.5:1;
    assert.deepEqual([Number(row.accepted_base_quantity),Number(row.gross_amount),Number(row.discount_amount),Number(row.tax_amount),Number(row.line_amount)],
      [Number(original.baseQuantity)*fraction,Number(original.lineSubtotal)*fraction,Number(original.discountAmount)*fraction,Number(original.taxAmount)*fraction,Number(original.lineTotal)*fraction]);
    due+=Number(row.line_amount);
  }
  assert.equal(due,Number(version.total)-Number(carton.lineTotal)/2);
  assert.ok(receivableLines.every(row=>Number(row.original_amount)===due&&Number(row.remaining_amount)===due));
  assert.equal(await balance(),due);
  // Incomplete delivery is not a completed sale for the unaccepted stock.
  const returnPath='/api/delivery-orders/customer-returns';
  const returnLine=quantity=>({issueLineId:issueLine.id,quantity:String(quantity),reasonCode:'OTHER',reasonNote:'Kiểm thử hàng khách đã nhận'});
  const available=await api(returnPath+'/eligibility?deliveryOrderId='+delivery.id);
  assert.equal(Number(available.find(row=>row.issueLineId===issueLine.id).availableReturnBaseQuantity),30);
  await api(returnPath,{payload:{lines:[returnLine(31)]},status:409,errorCode:'CUSTOMER_RETURN_QUANTITY_CONFLICT'});
  const closePayload={closedAt:'2026-12-05T05:00:00Z',note:'Kiểm thử đối soát'};
  const closeArgs={adapter:pool,requestContext:company(closePayload.closedAt),tripId:trip.id,idempotencyKey:key('close'),payload:closePayload};
  assert.equal((await closeReconciledTrip(closeArgs)).code,'TRIP_CLOSE_UNRECONCILED_STOCK');
  // Actual average rises from 1,000 to 1,570 after dispatch. The return
  // still carries the original issue cost of 1,000, never the new average.
  await opening('2026-12-05','2026-12-05T03:30:00Z',[[f.base,'57','2000']]);
  await checkStock(100,9);
  const costContext=()=>company(new Date().toISOString());
  const rebuild=async(projector)=>check(transact(client=>projector(client,{requestContext:costContext(),idempotencyKey:key('cost'),payload:{warehouseIds:[warehouseId]}})));
  const reportFilters={from:'2026-12-05',to:'2026-12-06',warehouseId};
  const beforeCost=await rebuild(rebuildCosting);
  assert.equal(beforeCost.run.anomalyCount,0);
  const incomplete=await grossMarginReport(pool,costContext(),reportFilters,[warehouseId]);
  assert.equal(incomplete.exceptions.length,1);
  assert.equal(incomplete.exceptions[0].costingMovementLineId,issueLine.inventory_movement_line_id);
  assert.equal(incomplete.exceptions[0].exceptionCode,'COST_ANOMALY');
  const returnPayload={receivedAt:'2026-12-05T04:00:00Z',note:'Kho nhận lại hàng chưa giao',lines:[{inventoryIssueLineId:issueLine.id,returnedBaseQuantity:'30'}]};
  const tripReturnArgs={adapter:pool,requestContext:company(returnPayload.receivedAt),tripId:trip.id,idempotencyKey:key('return'),payload:returnPayload};
  const returned=await check(receiveTripReturn(tripReturnArgs));
  assert.equal((await check(receiveTripReturn(tripReturnArgs))).receiptId,returned.receiptId);
  await checkStock(130,9);
  assert.equal(await balance(),due);

  // Driver collects precisely the accepted sale; cash custody handover and
  // accounting acceptance must not create another payment or change AR.
  const collectionAt='2026-12-05T04:10:00Z';
  const collectionArgs={requestContext:driver(collectionAt),tripId:trip.id,assignmentId:assignment.id,idempotencyKey:key('cod'),
    payload:{collectionMethod:'CASH',receivedAmount:String(due),collectedAt:collectionAt}};
  const collected=await check(transact(client=>recordCodCollection(client,collectionArgs)));
  assert.equal(collected.collection.collectionStatus,'collected_full');
  assert.equal(Number(collected.collection.expectedAmount),due);
  assert.equal(Number(collected.collection.custodyRemainingAmount),due);
  assert.ok(collected.collection.paymentDocumentId);
  const collectedReplay=await check(transact(client=>recordCodCollection(client,collectionArgs)));
  assert.equal(collectedReplay.collection.id,collected.collection.id);
  assert.equal(collectedReplay.replayed,true);
  assert.equal(await balance(),0);
  const handoverAt='2026-12-05T04:20:00Z';
  const handoverArgs={requestContext:driver(handoverAt),tripId:trip.id,idempotencyKey:key('handover'),payload:{handedOverAt:handoverAt,lines:[{collectionId:collected.collection.id,amount:String(due)}]}};
  const handed=await check(transact(client=>createCodHandover(client,handoverArgs)));
  assert.equal(Number(handed.handover.handedOverTotal),due);
  assert.equal((await check(transact(client=>createCodHandover(client,handoverArgs)))).handover.id,handed.handover.id);
  const acceptanceAt='2026-12-05T04:30:00Z';
  const acceptanceArgs={requestContext:company(acceptanceAt),handoverId:handed.handover.id,idempotencyKey:key('accept'),payload:{acceptedAmount:String(due),acceptedAt:acceptanceAt}};
  const accepted=await check(transact(client=>acceptCodHandover(client,acceptanceArgs)));
  assert.equal(accepted.handover.acceptance.reconciliationStatus,'reconciled');
  assert.equal((await check(transact(client=>acceptCodHandover(client,acceptanceArgs)))).handover.acceptance.id,accepted.handover.acceptance.id);
  const overview=await check(getDriverCodOverview(pool,{requestContext:driver(acceptanceAt),tripId:trip.id}));
  assert.equal(Number(overview.trip.custodyTotal),0);
  assert.equal(await balance(),0);
  assert.equal((await check(closeReconciledTrip({...closeArgs,idempotencyKey:key('closed')}))).trip.status,'closed');

  // Post-sale customer return is different from the 30 unsold units already
  // received by the warehouse. Refund against the posted credit only.
  const draft=(await api(returnPath,{payload:{lines:[returnLine(15)]}})).customerReturn;
  // Credit recognition is based on the actual receiving context, not the
  // inventory documentDate. HTTP uses wall clock, whereas this trip uses
  // a deterministic business timeline. Execute the same transactional
  // receive service with that timeline (HTTP receipt/replay is already
  // covered by verifyComboPickupLifecycle).
  const receiveArgs={adapter:pool,requestContext:company('2026-12-06T02:00:00Z'),
    customerReturnId:draft.id,idempotencyKey:key('customer-receive'),
    payload:{documentDate:'2026-12-06',expectedRevision:draft.revision,
      lines:draft.lines.map(row=>({customerReturnLineId:row.id,acceptedQuantity:row.requestedBaseQuantity}))}};
  const received=(await check(executeReceiveCustomerReturn(receiveArgs))).customerReturn;
  const receiptReplay=await check(executeReceiveCustomerReturn(receiveArgs));
  assert.equal(receiptReplay.replayed,true);
  assert.equal(receiptReplay.customerReturn.inventoryMovementId,received.inventoryMovementId);
  assert.equal(received.status,'received');
  const credit=(await pool.query(
    "SELECT d.id,d.source_document_date::text AS source_date,d.original_amount,d.remaining_amount,a.accepted_base_quantity,a.adjustment_amount FROM accounting.customer_return_adjustment_lines a JOIN accounting.receivable_documents d ON d.installation_id=a.installation_id AND d.id=a.adjustment_receivable_document_id WHERE a.installation_id=$1 AND a.customer_return_id=$2",
    [installationId,received.id])).rows;
  assert.equal(credit.length,1);
  assert.equal(credit[0].source_date,'2026-12-06','return credit is recognized on the receiving business day');
  const creditAmount=Number(carton.lineTotal)/4;
  assert.deepEqual([Number(credit[0].original_amount),Number(credit[0].remaining_amount),Number(credit[0].accepted_base_quantity),Number(credit[0].adjustment_amount)],[creditAmount,creditAmount,15,creditAmount]);
  await checkStock(145,9);
  assert.equal(await balance(),-creditAmount);
  assert.equal(Number((await api(returnPath+'/eligibility?deliveryOrderId='+delivery.id)).find(row=>row.issueLineId===issueLine.id).availableReturnBaseQuantity),15);
  await api(returnPath,{payload:{lines:[returnLine(16)]},status:409,errorCode:'CUSTOMER_RETURN_QUANTITY_CONFLICT'});
  const refundPayload={sourceCreditDocumentId:credit[0].id,amount:String(creditAmount),refundMethod:'CASH',destinationReference:'Khách nhận tiền tại quầy',reason:'Hoàn tiền hàng đã trả',refundDate:'2026-12-06'};
  await api('/api/customer-refunds',{payload:{...refundPayload,amount:String(creditAmount+1)},status:409,errorCode:'REFUND_EXCEEDS_AVAILABLE_CREDIT'});
  // Verify that the actual HTTP transaction commits exactly one audit and
  // outbox event for each refund mutation, including retries. Do not bypass
  // the transaction guard by calling the accounting SQL directly.
  const checkRefundEffects=async(id,actions,events)=>{
    const audits=(await pool.query(
      "SELECT action FROM shared.core_audit_records WHERE installation_id=$1 AND resource_type='accounting.customer_refund' AND resource_id=$2 ORDER BY action",
      [installationId,id])).rows.map(row=>row.action);
    const outbox=(await pool.query(
      "SELECT event_type FROM shared.core_outbox_events WHERE installation_id=$1 AND aggregate_type='accounting.customer_refund' AND aggregate_id=$2 ORDER BY event_type",
      [installationId,id])).rows.map(row=>row.event_type);
    assert.deepEqual(audits,[...actions].sort());
    assert.deepEqual(outbox,[...events].sort());
  };
  const refundKey=key('refund');
  const refunded=await api('/api/customer-refunds',{payload:refundPayload,requestKey:refundKey});
  assert.equal(refunded.sourceCreditDocumentId,credit[0].id);
  assert.equal(Number(refunded.amount),creditAmount);
  assert.equal((await api('/api/customer-refunds',{payload:refundPayload,requestKey:refundKey})).id,refunded.id);
  await checkRefundEffects(refunded.id,['create-refund'],['accounting.customer_refund.posted']);
  assert.equal(await balance(),0);
  const reversalPath='/api/customer-refunds/'+refunded.id+'/reverse';
  const reversalPayload={reason:'Kiểm thử đảo hoàn tiền',reversedAt:'2026-12-06T06:00:00Z'};
  const reversalKey=key('refund-reverse');
  const reversed=await api(reversalPath,{payload:reversalPayload,status:200,requestKey:reversalKey});
  assert.equal(reversed.status,'reversed');
  assert.equal((await api(reversalPath,{payload:reversalPayload,status:200,requestKey:reversalKey})).reversalId,reversed.reversalId);
  await checkRefundEffects(refunded.id,['create-refund','reverse-refund'],['accounting.customer_refund.posted','accounting.customer_refund.reversed']);
  assert.equal(await balance(),-creditAmount);
  const restored=await api('/api/customer-refunds',{payload:refundPayload});
  assert.notEqual(restored.id,refunded.id);
  await checkRefundEffects(restored.id,['create-refund'],['accounting.customer_refund.posted']);
  assert.equal(await balance(),0);
  await checkStock(145,9);

  // Both cost projectors must resolve existing trip receipt links. The
  // movement was posted by the real trip service without new metadata.
  const tripMovement=(await pool.query(
    "SELECT line.id,line.metadata FROM logistics.trip_return_receipt_lines returned JOIN inventory.inventory_movement_lines line ON line.installation_id=returned.installation_id AND line.id=returned.inventory_movement_line_id WHERE returned.installation_id=$1 AND returned.receipt_id=$2",
    [installationId,returned.receiptId])).rows;
  assert.equal(tripMovement.length,1);
  assert.equal(tripMovement[0].metadata.originalInventoryMovementLineId,undefined);
  const salesRevenue=receivableLines.reduce((sum,row)=>sum+Number(row.gross_amount)-Number(row.discount_amount),0);
  const returnRevenue=(Number(carton.lineSubtotal)-Number(carton.discountAmount))/4;
  const netRevenue=salesRevenue-returnRevenue;
  const expectedCogs=34000; // (77 - 30 - 15) milk × 1000 + one tea × 2000
  for(const projector of [rebuildCosting,rebuildOpenCosting]){
    const rebuilt=await rebuild(projector);
    assert.equal(rebuilt.run.anomalyCount,0,JSON.stringify(rebuilt.run));
    const facts=(await pool.query(
      "SELECT id,inventory_movement_line_id,source_cost_type,unit_cost,value_delta,metadata FROM inventory.inventory_cost_facts WHERE installation_id=$1 AND rebuild_run_id=$2",
      [installationId,rebuilt.run.id])).rows;
    const original=facts.find(row=>row.inventory_movement_line_id===issueLine.inventory_movement_line_id);
    const returnedCost=facts.find(row=>row.inventory_movement_line_id===tripMovement[0].id);
    assert.ok(original&&returnedCost);
    assert.equal(Number(original.unit_cost),1000);
    assert.equal(returnedCost.source_cost_type,'ORIGINAL_ISSUE_COST');
    assert.equal(returnedCost.metadata.originalCostFactId,original.id);
    assert.equal(Number(returnedCost.unit_cost),1000);
    assert.equal(Number(returnedCost.value_delta),30000);
    const customerReturnCost=facts.find(row=>row.inventory_movement_line_id===received.lines[0].receiptInventoryMovementLineId);
    assert.equal(Number(customerReturnCost.value_delta),15000);
    assert.equal(customerReturnCost.metadata.originalCostFactId,original.id);
    const report=await grossMarginReport(pool,costContext(),reportFilters,[warehouseId]);
    assert.deepEqual(report.exceptions,[],JSON.stringify(report.exceptions));
    assert.equal(Number(report.summary.netRevenueVnd),netRevenue);
    assert.equal(Number(report.summary.cogsVnd),expectedCogs);
    assert.equal(Number(report.summary.grossMarginVnd),netRevenue-expectedCogs);
    // Check both sides independently: unsold trip stock reduces original
    // sale cost without a second revenue entry, and a later customer return
    // is recognized on the return credit day.
    const saleDay=await grossMarginReport(pool,costContext(),{...reportFilters,to:'2026-12-05'},[warehouseId]);
    const returnDay=await grossMarginReport(pool,costContext(),{...reportFilters,from:'2026-12-06'},[warehouseId]);
    assert.deepEqual(saleDay.exceptions,[],JSON.stringify(saleDay.exceptions));
    assert.deepEqual(returnDay.exceptions,[],JSON.stringify(returnDay.exceptions));
    assert.equal(Number(saleDay.summary.netRevenueVnd),salesRevenue);
    assert.equal(Number(saleDay.summary.cogsVnd),49000);
    assert.equal(Number(returnDay.summary.netRevenueVnd),-returnRevenue);
    assert.equal(Number(returnDay.summary.cogsVnd),-15000);
    assert.equal(returnDay.lines.length,1);
    assert.equal(returnDay.lines[0].accountingDocumentId,credit[0].id);
    const selection=normalizeGrossMarginReportingExportSelection({dimension:'lines',format:'csv',columns:['documentNumber','sku','netRevenue','cogs']});
    const exported=await createGrossMarginReportingExport(pool,{requestContext:costContext(),filters:reportFilters,warehouseIds:[warehouseId],selection});
    try{assert.equal(exported.rowCount,5);assert.ok(exported.size>0);}finally{await exported.cleanup();}
  }
}

test('combo commercial facts reconcile integer unit-price rounding, tax and overflow',()=>{
  const a={ok:true,taxBasis:'INCLUSIVE',basisTotalMinor:'10',lines:[{variantId:'a',quantity:'3',allocatedBasisMinor:'10'}]};
  const inclusive=service.buildComboCommercialFacts(a,'10');
  assert.equal(inclusive.ok,true);
  assert.equal(inclusive.lines[0].unitPriceMinor,'4');
  assert.equal(inclusive.lines[0].roundingDiscountMinor,'2');
  assert.equal(inclusive.totals.total,'10');
  const exclusive=service.buildComboCommercialFacts({...a,taxBasis:'EXCLUSIVE'},'10');
  assert.equal(exclusive.ok,true);
  assert.equal(exclusive.totals.total,'11');
  assert.equal(service.buildComboCommercialFacts({...a,taxBasis:'EXCLUSIVE',basisTotalMinor:'99999999999999',lines:[{variantId:'a',quantity:'1',allocatedBasisMinor:'99999999999999'}]},'10').code,'COMBO_MONEY_OVERFLOW');
});

test('combo foundation: real migrations, authenticated CRUD, price scopes and expiry, snapshots, stock and legacy isolation',async()=>{
  const config=loadConfig({NODE_ENV:'test',HOST:'127.0.0.1',PORT:'3199',INSTALLATION_ID:'combo-'+randomUUID(),
    DATABASE_URL:process.env.TEST_DATABASE_URL||process.env.DATABASE_URL||'postgresql://user:password@127.0.0.1:5432/npp_platform',
    DATABASE_SSL_MODE:'disable',BACKEND_API_TOKEN:'test-token-0123456789abcdef',CORE_BOOTSTRAP_ACTOR_ID:'test:bootstrap',CORS_ORIGINS:'http://127.0.0.1:3003'});
  const pool=getPool(config);
  const installationId=config.installationId;
  let server;
  try{
    await runMigrations(pool,CORE_API_MIGRATIONS);
    assert.ok(CORE_API_MIGRATIONS.some(row=>row.id==='171_product_combo_foundation'));
    const verified=await migrationVerifyWithAdapter(pool);
    assert.equal(verified.verified,true,verified.issues.join(', '));
    const f=await seed(pool,installationId);
    // Use the actual storage adapter with an isolated in-memory S3 transport.
    // No credential, bucket, or network connection from production is used.
    const objects=new Map();
    const imageCalls=[];
    let corruptHead=false;
    const storage=createSharedComboImageStorage({
      r2Enabled:true,r2Endpoint:'https://r2.test.invalid',r2Region:'auto',r2Bucket:'combo-test',
      r2AccessKeyId:'test-only',r2SecretAccessKey:'test-only',r2PresignedUrlMaxSeconds:300,
      r2MaxObjectBytes:4*1024*1024,r2PublicBaseUrl:'https://assets.test.invalid',
    },{client:{async send(command){
      const {Key,Body,ContentType,Metadata}=command.input;
      const kind=command.constructor.name;
      imageCalls.push({kind,key:Key});
      assert.equal(command.input.Bucket,'combo-test');
      if(kind==='PutObjectCommand'){
        objects.set(Key,{Body:Buffer.from(Body),ContentType,Metadata});return {};
      }
      if(kind==='DeleteObjectCommand'){objects.delete(Key);return {};}
      if(kind==='HeadObjectCommand'){
        const object=objects.get(Key);
        if(!object)throw Object.assign(new Error('NotFound'),{name:'NotFound',$metadata:{httpStatusCode:404}});
        return {ContentLength:object.Body.length,ContentType:object.ContentType,
          Metadata:corruptHead?{sha256:'0'.repeat(64)}:object.Metadata};
      }
      throw new Error('Unexpected storage operation '+kind);
    }}});
    server=await startServer({config,comboImageStorageFactory:()=>storage});
    const root='http://127.0.0.1:'+server.address().port+'/api/products/combos';
    async function request(path,method='GET',body,key='combo-'+randomUUID(),authenticated=true){
      const headers={'Content-Type':'application/json'};
      if(authenticated)headers.Authorization='Bearer '+config.backendApiToken;
      if(key!==null)headers['Idempotency-Key']=key;
      const response=await fetch(root+path,{method,headers,...(body===undefined?{}:{body:JSON.stringify(body)})});
      return {status:response.status,json:await response.json()};
    }
    assert.equal((await request('','GET',undefined,null,false)).status,401);
    assert.equal((await request('','POST',definition(f,'NO-KEY'),null)).status,400);
    assert.equal((await request('','POST',definition(f,'MILK-EA'))).status,409);
    assert.equal((await request('','POST',definition(f,'BAR-CONFLICT',{barcode:'TEST-BAR'}))).status,409);
    assert.equal((await request('','POST',definition(f,'FRACTION',{components:[{variantId:f.base,quantityPerBundle:'0.5'}]}))).status,400);

    const duplicates=await Promise.all([request('','POST',definition(f,'RACE')),request('','POST',definition(f,'RACE'))]);
    assert.deepEqual(duplicates.map(r=>r.status).sort(),[201,409]);

    // Different SKU columns, swapped barcode claims: one winner, one
    // controlled conflict, never a deadlock/503 or half-created definition.
    const swapped=await Promise.all([
      request('','POST',definition(f,'SWAP-A',{barcode:'SWAP-B'})),
      request('','POST',definition(f,'SWAP-B',{barcode:'SWAP-A'})),
    ]);
    assert.deepEqual(swapped.map(row=>row.status).sort(),[201,409]);
    assert.equal((await pool.query("SELECT count(*)::int n FROM shared.product_combos WHERE installation_id=$1 AND sku IN ('SWAP-A','SWAP-B')",[installationId])).rows[0].n,1);
    // The old product importer claims product codes followed by variant SKUs.
    // Crossed identifiers are legal ordinary PRODUCT claims; both imports
    // must succeed even when their transactions overlap.
    const importPayload=(code,sku)=>({products:[{
      code,name:code,isCatalogVisible:true,isOrderable:false,isActive:true,
      variants:[{sku,name:sku,variantKind:'BASE',isInventoryBase:true,isSellable:true,isCatalogVisible:true,isActive:true}],
    }]});
    const importRequest=async(body)=>{
      const response=await fetch('http://127.0.0.1:'+server.address().port+'/api/products/import',{
        method:'POST',headers:{Authorization:'Bearer '+config.backendApiToken,'Content-Type':'application/json','Idempotency-Key':'import-'+randomUUID()},
        body:JSON.stringify(body),
      });
      return {status:response.status,json:await response.json()};
    };
    const crossedImports=await Promise.all([
      importRequest(importPayload('IMPORT-CROSS-A','IMPORT-CROSS-B')),
      importRequest(importPayload('IMPORT-CROSS-B','IMPORT-CROSS-A')),
    ]);
    assert.deepEqual(crossedImports.map(row=>row.status),[201,201],JSON.stringify(crossedImports));
    const imported=await pool.query("SELECT count(*)::int n FROM shared.products WHERE installation_id=$1 AND code IN ('IMPORT-CROSS-A','IMPORT-CROSS-B')",[installationId]);
    assert.equal(imported.rows[0].n,2);
    const componentSearch=await request('/components?limit=200','GET');
    assert.equal(componentSearch.status,200,JSON.stringify(componentSearch.json));
    const eligibleIds=componentSearch.json.data.map(row=>row.variantId);
    for (const id of [f.pack,f.base,f.tea]) assert.ok(eligibleIds.includes(id));
    assert.equal((await request('/components?limit=0','GET')).status,400);
    const exactComponent=await request('/components?search=MILK-CT','GET');
    assert.equal(exactComponent.status,200);
    assert.deepEqual(exactComponent.json.data.map(row=>row.variantId),[f.pack]);
    const ids=[];
    for(const [i,price] of ['4190000','4290000','7090000'].entries()){
      const payload=definition(f,'COMBO'+(i+1)),key='create-'+randomUUID();
      const created=await request('','POST',payload,key);
      assert.equal(created.status,201,JSON.stringify(created.json));
      const combo=created.json.data;
      assert.equal(combo.kind,'COMBO');
      assert.equal(combo.isInventoryManaged,false);
      const replay=await request('','POST',payload,key);
      assert.equal(replay.status,201);
      assert.equal(replay.json.data.id,combo.id);
      ids.push(combo.id);
      const priceRule=await request('/'+combo.id+'/prices','POST',{priceListId:f.priceList,adjustmentType:'FIXED_PRICE',amountMinor:price,effectiveFrom:START,effectiveTo:END});
      assert.equal(priceRule.status,201,JSON.stringify(priceRule.json));
      const ctx=context(installationId,[f.warehouseId,f.warehouse2Id]);
      const quote=async(priceAt,channelId=f.channel,customerId=f.customer,warehouseId=f.warehouseId)=>service.previewCombo(pool,{requestContext:ctx,id:combo.id,payload:{warehouseId,bundleCount:'1',channelId,customerId,priceAt}});
      const during=await quote(DURING);
      assert.equal(during.ok,true,JSON.stringify(during));
      assert.equal(during.preview.basisTotalMinor,price);
      assert.equal(during.preview.totals.total,price);
      assert.equal(during.preview.availableBundles,'0');
      const otherChannel=await quote(START,f.channel2,null);
      assert.equal(otherChannel.preview.basisTotalMinor,price);
      assert.equal((await quote(BEFORE)).code,'BASE_PRICE_NOT_FOUND');
      assert.equal((await quote(END)).code,'BASE_PRICE_NOT_FOUND');
    }
    // Lot D read-only Retail preview: use the system channel and server clock,
    // keep the representative identity out of the ordinary SKU catalog.
    const savedLotD = process.env.NPP_COMBO_LOT_D_PREVIEW;
    const retailClient = await pool.connect();
    try {
      await retailClient.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
      const retailCtx = { ...context(installationId, [f.warehouseId]), sourceApp: 'retail-web' };
      const args = { requestContext: retailCtx, comboId: ids[0], payload: {
        warehouseId: f.warehouseId, bundleCount: '1', customerId: f.customer,
      } };
      process.env.NPP_COMBO_LOT_D_PREVIEW = 'false';
      assert.equal((await retailCombos.previewRetailCombo(retailClient, args)).code, 'COMBO_PREVIEW_DISABLED');
      process.env.NPP_COMBO_LOT_D_PREVIEW = 'true';
      assert.equal((await retailCombos.previewRetailCombo(retailClient, {
        ...args, requestContext: { ...retailCtx, sourceApp: 'npp-operations-web' },
      })).code, 'COMBO_PREVIEW_DISABLED');
      assert.equal((await retailCombos.searchRetailCombos(retailClient, {
        requestContext: { ...retailCtx, permissions: [] },
      })).code, 'FORBIDDEN');
      const retailChannel = await ensureSystemSalesChannel(retailClient, {
        installationId, code: 'RETAIL', name: 'Retail', description: 'Kiểm thử', actorId: ACTOR,
      });
      const scopedList = await pricing.createPriceList(retailClient, {
        installationId, payload: { code: 'COMBO-D-RETAIL', name: 'Giá Retail', listType: 'CHANNEL', channelId: retailChannel.id }, createdBy: ACTOR,
      });
      assert.equal(scopedList.ok, true, JSON.stringify(scopedList));
      const rule = await service.createComboPriceItem(retailClient, {
        installationId, id: ids[0], actorId: ACTOR, payload: {
          priceListId: scopedList.priceList.id, adjustmentType: 'FIXED_PRICE', amountMinor: '4050000',
          effectiveFrom: START, effectiveTo: END,
        },
      });
      assert.equal(rule.ok, true, JSON.stringify(rule));
      const inactive = await service.createCombo(retailClient, {
        installationId, actorId: ACTOR, payload: definition(f, 'COMBO1-OFF', { isActive: false }),
      });
      assert.equal(inactive.ok, true, JSON.stringify(inactive));
      const found = await retailCombos.searchRetailCombos(retailClient, {
        requestContext: retailCtx, search: 'BAR-COMBO1',
      });
      assert.equal(found.ok, true, JSON.stringify(found));
      assert.deepEqual(found.combos.map(row => [row.kind, row.comboId]), [['COMBO', ids[0]]]);
      assert.ok(found.combos.every(row => !Object.hasOwn(row, 'variantId') && !Object.hasOwn(row, 'installationId')));
      const quote = await retailCombos.previewRetailCombo(retailClient, args);
      assert.equal(quote.ok, true, JSON.stringify(quote));
      assert.equal(quote.preview.channelId, retailChannel.id);
      assert.equal(quote.preview.finalUnitPriceMinor, '4050000');
      assert.equal(quote.preview.totals.total, '4050000');
      assert.equal(quote.preview.availableBundles, '0');
      const canonical = await service.previewCombo(retailClient, {
        requestContext: retailCtx, id: ids[0], payload: { ...args.payload, channelId: retailChannel.id },
      });
      assert.equal(quote.preview.fingerprint, canonical.preview.fingerprint);
      assert.equal((await retailCombos.previewRetailCombo(retailClient, {
        ...args, payload: { ...args.payload, warehouseId: f.warehouse2Id },
      })).code, 'WAREHOUSE_SCOPE_DENIED');
      for (const extra of [{ channelId: f.channel }, { priceAt: DURING }, { amountMinor: '1' }, { customerGroupId: randomUUID() }]) {
        assert.equal((await retailCombos.previewRetailCombo(retailClient, {
          ...args, payload: { ...args.payload, ...extra },
        })).code, 'INVALID_COMBO_PREVIEW');
      }
      assert.equal((await retailCombos.previewRetailCombo(retailClient, {
        ...args, requestContext: { ...retailCtx, receivedAt: END },
      })).code, 'BASE_PRICE_NOT_FOUND');
      assert.equal((await retailCombos.previewRetailCombo(retailClient, {
        ...args, comboId: inactive.combo.id,
      })).code, 'COMBO_NOT_PRICEABLE');
      const isolated = await retailCombos.searchRetailCombos(retailClient, {
        requestContext: { ...retailCtx, installationId: installationId + '-other' }, search: 'COMBO1',
      });
      assert.deepEqual(isolated.combos, []);

      // Save through the canonical entry normalizer and sales order service.
      // This transaction is rolled back with the Retail-specific price fixture.
      const retailOrderCtx = {
        ...retailCtx, roles: [],
        permissions: [...retailCtx.permissions, PERMISSIONS.coreSalesOrderRead,
          PERMISSIONS.coreSalesOrderCreate, PERMISSIONS.coreSalesOrderUpdateDraft, PERMISSIONS.coreSalesOrderConfirm],
      };
      const selection = { comboId: ids[0], bundleCount: '1', expectedFingerprint: quote.preview.fingerprint };
      const looseLine = { variantId: f.pack, quantity: '1', taxMode: 'INCLUSIVE', taxRate: '10' };
      const draftInput = {
        sourceType: 'MANUAL', customerMode: 'EXISTING', customerId: f.customer,
        warehouseId: f.warehouseId, currency: 'VND', priceSelectionMode: 'STANDARD',
        deliveryMode: 'PICKUP', collectionPolicy: 'PREPAID', lines: [looseLine], comboGroups: [selection],
      };
      const normalized = await normalizeSalesOrderEntryPayload(retailClient, { requestContext: retailOrderCtx, payload: draftInput });
      assert.equal(normalized.ok, true, JSON.stringify(normalized));
      assert.equal(normalized.payload.salesChannelId, retailChannel.id);
      const create = (payload, requestContext = retailOrderCtx) =>
        orders.createSalesOrder(retailClient, { requestContext, payload });
      assert.equal((await create({ ...normalized.payload, salesChannelId: f.channel })).code, 'COMBO_RETAIL_CHANNEL_MISMATCH');
      assert.equal((await create({ ...normalized.payload, comboGroups: [{ ...selection, amountMinor: '1' }] })).code, 'INVALID_COMBO_GROUP');
      assert.equal((await create({ ...normalized.payload, comboGroups: [{ ...selection, expectedFingerprint: '0'.repeat(64) }] })).code, 'COMBO_PRICE_CHANGED');
      process.env.NPP_COMBO_LOT_D_PREVIEW = 'false';
      assert.equal((await create(normalized.payload)).code, 'COMBO_DRAFT_FORBIDDEN');
      process.env.NPP_COMBO_LOT_D_PREVIEW = 'true';

      const created = await create(normalized.payload);
      assert.equal(created.ok, true, JSON.stringify(created));
      const orderId = created.salesOrder.id;
      const stored = created.salesOrder.versions.find(row => row.status === 'draft');
      assert.equal(Number(stored.total), 4470000);
      assert.equal(stored.comboGroups.length, 1);
      assert.equal(stored.lines.length, 4);
      assert.equal(new Set(stored.lines.map(row => row.id)).size, 4);
      assert.equal(stored.lines.filter(row => row.variantId === f.pack).length, 2);
      assert.equal(stored.comboGroups[0].fingerprint, quote.preview.fingerprint);
      assert.equal(stored.comboGroups[0].basisTotalMinor, '4050000');
      const group = stored.comboGroups[0];
      const memberIds = new Set(group.components.map(row => row.lineId));
      const ordinary = stored.lines.find(row => !memberIds.has(row.id));
      assert.equal(ordinary.variantId, f.pack);
      const read = await orders.getSalesOrder(retailClient, { requestContext: retailOrderCtx, id: orderId });
      assert.equal(read.ok, true, JSON.stringify(read));
      assert.deepEqual(read.salesOrder.versions.find(row => row.status === 'draft').comboGroups, stored.comboGroups);
      const { comboGroups: _groups, ...oldEditorInput } = normalized.payload;
      const update = (payload, requestContext = retailOrderCtx) =>
        orders.updateSalesOrderDraft(retailClient, { requestContext, id: orderId, payload });
      const unchanged = {
        ...oldEditorInput, expectedRevision: stored.revision,
        lines: [{ ...looseLine, sourceLineId: ordinary.id }],
      };
      assert.equal((await update(unchanged)).code, 'COMBO_GROUPS_REQUIRED');
      const savedSelection = { ...selection, sourceGroupId: group.groupId };
      assert.equal((await update({
        ...unchanged, lines: [{ ...looseLine, sourceLineId: group.components[0].lineId }],
        comboGroups: [savedSelection],
      })).code, 'COMBO_COMPONENT_EDIT_FORBIDDEN');
      const expiredCtx = { ...retailOrderCtx, receivedAt: END };
      const preserved = await update({ ...unchanged, comboGroups: [savedSelection] }, expiredCtx);
      assert.equal(preserved.ok, true, JSON.stringify(preserved));
      const preservedVersion = preserved.salesOrder.versions.find(row => row.status === 'draft');
      assert.equal(Number(preservedVersion.total), 4470000);
      assert.equal(preservedVersion.comboGroups[0].groupId, group.groupId);
      assert.equal(preservedVersion.comboGroups[0].fingerprint, group.fingerprint);
      assert.equal((await update({
        ...unchanged, expectedRevision: preservedVersion.revision,
        lines: [{ ...looseLine, sourceLineId: preservedVersion.lines.find(row => row.lineNumber === 1).id }],
        comboGroups: [{ ...savedSelection, bundleCount: '2' }],
      }, expiredCtx)).code, 'BASE_PRICE_NOT_FOUND');
      assert.equal((await orders.confirmSalesOrder(retailClient, {
        requestContext: retailOrderCtx, id: orderId, idempotencyKey: 'combo-retail-confirm-' + randomUUID(),
      })).code, 'COMBO_CONFIRM_LOCKED');
      const persisted = await orders.getSalesOrder(retailClient, { requestContext: retailOrderCtx, id: orderId });
      assert.equal(persisted.salesOrder.status, 'draft');
      assert.equal(Number(persisted.salesOrder.versions.find(row => row.status === 'draft').total), 4470000);
    } finally {
      if (savedLotD === undefined) delete process.env.NPP_COMBO_LOT_D_PREVIEW;
      else process.env.NPP_COMBO_LOT_D_PREVIEW = savedLotD;
      await retailClient.query('ROLLBACK');
      retailClient.release();
    }

    // Lot B draft integration: all three configured price points, overlapping
    // physical SKU, independent groups, document discount and historic prices.
    let lotCOrderId;
    const previousPreviewFlag=process.env.NPP_COMBO_LOT_B_PREVIEW;
    process.env.NPP_COMBO_LOT_B_PREVIEW='true';
    const draftCtx={...context(installationId,[f.warehouseId,f.warehouse2Id]),sourceApp:'npp-operations-web',roles:['bootstrap'],
      permissions:[...context(installationId,[]).permissions,PERMISSIONS.coreSalesOrderRead,PERMISSIONS.coreSalesOrderCreate,PERMISSIONS.coreSalesOrderUpdateDraft,PERMISSIONS.coreSalesOrderConfirm]};
    const transact=async action=>{
      const client=await pool.connect();
      try{
        await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
        const result=await action(client);
        await client.query(result.ok?'COMMIT':'ROLLBACK');
        return result;
      }catch(error){await client.query('ROLLBACK');throw error;}finally{client.release();}
    };
    try {
      const header={sourceType:'MANUAL',customerMode:'EXISTING',customerId:f.customer,warehouseId:f.warehouseId,
        salesChannelId:f.channel,currency:'VND',priceSelectionMode:'STANDARD',deliveryMode:'PICKUP',collectionPolicy:'PREPAID'};
      const getQuote=async(id,bundleCount,at=START)=>{
        const result=await service.previewCombo(pool,{requestContext:draftCtx,id,payload:{warehouseId:f.warehouseId,channelId:f.channel,customerId:f.customer,bundleCount,priceAt:at}});
        assert.equal(result.ok,true,JSON.stringify(result));
        return {comboId:id,bundleCount,expectedFingerprint:result.preview.fingerprint};
      };
      const selections=await Promise.all(ids.map((comboId,i)=>getQuote(comboId,i===1?'2':'1')));
      assert.equal((await getQuote(ids[0],'1',DURING)).expectedFingerprint,selections[0].expectedFingerprint);
      const ordinary={variantId:f.pack,quantity:'1',taxMode:'INCLUSIVE',taxRate:'10'};
      const payload={...header,lines:[ordinary],comboGroups:selections};
      const denied=await transact(client=>orders.createSalesOrder(client,{requestContext:{...draftCtx,sourceApp:'retail-web',roles:[]},payload}));
      assert.equal(denied.code,'COMBO_DRAFT_FORBIDDEN');
      const forged=await transact(client=>orders.createSalesOrder(client,{requestContext:draftCtx,payload:{...payload,comboGroups:[{...selections[0],amountMinor:'1'}]}}));
      assert.equal(forged.code,'INVALID_COMBO_GROUP');
      const stale=await transact(client=>orders.createSalesOrder(client,{requestContext:draftCtx,payload:{...payload,comboGroups:[{...selections[0],expectedFingerprint:'0'.repeat(64)}]}}));
      assert.equal(stale.code,'COMBO_PRICE_CHANGED');
      const created=await transact(client=>orders.createSalesOrder(client,{requestContext:draftCtx,payload}));
      assert.equal(created.ok,true,JSON.stringify(created));
      const orderId=created.salesOrder.id;
      const version=created.salesOrder.versions.find(row=>row.status==='draft');
      assert.equal(version.lines.length,10);
      assert.equal(new Set(version.lines.map(row=>row.id)).size,10);
      assert.equal(version.lines.filter(row=>row.variantId===f.pack).length,4);
      assert.equal(version.comboGroups.length,3);
      assert.equal(new Set(version.comboGroups.map(row=>row.groupId)).size,3);
      assert.deepEqual(version.comboGroups.map(row=>row.basisTotalMinor),['4190000','8580000','7090000']);
      assert.equal(Number(version.total),20280000);
      assert.ok(version.lines.every(row=>row.priceSource==='PRICE_ENGINE'));
      const locked=await transact(client=>orders.confirmSalesOrder(client,{requestContext:draftCtx,id:orderId,idempotencyKey:'combo-confirm-'+randomUUID()}));
      assert.equal(locked.code,'COMBO_CONFIRM_LOCKED');
      const read=await orders.getSalesOrder(pool,{requestContext:draftCtx,id:orderId});
      const stored=read.salesOrder.versions.find(row=>row.status==='draft');
      assert.equal(Number(stored.total),20280000);
      const saveGroups=stored.comboGroups.map(group=>({sourceGroupId:group.groupId,comboId:group.comboId,bundleCount:group.bundleCount,expectedFingerprint:group.fingerprint}));
      const loose=stored.lines.find(row=>row.lineNumber===1);
      const next={...header,expectedRevision:stored.revision,lines:[{...ordinary,sourceLineId:loose.id}]};
      const oldEditor=await transact(client=>orders.updateSalesOrderDraft(client,{requestContext:draftCtx,id:orderId,payload:next}));
      assert.equal(oldEditor.code,'COMBO_GROUPS_REQUIRED');
      const member=stored.comboGroups[0].components[0];
      const split=await transact(client=>orders.updateSalesOrderDraft(client,{requestContext:draftCtx,id:orderId,payload:{...next,lines:[{...ordinary,sourceLineId:member.lineId}],comboGroups:saveGroups}}));
      assert.equal(split.code,'COMBO_COMPONENT_EDIT_FORBIDDEN');
      const resizedSelection=await getQuote(ids[0],'2');
      const resized=await transact(client=>orders.updateSalesOrderDraft(client,{requestContext:draftCtx,id:orderId,payload:{...next,comboGroups:[{...saveGroups[0],...resizedSelection},saveGroups[1]]}}));
      assert.equal(resized.ok,true,JSON.stringify(resized));
      const changed=resized.salesOrder.versions.find(row=>row.status==='draft');
      assert.equal(changed.comboGroups.length,2);
      assert.equal(changed.comboGroups[0].groupId,stored.comboGroups[0].groupId);
      assert.equal(Number(changed.total),17380000);
      const savedGroups=changed.comboGroups.map(group=>({sourceGroupId:group.groupId,comboId:group.comboId,bundleCount:group.bundleCount,expectedFingerprint:group.fingerprint}));
      const changedLoose=changed.lines.find(row=>row.lineNumber===1);
      const expiredContext={...draftCtx,receivedAt:END};
      const preserved=await transact(client=>orders.updateSalesOrderDraft(client,{requestContext:expiredContext,id:orderId,payload:{...header,expectedRevision:changed.revision,
        lines:[{...ordinary,sourceLineId:changedLoose.id}],comboGroups:savedGroups}}));
      assert.equal(preserved.ok,true,JSON.stringify(preserved));
      assert.equal(Number(preserved.salesOrder.versions.find(row=>row.status==='draft').total),17380000);
      const demand=await pool.query("SELECT count(*)::int n FROM sales.sales_orders WHERE installation_id=$1 AND id=$2 AND status='confirmed'",[installationId,orderId]);
      assert.equal(demand.rows[0].n,0);
      lotCOrderId=orderId;
    } finally {
      if(previousPreviewFlag===undefined)delete process.env.NPP_COMBO_LOT_B_PREVIEW;
      else process.env.NPP_COMBO_LOT_B_PREVIEW=previousPreviewFlag;
    }
    const id=ids[0];
    assert.equal((await service.getCombo(pool,{installationId:installationId+'-other',id})).code,'COMBO_NOT_FOUND');
    assert.equal((await pricing.resolvePrice(pool,{installationId,payload:{variantId:id,priceAt:START,quantity:'1'}})).code,'VARIANT_NOT_FOUND');
    assert.equal((await pool.query('SELECT count(*)::int n FROM shared.product_variants WHERE installation_id=$1 AND id=$2',[installationId,id])).rows[0].n,0);
    assert.equal((await pool.query('SELECT count(*)::int n FROM shared.price_list_items WHERE installation_id=$1 AND variant_id=$2',[installationId,id])).rows[0].n,0);
    // Collision is protected in both directions, including direct old imports.
    await assert.rejects(pool.query("INSERT INTO shared.product_barcodes (id,installation_id,variant_id,barcode,normalized_barcode,barcode_type,is_active,created_by,updated_by) VALUES ($1,$2,$3,'COMBO1','COMBO1','INTERNAL',true,$4,$4)",[randomUUID(),installationId,f.base,ACTOR]),e=>e.code==='23505');
    await assert.rejects(pool.query("UPDATE shared.product_variants SET sku='COMBO1' WHERE installation_id=$1 AND id=$2",[installationId,f.base]),e=>e.code==='23505');
    assert.equal((await request('','POST',definition(f,'NESTED',{components:[{variantId:id,quantityPerBundle:'1'}]}))).status,400);

    const scopedList=await pricing.createPriceList(pool,{installationId,payload:{code:'CH-SPECIAL',name:'Giá riêng',listType:'CHANNEL',channelId:f.channel},createdBy:ACTOR});
    assert.equal(scopedList.ok,true,JSON.stringify(scopedList));
    const ruleCollection='/'+id+'/prices';
    const ruleInput={priceListId:scopedList.priceList.id,adjustmentType:'FIXED_PRICE',amountMinor:'4100000',maxQuantity:'10',externalRuleCode:'COMBO-RULE-1'};
    for(const unsupported of [{sourceKind:'IMPORT'},{sourceKey:'IMPORT-KEY'},{comboId:ids[1]},{variantId:f.pack},{sourceMetadata:[]}]) {
      const rejected=await request(ruleCollection,'POST',{...ruleInput,...unsupported});
      assert.equal(rejected.status,400,JSON.stringify(rejected.json));
    }
    const scopedRule=await request(ruleCollection,'POST',{...ruleInput,note:'  Giá dành cho kênh  ',sourceMetadata:{reference:'owner-note',tags:['combo'],nested:{version:1}}});
    assert.equal(scopedRule.status,201,JSON.stringify(scopedRule.json));
    assert.equal(scopedRule.json.data.externalRuleCode,'COMBO-RULE-1');
    assert.equal(scopedRule.json.data.note,'Giá dành cho kênh');
    assert.deepEqual(scopedRule.json.data.sourceMetadata,{reference:'owner-note',tags:['combo'],nested:{version:1}});
    assert.equal(scopedRule.json.data.sourceKind,'ADMIN');
    assert.equal(scopedRule.json.data.sourceKey,null);
    const ctx=context(installationId,[f.warehouseId,f.warehouse2Id]);
    const quote=(warehouseId,channelId=f.channel,bundleCount='1')=>service.previewCombo(pool,{requestContext:ctx,id,payload:{warehouseId,bundleCount,channelId,customerId:f.customer,priceAt:START}});
    const scopedQuote=await quote(f.warehouseId);
    assert.equal(scopedQuote.preview.basisTotalMinor,'4100000');
    // Quantity bounds are inclusive, unlike the half-open effective time range.
    const atMaximum=await quote(f.warehouseId,f.channel,'10');
    assert.equal(atMaximum.ok,true,JSON.stringify(atMaximum));
    assert.equal(atMaximum.preview.basisTotalMinor,'41000000');
    const beyondMaximum=await quote(f.warehouseId,f.channel,'11');
    assert.equal(beyondMaximum.ok,true,JSON.stringify(beyondMaximum));
    assert.equal(beyondMaximum.preview.basisTotalMinor,'46090000');
    assert.ok(scopedQuote.preview.price.steps.some(step=>step.externalRuleCode==='COMBO-RULE-1'));
    assert.equal((await quote(f.warehouseId,f.channel2)).preview.basisTotalMinor,'4190000');
    const rulePath='/'+id+'/prices/'+scopedRule.json.data.id;
    const invalidMetadataPatch=await request(rulePath,'PATCH',{expectedRevision:'1',sourceMetadata:'not-an-object'});
    assert.equal(invalidMetadataPatch.status,400,JSON.stringify(invalidMetadataPatch.json));
    const invalidSourcePatch=await request(rulePath,'PATCH',{expectedRevision:'1',sourceKind:'CODE'});
    assert.equal(invalidSourcePatch.status,400,JSON.stringify(invalidSourcePatch.json));
    const editedRule=await request(rulePath,'PATCH',{expectedRevision:'1',externalRuleCode:'COMBO-RULE-2',note:'Ghi chú mới',sourceMetadata:{reference:'owner-note-2'}});
    assert.equal(editedRule.status,200,JSON.stringify(editedRule.json));
    assert.equal(editedRule.json.data.externalRuleCode,'COMBO-RULE-2');
    assert.equal(editedRule.json.data.note,'Ghi chú mới');
    assert.deepEqual(editedRule.json.data.sourceMetadata,{reference:'owner-note-2'});
    assert.ok((await quote(f.warehouseId)).preview.price.steps.some(step=>step.externalRuleCode==='COMBO-RULE-2'));
    const updatedRule=await request(rulePath,'PATCH',{expectedRevision:'2',isActive:false});
    assert.equal(updatedRule.status,200,JSON.stringify(updatedRule.json));
    assert.equal(updatedRule.json.data.externalRuleCode,'COMBO-RULE-2');
    assert.equal(updatedRule.json.data.note,'Ghi chú mới');
    assert.deepEqual(updatedRule.json.data.sourceMetadata,{reference:'owner-note-2'});
    const listedRules=await request(ruleCollection);
    assert.equal(listedRules.status,200,JSON.stringify(listedRules.json));
    const listedRule=listedRules.json.data.find(item=>item.id===scopedRule.json.data.id);
    assert.equal(listedRule.note,'Ghi chú mới');
    assert.deepEqual(listedRule.sourceMetadata,{reference:'owner-note-2'});
    const activatedRule=await request(rulePath,'PATCH',{expectedRevision:'3',isActive:true});
    assert.equal(activatedRule.status,200,JSON.stringify(activatedRule.json));
    assert.equal(activatedRule.json.data.externalRuleCode,'COMBO-RULE-2');
    assert.equal((await quote(f.warehouseId)).preview.basisTotalMinor,'4100000');
    const clearedRule=await request(rulePath,'PATCH',{expectedRevision:'4',isActive:false,note:null,sourceMetadata:null});
    assert.equal(clearedRule.status,200,JSON.stringify(clearedRule.json));
    assert.equal(clearedRule.json.data.note,null);
    assert.deepEqual(clearedRule.json.data.sourceMetadata,{});
    const persisted=await pool.query('SELECT note,source_metadata FROM shared.product_combo_price_items WHERE installation_id=$1 AND id=$2',[installationId,scopedRule.json.data.id]);
    assert.equal(persisted.rows[0].note,null);
    assert.deepEqual(persisted.rows[0].source_metadata,{});
    const ruleAudit=await pool.query("SELECT action, count(*)::int n FROM shared.core_audit_records WHERE installation_id=$1 AND resource_type='product_combo_price_item' AND resource_id=$2 GROUP BY action",[installationId,scopedRule.json.data.id]);
    assert.deepEqual(Object.fromEntries(ruleAudit.rows.map(row=>[row.action,row.n])),{create:1,update:1,deactivate:2,activate:1});
    assert.equal((await quote(f.warehouseId)).preview.basisTotalMinor,'4190000');
    const customerList=await pricing.createPriceList(pool,{installationId,payload:{code:'CUS-SPECIAL',name:'Giá khách riêng',listType:'CUSTOMER',customerId:f.customer},createdBy:ACTOR});
    assert.equal(customerList.ok,true,JSON.stringify(customerList));
    const customerRule=await request('/'+id+'/prices','POST',{priceListId:customerList.priceList.id,adjustmentType:'FIXED_PRICE',amountMinor:'4000000'});
    assert.equal(customerRule.status,201,JSON.stringify(customerRule.json));
    assert.equal((await quote(f.warehouseId,f.channel2)).preview.basisTotalMinor,'4000000');
    const noCustomer=await service.previewCombo(pool,{requestContext:ctx,id,payload:{warehouseId:f.warehouseId,bundleCount:'1',channelId:f.channel2,priceAt:START}});
    assert.equal(noCustomer.preview.basisTotalMinor,'4190000');
    assert.equal((await request('/'+id+'/prices/'+customerRule.json.data.id,'PATCH',{expectedRevision:'1',isActive:false})).status,200);
    await pool.query('UPDATE shared.product_variants SET conversion_to_base=6 WHERE installation_id=$1 AND id=$2',[installationId,f.pack]);
    assert.equal((await quote(f.warehouseId)).code,'COMBO_COMPONENT_CHANGED');
    await pool.query('UPDATE shared.product_variants SET conversion_to_base=12 WHERE installation_id=$1 AND id=$2',[installationId,f.pack]);
    const denied=await service.previewCombo(pool,{requestContext:context(installationId,[]),id,payload:{warehouseId:f.warehouseId,bundleCount:'1',priceAt:START}});
    assert.equal(denied.code,'WAREHOUSE_SCOPE_DENIED');

    // The real stock projector supplies on-hand quantities, not direct writes
    // to inventory_balances. Two sell units share the physical milk base.
    for(const baseVariantId of [f.base,f.tea]){
      const policy=await upsertInventoryTrackingPolicy(pool,{requestContext:ctx,payload:{baseVariantId,lotTrackingMode:'NONE',expiryTrackingMode:'NONE',locationRequired:true}});
      assert.equal(policy.ok,true,JSON.stringify(policy));
    }
    const movement=await executeInventoryPost({adapter:pool,requestContext:ctx,idempotencyKey:'opening-'+randomUUID(),payload:{
      movementType:'OPENING_BALANCE',sourceDomain:'INVENTORY',sourceDocumentType:'OPENING_BALANCE_IMPORT',sourceDocumentId:'opening-'+randomUUID(),documentDate:'2026-12-04',
      lines:[{warehouseId:f.warehouseId,locationId:f.locationId,sourceVariantId:f.pack,sourceQuantity:'10',direction:'IN'},
        {warehouseId:f.warehouseId,locationId:f.locationId,sourceVariantId:f.tea,sourceQuantity:'10',direction:'IN'}]}});
    assert.equal(movement.ok,true,JSON.stringify(movement));
    const quoted=await quote(f.warehouseId);
    assert.equal(quoted.ok,true,JSON.stringify(quoted));
    assert.equal(quoted.preview.availableBundles,'1');
    assert.equal(quoted.preview.sufficientStock,true);
    assert.equal((await quote(f.warehouseId,f.channel,'2')).preview.sufficientStock,false);
    assert.equal((await quote(f.warehouse2Id)).preview.availableBundles,'0');

    // Lot C: real confirmation, canonical hold and rollback. The existing
    // draft retains its two groups and expired allocation without repricing.
    const lotBFlag=process.env.NPP_COMBO_LOT_B_PREVIEW;
    const lotCFlag=process.env.NPP_COMBO_LOT_C_PREVIEW;
    const companyFlag=process.env.NPP_COMPANY_COMBO_SALES_ENABLED;
    try {
      // Exercise the actual Company release gate, not the earlier isolated
      // Lot B/C preview flags. Retail still has its own independent test gate.
      process.env.NPP_COMPANY_COMBO_SALES_ENABLED='true';
      process.env.NPP_COMBO_LOT_B_PREVIEW='false';
      process.env.NPP_COMBO_LOT_C_PREVIEW='false';
      const searchPayload={search:'COMBO1',warehouseId:f.warehouseId,channelId:f.channel,customerId:f.customer};
      const searchAt=receivedAt=>service.searchCompanyComboSales(pool,{requestContext:{...draftCtx,receivedAt},payload:searchPayload});
      const saleSearch=await searchAt(START);
      assert.equal(saleSearch.ok,true,JSON.stringify(saleSearch));
      const saleRow=saleSearch.combos.find(row=>row.comboId===ids[0]);
      assert.equal(saleRow?.priceMinor,'4190000');
      assert.equal(saleRow?.selectable,true);
      assert.equal(saleRow?.availableBundles,'1');
      for(const time of [BEFORE,END]){
        const result=await searchAt(time);
        assert.equal(result.ok,true,JSON.stringify(result));
        const row=result.combos.find(item=>item.comboId===ids[0]);
        assert.equal(row?.selectable,false);
        assert.equal(row?.priceMinor,null);
        assert.equal(row?.code,'BASE_PRICE_NOT_FOUND');
      }
      const denied=await service.searchCompanyComboSales(pool,{requestContext:{...draftCtx,scopes:{...draftCtx.scopes,warehouseIds:[]}},payload:searchPayload});
      assert.equal(denied.code,'WAREHOUSE_SCOPE_DENIED');
      const expiredContext={...draftCtx,receivedAt:END};
      const read=await orders.getSalesOrder(pool,{requestContext:expiredContext,id:lotCOrderId});
      const saved=read.salesOrder.versions.find(row=>row.status==='draft');
      const confirm=async(requestContext=expiredContext)=>transact(client=>orders.confirmSalesOrder(client,{
        requestContext,id:lotCOrderId,expectedRevision:read.salesOrder.revision,idempotencyKey:'lot-c-confirm-'+randomUUID(),
      }));
      const blocked=await confirm({...expiredContext,sourceApp:'retail-web',roles:[]});
      assert.equal(blocked.code,'COMBO_CONFIRM_LOCKED');
      await pool.query('UPDATE shared.sales_order_settings SET allow_backorder=false WHERE installation_id=$1',[installationId]);
      const insufficient=await confirm();
      assert.equal(insufficient.code,'SALES_ORDER_INSUFFICIENT_STOCK',JSON.stringify(insufficient));
      const afterFailure=await orders.getSalesOrder(pool,{requestContext:expiredContext,id:lotCOrderId});
      assert.equal(afterFailure.salesOrder.status,'draft');
      assert.equal(afterFailure.salesOrder.number,null);
      const demands=async(orderId)=>(await pool.query(
        "SELECT sales_order_line_id,base_variant_id,sales_variant_id,ordered_base_quantity,reserved_base_quantity,backordered_base_quantity FROM sales.sales_order_fulfillment_demands WHERE installation_id=$1 AND sales_order_id=$2 AND state='ACTIVE' ORDER BY line_number",
        [installationId,orderId])).rows;
      assert.deepEqual(await demands(lotCOrderId),[]);
      await pool.query('UPDATE shared.sales_order_settings SET allow_backorder=true WHERE installation_id=$1',[installationId]);
      const confirmed=await confirm();
      assert.equal(confirmed.ok,true,JSON.stringify(confirmed));
      assert.equal(confirmed.salesOrder.status,'confirmed');
      assert.ok(confirmed.salesOrder.number);
      const final=confirmed.salesOrder.versions.find(row=>row.status==='confirmed');
      assert.equal(Number(final.total),17380000);
      assert.deepEqual(final.comboGroups.map(row=>row.groupId),saved.comboGroups.map(row=>row.groupId));
      assert.deepEqual(final.lines.map(row=>row.id),saved.lines.map(row=>row.id));
      const held=await demands(lotCOrderId);
      assert.equal(held.length,7);
      assert.deepEqual(new Set(held.map(row=>row.sales_order_line_id)),new Set(saved.lines.map(row=>row.id)));
      const sum=(rows,key)=>rows.reduce((n,row)=>n+Number(row[key]),0);
      const milk=held.filter(row=>row.base_variant_id===f.base);
      const tea=held.filter(row=>row.base_variant_id===f.tea);
      assert.equal(sum(milk,'ordered_base_quantity'),272);
      assert.equal(sum(milk,'reserved_base_quantity'),120);
      assert.equal(sum(milk,'backordered_base_quantity'),152);
      assert.equal(sum(tea,'ordered_base_quantity'),4);
      assert.equal(sum(tea,'reserved_base_quantity'),4);
      assert.equal(sum(tea,'backordered_base_quantity'),0);
      assert.ok(held.every(row=>[f.pack,f.base,f.tea].includes(row.sales_variant_id)));
      assert.equal(confirmed.salesOrder.fulfillmentStatus,'partially_reserved');
      assert.equal(confirmed.salesOrder.fulfillment,null);
      const refreshed=await transact(client=>orders.getSalesOrder(client,{requestContext:expiredContext,id:lotCOrderId}));
      assert.equal(refreshed.ok,true,JSON.stringify(refreshed));
      assert.equal(refreshed.salesOrder.fulfillmentStatus,confirmed.salesOrder.fulfillmentStatus);
      assert.equal(refreshed.salesOrder.fulfillment,null);
      // Exercise the actual inbound projector and replenishment queue. Each
      // transaction rolls back its extra stock so later lifecycle assertions
      // continue to use the original 120 milk / 10 tea fixture.
      const comboLineIds=new Set(saved.comboGroups.flatMap(group=>group.components.map(component=>component.lineId)));
      const comboMilkHeld=async client=>Number((await client.query(
        "SELECT COALESCE(sum(reserved_base_quantity),0) AS held FROM sales.sales_order_fulfillment_demands WHERE installation_id=$1 AND sales_order_id=$2 AND state='ACTIVE' AND base_variant_id=$3 AND sales_order_line_id=ANY($4::uuid[])",
        [installationId,lotCOrderId,f.base,[...comboLineIds]])).rows[0].held);
      const expectedComboMilk=sum(milk.filter(row=>comboLineIds.has(row.sales_order_line_id)),'ordered_base_quantity');
      assert.ok(expectedComboMilk>sum(milk.filter(row=>comboLineIds.has(row.sales_order_line_id)),'reserved_base_quantity'));
      for(const tracked of [false,true]){
        const client=await pool.connect();
        try {
          await client.query('BEGIN');
          const before=await comboMilkHeld(client);
          let ineligibleLocation=f.locationId;
          if(tracked){
            const policy=await upsertInventoryTrackingPolicy(client,{requestContext:ctx,payload:{
              baseVariantId:f.base,lotTrackingMode:'REQUIRED',expiryTrackingMode:'REQUIRED',locationRequired:true,expectedVersion:1,
            }});
            assert.equal(policy.ok,true,JSON.stringify(policy));
          }else{
            ineligibleLocation=randomUUID();
            await client.query("INSERT INTO shared.warehouse_locations (id,installation_id,warehouse_id,code,name,location_type,is_active,created_by,updated_by) VALUES ($1,$2,$3,'QUARANTINE-REPLENISH','Kệ cách ly','quarantine',true,$4,$4)",[ineligibleLocation,installationId,f.warehouseId,ACTOR]);
          }
          const inbound=async(locationId,lot)=>postInventoryMovement(client,{requestContext:ctx,idempotencyKey:'combo-replenish-'+randomUUID(),payload:{
            movementType:'OPENING_BALANCE',sourceDomain:'INVENTORY',sourceDocumentType:'OPENING_BALANCE_IMPORT',sourceDocumentId:'combo-replenish-'+randomUUID(),documentDate:'2026-12-04',
            lines:[{warehouseId:f.warehouseId,locationId,sourceVariantId:f.base,sourceQuantity:'300',direction:'IN',...lot}],
          }});
          const rejectedStock=await inbound(ineligibleLocation,tracked?{lotCode:'EXPIRED-REPLENISH',expiryDate:'2000-01-01'}:{});
          assert.equal(rejectedStock.ok,true,JSON.stringify(rejectedStock));
          assert.equal(await comboMilkHeld(client),before,'ineligible inbound must not promote combo holds');
          const acceptedStock=await inbound(f.locationId,tracked?{lotCode:'VALID-REPLENISH',expiryDate:'2099-01-01'}:{});
          assert.equal(acceptedStock.ok,true,JSON.stringify(acceptedStock));
          assert.equal(await comboMilkHeld(client),expectedComboMilk,'eligible inbound promotes every waiting combo component without double-counting sibling holds');
        }finally{
          await client.query('ROLLBACK');
          client.release();
        }
      }
      const cancel=await transact(client=>orders.cancelSalesOrder(client,{
        requestContext:expiredContext,id:lotCOrderId,idempotencyKey:'lot-c-cancel-'+randomUUID(),payload:{reason:'Kiểm thử hoàn trả giữ hàng'},
      }));
      assert.equal(cancel.ok,true,JSON.stringify(cancel));
      assert.equal(cancel.salesOrder.status,'cancelled');
      assert.deepEqual(await demands(lotCOrderId),[]);
      assert.equal((await quote(f.warehouseId)).preview.availableBundles,'1');

      // Fully stocked path: one combo and a separate carton of the same SKU.
      await pool.query('UPDATE shared.sales_order_settings SET allow_backorder=false WHERE installation_id=$1',[installationId]);
      const fullQuote=await service.previewCombo(pool,{requestContext:draftCtx,id,payload:{
        warehouseId:f.warehouseId,bundleCount:'1',channelId:f.channel,customerId:f.customer,priceAt:START,
      }});
      assert.equal(fullQuote.ok,true,JSON.stringify(fullQuote));
      const fullPayload={
        sourceType:'MANUAL',customerMode:'EXISTING',customerId:f.customer,warehouseId:f.warehouseId,
        salesChannelId:f.channel,currency:'VND',priceSelectionMode:'STANDARD',deliveryMode:'PICKUP',collectionPolicy:'PREPAID',
        lines:[{variantId:f.pack,quantity:'1',taxMode:'INCLUSIVE',taxRate:'10'}],
        comboGroups:[{comboId:id,bundleCount:'1',expectedFingerprint:fullQuote.preview.fingerprint}],
      };
      const fullDraft=await transact(client=>orders.createSalesOrder(client,{requestContext:draftCtx,payload:fullPayload}));
      assert.equal(fullDraft.ok,true,JSON.stringify(fullDraft));
      const fullId=fullDraft.salesOrder.id;
      const full=await transact(async client=>{
        const result=await orders.confirmSalesOrder(client,{
          requestContext:draftCtx,id:fullId,idempotencyKey:'lot-c-full-'+randomUUID(),
        });
        assert.equal(result.ok,true,JSON.stringify(result));
        // Another transaction cannot modify product inventory policy or
        // any base/pack sibling while the confirmed demands are uncommitted.
        await assert.rejects(pool.query(
          'SELECT id FROM shared.products WHERE installation_id=$1 AND id=(SELECT product_id FROM shared.product_variants WHERE installation_id=$1 AND id=$2) FOR UPDATE NOWAIT',
          [installationId,f.pack],
        ),{code:'55P03'});
        for(const variantId of [f.base,f.pack,f.tea]){
          await assert.rejects(pool.query(
            'SELECT id FROM shared.product_variants WHERE installation_id=$1 AND id=$2 FOR UPDATE NOWAIT',
            [installationId,variantId],
          ),{code:'55P03'});
        }
        return result;
      });
      assert.equal(full.ok,true,JSON.stringify(full));
      assert.equal(full.salesOrder.fulfillmentStatus,'reserved');
      assert.equal(Number(full.salesOrder.versions.find(row=>row.status==='confirmed').total),4610000);
      const fullHeld=await demands(fullId);
      assert.equal(fullHeld.length,4);
      assert.equal(sum(fullHeld.filter(row=>row.base_variant_id===f.base),'reserved_base_quantity'),77);
      assert.equal(sum(fullHeld.filter(row=>row.base_variant_id===f.tea),'reserved_base_quantity'),1);
      assert.equal(sum(fullHeld,'backordered_base_quantity'),0);
      const fullCancelled=await transact(client=>orders.cancelSalesOrder(client,{
        requestContext:draftCtx,id:fullId,idempotencyKey:'lot-c-full-cancel-'+randomUUID(),payload:{reason:'Kiểm thử hủy giữ hàng đủ'},
      }));
      assert.equal(fullCancelled.ok,true,JSON.stringify(fullCancelled));
      assert.deepEqual(await demands(fullId),[]);
      assert.equal((await quote(f.warehouseId)).preview.availableBundles,'1');

      const pickupDraft=await transact(client=>orders.createSalesOrder(client,{requestContext:draftCtx,payload:fullPayload}));
      assert.equal(pickupDraft.ok,true,JSON.stringify(pickupDraft));
      const pickup=await transact(client=>orders.confirmSalesOrder(client,{
        requestContext:draftCtx,id:pickupDraft.salesOrder.id,idempotencyKey:'lot-c-pickup-'+randomUUID(),
      }));
      assert.equal(pickup.ok,true,JSON.stringify(pickup));
      await verifyComboPickupLifecycle({pool,config,server,f,order:pickup.salesOrder});
      assert.equal((await quote(f.warehouseId)).preview.availableBundles,'1');
      await verifyComboDirectLifecycle({pool,config,f,draftCtx,transact,comboId:id,fullPayload});
      await verifyComboTripLifecycle({pool,config,server,f,draftCtx,transact,fullPayload});
      process.env.NPP_COMBO_LOT_B_PREVIEW='true';
      process.env.NPP_COMBO_LOT_C_PREVIEW='true';
      await verifyRetailComboCheckout({pool,config,f,draftCtx,transact,comboId:id,fullPayload});
    } finally {
      if(lotBFlag===undefined)delete process.env.NPP_COMBO_LOT_B_PREVIEW; else process.env.NPP_COMBO_LOT_B_PREVIEW=lotBFlag;
      if(lotCFlag===undefined)delete process.env.NPP_COMBO_LOT_C_PREVIEW; else process.env.NPP_COMBO_LOT_C_PREVIEW=lotCFlag;
      if(companyFlag===undefined)delete process.env.NPP_COMPANY_COMBO_SALES_ENABLED; else process.env.NPP_COMPANY_COMBO_SALES_ENABLED=companyFlag;
      await pool.query('UPDATE shared.sales_order_settings SET allow_backorder=true WHERE installation_id=$1',[installationId]);
    }

    const changed=await request('/'+id,'PATCH',{expectedRevision:'1',name:'Combo đã sửa',components:[{variantId:f.pack,quantityPerBundle:'1'}]});
    assert.equal(changed.status,200,JSON.stringify(changed.json));
    assert.equal(changed.json.data.revision,'2');
    assert.equal((await request('/'+id,'PATCH',{expectedRevision:'1',name:'Cũ'})).status,409);
    const prior=await pool.query('SELECT count(*)::int n FROM shared.product_combo_components WHERE installation_id=$1 AND combo_id=$2 AND revision=1',[installationId,id]);
    assert.equal(prior.rows[0].n,3);
    const ordinary=await pricing.resolvePrice(pool,{installationId,payload:{variantId:f.pack,priceAt:START,quantity:'1'}});
    assert.equal(ordinary.resolution.finalUnitPriceMinor,'420000');
    await pool.query('UPDATE shared.product_variants SET is_active=false WHERE installation_id=$1 AND id=$2',[installationId,f.pack]);
    assert.equal((await quote(f.warehouseId)).code,'COMBO_COMPONENT_NOT_ELIGIBLE');
    const disabled=await request('/'+id,'PATCH',{expectedRevision:'2',isActive:false});
    assert.equal(disabled.status,200,JSON.stringify(disabled.json));
    assert.equal(disabled.json.data.isActive,false);
    assert.equal((await quote(f.warehouseId)).code,'COMBO_NOT_PRICEABLE');
    await pool.query('UPDATE shared.product_variants SET is_active=true WHERE installation_id=$1 AND id=$2',[installationId,f.pack]);
    const enabled=await request('/'+id,'PATCH',{expectedRevision:'3',isActive:true});
    assert.equal(enabled.status,200,JSON.stringify(enabled.json));
    assert.equal(enabled.json.data.isActive,true);
    const audit=await pool.query("SELECT action, count(*)::int n FROM shared.core_audit_records WHERE installation_id=$1 AND resource_type='product_combo' AND resource_id=$2 GROUP BY action",[installationId,id]);
    assert.deepEqual(Object.fromEntries(audit.rows.map(row=>[row.action,row.n])),{create:1,update:1,deactivate:1,activate:1}); // replay is not a new audit

    // Image state is published only after actual object verification. Repeat a
    // failed verification with the same request key and then replay success.
    const imageFlag=process.env.NPP_COMBO_LOT_B_PREVIEW;
    const webp=Buffer.from('UklGRjYAAABXRUJQVlA4ICoAAACQAQCdASoCAAIAAUAmJaACdLoAA5gA/vDEC/8pX7svSTqy/zs9lsayAAA=','base64');
    const imagePath='/'+id+'/image';
    const imageKey=sharedComboImageKey(id);
    async function imageRequest(method,revision=null,key=null,body=undefined,authenticated=true){
      const headers={};
      if(authenticated)headers.Authorization='Bearer '+config.backendApiToken;
      if(key!==null)headers['Idempotency-Key']=key;
      if(body!==undefined)headers['Content-Type']='image/webp';
      const response=await fetch(root+imagePath+(revision===null?'':'?expectedRevision='+revision),
        {method,headers,...(body===undefined?{}:{body})});
      return {status:response.status,json:await response.json()};
    }
    try{
      process.env.NPP_COMBO_LOT_B_PREVIEW='false';
      assert.equal((await imageRequest('GET')).status,404);
      process.env.NPP_COMBO_LOT_B_PREVIEW='true';
      assert.equal((await imageRequest('GET',null,null,undefined,false)).status,401);
      const emptyImage=await imageRequest('GET');
      assert.equal(emptyImage.status,200,JSON.stringify(emptyImage.json));
      assert.equal(emptyImage.json.data.state,'absent');
      assert.equal(emptyImage.json.data.revision,'4');
      assert.equal((await request('/'+id,'PATCH',{expectedRevision:'4',hasImage:true})).status,400);
      assert.equal((await imageRequest('PUT','4',null,webp)).status,400);
      assert.equal((await imageRequest('PUT','4','bad-image-'+randomUUID(),Buffer.from('not a webp'))).status,400);
      const headerOnly=Buffer.from(webp.subarray(0,30));
      headerOnly.writeUInt32LE(headerOnly.length-8,4);
      headerOnly.writeUInt32LE(10,16);
      const oversized=Buffer.from('UklGRiQAAABXRUJQVlA4TBcAAAAvQAYAAAdQqHoUtP8BICH8P69G9D89AAA=','base64');
      const losslessHeader=Buffer.from('UklGRh4AAABXRUJQVlA4TBEAAAAvAUAAAAdQqHoUtP+BiOh/AAA=','base64').subarray(0,26);
      losslessHeader.writeUInt32LE(losslessHeader.length-8,4);
      losslessHeader.writeUInt32LE(5,16);
      for(const malformed of [headerOnly,losslessHeader,oversized]){
        assert.equal((await imageRequest('PUT','4','malformed-image-'+randomUUID(),malformed)).status,400);
        assert.equal(imageCalls.filter(row=>row.kind==='PutObjectCommand').length,0);
        assert.equal((await imageRequest('GET')).json.data.revision,'4');
      }
      assert.equal((await imageRequest('PUT','3','stale-image-'+randomUUID(),webp)).status,409);
      assert.equal(imageCalls.filter(row=>row.kind==='PutObjectCommand').length,0);
      const uploadKey='upload-'+randomUUID();
      corruptHead=true;
      const unverified=await imageRequest('PUT','4',uploadKey,webp);
      assert.equal(unverified.status,503,JSON.stringify(unverified.json));
      corruptHead=false;
      const partial=await imageRequest('GET');
      assert.equal(partial.json.data.state,'inconsistent');
      assert.equal(partial.json.data.revision,'4');
      const uploaded=await imageRequest('PUT','4',uploadKey,webp);
      assert.equal(uploaded.status,200,JSON.stringify(uploaded.json));
      assert.equal(uploaded.json.data.revision,'5');
      assert.equal(uploaded.json.data.imageKey,imageKey);
      assert.deepEqual(objects.get(imageKey).Body,webp);
      assert.deepEqual(uploaded.json.data.components,enabled.json.data.components);
      const beforeReplay=imageCalls.length;
      const replay=await imageRequest('PUT','4',uploadKey,webp);
      assert.equal(replay.status,200,JSON.stringify(replay.json));
      assert.equal(replay.json.data.revision,'5');
      assert.equal(imageCalls.length,beforeReplay);
      const image=await imageRequest('GET');
      assert.equal(image.json.data.state,'present');
      assert.equal(image.json.data.imageUrl,'https://assets.test.invalid/'+imageKey+'?v='+objects.get(imageKey).Metadata.sha256);
      const renamed=await request('/'+id,'PATCH',{expectedRevision:'5',name:'Combo giữ ảnh'});
      assert.equal(renamed.status,200,JSON.stringify(renamed.json));
      assert.equal(renamed.json.data.imageKey,imageKey);
      const deleteKey='delete-image-'+randomUUID();
      const deleted=await imageRequest('DELETE','6',deleteKey);
      assert.equal(deleted.status,200,JSON.stringify(deleted.json));
      assert.equal(deleted.json.data.revision,'7');
      assert.equal(deleted.json.data.imageKey,null);
      assert.equal(objects.has(imageKey),false);
      const beforeDeleteReplay=imageCalls.length;
      assert.equal((await imageRequest('DELETE','6',deleteKey)).json.data.revision,'7');
      assert.equal(imageCalls.length,beforeDeleteReplay);
      assert.equal((await imageRequest('GET')).json.data.state,'absent');
      assert.ok(imageCalls.every(row=>row.key===imageKey));
      const imageAudit=await pool.query("SELECT action,count(*)::int n FROM shared.core_audit_records WHERE installation_id=$1 AND resource_type='product_combo_image' AND resource_id=$2 GROUP BY action",[installationId,id]);
      assert.deepEqual(Object.fromEntries(imageAudit.rows.map(row=>[row.action,row.n])),{update:1,delete:1});
    }finally{
      if(imageFlag===undefined)delete process.env.NPP_COMBO_LOT_B_PREVIEW;
      else process.env.NPP_COMBO_LOT_B_PREVIEW=imageFlag;
    }

    // Catalog-only mutations are restricted by the current persisted parent,
    // even when an ordinary API caller activates a combo after the UI read.
    const trial='/catalog-trial';
    const trialRule={priceListId:f.priceList,adjustmentType:'FIXED_PRICE',amountMinor:'4190000',effectiveFrom:START,effectiveTo:END};
    const assertTrialConflict=result=>{assert.equal(result.status,409,JSON.stringify(result.json));assert.equal(result.json.error.code,'COMBO_CATALOG_TRIAL_CONFLICT');};
    assertTrialConflict(await request(trial,'POST',definition(f,'TRIAL-ACTIVE')));
    assert.equal((await request(trial+'/'+ids[0]+'/preview','POST',{})).status,405);
    assert.equal((await request(trial+'/'+ids[0]+'/image','GET')).status,405);
    const trialCreated=await request(trial,'POST',definition(f,'TRIAL-INACTIVE',{isActive:false}));
    assert.equal(trialCreated.status,201,JSON.stringify(trialCreated.json));
    const trialId=trialCreated.json.data.id;
    const trialPath=trial+'/'+trialId;
    const editedTrial=await request(trialPath,'PATCH',{isActive:false,expectedRevision:'1',name:'Combo thử'});
    assert.equal(editedTrial.status,200,JSON.stringify(editedTrial.json));
    assertTrialConflict(await request(trialPath,'PATCH',{isActive:true,expectedRevision:'2'}));
    const trialPriceKey='trial-price-'+randomUUID();
    const trialPrice=await request(trialPath+'/prices','POST',trialRule,trialPriceKey);
    assert.equal(trialPrice.status,201,JSON.stringify(trialPrice.json));
    const trialItem=trialPrice.json.data.id;
    const trialUpdated=await request(trialPath+'/prices/'+trialItem,'PATCH',{expectedRevision:'1',amountMinor:'4290000'});
    assert.equal(trialUpdated.status,200,JSON.stringify(trialUpdated.json));
    const activated=await request('/'+trialId,'PATCH',{expectedRevision:'2',isActive:true});
    assert.equal(activated.status,200,JSON.stringify(activated.json));
    assertTrialConflict(await request(trialPath,'PATCH',{expectedRevision:'3',isActive:false}));
    assertTrialConflict(await request(trialPath+'/prices','POST',{...trialRule,minQuantity:'2'}));
    assertTrialConflict(await request(trialPath+'/prices/'+trialItem,'PATCH',{expectedRevision:'2',amountMinor:'1'}));
    // A retry of a completed request returns the original response, not a new write.
    const trialReplay=await request(trialPath+'/prices','POST',trialRule,trialPriceKey);
    assert.equal(trialReplay.status,201,JSON.stringify(trialReplay.json));
    assert.equal(trialReplay.json.data.id,trialItem);
    const savedRules=await request('/'+trialId+'/prices');
    assert.equal(savedRules.json.data.length,1);
    assert.equal(savedRules.json.data[0].revision,'2');
    assert.equal(savedRules.json.data[0].amountMinor,'4290000');
    assert.equal((await request('/'+trialId)).json.data.isActive,true);
    const ordinaryPrice=await request('/'+trialId+'/prices/'+trialItem,'PATCH',{expectedRevision:'2',amountMinor:'4390000'});
    assert.equal(ordinaryPrice.status,200,JSON.stringify(ordinaryPrice.json));
  }finally{
    if(server)await new Promise((resolve,reject)=>server.close(e=>e?reject(e):resolve()));
    await closePool();
  }
});
