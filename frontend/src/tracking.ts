import { Euler, Quaternion, Vector3 } from 'three'
import { AR } from 'js-aruco2'
import { intrinsics, makePoseEstimator, type Intrinsics, type Pose } from './geometry'
import type { NaturalFeatureTracker } from './natural'
import { usablePhoto, type Quad } from './photo-geometry'

export type TrackingState = 'TRACKING' | 'LIMITED' | 'LOST' | 'RELOCALIZING'
export interface TrackingProvider {
  start(): void
  stop(): void
  update(video: HTMLVideoElement, timestamp: number): void
  getCameraPose(): Pose | undefined
  getTrackingState(): TrackingState
  getConfidence(): number
  reset(): void
}
export function trackingState(age: number, relocalizing: boolean, limited = 145, lost = 480): TrackingState {
  return age > lost ? 'LOST' : age > limited ? 'LIMITED' : relocalizing ? 'RELOCALIZING' : 'TRACKING'
}

type MarkerFrame = {
  marker?: Marker; width: number; height: number; timestamp: number; sequence: number; elapsed: number
  featureQuality?: number; inliers?: number; photo?: Quad
}

export class OrientationAssist {
  /** Seconds. deviceorientation arrives unsynchronised with rendering and leads the delayed camera video. */
  smoothing = .035
  private sensor?: Quaternion
  private current?: Quaternion
  private smoothedAt = 0
  private reference?: Quaternion
  private readonly euler = new Euler()
  private readonly backward = new Quaternion(-Math.SQRT1_2, 0, 0, Math.SQRT1_2)
  private readonly screen = new Quaternion()
  private readonly z = new Vector3(0, 0, 1)
  private readonly delta = new Quaternion()
  private generation = 0
  active = false
  private motion?: { alpha: number | null; beta: number | null; gamma: number | null }
  get angularRate() { return this.motion }
  get hasOrientation() { return this.sensor !== undefined }

  async enable(includeMotion = true) {
    const generation = this.generation
    const types = [window.DeviceOrientationEvent, includeMotion ? window.DeviceMotionEvent : undefined]
    if (!types[0]) throw new Error('此浏览器无设备方向传感器。')
    const permissions = await Promise.all(types.map(type => {
      const request = (type as unknown as { requestPermission?: () => Promise<string> })?.requestPermission
      return request ? request.call(type) : Promise.resolve(type ? 'granted' : 'unavailable')
    }))
    if (generation !== this.generation) return
    if (permissions[0] !== 'granted') throw new Error('未授予设备方向权限。')
    window.addEventListener('deviceorientation', this.onSensor)
    if (permissions[1] === 'granted') window.addEventListener('devicemotion', this.onMotion)
    this.active = true
  }

  private onSensor = (event: DeviceOrientationEvent) => {
    if (event.alpha === null || event.beta === null || event.gamma === null) return
    const rad = Math.PI / 180
    const angle = window.screen.orientation?.angle ?? (window.orientation as number | undefined) ?? 0
    ;(this.sensor ??= new Quaternion()).setFromEuler(this.euler.set(event.beta*rad, event.alpha*rad, -event.gamma*rad, 'YXZ'))
      .multiply(this.backward).multiply(this.screen.setFromAxisAngle(this.z, -angle * rad))
  }

  /** Advance the smoothed orientation toward the latest sensor reading once per use. */
  private sample() {
    if (!this.sensor) return
    const now = performance.now()
    if (!this.current) {
      this.current = this.sensor.clone()
    } else if (this.smoothing <= 0) {
      this.current.copy(this.sensor)
    } else {
      const dt = Math.max(0, (now - this.smoothedAt) / 1000)
      this.current.slerp(this.sensor, 1 - Math.exp(-dt / Math.max(.001, this.smoothing)))
    }
    this.smoothedAt = now
  }

  private onMotion = (event: DeviceMotionEvent) => {
    const rate = event.rotationRate
    if (rate) this.motion = { alpha: rate.alpha, beta: rate.beta, gamma: rate.gamma }
  }

