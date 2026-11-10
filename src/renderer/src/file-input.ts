import type { FileAttachment } from '../../shared/api';
import { isTextFile, MAX_FILE_BYTES, validateFiles } from '../../shared/attachments';

export async function readTextFile(file: File): Promise<FileAttachment> {
  if (!isTextFile(file.name, file.type)) throw new Error('暂不支持此格式，请添加图片、文本或代码文件。');
  if (!file.size || file.size > MAX_FILE_BYTES) throw new Error('文本文件须非空且不超过 24 KB。');
  const bytes = await new Promise<ArrayBuffer>((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('读取文件失败，请重试。'));
    reader.onload = () => reader.result instanceof ArrayBuffer ? resolve(reader.result) : reject(new Error('读取文件失败，请重试。'));
    reader.readAsArrayBuffer(file);
  });
  let content: string;
  try { content = new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
  catch { throw new Error('请将文本文件保存为 UTF-8 编码后添加。'); }
  const attachment = { name: file.name.slice(0, 255), content };
  validateFiles([attachment]);
  return attachment;
}
