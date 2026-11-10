import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { FileAttachment, ImageAttachment } from '../../shared/api';
import { MAX_FILE_BYTES, validateFiles } from '../../shared/attachments';
import type { StoredAttachment } from './sqlite';

const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function decodeImages(images: ImageAttachment[] = []): Array<{ name: string; mime: string; bytes: Buffer }> {
  if (!Array.isArray(images) || images.length > 4) throw new TypeError('最多可发送 4 张图片。');
  return images.map(image => {
    if (!image || typeof image.name !== 'string' || !image.name.trim() || image.name.length > 255 || typeof image.dataUrl !== 'string' || image.dataUrl.length > 14_000_100) throw new TypeError('图片无效。');
    const match = /^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/]+={0,2})$/.exec(image.dataUrl);
    if (!match) throw new TypeError('仅支持 PNG、JPEG 和 WebP 图片。');
    const bytes = Buffer.from(match[2], 'base64');
    if (!bytes.length || bytes.length > MAX_IMAGE_BYTES || bytes.toString('base64') !== match[2]) throw new TypeError('图片无效或超过 10 MB。');
    const png = bytes.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10]));
    const jpeg = bytes.length >= 3 && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255;
    const webp = bytes.length >= 12 && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP';
    if (!(match[1] === 'image/png' && png || match[1] === 'image/jpeg' && jpeg || match[1] === 'image/webp' && webp)) throw new TypeError('图片格式与内容不匹配。');
    return { name: image.name, mime: match[1], bytes };
  });
}

export class MessageAttachmentStore {
  constructor(private readonly directory: string) {}
  private file(id: string): string { if (!ID.test(id)) throw new TypeError('Invalid attachment ID'); return path.join(this.directory, id); }
  write(images: ReturnType<typeof decodeImages>): StoredAttachment[] {
    if (!images.length) return [];
    mkdirSync(this.directory, { recursive: true });
    const saved: StoredAttachment[] = [];
    try {
      for (const image of images) {
        const item = { id: randomUUID(), name: image.name, mime: image.mime };
        writeFileSync(this.file(item.id), image.bytes, { flag: 'wx', mode: 0o600 });
        saved.push(item);
      }
      return saved;
    } catch (error) { this.remove(saved); throw error; }
  }
  read(item: StoredAttachment): ImageAttachment {
    const bytes = readFileSync(this.file(item.id));
    if (bytes.length > MAX_IMAGE_BYTES) throw new Error('Image attachment too large');
    const image = { name: item.name, dataUrl: `data:${item.mime};base64,${bytes.toString('base64')}` };
    decodeImages([image]);
    return image;
  }
  writeFiles(files: FileAttachment[]): StoredAttachment[] {
    validateFiles(files);
    return this.write(files.map(file => ({ name: file.name, mime: 'text/plain', bytes: Buffer.from(file.content, 'utf8') })));
  }
  readFile(item: StoredAttachment): FileAttachment {
    if (item.mime !== 'text/plain') throw new TypeError('Invalid file attachment');
    const bytes = readFileSync(this.file(item.id));
    if (bytes.length > MAX_FILE_BYTES) throw new Error('File attachment too large');
    const file = { name: item.name, content: new TextDecoder('utf-8', { fatal: true }).decode(bytes) };
    validateFiles([file]);
    return file;
  }
  remove(items: StoredAttachment[]): void {
    for (const item of items) { try { unlinkSync(this.file(item.id)); } catch { /* already removed or unavailable */ } }
  }
}
