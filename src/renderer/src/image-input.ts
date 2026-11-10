import type { ImageAttachment } from '../../shared/api'

const COMPRESS_ABOVE_BYTES = 1024 * 1024
const MAX_IMAGE_EDGE = 2048

/** Keep small files untouched. Resize and compress large files when doing so saves space. */
export async function readImage(file: File): Promise<ImageAttachment> {
  const original = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader()
    reader.onerror = () => reject(new Error('image read failed'))
    reader.onload = () => typeof reader.result === 'string' ? resolve(reader.result) : reject(new Error('image read failed'))
    reader.readAsDataURL(file)
  })
  if (file.size <= COMPRESS_ABOVE_BYTES) return { name: (file.name || '图片').slice(0, 255), dataUrl: original }

  const image = await new Promise<HTMLImageElement>((resolve, reject) => {
    const element = new Image()
    element.onload = () => resolve(element)
    element.onerror = () => reject(new Error('image decode failed'))
    element.src = original
  })
  const scale = Math.min(1, MAX_IMAGE_EDGE / Math.max(image.naturalWidth, image.naturalHeight))
  const canvas = document.createElement('canvas')
  canvas.width = Math.max(1, Math.round(image.naturalWidth * scale))
  canvas.height = Math.max(1, Math.round(image.naturalHeight * scale))
  const context = canvas.getContext('2d')
  if (!context) throw new Error('image compression unavailable')
  context.drawImage(image, 0, 0, canvas.width, canvas.height)
  // WebP preserves transparency; JPEG inputs stay JPEG. Browser fallback may return PNG.
  const compressed = canvas.toDataURL(file.type === 'image/jpeg' ? 'image/jpeg' : 'image/webp', 0.85)
  const dataUrl = /^data:image\/(png|jpeg|webp);base64,/.test(compressed) && compressed.length < original.length ? compressed : original
  return { name: (file.name || '图片').slice(0, 255), dataUrl }
}
