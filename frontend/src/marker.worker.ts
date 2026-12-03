import { AR } from 'js-aruco2'
import type { NaturalFeatureTracker } from './natural'

const detector = new AR.Detector({ dictionaryName: 'ARUCO_MIP_36h12', maxHammingDistance: 2 })
let natural: NaturalFeatureTracker | undefined
type Frames = { type: 'frame'; image: ImageData; timestamp: number; sequence: number; natural: boolean }
type Template = { type: 'template'; image: ImageData; request: number }

self.onmessage = async ({ data }: MessageEvent<Frames | Template>) => {
  if (data.type === 'template') {
    try {
      const { NaturalFeatureTracker } = await import('./natural')
      const next = new NaturalFeatureTracker()
      const features = next.set(data.image)
      natural = next
      self.postMessage({ type:'template', request:data.request, features })
    } catch (error) {
      self.postMessage({ type:'template', request:data.request, error:(error as Error).message })
    }
    return
  }
  const { image, timestamp, sequence } = data
  const started = performance.now()
  try {
    const match = data.natural ? natural?.detect(image) : undefined
    const marker = data.natural ? (match ? { id:42, corners:match.corners } : undefined)
      : detector.detect(image).find(marker => marker.id === 42)
    self.postMessage({ type:'frame', marker, width:image.width, height:image.height, timestamp, sequence,
      elapsed:performance.now()-started, featureQuality:match?.quality, inliers:match?.inliers })
  } catch (error) {
    self.postMessage({ type:'frame-error', error:String(error) })
  }
}
