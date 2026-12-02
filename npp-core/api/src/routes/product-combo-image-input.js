import sharp from 'sharp';
import { createSharedComboImageStorage } from '../storage/product-images.js';

export const COMBO_IMAGE_MAX_BYTES = 4 * 1024 * 1024;
const MAX_EDGE = 1600;
const MAX_PIXELS = MAX_EDGE * MAX_EDGE;
const boundedDimensions = (width,height) => Number.isInteger(width) && Number.isInteger(height)
  && width > 0 && height > 0 && width <= MAX_EDGE && height <= MAX_EDGE;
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

// Validate framing before passing untrusted input to the decoder.
// Browser conversion produces one nonanimated WebP at most 1600 pixels per edge.
function validWebpContainer(bytes) {
  if (!Buffer.isBuffer(bytes) || bytes.length < 20 || bytes.length > COMBO_IMAGE_MAX_BYTES || bytes.toString('ascii',0,4) !== 'RIFF'
    || bytes.toString('ascii',8,12) !== 'WEBP' || bytes.readUInt32LE(4) + 8 !== bytes.length) return false;
  let cursor=12, image=0;
  while(cursor < bytes.length) {
    if(cursor+8 > bytes.length) return false;
    const tag=bytes.toString('ascii',cursor,cursor+4);
    const length=bytes.readUInt32LE(cursor+4);
    const end=cursor+8+length;
    if(end+(length%2)>bytes.length || tag==='ANIM' || tag==='ANMF') return false;
    if(tag==='VP8X') {
      if(cursor!==12 || length!==10 || (bytes[cursor+8]&0x02))return false;
      if(!boundedDimensions(1+bytes.readUIntLE(cursor+12,3),1+bytes.readUIntLE(cursor+15,3)))return false;
    }
    if(tag==='VP8 ' || tag==='VP8L') {
      if(length < 5 || ++image !== 1) return false;
      const data=cursor+8;
      if(tag==='VP8 ' && (length<10 || bytes[data]&1 || bytes[data+3]!==0x9d || bytes[data+4]!==0x01 || bytes[data+5]!==0x2a))return false;
      if(tag==='VP8 ') {
        if(!boundedDimensions(bytes.readUInt16LE(data+6)&0x3fff,bytes.readUInt16LE(data+8)&0x3fff))return false;
      } else {
        if(bytes[data]!==0x2f)return false;
        const header=bytes.readUInt32LE(data+1);
        if((header>>>29)!==0 || !boundedDimensions(1+(header&0x3fff),1+((header>>>14)&0x3fff)))return false;
      }
    }
    cursor=end+(length%2);
  }
  return image===1 && cursor===bytes.length;
}

// Metadata and headers alone do not verify entropy-coded image data. Force a
// complete decode with strict failure handling and bounded input/output pixels.
// Keep the original bytes for R2 storage and SHA-256, not the decoded pixels.
export async function validComboWebp(bytes) {
  if(!validWebpContainer(bytes))return false;
  try {
    const image=sharp(bytes,{failOn:'warning',limitInputPixels:MAX_PIXELS,animated:false});
    const metadata=await image.metadata();
    if(metadata.format!=='webp' || (metadata.pages??1)!==1 || !boundedDimensions(metadata.width,metadata.height))return false;
    const {data,info}=await image.raw().toBuffer({resolveWithObject:true});
    return info.width===metadata.width && info.height===metadata.height
      && Number.isInteger(info.channels) && info.channels>=1 && info.channels<=4
      && data.length===info.width*info.height*info.channels;
  } catch {return false;}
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
  if(!await validComboWebp(body))throw invalid('INVALID_COMBO_IMAGE_TYPE','Dữ liệu ảnh WebP không hợp lệ');
  return body;
}
