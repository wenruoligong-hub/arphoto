import { AR } from 'js-aruco2'
import type { NaturalFeatureTracker } from './natural'
import type { Quad } from './photo-geometry'

const detector = new AR.Detector({ dictionaryName: 'ARUCO_MIP_36h12', maxHammingDistance: 2 })
let natural: NaturalFeatureTracker | undefined
type Frames = { type: 'frame'; image?: ImageData; bitmap?: ImageBitmap; timestamp: number; sequence: number;
  mode: 'aruco'|'natural'|'photo' }
type Template = { type: 'template'; image: ImageData; request: number; photoMode: boolean }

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

self.onmessage = async ({ data }: MessageEvent<Frames | Template>) => {
  if (data.type === 'template') {
    try {
      const { NaturalFeatureTracker } = await import('./natural')
      const next = new NaturalFeatureTracker()
      const features = next.set(data.image,data.photoMode)
      natural = next
      self.postMessage({ type:'template', request:data.request, features })
    } catch (error) {
      natural = undefined
      self.postMessage({ type:'template', request:data.request, error:(error as Error).message })
    }
    return
  }
  const { timestamp, sequence, mode } = data
  const started = performance.now()
  try {
    const image = data.bitmap ? bitmapToImageData(data.bitmap) : data.image!
    let marker: Marker | undefined, photo: Quad | undefined, featureQuality: number | undefined, inliers: number | undefined
    if (mode === 'aruco') {
      marker=detector.detect(image).find(item => item.id === 42)
    } else {
      const match=natural?.detect(image)
      if (match) {
        marker={ id:42, corners:match.corners }
        photo=match.photo
        featureQuality=match.quality
        inliers=match.inliers
      }
    }
    self.postMessage({ type:'frame', marker, photo, width:image.width, height:image.height, timestamp, sequence,
      elapsed:performance.now()-started, featureQuality, inliers })
  } catch (error) {
    self.postMessage({ type:'frame-error', error:String(error) })
  }
}
