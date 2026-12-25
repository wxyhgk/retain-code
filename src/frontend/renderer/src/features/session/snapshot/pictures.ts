// The pictures of a snapshot, drawn anew at a size a page needs. Drawing them again leaves out what
// a photo says about itself, such as where it was taken, and whatever else a file carries along.

import type { SnapshotImage } from '@shared/snapshot'
import { host } from '@renderer/lib/host'

const MAX_SIDE = 1600
const MAX_BYTES = 1_500_000
/** Of all pictures together, so that the file still opens on a phone and fits behind a link. */
export const MAX_ALL_BYTES = 7_000_000
/** A small file can claim to be a picture of any size. */
const MAX_PIXELS = 100_000_000

async function drawn(blob: Blob): Promise<Blob | null> {
  const bitmap = await createImageBitmap(blob)
  try {
    const { width, height } = bitmap
    if (width * height > MAX_PIXELS) return null
    const canvas = document.createElement('canvas')
    for (const side of [MAX_SIDE, MAX_SIDE / 2]) {
      const scale = Math.min(1, side / Math.max(width, height))
      canvas.width = Math.max(1, Math.round(width * scale))
      canvas.height = Math.max(1, Math.round(height * scale))
      const context = canvas.getContext('2d')
      if (!context) return null
      context.drawImage(bitmap, 0, 0, canvas.width, canvas.height)
      const out = await new Promise<Blob | null>((resolve) =>
        canvas.toBlob(resolve, 'image/webp', 0.88),
      )
      if (out && out.size <= MAX_BYTES) return out
    }
    return null
  } finally {
    bitmap.close()
  }
}

function dataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(reader.result as string)
    reader.onerror = () => reject(new Error('The picture could not be read'))
    reader.readAsDataURL(blob)
  })
}

const isPicture = (mimeType: string): boolean =>
  /^image\/(?:png|jpeg|gif|webp|bmp|avif)$/i.test(mimeType)

export class SnapshotPictures {
  private bytes = 0
  private readonly drawnBefore = new Map<string, Promise<string | null>>()

  constructor(private readonly sessionId: string) {}

  /** The picture as a data address; null when it is left out. */
  url(image: SnapshotImage): Promise<string | null> {
    const key = 'hash' in image ? image.hash : image.data
    let url = this.drawnBefore.get(key)
    if (!url) this.drawnBefore.set(key, (url = this.draw(image).catch(() => null)))
    return url
  }

  private async draw(image: SnapshotImage): Promise<string | null> {
    const { mimeType, bytes } =
      'hash' in image
        ? await host('sessions.blob', { sessionId: this.sessionId, hash: image.hash })
        : {
            mimeType: image.mimeType,
            bytes: Uint8Array.from(atob(image.data), (char) => char.charCodeAt(0)),
          }
    if (!isPicture(mimeType || image.mimeType) || this.bytes >= MAX_ALL_BYTES) return null
    const data = bytes instanceof ArrayBuffer ? bytes : Uint8Array.from(bytes)
    const blob = await drawn(new Blob([data], { type: mimeType }))
    if (!blob || this.bytes + blob.size > MAX_ALL_BYTES) return null
    this.bytes += blob.size
    return dataUrl(blob)
  }
}