  anchor() {
    this.sample()
    if (this.current) (this.reference ??= new Quaternion()).copy(this.current)
  }
  predict(out: Quaternion, visual: Quaternion, maxAngle = .20) {
    this.sample()
    if (maxAngle === Infinity && !this.reference) this.anchor()
    if (this.current && this.reference) {
      this.delta.copy(this.reference).invert().multiply(this.current)
      if (this.delta.w < 0) this.delta.set(-this.delta.x, -this.delta.y, -this.delta.z, -this.delta.w)
      const angle = 2 * Math.acos(Math.min(1, this.delta.w))
      if (angle > maxAngle) this.delta.slerp(new Quaternion(), 1 - maxAngle / angle)
      return out.copy(visual).multiply(this.delta).normalize()
    }
    return out.copy(visual)
  }
  /** The sensor world is Y-up; render coordinates relate to it through the visual pose at the anchor. */
  worldUp(out: Vector3, visual: Quaternion) {
    if (!this.reference) return undefined
    return out.set(0, 1, 0).applyQuaternion(this.delta.copy(visual).multiply(this.reference.clone().invert())).normalize()
  }
  stop() {
    this.generation++
    window.removeEventListener('deviceorientation', this.onSensor)
    window.removeEventListener('devicemotion', this.onMotion)
    this.motion = undefined
    this.active = false
    this.sensor = this.current = this.reference = undefined
  }
}

export class MarkerTrackingProvider implements TrackingProvider {
  markerSize = 0.15
  fov = 68
  positionTau = .095
  rotationTau = .11
  processingWidth = 512
  rate = 22
  calibration: Intrinsics = intrinsics(1280, 720, this.fov)
  private detector?: InstanceType<typeof AR.Detector>
  private worker?: Worker
  private useWorker = true
  private bitmapFallback = typeof createImageBitmap !== 'function' || typeof OffscreenCanvas === 'undefined'
  private templateId = 0
  private templateWait?: { id: number; accept: (count: number) => void; reject: (error: Error) => void }
  private naturalFactor = 1
  naturalError?: string
  mode: 'aruco' | 'natural' | 'photo' = 'aruco'
  private photoSource?: ImageData
  private photoTracker?: NaturalFeatureTracker
  private photoFallback?: Promise<number>
  private photoQuad?: Quad
  private photoAnchored = false
  private photoSeen = -Infinity
  inliers: number | undefined
  private sample: number | undefined
  private phase: TrackingState = 'LOST'
  private time = 0
  private lastFrame = -Infinity
  private lastDetection = -Infinity
  private lastVideoTime = -1
  private reacquiredAt = -Infinity
  private confidence = 0
  private sequence = 0
  private previousWidth = 0
  private previousHeight = 0
  private projectionKey = ''
  private estimator = makePoseEstimator(this.markerSize, this.calibration)
  private raw?: Pose
  private visual?: Pose
  private predicted?: Pose
  private enabled = false
  private lastCorners?: Pixel[]
  readonly imu = new OrientationAssist()
  readonly canvas = document.createElement('canvas')
  private context = this.canvas.getContext('2d', { willReadFrequently: true })!
  runtimeMs = 0
  accepted = 0

  start() {
    this.stop()
    this.enabled = true
    this.reset()
    if (this.useWorker) {
      try {
        this.worker = new Worker(new URL('./marker.worker.ts', import.meta.url), { type: 'module' })
        this.worker.onmessage = ({ data }: MessageEvent<
          (MarkerFrame & { type: 'frame' })
          | { type: 'template'; request: number; features?: number; error?: string }
          | { type: 'frame-error'; error: string }
        >) => {
          if (data.type === 'frame') {
            if (data.sequence === this.sequence) this.sample = undefined
            this.accept(data)
          } else if (data.type === 'template' && this.templateWait?.id === data.request) {
            if (data.features !== undefined) this.templateWait.accept(data.features)
            else this.templateWait.reject(new Error(data.error || '参考图初始化失败。'))
            this.templateWait = undefined
          } else if (data.type === 'frame-error') {
            this.naturalError = data.error
            this.disableWorker()
          }
        }
        this.worker.onerror = () => { this.disableWorker() }
      } catch {
        this.disableWorker()
      }
    }
  }

  private disableWorker() {
    this.worker?.terminate()
    this.worker = undefined
    this.sample = undefined
    this.useWorker = false
    this.templateWait?.reject(new Error('设备无法启动自然图像 Worker。'))
    this.templateWait = undefined
    if (this.mode !== 'photo') this.useMarker()
    else if (this.photoSource) {
      const source = this.photoSource
      void this.startPhotoFallback(source).catch(error => {
        if (this.photoSource === source) this.naturalError = (error as Error).message
      })
    }
  }

