import { createSuccessEnvelope } from '@npp/contracts';
import { sendJson, sendSuccess, sendError } from '../http-utils.js';
import { readJsonBody, normalizeIdempotencyKey } from '../idempotency.js';
import { buildAuditRecord, insertAuditRecord, withAuditOutboxTransaction } from '../audit-outbox.js';
import * as service from '../services/product-combos.js';

function statusFor(code) {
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

async function mutate(req,res,options,context,pathname,payload,fn,entityKey,status) {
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
        const action=status===201?'create'
          : typeof before?.isActive==='boolean' && before.isActive!==entity.isActive
            ? (entity.isActive?'activate':'deactivate')
            : 'update';
        await insertAuditRecord(client,buildAuditRecord({
          requestContext:context,action,
          resourceType:entityKey==='combo'?'product_combo':'product_combo_price_item',
          resourceId:entity.id,beforeData:result.beforeData??null,afterData:entity,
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
  const path=url.pathname;
  if (path!=='/api/products/combos' && !path.startsWith('/api/products/combos/')) return false;
  res.setHeader('Cache-Control','no-store');
  const match=path.match(/^\/api\/products\/combos(?:\/([^/]+)(?:\/(preview|prices)(?:\/([^/]+))?)?)?$/);
  const method=String(req.method??'GET').toUpperCase();
  const auth=options.authenticate(req,options.config);
  if(!auth.ok){
    res.setHeader('WWW-Authenticate','Bearer');
    sendError(res,error('UNAUTHORIZED','Cần đăng nhập',401),options.requestId,options.receivedAt);return true;
  }
  const context=options.createContext({config:options.config,principal:auth.principal,requestId:options.requestId,receivedAt:options.receivedAt});
  const id=match?.[1],sub=match?.[2],itemId=match?.[3];
  const componentSearch=id==='components' && !sub;
  const valid=match && (!componentSearch || method==='GET') && ((!id&&['GET','POST'].includes(method)) || (id&&!sub&&['GET','PATCH'].includes(method)) ||
    (id&&sub==='preview'&&!itemId&&method==='POST') ||
    (id&&sub==='prices'&&((!itemId&&['GET','POST'].includes(method))||(itemId&&method==='PATCH'))));
  if(!valid){sendError(res,error('METHOD_NOT_ALLOWED','Phương thức không được hỗ trợ',405),options.requestId,options.receivedAt);return true;}
  const read=method==='GET'||sub==='preview';
  const permissions=[read||sub==='prices'?options.PERMISSIONS.coreProductRead:options.PERMISSIONS.coreProductWrite];
  if(sub==='prices'||sub==='preview') permissions.push(read?options.PERMISSIONS.corePriceRead:options.PERMISSIONS.corePriceWrite);
  if(sub==='preview') permissions.push(options.PERMISSIONS.coreInventoryRead);
  if(permissions.some(permission=>!permission||!options.authorize(context,permission).ok)){
    sendFailure(res,options,{code:'FORBIDDEN',message:'Không có quyền thao tác combo'});return true;
  }
  const base={installationId:context.installationId,id,actorId:context.actorId};
  let payload=null;
  if(method!=='GET'){
    try{payload=await readJsonBody(req);}
    catch(e){sendError(res,error(e.code??'INVALID_INPUT',e.publicMessage??'Nội dung không hợp lệ',e.statusCode??400),options.requestId,options.receivedAt);return true;}
  }
  try{
    if(read){
      const result=await readOnly(options.getPool(),client=>{
        if(sub==='preview')return service.previewCombo(client,{requestContext:context,id,payload});
        if(sub==='prices')return service.listComboPriceItems(client,base);
        if(componentSearch)return service.searchComboComponents(client,{...base,search:url.searchParams.get('search')??'',limit:Number(url.searchParams.get('limit')??30),offset:Number(url.searchParams.get('offset')??0)});
        if(id)return service.getCombo(client,base);
        return service.listCombos(client,{...base,search:url.searchParams.get('search')??'',limit:Number(url.searchParams.get('limit')??100),offset:Number(url.searchParams.get('offset')??0)});
      });
      if(!result.ok)sendFailure(res,options,result);
      else sendSuccess(res,result.preview??result.items??result.combo??result.combos,options.requestId,options.receivedAt);
    }else{
      const fn=client=>sub==='prices'
        ? itemId?service.updateComboPriceItem(client,{...base,itemId,payload}):service.createComboPriceItem(client,{...base,payload})
        : id?service.updateCombo(client,{...base,payload}):service.createCombo(client,{...base,payload});
      await mutate(req,res,options,context,path,payload,fn,sub==='prices'?'item':'combo',method==='POST'?201:200);
    }
  }catch(e){sendStorageError(res,options,e);}
  return true;
}
