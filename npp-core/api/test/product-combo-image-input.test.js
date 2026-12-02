import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { validComboWebp, readComboImageUpload, COMBO_IMAGE_MAX_BYTES } from '../src/routes/product-combo-image-input.js';
import { sharedComboImageKey, sharedProductImageKey, sharedProductImageCodeFromKey } from '../src/storage/product-images.js';

const webp=Buffer.from('UklGRjYAAABXRUJQVlA4ICoAAACQAQCdASoCAAIAAUAmJaACdLoAA5gA/vDEC/8pX7svSTqy/zs9lsayAAA=','base64');
function request(chunks,headers={}){
  const req=Readable.from(chunks);
  req.headers={'content-type':'image/webp',...headers};
  return req;
}
test('combo image input accepts valid chunked WebP and rejects invalid or oversized data',async()=>{
  assert.equal(validComboWebp(webp),true);
  assert.equal(validComboWebp(webp.subarray(0,-1)),false);
  assert.equal(validComboWebp(Buffer.from('<html>bad</html>')),false);
  const bad=Buffer.from(webp);bad.writeUInt32LE(0xffffffff,16);
  assert.equal(validComboWebp(bad),false);
  const animated=Buffer.from(webp);animated.write('ANIM',12,'ascii');
  assert.equal(validComboWebp(animated),false);
  assert.deepEqual(await readComboImageUpload(request([webp.subarray(0,15),webp.subarray(15)])),webp);
  await assert.rejects(readComboImageUpload(request([webp],{'content-type':'image/png'})),{code:'INVALID_COMBO_IMAGE_TYPE'});
  await assert.rejects(readComboImageUpload(request([webp],{'content-length':String(COMBO_IMAGE_MAX_BYTES+1)})),{statusCode:413});
  await assert.rejects(readComboImageUpload(request([webp,webp]),webp.length),{statusCode:413});
});
test('combo images are UUID scoped and never interpreted as ordinary product images',()=>{
  const id='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  assert.equal(sharedComboImageKey(id),'app-customer/combos/'+id+'.webp');
  assert.throws(()=>sharedComboImageKey('../products/MILK'));
  assert.throws(()=>sharedComboImageKey(id.toUpperCase()));
  assert.equal(sharedProductImageKey('MILK'),'app-customer/products/MILK.webp');
  assert.equal(sharedProductImageCodeFromKey(sharedComboImageKey(id)),null);
});