  stop() {
    this.worker?.terminate()
    this.worker = undefined
    this.enabled = false
    this.templateWait?.reject(new Error('本次 AR 会话已结束。'))
    this.templateWait = undefined
    this.imu.stop()
    this.useMarker()
  }

  reset() {
    this.raw = this.visual = this.predicted = undefined
    this.sample = undefined
    this.sequence++
    this.phase = 'LOST'
    this.confidence = this.accepted = 0
    this.lastDetection = this.lastFrame = this.reacquiredAt = -Infinity
    this.lastVideoTime = -1
    this.lastCorners = this.photoQuad = undefined
    this.photoAnchored = false
    this.photoSeen = -Infinity
    this.inliers = undefined
  }

  async setNaturalReference(file: File) {
    const worker = this.worker
    const url = URL.createObjectURL(file)
    try {
      const photo = new Image()
      photo.src = url
      await photo.decode()
      if (!worker || worker !== this.worker) throw new Error('请先开启 AR。此模式需要可用的视觉 Worker。')
      const count = await this.prepareTemplate(this.referencePixels(photo),worker)
      this.naturalFactor = Math.min(photo.naturalWidth,photo.naturalHeight)/photo.naturalWidth
      this.mode = 'natural'
      this.naturalError = undefined
      this.reset()
      return count
    } finally {
      URL.revokeObjectURL(url)
    }
  }

  async setPhotoReference(photo: HTMLImageElement) {
    const source = this.referencePixels(photo)
    this.photoSource = source
    this.naturalFactor = Math.min(1,photo.naturalHeight/photo.naturalWidth)
    this.mode = 'photo'
    this.naturalError = undefined
    this.reset()
    if (!this.worker) return this.startPhotoFallback(source)
    try {
      // Retain the original pixels for main-thread tracking if the worker stops.
      const copy = new ImageData(new Uint8ClampedArray(source.data),source.width,source.height)
      return await this.prepareTemplate(copy,this.worker,true)
    } catch (error) {
      if (this.photoSource === source && !this.worker && this.enabled) return this.startPhotoFallback(source)
      throw error
    }
  }

  private startPhotoFallback(source: ImageData) {
    return this.photoFallback ??= import('./natural').then(({ NaturalFeatureTracker }) => {
      if (this.photoSource !== source) throw new Error('本次 AR 会话已结束。')
      const tracker = new NaturalFeatureTracker()
      const count = tracker.set(source,true)
      this.photoTracker = tracker
      this.naturalError = undefined
      return count
    })
  }

  private referencePixels(photo: HTMLImageElement) {
    const scale = Math.min(1,480 / Math.max(photo.naturalWidth,photo.naturalHeight))
    const canvas = document.createElement('canvas')
    canvas.width = Math.round(photo.naturalWidth*scale)
    canvas.height = Math.round(photo.naturalHeight*scale)
    if (Math.min(canvas.width,canvas.height) < 110) throw new Error('参考图的较短边至少需要 110 像素。')
    const context = canvas.getContext('2d')!
    context.drawImage(photo,0,0,canvas.width,canvas.height)
    return context.getImageData(0,0,canvas.width,canvas.height)
  }

  private prepareTemplate(image: ImageData, worker: Worker, photoMode = false) {
    const request = ++this.templateId
    return new Promise<number>((resolve,reject) => {
      const timer = window.setTimeout(() => {
        if (this.templateWait?.id === request) this.templateWait = undefined
        reject(new Error('自然图像预处理超时。'))
      },8000)
      this.templateWait?.reject(new Error('正在改用另一张参考图。'))
      this.templateWait = { id:request, accept:count => { clearTimeout(timer); resolve(count) },
        reject:error => { clearTimeout(timer); reject(error) } }
      worker.postMessage({type:'template',image,request,photoMode},[image.data.buffer])
    })
  }

  private get lossThreshold() { return this.mode === 'photo' ? 850 : 480 }
  private get limitedThreshold() { return this.mode === 'photo' ? 260 : 145 }

  getPhotoQuad() {
    return this.photoAnchored || this.time-this.photoSeen <= this.lossThreshold ? this.photoQuad : undefined
  }

