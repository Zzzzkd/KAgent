// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { readImage } from '../../src/renderer/src/image-input'

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals() })

describe('image input', () => {
  it('keeps a small image unchanged', async () => {
    const file = new File(['small'], 'small.png', { type: 'image/png' })
    expect(await readImage(file)).toEqual({ name: 'small.png', dataUrl: 'data:image/png;base64,c21hbGw=' })
  })

  it('resizes and compresses large transparent images to WebP', async () => {
    const drawImage = vi.fn()
    const context = vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ drawImage } as unknown as CanvasRenderingContext2D)
    const encode = vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockReturnValue('data:image/webp;base64,YWJj')
    class MockImage {
      naturalWidth = 4000
      naturalHeight = 2000
      onload: (() => void) | null = null
      set src(_value: string) { queueMicrotask(() => this.onload?.()) }
    }
    vi.stubGlobal('Image', MockImage)
    const file = new File([new Uint8Array(1024 * 1024 + 1)], 'large.png', { type: 'image/png' })
    const result = await readImage(file)
    expect(result.dataUrl).toBe('data:image/webp;base64,YWJj')
    expect(context).toHaveBeenCalledWith('2d')
    expect(drawImage).toHaveBeenCalledWith(expect.anything(), 0, 0, 2048, 1024)
    expect(encode).toHaveBeenCalledWith('image/webp', 0.85)
  })
})
