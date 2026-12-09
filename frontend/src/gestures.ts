import type { HandLandmarker, HandLandmarkerResult, NormalizedLandmark } from '@mediapipe/tasks-vision'
import { Vector3 } from 'three'
import { createHandLandmarker } from './hand-model'

export type Gesture = 'NONE' | 'PINCH' | 'PINCH_HOLD' | 'RELEASE' | 'OPEN_PALM' | 'FIST' | 'SWIPE'
type Point = { x: number; y: number }
export type HandSample = {
  time: number; pinch: Point; palm: Point; palmSize: number; ratio: number; gesture: Gesture;
  handedness: string; confidence: number; vx: number; vy: number; duration: number; normal: Vector3;
  landmarks: NormalizedLandmark[]; visibleHands: NormalizedLandmark[][]; twoHandDistance?: number
}

export class PinchDetector {
  held = false
  contact = .34
  release = .50
  private count = 0
  private since = 0

  update(ratio: number, now: number): Gesture {
    const threshold = this.held ? ratio > this.release : ratio < this.contact
    this.count = threshold ? this.count + 1 : 0
    // One frame closes the pinch, so it responds at once; opening needs two, so a flicker does not drop it.
    if (this.count >= (this.held ? 2 : 1)) {
      this.count = 0
      this.held = !this.held
      if (this.held) this.since = now
      return this.held ? 'PINCH' : 'RELEASE'
    }
    return this.held ? 'PINCH_HOLD' : 'NONE'
  }

  duration(now: number) { return this.held ? now - this.since : 0 }
  reset() { this.held = false; this.count = this.since = 0 }
}

export class HandGestures {
  readonly pinch = new PinchDetector()
  private hand?: HandSample
  private fistFrames = 0
  private openFrames = 0
  private lastSwipe = -Infinity
  private readonly u = new Vector3()
  private readonly v = new Vector3()

  update(result: HandLandmarkerResult, now: number, aspect: number): HandSample | undefined {
    const previous = this.hand && now - this.hand.time < 450 ? this.hand : undefined
    if (!result.landmarks.length) {
      if (!previous || now - previous.time > 170) {
        this.hand = undefined
        this.pinch.reset()
        this.fistFrames = this.openFrames = 0
      }
      return
    }
    const center = (landmarks: NormalizedLandmark[]) => ({
      x: (landmarks[0].x + landmarks[5].x + landmarks[17].x) / 3,
      y: (landmarks[0].y + landmarks[5].y + landmarks[17].y) / 3,
    })
    const distance = (a: Point, b: Point) => Math.hypot((a.x-b.x)*aspect, a.y-b.y)
    const centers = result.landmarks.map(center)
    const labels = result.handedness.map(categories => categories[0])
    let index = 0
    if (previous && centers.length > 1) {
      const score = (i: number) => distance(centers[i], previous.palm) + (labels[i]?.categoryName === previous.handedness ? 0 : .12)
      if (score(1) < score(0)) index = 1
    }
    const landmarks = result.landmarks[index]
    const label = labels[index]
    const same = previous && distance(previous.palm, centers[index]) < .3
    if (!same) { this.pinch.reset(); this.fistFrames = this.openFrames = 0 }
    const dt = same ? Math.max(.012, (now - previous.time) / 1000) : .06
    const gain = same ? 1 - Math.exp(-dt / .048) : 1
    const smooth = (value: number, old: number) => old + gain * (value - old)
    const smoothPoint = (value: Point, old: Point) => ({ x: smooth(value.x, old.x), y: smooth(value.y, old.y) })
    const palmRaw = centers[index]
    const pinchRaw = { x: (landmarks[4].x + landmarks[8].x) / 2, y: (landmarks[4].y + landmarks[8].y) / 2 }
    const palm = same ? smoothPoint(palmRaw, previous.palm) : palmRaw
    const pinch = same ? smoothPoint(pinchRaw, previous.pinch) : pinchRaw
    const palmRawSize = (distance(landmarks[0], landmarks[9]) + distance(landmarks[5], landmarks[17])) / 2
    const palmSize = same ? smooth(palmRawSize, previous.palmSize) : palmRawSize
    const rawRatio = distance(landmarks[4], landmarks[8]) / Math.max(.008, palmRawSize)
    const ratio = same ? smooth(rawRatio, previous.ratio) : rawRatio
    let gesture = this.pinch.update(ratio, now)
    const straight = [[8,6], [12,10], [16,14], [20,18]].filter(([tip,joint]) =>
      distance(landmarks[tip], landmarks[0]) > 1.20 * distance(landmarks[joint], landmarks[0])).length
    const foldedThumb = distance(landmarks[4], landmarks[5]) < .75*palmRawSize
      && distance(landmarks[4], landmarks[9]) < .88*palmRawSize
    this.fistFrames = straight <= 1 && foldedThumb ? this.fistFrames + 1 : 0
    this.openFrames = straight >= 4 && rawRatio > .54 ? this.openFrames + 1 : 0
    const vx = same ? smooth((palm.x - previous.palm.x) / dt, previous.vx) : 0
    const vy = same ? smooth((palm.y - previous.palm.y) / dt, previous.vy) : 0
    if (gesture === 'NONE') {
      if (this.fistFrames === 3) gesture = 'FIST'
      if (this.openFrames >= 2) {
        gesture = 'OPEN_PALM'
        if (Math.abs(vx) > .8 && Math.abs(vy) < Math.abs(vx)*.65 && now - this.lastSwipe > 550) {
          gesture = 'SWIPE'
          this.lastSwipe = now
        }
      }
    }
    const root = landmarks[0], indexBase = landmarks[5], pinkyBase = landmarks[17]
    this.u.set((indexBase.x-root.x)*aspect, indexBase.y-root.y, indexBase.z-root.z)
    this.v.set((pinkyBase.x-root.x)*aspect, pinkyBase.y-root.y, pinkyBase.z-root.z)
    const normal = this.u.clone().cross(this.v).normalize()
    this.hand = {
      time: now, pinch, palm, palmSize, ratio, gesture, normal, landmarks,
      handedness: label?.categoryName ?? 'unavailable', confidence: label?.score ?? 0,
      vx, vy, duration: this.pinch.duration(now), visibleHands: result.landmarks,
      twoHandDistance: centers.length > 1 && this.pinch.held && (() => {
        const other = result.landmarks[1-index]
        const otherPalm = (distance(other[0], other[9]) + distance(other[5], other[17])) / 2
        return distance(other[4], other[8]) / Math.max(.008, otherPalm) < this.pinch.contact * 1.3
      })() ? distance(centers[0], centers[1]) : undefined,
    }
    return this.hand
  }