  holdPhotoAnchor() {
    if (this.photoAnchored || this.mode !== 'photo' || !this.visual || !this.photoQuad) return
    // Preserve the accepted camera pose and discard any matches still in flight.
    this.photoAnchored = true
    this.sequence++
    this.sample = undefined
    this.imu.anchor()
    this.phase = 'TRACKING'
  }

  useMarker() {
    this.mode = 'aruco'
    this.photoSource = this.photoTracker = this.photoFallback = undefined
    this.naturalFactor = 1
    this.reset()
  }

  update(video: HTMLVideoElement, now: number) {
    this.time = now
    if (!this.enabled || !video.videoWidth || !video.videoHeight || video.readyState < 2) {
      this.phase = 'LOST'
      return
    }
    const width = video.videoWidth, height = video.videoHeight
    const actualMarkerSize = this.markerSize*this.naturalFactor
    const key = [width, height, this.fov, actualMarkerSize, this.mode].join(':')
    if (key !== this.projectionKey) {
      this.calibration = intrinsics(width, height, this.fov)
      this.estimator = makePoseEstimator(actualMarkerSize, this.calibration)
      this.projectionKey = key
      if (!this.photoAnchored) this.reset()
    }
    if (this.photoAnchored) {
      this.phase = 'TRACKING'
      return
    }
    const delta = Math.min(.1, Math.max(.001, (now - this.lastFrame) / 1000))
    this.lastFrame = now
    const age = now - this.lastDetection
    const recentlyRelocked = now - this.reacquiredAt < 280
    this.phase = trackingState(age,recentlyRelocked,this.limitedThreshold,this.lossThreshold)
    if (this.visual && this.raw && age < this.lossThreshold) {
      this.visual.position.lerp(this.raw.position, 1 - Math.exp(-delta / this.positionTau))
      this.visual.orientation.slerp(this.raw.orientation, 1 - Math.exp(-delta / this.rotationTau))
    }
    if (this.sample !== undefined && now - this.sample > 1100) this.disableWorker()
    const rate = this.mode === 'aruco' ? this.rate : Math.min(this.rate,this.worker ? 15 : 9)
    if (this.sample !== undefined || now - this.lastCapture < 1000 / rate || video.currentTime === this.lastVideoTime) return
    if (this.mode === 'photo' && !this.worker && !this.photoTracker) return
    this.lastVideoTime = video.currentTime
    this.lastCapture = now
    // Keep small screen photos large enough for feature matching even at low render quality.
    const processingWidth = this.mode === 'photo' ? Math.max(this.processingWidth,640) : this.processingWidth
    const processingScale = Math.min(1, processingWidth / Math.max(width, height))
    const dw = Math.round(width * processingScale), dh = Math.round(height * processingScale)
    if (this.worker && !this.bitmapFallback) {
      const worker = this.worker, sequence = this.sequence, mode = this.mode
      this.sample = now
      void createImageBitmap(video, { resizeWidth: dw, resizeHeight: dh }).then(bitmap => {
        if (this.worker !== worker || sequence !== this.sequence) { bitmap.close(); return }
        worker.postMessage({ type: 'frame', bitmap, timestamp: now, sequence, mode }, [bitmap])
      }, () => {
        if (this.worker !== worker || sequence !== this.sequence) return
        this.bitmapFallback = true
        this.sample = undefined
      })
      return
    }
    if (dw !== this.previousWidth || dh !== this.previousHeight) {
      this.canvas.width = this.previousWidth = dw
      this.canvas.height = this.previousHeight = dh
    }
    this.context.drawImage(video, 0, 0, dw, dh)
    const image = this.context.getImageData(0, 0, dw, dh)
    if (this.worker) {
      this.sample = now
      this.worker.postMessage({ type:'frame', image, timestamp: now, sequence: this.sequence, mode:this.mode }, [image.data.buffer])
      return
    }
    const start = performance.now()
    const match = this.mode === 'photo' ? this.photoTracker?.detect(image) : undefined
    let marker: Marker | undefined
    if (match) marker = { id:42,corners:match.corners }
    if (this.mode === 'aruco') {
      this.detector ??= new AR.Detector({ dictionaryName: 'ARUCO_MIP_36h12', maxHammingDistance: 2 })
      marker = this.detector.detect(image).find(item => item.id === 42)
    }
    this.accept({ marker, photo:match?.photo, inliers:match?.inliers, featureQuality:match?.quality,
      width:dw, height:dh, timestamp:now, sequence:this.sequence, elapsed:performance.now()-start })
  }
  private lastCapture = -Infinity

