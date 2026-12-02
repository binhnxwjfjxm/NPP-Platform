import { randomUUID } from 'node:crypto';
import { NextRequest, NextResponse } from 'next/server';
import { isValidIdempotencyKey, normalizeIdempotencyKey } from '@npp/contracts';
import { requireNppWorkforceSessionToken } from '../../../../lib/internal-auth-client';
import { comboLotBPreviewEnabled } from '../../../../lib/combo-lot-b-preview';

export const dynamic = 'force-dynamic';
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const MAX_BYTES=4*1024*1024;

async function handle(request:NextRequest,method:'GET'|'PUT'|'DELETE') {
  const candidate=request.headers.get('x-request-id')??'';
  const id=/^[A-Za-z0-9._:-]{1,128}$/.test(candidate)?candidate:'web_'+randomUUID();
  const headers={'Cache-Control':'no-store','x-request-id':id};
  const fail=(status:number,code:string,message:string,retryable=false)=>NextResponse.json({error:{code,message,retryable},requestId:id},{status,headers});
  if(!comboLotBPreviewEnabled())return fail(404,'COMBO_PREVIEW_DISABLED','Chức năng ảnh combo chưa được mở');
  const comboId=request.nextUrl.searchParams.get('comboId')??'';
  const revision=request.nextUrl.searchParams.get('expectedRevision')??'';
  if(!UUID.test(comboId)||(method!=='GET'&&!/^[1-9]\d{0,18}$/.test(revision)))return fail(400,'INVALID_COMBO_IMAGE_REQUEST','Mã hoặc phiên bản combo không hợp lệ');
  let key:string|undefined;
  if(method!=='GET'){
    try{key=normalizeIdempotencyKey(request.headers.get('idempotency-key')??'')??undefined;}
    catch{return fail(400,'INVALID_IDEMPOTENCY_KEY','Khóa chống xử lý trùng không hợp lệ');}
    if(!key||!isValidIdempotencyKey(key))return fail(400,'INVALID_IDEMPOTENCY_KEY','Khóa chống xử lý trùng không hợp lệ');
  }
  let body:ArrayBuffer|undefined;
  if(method==='PUT'){
    if((request.headers.get('content-type')??'').split(';')[0].trim().toLowerCase()!=='image/webp')return fail(400,'INVALID_COMBO_IMAGE_TYPE','Ảnh combo phải được chuyển sang WebP');
    if(Number(request.headers.get('content-length')??0)>MAX_BYTES)return fail(413,'INVALID_COMBO_IMAGE_SIZE','Ảnh combo tối đa 4 MB');
    try {
      const reader=request.body?.getReader();
      if(!reader)return fail(400,'INVALID_COMBO_IMAGE_SIZE','Chưa chọn ảnh');
      const chunks:Uint8Array[]=[];let size=0;
      while(true){
        const {done,value}=await reader.read();if(done)break;
        size+=value.byteLength;
        if(size>MAX_BYTES){await reader.cancel();return fail(413,'INVALID_COMBO_IMAGE_SIZE','Ảnh combo tối đa 4 MB');}
        chunks.push(value);
      }
      if(!size)return fail(400,'INVALID_COMBO_IMAGE_SIZE','Chưa chọn ảnh');
      const bytes=new Uint8Array(size);let offset=0;
      for(const chunk of chunks){bytes.set(chunk,offset);offset+=chunk.byteLength;}
      body=bytes.buffer;
    }catch{return fail(400,'INVALID_COMBO_IMAGE_REQUEST','Không đọc được ảnh combo');}
  }
  try {
    const url=new URL(process.env.CORE_API_INTERNAL_URL?.trim()??'');
    if(!['http:','https:'].includes(url.protocol)||url.username||url.password||url.search||url.hash)throw new Error('INVALID_CORE_URL');
    const path='/api/products/combos/'+comboId+'/image'+(method==='GET'?'':'?expectedRevision='+revision);
    const response=await fetch(url.toString().replace(/\/$/,'')+path,{
      method,cache:'no-store',signal:AbortSignal.timeout(25000),
      headers:{Authorization:'Bearer '+requireNppWorkforceSessionToken(),Accept:'application/json','x-request-id':id,
        ...(key?{'Idempotency-Key':key}:{}),...(body?{'Content-Type':'image/webp'}:{})},...(body?{body}:{})
    });
    const payload=await response.json().catch(()=>null);
    if(!payload)return fail(502,'COMBO_IMAGE_GATEWAY_RESPONSE_INVALID','Phản hồi kho ảnh không hợp lệ',true);
    return NextResponse.json(payload,{status:response.status,headers});
  }catch{return fail(503,'COMBO_IMAGE_GATEWAY_UNAVAILABLE','Mất kết nối tới kho ảnh combo. Hãy thử lại cùng thao tác.',true);}
}
export const GET=(request:NextRequest)=>handle(request,'GET');
export const PUT=(request:NextRequest)=>handle(request,'PUT');
export const DELETE=(request:NextRequest)=>handle(request,'DELETE');
