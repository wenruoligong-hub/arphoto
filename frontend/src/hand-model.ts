import { FilesetResolver, HandLandmarker } from '@mediapipe/tasks-vision'

export async function createHandLandmarker(worker: boolean) {
  const base = new URL('/wasm', globalThis.location.href).href
  const fileset = await FilesetResolver.forVisionTasks(base, worker)
  return HandLandmarker.createFromOptions(fileset, {
    baseOptions: { modelAssetPath: new URL('/models/hand_landmarker.task', globalThis.location.href).href, delegate: 'CPU' },
    canvas: worker ? new OffscreenCanvas(1, 1) : document.createElement('canvas'),
    runningMode: 'VIDEO', numHands: 2,
    minHandDetectionConfidence: .55, minHandPresenceConfidence: .50, minTrackingConfidence: .50,
  })
}