  private accept({ marker, width, height, timestamp, sequence, elapsed, featureQuality, inliers, photo }: MarkerFrame) {
    if (!this.enabled || sequence !== this.sequence || this.time - timestamp > (this.mode === 'photo' ? 550 : 350)) return
    this.runtimeMs = elapsed
    if (!marker) return
    const k = this.calibration
    const corners = marker.corners.map(p => ({ x: p.x * k.width / width, y: p.y * k.height / height }))
    const shortest = Math.min(...corners.map((p,i) => Math.hypot(p.x-corners[(i+1)%4].x, p.y-corners[(i+1)%4].y)))
    if (shortest < 23 * k.width / width) return
    const pose = this.estimator(corners, this.raw)
    // Photo corners are extrapolated from interior feature matches, so allow more error than a detected tag edge.
    const maxRelativeError = this.mode === 'photo' ? .07 : .035
    if (!pose || pose.error > Math.max(4, shortest * maxRelativeError)) return
    const stale = timestamp - this.lastDetection > this.lossThreshold
    if (!stale && this.raw && (pose.position.distanceTo(this.raw.position) > .56
      || pose.orientation.angleTo(this.raw.orientation) > 1.0)) return
    this.lastCorners = corners
    if (photo && usablePhoto(photo,width,height)) {
      const normalized = photo.map(point => ({ x:point.x/width,y:point.y/height })) as Quad
      if (this.photoQuad && !stale) this.photoQuad.forEach((point,index) => {
        point.x += (normalized[index].x-point.x)*.67
        point.y += (normalized[index].y-point.y)*.67
      })
      else this.photoQuad = normalized
      this.photoSeen = timestamp
    }
    this.inliers = inliers
    this.raw = pose
    this.lastDetection = timestamp
    this.accepted++
    if (stale) this.reacquiredAt = this.time
    if (!this.visual) this.visual = { position: pose.position.clone(), orientation: pose.orientation.clone(), error: pose.error }
    this.imu.anchor()
    this.confidence = Math.min(1, shortest / (k.width * .13)) * Math.exp(-pose.error / Math.max(3, shortest*.05)) * (featureQuality ?? 1)
  }

  calibrateAt(distance: number) {
    const corners = this.lastCorners
    if (!corners || this.phase !== 'TRACKING') throw new Error('请先正对定位卡并保持跟踪。')
    const lengths = corners.map((p,i) => Math.hypot(p.x-corners[(i+1)%4].x, p.y-corners[(i+1)%4].y))
    if (Math.max(...lengths) / Math.min(...lengths) > 1.17) throw new Error('请保持镜头与定位卡平行。')
    const focal = distance * lengths.reduce((a,b) => a+b, 0) / (4 * this.markerSize * this.naturalFactor)
    const k = this.calibration
    const fov = 360 / Math.PI * Math.atan(Math.max(k.width,k.height) / (2*focal))
    if (fov < 40 || fov > 95) throw new Error('标定距离或定位卡尺寸超出可用范围。')
    this.fov = Math.round(fov * 10) / 10
    return this.fov
  }

  getTrackingState() { return this.phase }
  getConfidence() {
    if (this.photoAnchored) return this.confidence
    const age = this.time - this.lastDetection
    const limited = this.limitedThreshold
    return this.phase === 'LOST' ? 0 : this.confidence * (age > limited ? Math.max(.1, 1 - (age - limited)/(this.lossThreshold-limited)) : 1)
  }
  /** Gravity up in render coordinates, from the orientation sensor, once the photo anchor is held. */
  worldUp(out: Vector3) {
    return this.visual && this.photoAnchored ? this.imu.worldUp(out, this.visual.orientation) : undefined
  }
  getCameraPose() {
    if (!this.visual) return
    if (!this.imu.active || (!this.photoAnchored && this.phase !== 'LIMITED')) return this.visual
    this.predicted ??= { position: new Vector3(), orientation: new Quaternion(), error: 0 }
    this.predicted.position.copy(this.visual.position)
    this.imu.predict(this.predicted.orientation, this.visual.orientation, this.photoAnchored ? Infinity : .20)
    return this.predicted
  }
  get execution() { return this.worker ? 'worker' : 'main' }
  get reprojectionError() { return this.raw?.error }
}
