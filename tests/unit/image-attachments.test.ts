import { describe, expect, it } from 'vitest';
import { decodeImages } from '../../src/main/storage/image-attachments';
import { contextBytes, exceedsContextBudget, MAX_CONTEXT_BYTES } from '../../src/main/agent/loop';

describe('image attachments', () => {
  const png = { name: 'test.png', dataUrl: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/a2cAAAAASUVORK5CYII=' };
  it('rejects mismatched types, malformed data, too many and oversized images', () => {
    expect(decodeImages([png])[0].mime).toBe('image/png');
    expect(() => decodeImages([{ ...png, dataUrl: png.dataUrl.replace('image/png', 'image/jpeg') }])).toThrow();
    expect(() => decodeImages([{ ...png, dataUrl: 'data:image/png;base64,not valid!' }])).toThrow();
    expect(() => decodeImages(Array(5).fill(png))).toThrow();
    expect(() => decodeImages([{ ...png, dataUrl: 'data:image/png;base64,' + 'A'.repeat(14_000_100) }])).toThrow();
  });
  it('counts image bytes separately while retaining the text budget', () => {
    const image = { type: 'image_url' as const, image_url: { url: 'data:image/png;base64,' + 'A'.repeat(100_000) } };
    expect(exceedsContextBudget([{ role: 'user', content: [image] }], [])).toBe(false);
    expect(exceedsContextBudget([{ role: 'user', content: [{ type: 'text', text: 'a'.repeat(MAX_CONTEXT_BYTES) }, image] }], [])).toBe(true);
    expect(contextBytes({ url: image.image_url.url })).toBeGreaterThan(MAX_CONTEXT_BYTES);
  });
});
