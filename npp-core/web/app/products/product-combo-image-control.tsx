'use client';

import { useEffect, useState } from 'react';
import { createIdempotencyKey } from '@npp/contracts';
import type { ProductCombo } from '../../lib/product-combo-types';
import { resizeProductImage } from '../../lib/product-images';
import styles from './products.module.css';
import layout from './product-combo-workspace.module.css';

type ImageState={comboId:string;revision:string;state:'present'|'absent'|'inconsistent';imageUrl:string|null};
type Pending={method:'PUT'|'DELETE';key:string;revision:string;body?:Blob};
const path=(id:string)=>'/api/products/combo-images?comboId='+encodeURIComponent(id);
async function json<T>(url:string,init?:RequestInit):Promise<T>{
  const response=await fetch(url,{cache:'no-store',...init});
  const payload=await response.json().catch(()=>null) as {data?:T;error?:{message?:string}}|null;
  if(!response.ok||!payload?.data)throw new Error(payload?.error?.message??'Chưa xác minh được ảnh combo');
  return payload.data;
}
export default function ProductComboImageControl({combo,busy,run,onSaved}:{
  combo:ProductCombo|null;busy:boolean;run:(action:()=>Promise<void>)=>Promise<void>;onSaved:(combo:ProductCombo)=>void
}){
  const [image,setImage]=useState<ImageState|null>(null);
  const [status,setStatus]=useState('Đang kiểm tra kho ảnh…');
  const [pending,setPending]=useState<Pending|null>(null);
  const [refresh,setRefresh]=useState(0);
  const [broken,setBroken]=useState(false);
  const id=combo?.id, revision=combo?.revision;
  useEffect(()=>{
    setImage(null);setBroken(false);
    if(!id)return;
    const controller=new AbortController();
    setStatus('Đang kiểm tra kho ảnh…');
    void json<ImageState>(path(id),{signal:controller.signal}).then(value=>{
      if(!controller.signal.aborted){setImage(value);setStatus('');}
    }).catch(()=>{if(!controller.signal.aborted)setStatus('Kho ảnh R2 chưa sẵn sàng. Có thể kiểm tra lại.');});
    return ()=>controller.abort();
  },[id,revision,refresh]);
  async function submit(operation:Pending){
    if(!combo)return;
    const saved=await json<ProductCombo>(path(combo.id)+'&expectedRevision='+operation.revision,{
      method:operation.method,headers:{'Idempotency-Key':operation.key,...(operation.body?{'Content-Type':'image/webp'}:{})},
      ...(operation.body?{body:operation.body}:{})
    });
    setPending(null);onSaved(saved);setRefresh(value=>value+1);
  }
  async function upload(file:File){
    if(!combo)return;
    const {blob}=await resizeProductImage(file);
    if(blob.type!=='image/webp'||blob.size<1||blob.size>4*1024*1024)throw new Error('Ảnh WebP sau khi thu nhỏ phải nhỏ hơn 4 MB');
    const operation:Pending={method:'PUT',key:createIdempotencyKey('combo-image-upload'),revision:combo.revision,body:blob};
    setPending(operation);await submit(operation);
  }
  async function remove(){
    if(!combo)return;
    const operation:Pending={method:'DELETE',key:createIdempotencyKey('combo-image-delete'),revision:combo.revision};
    setPending(operation);await submit(operation);
  }
  const current=image?.revision===revision?image:null;
  return <fieldset className={layout.section} disabled={busy} data-testid="combo-image-control">
    <legend>Ảnh combo</legend>
    {!combo?<p>Lưu thông tin combo trước khi tải ảnh.</p>:<>
      {current?.state==='present'&&!broken?<img src={current.imageUrl??undefined} alt={'Ảnh '+combo.name}
        onError={()=>setBroken(true)} style={{width:140,height:140,objectFit:'contain',borderRadius:8,border:'1px solid var(--border-color, #ddd)'}} />:null}
      <p data-testid="combo-image-status">{broken?'Không tải được ảnh để xem.':current?.state==='present'?'Đã xác minh ảnh trên R2':current?.state==='absent'?'Chưa có ảnh combo':current?.state==='inconsistent'?'Ảnh và thông tin lưu chưa khớp. Tải lại hoặc xóa ảnh để đồng bộ.':status||'Combo đã thay đổi. Tải lại thông tin combo.'}</p>
      {pending?<div className={layout.actions}>
        <button type="button" className={styles.secondaryButton} disabled={pending.revision!==combo.revision} onClick={()=>void run(()=>submit(pending))}>Thử lại thao tác ảnh</button>
        <button type="button" className={styles.secondaryButton} onClick={()=>{setPending(null);setRefresh(value=>value+1);}}>Bỏ yêu cầu đang chờ</button>
      </div>:<div className={layout.actions}>
        <label>{current?.state==='present'?'Thay ảnh':'Chọn ảnh'}<input type="file" data-testid="combo-image-file" accept="image/jpeg,image/png,image/webp" disabled={!current}
          onChange={event=>{const file=event.target.files?.[0];event.target.value='';if(file)void run(()=>upload(file));}} /></label>
        {current&&current.state!=='absent'?<button type="button" className={styles.secondaryButton} onClick={()=>void run(remove)}>Xóa ảnh</button>:null}
        <button type="button" className={styles.secondaryButton} onClick={()=>setRefresh(value=>value+1)}>Kiểm tra lại ảnh</button>
      </div>}
      <small>Ảnh dùng chung trên R2, tự thu nhỏ và chuyển sang WebP.</small>
    </>}
  </fieldset>;
}
