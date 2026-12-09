import { createHandLandmarker } from './hand-model'

const task = createHandLandmarker(true)
let canvas: OffscreenCanvas | undefined
let context: OffscreenCanvasRenderingContext2D | null = null

function bitmapToImageData(bitmap: ImageBitmap) {
  try {
    const w = bitmap.width, h = bitmap.height
    if (!canvas) {
      canvas = new OffscreenCanvas(w, h)
      context = canvas.getContext('2d', { willReadFrequently: true })
    } else if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w
      canvas.height = h
    }
    context!.drawImage(bitmap, 0, 0, w, h)
    return context!.getImageData(0, 0, w, h)
  } finally {
    bitmap.close()
  }
}

void task.then(
  () => self.postMessage({ type: 'ready' }),
  (error: unknown) => self.postMessage({ type: 'error', error: String(error) }),
)
self.onmessage = async ({ data }: MessageEvent<{ image?: ImageData; bitmap?: ImageBitmap; time: number }>) => {
  try {
    const model = await task
    const start = performance.now()
    const image = data.bitmap ? bitmapToImageData(data.bitmap) : data.image!
    const result = model.detectForVideo(image, data.time)
    self.postMessage({ type: 'result', result, elapsed: performance.now() - start, time: data.time })
  } catch (error) {
    data.bitmap?.close()
    self.postMessage({ type: 'error', error: String(error) })
  }
}
