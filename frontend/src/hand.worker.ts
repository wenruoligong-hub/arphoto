import { createHandLandmarker } from './hand-model'

const task = createHandLandmarker(true)
void task.then(
  () => self.postMessage({ type: 'ready' }),
  (error: unknown) => self.postMessage({ type: 'error', error: String(error) }),
)
self.onmessage = async ({ data }: MessageEvent<{ image: ImageData; time: number }>) => {
  try {
    const model = await task
    const start = performance.now()
    const result = model.detectForVideo(data.image, data.time)
    self.postMessage({ type: 'result', result, elapsed: performance.now() - start, time: data.time })
  } catch (error) {
    self.postMessage({ type: 'error', error: String(error) })
  }
}
