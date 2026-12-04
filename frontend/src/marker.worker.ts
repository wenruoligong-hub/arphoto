import { AR } from 'js-aruco2'
import type { NaturalFeatureTracker } from './natural'
import { PHOTO_TAG_ID, photoFromHelper, usablePhoto, type Quad } from './photo-geometry'

const detector = new AR.Detector({ dictionaryName: 'ARUCO_MIP_36h12', maxHammingDistance: 2 })
let natural: NaturalFeatureTracker | undefined
type Frames = { type: 'frame'; image: ImageData; timestamp: number; sequence: number;
  mode: 'aruco'|'natural'|'photo'; heightOverWidth: number }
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
      natural = undefined
      self.postMessage({ type:'template', request:data.request, error:(error as Error).message })
    }
    return
  }
  const { image, timestamp, sequence, mode } = data
  const started = performance.now()
  try {
    let marker: Marker | undefined, photo: Quad | undefined, featureQuality: number | undefined, inliers: number | undefined
    if (mode === 'aruco') {
      marker=detector.detect(image).find(item => item.id === 42)
    } else {
      const helper=mode === 'photo' && detector.detect(image).find(item => item.id === PHOTO_TAG_ID)
      const mapped=helper && photoFromHelper(helper.corners as Quad,data.heightOverWidth)
      if (mapped && usablePhoto(mapped.photo,image.width,image.height)) {
        marker={ id:PHOTO_TAG_ID, corners:mapped.square }
        photo=mapped.photo
      } else {
        const match=natural?.detect(image)
        if (match) {
          marker={ id:42, corners:match.corners }
          photo=match.photo
          featureQuality=match.quality
          inliers=match.inliers
        }
      }
    }
    self.postMessage({ type:'frame', marker, photo, width:image.width, height:image.height, timestamp, sequence,
      elapsed:performance.now()-started, featureQuality, inliers })
  } catch (error) {
    self.postMessage({ type:'frame-error', error:String(error) })
  }
}
