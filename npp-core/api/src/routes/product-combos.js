import { createSuccessEnvelope } from '@npp/contracts';
import { sendJson, sendSuccess, sendError } from '../http-utils.js';
import { readJsonBody, normalizeIdempotencyKey } from '../idempotency.js';
import { buildAuditRecord, insertAuditRecord, withAuditOutboxTransaction } from '../audit-outbox.js';
import * as service from '../services/product-combos.js';
import { companyComboSalesEnabled, companyComboPreviewEnabled } from '../services/company-combo-policy.js';
import { readComboImageUpload, comboImagePreviewEnabled, comboImageStorageFactory, COMBO_IMAGE_MAX_BYTES } from './product-combo-image-input.js';
import { createHash } from 'node:crypto';

function statusFor(code) {
  if (code === 'COMBO_IMAGE_STORAGE_UNAVAILABLE') return 503;
  if (code === 'WAREHOUSE_SCOPE_DENIED' || code === 'FORBIDDEN') return 403;
  if (code.endsWith('_NOT_FOUND')) return 404;
  if (code.includes('CONFLICT') || code.includes('DUPLICATE')) return 409;
  return 400;
}
const error = (code,message,statusCode,details={},retryable=false) => ({code,message,statusCode,details,retryable});
function sendFailure(res, options, result) {
  sendError(res,error(result.code,result.message,statusFor(result.code),result.details??{},Boolean(result.retryable)),options.requestId,options.receivedAt);
}
function sendStorageError(res, options, cause) {
  if (cause?.code === '23505') return sendFailure(res,options,{code:'COMBO_DUPLICATE_IDENTIFIER_OR_RULE',message:'Mã combo, mã vạch hoặc quy tắc giá đã tồn tại'});
  sendError(res,error('COMBO_STORAGE_UNAVAILABLE','Dữ liệu combo tạm thời chưa sẵn sàng',503,{},true),options.requestId,options.receivedAt);
}

async function readOnly(pool, fn) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally { client.release(); }
}

async function mutate(req,res,options,context,pathname,payload,fn,entityKey,status,imageAction = null) {
  if (req.headers['idempotency-key'] == null) return sendFailure(res,options,{code:'MISSING_IDEMPOTENCY_KEY',message:'Cần mã yêu cầu để lưu combo'});
  try { normalizeIdempotencyKey(req.headers['idempotency-key']); }
  catch (e) { return sendFailure(res,options,{code:e.code??'INVALID_IDEMPOTENCY_KEY',message:'Cần mã yêu cầu hợp lệ để lưu combo'}); }
  const execution = await options.executeRequestWithIdempotency({
    idempotencyStore:options.idempotencyStore,req,requestContext:context,requestId:options.requestId,receivedAt:options.receivedAt,route:pathname,payload,
    onProcess:async()=>{
      let tx;
      try {
        tx=await withAuditOutboxTransaction({adapter:options.getPool(),mutate:async client=>{
        const result=await fn(client);
        if (!result.ok) return {failed:result};
        const entity=result[entityKey];
        const before=result.beforeData;
        const action=imageAction ?? (status===201?'create'
          : typeof before?.isActive==='boolean' && before.isActive!==entity.isActive
            ? (entity.isActive?'activate':'deactivate')
            : 'update');
        await insertAuditRecord(client,buildAuditRecord({
          requestContext:context,action,
          resourceType:imageAction?'product_combo_image':entityKey==='combo'?'product_combo':'product_combo_price_item',
          resourceId:entity.id,beforeData:result.beforeData??null,afterData:entity,
          ...(imageAction ? { metadata: { contentSha256: result.imageDigest, source:'shared_r2_combo_image' } } : {}),
        }));
        return {entity};
        }});
      } catch (cause) {
        if (cause?.code !== '23505') throw cause;
        // The transaction has already rolled back. Return a stable conflict
        // via the same idempotency envelope; don't leave a half-created combo.
        tx={failed:{code:'COMBO_DUPLICATE_IDENTIFIER_OR_RULE',message:'Mã combo, mã vạch hoặc quy tắc giá đã tồn tại'}};
      }
      return tx.failed ? {
        statusCode:statusFor(tx.failed.code),contentType:'application/json',requestId:options.requestId,
        body:{error:{code:tx.failed.code,message:tx.failed.message,details:tx.failed.details??{},retryable:Boolean(tx.failed.retryable)},requestId:options.requestId,receivedAt:options.receivedAt},
      } : {
        statusCode:status,contentType:'application/json',requestId:options.requestId,
        body:createSuccessEnvelope(tx.entity,options.requestId,options.receivedAt),
      };
    },
  });
  sendJson(res,execution.response.statusCode,execution.response.body,execution.response.requestId??options.requestId,execution.response.contentType);
}