  reset() {
    this.hand = undefined
    this.pinch.reset()
    this.fistFrames = this.openFrames = 0
  }
}

export class HandTrackingManager {
  readonly gestures = new HandGestures()
  status: 'idle' | 'loading' | 'ready' | 'failed' = 'idle'
  mode: 'worker' | 'main' | 'unavailable' = 'unavailable'
  rate = 22
  runtimeMs = 0
  hz = 0
  samples = 0
  hand?: HandSample
  /** Skip detection while no gesture can change anything, such as after the photo scene is placed. */
  paused = false
  private worker?: Worker
  private bitmapFallback = typeof createImageBitmap !== 'function' || typeof OffscreenCanvas === 'undefined'
  private model?: HandLandmarker
  private generation = 0
  private lastCapture = -Infinity
  private sent = -Infinity
  private lastVideoTime = -1
  private requestedAt = -Infinity
  private captured = 0
  private statStart = 0
  private aspect = 1
  private timer?: number
  private canvas = document.createElement('canvas')
  private ctx = this.canvas.getContext('2d', { willReadFrequently: true })!

  constructor(private report: (message: string) => void) {}

  start() {
    this.stop()
    this.status = 'loading'
    this.statStart = performance.now()
    const generation = this.generation
    if (typeof OffscreenCanvas === 'undefined') { void this.useMain(generation); return }
    const fallback = () => {
      if (generation !== this.generation || this.mode === 'main') return
      void this.useMain(generation)
    }
    try {
      const worker = this.worker = new Worker(new URL('./hand.worker.ts', import.meta.url), { type: 'module' })
      this.mode = 'worker'
      worker.onmessage = ({ data }) => {
        if (generation !== this.generation || this.worker !== worker) return
        if (data.type === 'ready') {
          clearTimeout(this.timer)
          this.status = 'ready'
        } else if (data.type === 'result') {
          this.sent = -Infinity
          this.accept(data.result, data.time, data.elapsed)
        } else if (data.type === 'error') {
          this.report('手势 Worker 初始化或推理异常，切换到节流的主线程检测。')
          fallback()
        }
      }
      worker.onerror = fallback
      this.timer = window.setTimeout(fallback, 8500)
    } catch {
      fallback()
    }
  }

