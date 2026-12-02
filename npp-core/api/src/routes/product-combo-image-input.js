import { createSharedComboImageStorage } from '../storage/product-images.js';

export const COMBO_IMAGE_MAX_BYTES = 4 * 1024 * 1024;
const invalid = (code,message,statusCode=400) => ({ code,message,statusCode,details:{},retryable:false });

export function comboImagePreviewEnabled(config, context) {
  return ['development','test'].includes(config.nodeEnv)
    && ['development','test'].includes(process.env.NODE_ENV)
    && process.env.NPP_COMBO_LOT_B_PREVIEW === 'true'
    && (context.sourceApp === 'npp-operations-web' || (config.nodeEnv === 'test' && context.roles?.includes('bootstrap')));
}
export function comboImageStorageFactory(options) {
  return options.config.nodeEnv === 'test' && typeof options.comboImageStorageFactory === 'function'
    ? options.comboImageStorageFactory : () => createSharedComboImageStorage(options.config);
}

// Validate the RIFF container and image payload, not just a caller-supplied MIME.
// Browser conversion produces a nonanimated WebP. Bound all chunk lengths.
export function validComboWebp(bytes) {
  if (!Buffer.isBuffer(bytes) || bytes.length < 20 || bytes.toString('ascii',0,4) !== 'RIFF'
    || bytes.toString('ascii',8,12) !== 'WEBP' || bytes.readUInt32LE(4) + 8 !== bytes.length) return false;
  let cursor=12, image=0;
  while(cursor < bytes.length) {
    if(cursor+8 > bytes.length) return false;
    const tag=bytes.toString('ascii',cursor,cursor+4);
    const length=bytes.readUInt32LE(cursor+4);
    const end=cursor+8+length;
    if(end+(length%2)>bytes.length || tag==='ANIM' || tag==='ANMF') return false;
    if(tag==='VP8 ' || tag==='VP8L') {
      if(length < 5 || ++image !== 1) return false;
      const data=cursor+8;
      if(tag==='VP8 ' && (length<10 || bytes[data]&1 || bytes[data+3]!==0x9d || bytes[data+4]!==0x01 || bytes[data+5]!==0x2a))return false;
      if(tag==='VP8L' && bytes[data]!==0x2f)return false;
    }
    cursor=end+(length%2);
  }
  return image===1 && cursor===bytes.length;
}

export async function readComboImageUpload(req, maxBytes=COMBO_IMAGE_MAX_BYTES) {
  const type=String(req.headers['content-type']??'').split(';')[0].trim().toLowerCase();
  if(type!=='image/webp')throw invalid('INVALID_COMBO_IMAGE_TYPE','Ảnh combo phải được chuyển sang WebP');
  const declared=Number(req.headers['content-length']??0);
  if(declared>maxBytes)throw invalid('INVALID_COMBO_IMAGE_SIZE','Ảnh combo vượt giới hạn dung lượng',413);
  const chunks=[];let size=0;
  try {
    // Drain a too-large request without retaining its bytes, then reject.
    for await(const chunk of req) {
      const bytes=Buffer.from(chunk);size+=bytes.length;
      if(size>maxBytes)chunks.length=0;else chunks.push(bytes);
    }
  } catch {throw invalid('INVALID_COMBO_IMAGE_REQUEST','Không đọc được ảnh combo');}
  if(size>maxBytes)throw invalid('INVALID_COMBO_IMAGE_SIZE','Ảnh combo vượt giới hạn dung lượng',413);
  const body=Buffer.concat(chunks);
  if(!validComboWebp(body))throw invalid('INVALID_COMBO_IMAGE_TYPE','Dữ liệu ảnh WebP không hợp lệ');
  return body;
}