export async function handleProductComboRoutes(req,res,options) {
  const url=new URL(req.url??'/','http://127.0.0.1');
  const rawPath=url.pathname;
  const trialRoot='/api/products/combos/catalog-trial';
  const catalogOnly=rawPath===trialRoot || rawPath.startsWith(trialRoot+'/');
  const salesRoot='/api/products/combos/company-sales';
  const companySales=rawPath===salesRoot || rawPath.startsWith(salesRoot+'/');
  const path=catalogOnly ? '/api/products/combos'+rawPath.slice(trialRoot.length) : companySales ? '/api/products/combos'+rawPath.slice(salesRoot.length) : rawPath;
  if (path!=='/api/products/combos' && !path.startsWith('/api/products/combos/')) return false;
  res.setHeader('Cache-Control','no-store');
  const match=path.match(/^\/api\/products\/combos(?:\/([^/]+)(?:\/(preview|prices|image)(?:\/([^/]+))?)?)?$/);
  const method=String(req.method??'GET').toUpperCase();
  const auth=options.authenticate(req,options.config);
  if(!auth.ok){
    res.setHeader('WWW-Authenticate','Bearer');
    sendError(res,error('UNAUTHORIZED','Cần đăng nhập',401),options.requestId,options.receivedAt);return true;
  }
  const context=options.createContext({config:options.config,principal:auth.principal,requestId:options.requestId,receivedAt:options.receivedAt});
  const id=match?.[1],sub=match?.[2],itemId=match?.[3];
  const capability=id==='capability' && !sub && !catalogOnly && !companySales;
  const saleSearch=id==='sale-search' && !sub && !catalogOnly;
  if (capability) {
    if (method!=='GET') {sendError(res,error('METHOD_NOT_ALLOWED','Phương thức không được hỗ trợ',405),options.requestId,options.receivedAt);return true;}
    if (!options.authorize(context,options.PERMISSIONS.coreProductRead).ok) {sendFailure(res,options,{code:'FORBIDDEN',message:'Không có quyền xem combo'});return true;}
    sendSuccess(res,{salesEnabled:companyComboSalesEnabled(context)},options.requestId,options.receivedAt);return true;
  }
  if (companySales && (!companyComboSalesEnabled(context) || sub==='image')) {sendError(res,error('COMBO_PREVIEW_DISABLED','Chức năng bán combo Công Ty chưa được mở',404),options.requestId,options.receivedAt);return true;}
  if (saleSearch && (!companySales && !companyComboPreviewEnabled(context))) {sendError(res,error('COMBO_PREVIEW_DISABLED','Chức năng tìm combo chưa được mở',404),options.requestId,options.receivedAt);return true;}
  const componentSearch=id==='components' && !sub;
  const valid=match && (!componentSearch || method==='GET') && (saleSearch ? method==='POST' : ((!id&&['GET','POST'].includes(method)) || (id&&!sub&&['GET','PATCH'].includes(method)) ||
    (id&&sub==='preview'&&!itemId&&method==='POST') ||
    (id&&sub==='image'&&!itemId&&['GET','PUT','DELETE'].includes(method)) ||
    (id&&sub==='prices'&&((!itemId&&['GET','POST'].includes(method))||(itemId&&method==='PATCH')))));
  const trialMutation=!componentSearch && (method==='POST' && !id || method==='PATCH' && id && !sub || sub==='prices' && ['POST','PATCH'].includes(method));
  if(!valid || (catalogOnly && !trialMutation)){sendError(res,error('METHOD_NOT_ALLOWED','Phương thức không được hỗ trợ',405),options.requestId,options.receivedAt);return true;}
  const read=method==='GET'||sub==='preview'||saleSearch;
  const permissions=[read||sub==='prices'?options.PERMISSIONS.coreProductRead:options.PERMISSIONS.coreProductWrite];
  if(sub==='prices'||sub==='preview'||saleSearch) permissions.push(read?options.PERMISSIONS.corePriceRead:options.PERMISSIONS.corePriceWrite);
  if(sub==='preview'||saleSearch) permissions.push(options.PERMISSIONS.coreInventoryRead);
  if(permissions.some(permission=>!permission||!options.authorize(context,permission).ok)){
    sendFailure(res,options,{code:'FORBIDDEN',message:'Không có quyền thao tác combo'});return true;
  }
  const base={installationId:context.installationId,id,actorId:context.actorId};
  if(sub==='image') {
    if (!comboImagePreviewEnabled(options.config, context)) { sendError(res,error('COMBO_PREVIEW_DISABLED','Chức năng ảnh combo chưa được mở',404),options.requestId,options.receivedAt);return true; }
    const storageFactory=comboImageStorageFactory(options);
    try {
      if(method==='GET') {
        const result=await readOnly(options.getPool(),client=>service.readComboImage(client,{...base,storageFactory}));
        if(!result.ok)sendFailure(res,options,result);else sendSuccess(res,result.image,options.requestId,options.receivedAt);
      } else {
        const expectedRevision=url.searchParams.get('expectedRevision');
        if(!/^[1-9]\d{0,18}$/.test(expectedRevision??'')) {sendFailure(res,options,{code:'INVALID_COMBO_REVISION',message:'Cần phiên bản combo hợp lệ'});return true;}
        let bytes=null;
        if(method==='PUT') {
          try { bytes=await readComboImageUpload(req,Math.min(COMBO_IMAGE_MAX_BYTES,options.config.r2MaxObjectBytes||COMBO_IMAGE_MAX_BYTES)); }
          catch(cause) {sendError(res,cause,options.requestId,options.receivedAt);return true;}
        }
        const action=method==='PUT'?'upload':'delete';
        const fingerprint={expectedRevision,action,...(bytes?{byteSize:bytes.length,contentSha256:createHash('sha256').update(bytes).digest('hex')}: {})};
        await mutate(req,res,options,context,path,fingerprint,client=>service.updateComboImage(client,{...base,expectedRevision,action,bytes,storageFactory}),'combo',200,action==='upload'?'update':'delete');
      }
    } catch {sendError(res,error('COMBO_IMAGE_STORAGE_UNAVAILABLE','Chưa xác minh được ảnh trên kho R2. Hãy thử lại cùng thao tác.',503,{},true),options.requestId,options.receivedAt);}
    return true;
  }
  let payload=null;
  if(method!=='GET'){
    try{payload=await readJsonBody(req);}
    catch(e){sendError(res,error(e.code??'INVALID_INPUT',e.publicMessage??'Nội dung không hợp lệ',e.statusCode??400),options.requestId,options.receivedAt);return true;}
  }
  try{
    if(read){
      const result=await readOnly(options.getPool(),client=>{
        if(saleSearch)return service.searchCompanyComboSales(client,{requestContext:context,payload});
        if(sub==='preview') {
          if(companySales && (!payload || typeof payload!=='object' || Array.isArray(payload) || Object.keys(payload).some(key=>!['warehouseId','bundleCount','channelId','customerId'].includes(key)))) return {ok:false,code:'INVALID_COMBO_PREVIEW',message:'Thông tin xem giá combo không hợp lệ'};
          return service.previewCombo(client,{requestContext:context,id,payload});
        }
        if(sub==='prices')return service.listComboPriceItems(client,base);
        if(componentSearch)return service.searchComboComponents(client,{...base,search:url.searchParams.get('search')??'',limit:Number(url.searchParams.get('limit')??30),offset:Number(url.searchParams.get('offset')??0)});
        if(id)return service.getCombo(client,base);
        return service.listCombos(client,{...base,search:url.searchParams.get('search')??'',limit:Number(url.searchParams.get('limit')??100),offset:Number(url.searchParams.get('offset')??0)});
      });
      if(!result.ok)sendFailure(res,options,result);
      else sendSuccess(res,result.preview??result.items??result.combo??result.combos,options.requestId,options.receivedAt);
    }else{
      const fn=client=>sub==='prices'
        ? itemId?service.updateComboPriceItem(client,{...base,itemId,payload,catalogOnly}):service.createComboPriceItem(client,{...base,payload,catalogOnly})
        : id?service.updateCombo(client,{...base,payload,catalogOnly}):service.createCombo(client,{...base,payload,catalogOnly});
      // Distinct idempotency scope: a trial request cannot replay an ordinary write.
      await mutate(req,res,options,context,rawPath,payload,fn,sub==='prices'?'item':'combo',method==='POST'?201:200);
    }
  }catch(e){sendStorageError(res,options,e);}
  return true;
}
