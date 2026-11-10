// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { readTextFile } from '../../src/renderer/src/file-input';
import { MAX_FILE_BYTES, validateFiles } from '../../src/shared/attachments';

describe('file attachments', () => {
  it('reads UTF-8 text and code files including files without a browser MIME type', async () => {
    expect(await readTextFile(new File(['# 需求\n上传文件'], '需求.md'))).toEqual({ name: '需求.md', content: '# 需求\n上传文件' });
    expect(await readTextFile(new File(['const n = 1'], 'app.TS'))).toEqual({ name: 'app.TS', content: 'const n = 1' });
  });

  it('rejects unsupported formats, binary content, invalid UTF-8 and empty or oversized files', async () => {
    await expect(readTextFile(new File(['document'], 'report.pdf', { type: 'application/pdf' }))).rejects.toThrow('暂不支持此格式');
    await expect(readTextFile(new File(['abc\0def'], 'binary.txt'))).rejects.toThrow('文件无效');
    await expect(readTextFile(new File([new Uint8Array([0xff, 0xfe, 0x61])], 'legacy.txt'))).rejects.toThrow('UTF-8');
    await expect(readTextFile(new File([], 'empty.txt'))).rejects.toThrow('非空');
    await expect(readTextFile(new File(['a'.repeat(MAX_FILE_BYTES + 1)], 'large.txt'))).rejects.toThrow('24 KB');
  });

  it('limits the combined UTF-8 byte size and rejects filenames containing paths', () => {
    expect(() => validateFiles([{ name: 'first.txt', content: '中'.repeat(4096) }, { name: 'second.txt', content: '中'.repeat(4097) }])).toThrow('合计');
    expect(() => validateFiles([{ name: '../file.txt', content: 'hello' }])).toThrow('文件无效');
  });
});