  private async useMain(generation: number) {
    clearTimeout(this.timer)
    this.worker?.terminate()
    this.worker = undefined
    this.sent = -Infinity
    this.mode = 'main'
    this.status = 'loading'
    try {
      const model = await createHandLandmarker(false)
      if (generation !== this.generation) { model.close(); return }
      this.model = model
      this.status = 'ready'
    } catch (error) {
      if (generation !== this.generation) return
      this.status = 'failed'
      this.report(`手势模型不可用。可使用触摸操作。 ${String(error).slice(0,150)}`)
    }
  }

  update(video: HTMLVideoElement, now: number) {
    if (this.hand && now - this.hand.time > 240) this.hand = undefined
    if (this.paused) { this.hand = undefined; return }
    if (this.status !== 'ready' || video.readyState < 2 || !video.videoWidth) return
    if (this.worker && now - this.sent > 1300 && Number.isFinite(this.sent)) {
      void this.useMain(this.generation)
      return
    }
    const interval = 1000 / Math.min(this.rate, this.runtimeMs > 0 ? 750 / this.runtimeMs : 30)
    if (Number.isFinite(this.sent) || now - this.lastCapture < interval || video.currentTime === this.lastVideoTime) return
    this.lastCapture = now
    this.lastVideoTime = video.currentTime
    this.aspect = video.videoWidth / video.videoHeight
    const scale = Math.min(1, 448 / Math.max(video.videoWidth, video.videoHeight))
    const width = Math.round(video.videoWidth * scale), height = Math.round(video.videoHeight * scale)
    if (this.worker && !this.bitmapFallback) {
      const worker = this.worker, generation = this.generation
      this.sent = now
      void createImageBitmap(video, { resizeWidth: width, resizeHeight: height }).then(bitmap => {
        if (this.worker !== worker || generation !== this.generation) { bitmap.close(); return }
        worker.postMessage({ bitmap, time: now }, [bitmap])
      }, () => {
        if (this.worker !== worker || generation !== this.generation) return
        this.bitmapFallback = true
        this.sent = -Infinity
      })
      return
    }
    if (this.canvas.width !== width) this.canvas.width = width
    if (this.canvas.height !== height) this.canvas.height = height
    this.ctx.drawImage(video, 0, 0, width, height)
    if (this.worker) {
      const image = this.ctx.getImageData(0, 0, width, height)
      this.sent = now
      this.worker.postMessage({ image, time: now }, [image.data.buffer])
    } else if (this.model && now - this.requestedAt > interval) {
      this.requestedAt = now
      const generation = this.generation
      window.setTimeout(() => {
        if (!this.model || generation !== this.generation || now !== this.requestedAt) return
        const start = performance.now()
        try {
          this.accept(this.model.detectForVideo(this.canvas, now), now, performance.now() - start)
        } catch (error) {
          this.status = 'failed'
          this.report(`手势检测中断，请使用触摸操作。 ${String(error).slice(0,120)}`)
        }
      }, 0)
    }
  }

  private accept(result: HandLandmarkerResult, time: number, elapsed: number) {
    this.runtimeMs = this.runtimeMs ? .85 * this.runtimeMs + .15 * elapsed : elapsed
    this.captured++
    const now = performance.now()
    if (now - this.statStart >= 1000) {
      this.hz = this.captured * 1000 / (now - this.statStart)
      this.statStart = now
      this.captured = 0
    }
    const hand = this.gestures.update(result, time, this.aspect)
    if (hand) this.samples++
    this.hand = hand
  }

  stop() {
    this.generation++
    clearTimeout(this.timer)
    this.model?.close()
    this.worker?.terminate()
    this.model = this.worker = this.hand = undefined
    this.status = 'idle'
    this.mode = 'unavailable'
    this.gestures.reset()
    this.lastCapture = this.sent = this.requestedAt = -Infinity
    this.runtimeMs = this.hz = this.captured = this.samples = 0
    this.lastVideoTime = -1
  }
}
