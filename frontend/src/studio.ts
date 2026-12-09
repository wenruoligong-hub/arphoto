import { Vector3 } from 'three'
import { cover } from './geometry'
import { hasRoomPreview, sceneAsset, type Scene, type SceneAsset } from './api'
import { CameraManager } from './camera'
import { HandTrackingManager } from './gestures'
import { InteractionStateMachine, SpatialInteraction } from './interaction'
import { AdaptiveQualityManager } from './performance'
import { PhotoTransfer } from './photo-transfer'
import { SplatSceneManager } from './rendering'
import { MarkerTrackingProvider } from './tracking'
import { capacity, el, megabytes, number, toast } from './ui'

type Mode = 'closed' | 'preview' | 'ar'
type Coordinates = { x: number; y: number }
type Endurance = { start: number; frames: number; losses: number; checksum: number; steps: number;
  minFps: number; maxP95: number; limited: number; finished?: number; interrupted?: string }

const labels = { TRACKING: '定位稳定', LIMITED: '跟踪受限', LOST: '寻找定位卡', RELOCALIZING: '正在恢复定位' }
// The camera is requested at up to 30 fps.
const AR_FALLBACK_FPS = 30
const LONG_PRESS_MS = 650
const ULTRA_ASSET: SceneAsset = 'original'
const ULTRA_DPR = 3
// Photo AR draws over the camera at 30 fps with the lighter AR copy of large scenes and near-invisible
// splats dropped. It renders at 3x while the view holds still and at 2x while it moves (see rendering.ts).
const AR_DPR = 3
const AR_ASSET: SceneAsset = 'ar'
const AR_MIN_ALPHA = 2 / 255

function cap(number: number, min: number, max: number) {
  return Math.min(Math.max(number, min), max)
}

export class Studio {
  readonly view: SplatSceneManager
  readonly tracking = new MarkerTrackingProvider()
  readonly hands = new HandTrackingManager(message => this.log(message))
  readonly quality = new AdaptiveQualityManager()
  readonly camera: CameraManager
  readonly interaction: SpatialInteraction
  private readonly root = el('studio')
  private readonly canvas = el<HTMLCanvasElement>('gl')
  private readonly video = el<HTMLVideoElement>('camera')
  private readonly errors: { time: string; message: string }[] = []
  private state: Mode = 'closed'
  private scene?: Scene
  private photoMode=false
  private cardDiagnostic = false
  private transfer?: PhotoTransfer
  private photoError=''
  private photoReady = false
  private normalMarkerSize=.15
  private loadId = 0
  private modeChange = 0
  private frameId = 0
  private lastFrame = 0
  private pacedAt = 0
  private readonly up = new Vector3()
  private reportedAt = 0
  private pacedVideoFrame?: number
  private lastDisplay = -Infinity
  private previewYaw = 0
  private previewPitch = 0
  private zoom = 1
  private touchTool: 'rotate' | 'move' = 'rotate'
  private activePointers = new Map<number, Coordinates>()
  private pinchDistance = 0
  private pointerTravel = 0
  private pointerStart = 0
  private capturedCamera = false
  private cameraResolution?: { width: number; height: number; facing: string }
  private maxLandmarks = 0
  private markerFrames = 0
  private handStatus = 'idle'
  private cameraMode = '未测试'
  private visualTest = false
  private gpuSample = false
  private needsGpuSample = true
  private endurance?: Endurance
  private lastReport: Record<string, unknown> = {}
  private contextError = false
  private glError = false

  constructor(private readonly states: InteractionStateMachine, private readonly onClose: (report: object) => void,
              private readonly exportReport: () => void) {
    // `?bench` exposes GPU frame times to the performance tests; nothing is collected otherwise.
    if (new URLSearchParams(location.search).has('bench'))
      Object.defineProperty(window,'spatialBench',{ value:{ gpuMs:() => this.view.benchGpuMs(), scale:(value?: number) => this.view.benchScale(value),
        noSupport:() => { this.view.benchNoSupport=true },
        // Camera-relative metres, fixed in the room once set.
        offset:(x: number, y: number, z: number) => { if (this.transfer) this.transfer.benchOffset=new Vector3(x,y,z).applyQuaternion(this.view.camera.quaternion) },
        // Draw the current view back to back with the GPU kept busy, and return milliseconds per frame.
        drawLoop:(frames: number, regenerate=false) => {
          const gl=this.view.gl, pixel=new Uint8Array(4)
          // Reading a pixel back waits for the GPU; finish() alone does not in Chrome.
          const sync=() => gl.readPixels(0,0,1,1,gl.RGBA,gl.UNSIGNED_BYTE,pixel)
          this.view.draw(); sync()
          const start=performance.now()
          for (let i=0;i<frames;i++) { if (regenerate) this.view.mesh?.updateVersion(); this.view.draw(); sync() }
          return (performance.now()-start)/frames
        } }, configurable:true })
    this.view = new SplatSceneManager(this.canvas, message => this.log(message), lost => {
      this.contextError = lost
      this.needsGpuSample = true
      if (lost) {
        this.quality.loss()
        this.applyQuality()
        this.message('WebGL 暂时中断，等待恢复。')
      } else {
        this.log('WebGL 已恢复，重新载入高斯模型。')
        this.message('')
        void this.loadRoamSupport()
      }
    })
    const gl = this.view.gl
    this.view.renderer.debug.onShaderError = (_gl, program, vertex, fragment) => {
      this.glError = true
      this.log([gl.getProgramInfoLog(program), gl.getShaderInfoLog(vertex), gl.getShaderInfoLog(fragment)].filter(Boolean).join(' ').slice(0,600))
      this.message('高斯 Shader 编译失败，请导出诊断。')
    }
    this.camera = new CameraManager(this.video, message => this.showCameraError(message))
    this.interaction = new SpatialInteraction(states, this.view)
    this.bind()
    this.applyQuality()
  }

  async open(scene: Scene, test = false, cardDiagnostic = false) {
    this.leaveAr()
    this.visualTest = test || this.visualTest
    this.cardDiagnostic = cardDiagnostic
    this.state = 'preview'
    this.scene = scene
    this.root.hidden = false
    this.root.dataset.mode = 'preview'
    this.resetPreview()
    this.updateButtons()
    this.states.to('SCENE_READY')
    el('studio-title').textContent = scene.title
    this.showAsset(sceneAsset(scene, ULTRA_ASSET))
    if (!this.frameId) this.frameId = requestAnimationFrame(this.frame)
    if (this.view.mesh && this.view.current?.id === scene.id && this.view.asset?.kind === 'original') {
      this.showAsset(this.view.asset)
      return
    }
    await this.load(scene)
  }

  private showAsset(asset: ReturnType<typeof sceneAsset> | undefined) {
    if (!asset) return
    const label=asset.kind === 'original' ? '极清' : asset.label
    el('studio-details').textContent = `${label} · ${number.format(asset.splats)} 高斯 · ${megabytes(asset.bytes)}`
  }

  private async loadRoamSupport() {
    if (!this.photoMode || !this.scene) return
    const generation=this.modeChange
    try { await this.view.loadRoamSupport(this.scene) }
    catch {
      if (generation === this.modeChange) this.log('漫游补洞层加载失败，继续使用原始模型。',false)
    }
  }

  private async load(scene: Scene) {
    const id = ++this.loadId
    this.needsGpuSample = true
    this.gpuSample = false
    this.glError = false
    this.view.unload()
    this.message('正在读取并解码极清高斯模型…')
    el<HTMLButtonElement>('open-ar').disabled = true
    try {
      const progress = (ratio?: number) => {
        if (id !== this.loadId) return
        if (ratio !== undefined && ratio < 1) this.message(`正在下载极清高斯模型 · ${Math.round(ratio*100)}%`)
        else this.message('正在初始化高斯渲染…')
      }
      await this.view.load(scene, ULTRA_ASSET, progress)
      if (id !== this.loadId) return
      this.showAsset(this.view.asset)
      this.message('')
      void this.loadRoamSupport()
    } catch (error) {
      if (id !== this.loadId) return
      this.message('高斯模型读取失败。请返回场景库重试。')
      this.log(String(error))
      throw error
    } finally {
      if (id === this.loadId) el<HTMLButtonElement>('open-ar').disabled = !this.view.mesh
    }
  }

  private async openAR() {
    if (!this.view.mesh || this.state !== 'preview') return
    const photoMode = !this.cardDiagnostic
    const generation = ++this.modeChange
    this.state = 'ar'
    this.photoMode=photoMode
    this.view.resetResolution()
    if (photoMode) history.pushState({ spatialAr:true }, '')
    this.photoError=''
    this.photoReady = false
    this.view.object.visible=false
    this.states.to('AR_INITIALIZING')
    this.root.dataset.mode = 'ar'
    this.video.hidden = false
    this.normalMarkerSize=this.tracking.markerSize
    this.tracking.start()
    if (photoMode) {
      this.tracking.markerSize=.065
      el<HTMLInputElement>('marker-size').value='6.5'
      el<HTMLInputElement>('marker-size').min='2'
      el('marker-size-label').textContent='展示照片宽度（cm）'
    }
    this.hands.start()
    this.interaction.reset()
    this.updateButtons()
    this.message('请允许访问后置摄像头')
    // Request access in the click handler before the reference image finishes loading.
    const camera=this.camera.start().catch(error => {
      if (generation === this.modeChange) this.showCameraError(CameraManager.error(error))
    })
    if (photoMode) void this.tracking.imu.enable(false).catch(error => {
      if (generation === this.modeChange) this.log((error as Error).message,false)
    })
    if (photoMode && this.scene) {
      const photo=new Image()
      photo.src=this.scene.assets['photo.jpg']
      try {
        await photo.decode()
        if (generation !== this.modeChange) return
        this.transfer=new PhotoTransfer(this.view,photo)
        await this.tracking.setPhotoReference(photo)
        if (generation === this.modeChange) this.photoReady = true
      } catch (error) {
        if (generation === this.modeChange) this.photoError=(error as Error).message || '参考照片加载失败。'
      }
    }
    await camera
    if (generation !== this.modeChange) return
    this.cameraMode = this.video.videoWidth ? '已启动' : this.cameraMode
    void this.loadRoamSupport()
    if (photoMode) void this.swapAsset(AR_ASSET)
    // WebGPU is opt-in, to compare it against WebGL on real phones: `?webgpu` sorts in a Worker when the view
    // changed, like WebGL; `?webgpu=gpu-sort` sorts on the GPU every frame. WebGL stays the fallback.
    const webgpu=new URLSearchParams(location.search).get('webgpu')
    if (photoMode && webgpu !== null) void this.view.enableWebGpu(webgpu === 'gpu-sort' ? 'gpu' : 'cpu').then(enabled => {
      if (generation !== this.modeChange) this.view.disableWebGpu()
      else if (!enabled) this.log('WebGPU 不可用，照片 AR 继续使用 WebGL 渲染。', false)
    })
  }

  openDebug() { el('debug').hidden = false }

  private leaveAr() {
    const restore = this.photoMode && (this.view.asset?.kind === 'ar' || this.view.pendingAsset === 'ar')
    this.modeChange++
    this.transfer?.dispose()
    this.transfer=undefined
    if (this.photoMode) {
      this.tracking.markerSize=this.normalMarkerSize
      el<HTMLInputElement>('marker-size').value=String(this.normalMarkerSize*100)
      el<HTMLInputElement>('marker-size').min='5'
      el('marker-size-label').textContent='定位卡边长（cm）'
    }
    this.photoMode=false
    this.view.disableWebGpu()
    // The preview shows the full scene again; the revalidated download is usually served from cache.
    if (restore) void this.swapAsset(ULTRA_ASSET)
    this.tracking.stop()
    this.hands.stop()
    this.camera?.stop()
    this.video.hidden = true
    el('camera-error').hidden = el('natural-clear').hidden = true
    this.activePointers.clear()
    this.finishEndurance('退出 AR')
    this.states.to('SCENE_READY')
  }

  private exit() {
    if (this.state === 'ar') {
      // Leaving by a control rather than the back gesture: drop the history entry AR added.
      if (this.photoMode && (history.state as { spatialAr?: boolean } | null)?.spatialAr) history.back()
      this.recordReport()
      this.leaveAr()
      this.state = 'preview'
      this.root.dataset.mode = 'preview'
      this.updateButtons()
      this.message('')
      return
    }
    this.recordReport()
    cancelAnimationFrame(this.frameId)
    this.frameId = 0
    this.state = 'closed'
    this.root.hidden = true
    el('debug').hidden = true
    this.loadId++
    this.view.unload()
    this.onClose(this.lastReport)
  }

  private updateButtons() {
    const ar = this.state === 'ar'
    const close = el('close-studio')
    close.setAttribute('aria-label', ar ? '退出 AR' : '退出预览')
    close.title = ar ? '退出 AR' : '退出预览'
    el('preview-actions').hidden = el('preview-help').hidden = ar
    el('preview-help').textContent = hasRoomPreview(this.scene) ? '拖动环视 · 双指前后移动' : '拖动改变视角 · 双指缩放'
    el('ar-controls').hidden = el('tracking-status').hidden = !ar
    this.root.dataset.photoMode=String(ar && this.photoMode)
    el('ar-tool').hidden=el('ar-expand').hidden=this.photoMode
    el('natural-select').hidden=el('calibrate').hidden=!this.cardDiagnostic
    el('calibration-distance').closest('label')!.hidden=!this.cardDiagnostic
    el('marker-size').closest('label')!.hidden=!ar
    this.applyQuality()
  }

  private message(message: string) { el('stage-message').textContent = message }

  private showCameraError(message: string) {
    this.cameraMode = message
    el('camera-error').hidden = false
    el('camera-error-text').textContent = message
    this.log(message, false)
  }

  private log(message: string, show = true) {
    if (this.errors.length >= 16) this.errors.shift()
    this.errors.push({ time: new Date().toISOString(), message })
    if (show) toast(message)
  }

  private resetPreview() { this.previewYaw = this.previewPitch = 0; this.zoom = 1 }

  // Every view is 极清: the original PLY with all Gaussians, no LOD, at the device pixel ratio up to 3x.
  // LOD only returns while recovering from a lost WebGL context, so the page keeps rendering.
  private applyQuality() {
    const level = this.quality.current
    const sharp = !this.contextError
    const photoAr = this.state === 'ar' && this.photoMode
    this.view.setQuality(photoAr ? AR_DPR : ULTRA_DPR, level.lod, level.renderScale, !sharp, sharp, photoAr ? AR_MIN_ALPHA : undefined)
    this.hands.rate = level.hands
    this.tracking.processingWidth = level.trackSize
    this.tracking.rate = level.trackHz
    // Photo AR does not record; 720p halves the camera decode and frame copies against 1080p.
    this.camera?.setResolution(this.state === 'ar' && this.photoMode ? 'standard' : 'high')
  }

  private frame = (now: number) => {
    if (this.state === 'closed') return
    this.frameId = requestAnimationFrame(this.frame)
    if (document.hidden) { this.lastFrame = 0; return }
    const ar = this.state === 'ar'
    if (ar && !this.cameraFrameDue(now)) return
    const dt = this.lastFrame ? Math.min(.10,(now-this.lastFrame)/1000) : 1/60
    this.lastFrame = now

    if (ar && this.camera.isStalled && el('camera-error').hidden) this.showCameraError('摄像头画面已暂停。轻点重试恢复。')
    if (ar) {
      this.tracking.update(this.video, now)
      // Once the photo scene is placed no gesture changes anything; skip hand detection to save its cost.
      const phase = this.transfer?.shot.phase
      this.hands.paused = this.photoMode && (phase === 'launching' || phase === 'placed')
      this.hands.update(this.video, now)
      const state = this.tracking.getTrackingState()
      const pose = this.tracking.getCameraPose()
      const valid = !!pose && state !== 'LOST'
      if (pose) this.view.tracked(pose, this.tracking.calibration)
      // Judge rendering against the rate the camera was asked for: the measured rate drops when rendering
      // is slow, since frame callbacks are skipped, which would hide the slowdown.
      this.view.frameBudgetMs = 1000 / Math.min(60, Math.max(15, this.camera.settings?.frameRate ?? 30))
      if (this.photoMode) {
        this.transfer?.update(now,dt,this.video,valid ? this.tracking.getPhotoQuad() : undefined,this.tracking.calibration,this.hands.hand,
          this.tracking.worldUp(this.up))
        if (this.transfer?.photoLocked) this.tracking.holdPhotoAnchor()
      }
      else this.interaction.update(now,dt,valid,state === 'TRACKING' ? this.hands.hand : undefined,this.tracking.calibration)
      if (this.video.videoWidth > 0) {
        this.capturedCamera = true
        if (this.cameraResolution?.width !== this.video.videoWidth || this.cameraResolution?.height !== this.video.videoHeight) {
          this.cameraResolution = { width:this.video.videoWidth, height:this.video.videoHeight,
            facing:this.camera.settings?.facingMode ?? 'unavailable' }
        }
      }
      this.maxLandmarks = Math.max(this.maxLandmarks, this.hands.hand?.landmarks.length ?? 0)
      this.markerFrames = Math.max(this.markerFrames, this.tracking.accepted)
      this.handStatus = this.hands.status
    } else {
      this.view.preview(this.previewYaw, this.previewPitch, this.zoom)
      if (this.view.effects.update(this.view.focus, this.view.localHand, 1, 0, 1, 1, now))
        this.view.mesh?.updateVersion()
    }
    try {
      this.view.draw()
      if (!this.contextError && this.needsGpuSample && this.view.firstRender && this.view.object.visible) this.sampleGpu()
    } catch (error) {
      if (!this.glError) this.log(String(error))
      this.glError = true
    }
    // Frame statistics only; rendering stays at 极清.
    this.quality.frame(now, ar ? this.hands.runtimeMs : 0, false, ar ? this.pacedFps : undefined)
    if (now - this.lastDisplay >= 250) this.refresh(now)
    if (ar && this.photoMode && now - this.reportedAt > 5000) this.reportPerformance(now)
  }

  /**
   * Pace AR drawing to the camera cadence without 33/50 ms VSync beat stalls:
   * before the heavy splat scene appears, particles animate smoothly up to 60 fps;
   * once visible, frames land cleanly on the camera interval with fresh IMU rotation
   * even if the video callback is a millisecond late across a VSync boundary.
   */
  private cameraFrameDue(now: number) {
    const elapsed = now - this.pacedAt
    if (this.photoMode && !this.view.object.visible) {
      if (elapsed < 14.5) return false
      this.pacedVideoFrame = this.camera.videoFrame
      this.pacedAt = now
      return true
    }
    const frame = this.camera.videoFrame
    const interval = 1000 / this.pacedFps
    // Without frame callbacks draw at the requested camera rate; while the camera stalls keep drawing at 10 fps.
    if (frame !== undefined && elapsed < 100) {
      if (frame !== this.pacedVideoFrame) {
        if (elapsed < interval * .72) return false
      } else if (elapsed < interval - 2) {
        return false
      }
    } else if (elapsed < 1000 / AR_FALLBACK_FPS - 2) {
      return false
    }
    this.pacedVideoFrame = frame
    this.pacedAt = now
    return true
  }

  private get pacedFps() {
    return Math.min(60, Math.max(15, this.camera.videoFrame !== undefined && this.camera.fps > 0 ? this.camera.fps : AR_FALLBACK_FPS))
  }

  /** Replace the loaded scene with another of its assets, keeping the current one visible until it is ready. */
  private async swapAsset(kind: SceneAsset) {
    const scene = this.scene
    if (!scene || !this.view.mesh || this.view.current?.id !== scene.id) return
    const target = sceneAsset(scene, kind).kind
    // Leaving and re-entering AR quickly must not let the earlier full-size download land in AR.
    if (this.view.asset?.kind === target) { this.view.cancelLoad(); return }
    if (this.view.pendingAsset === target) return
    try {
      await this.view.load(scene, kind)
      if (scene === this.scene) this.showAsset(this.view.asset)
    } catch (error) {
      this.log(`模型切换失败，继续使用已加载的版本。 ${String(error).slice(0,120)}`, false)
    }
  }

  private resetAnchor() {
    this.tracking.reset()
    if (this.photoMode) this.transfer?.reset()
    else this.interaction.reset()
  }

  /** Send AR frame statistics to the Mac every 5 seconds, so rendering can be tuned on real phones. */
  private reportPerformance(now: number) {
    this.reportedAt = now
    const stats = this.quality.stats, transfer = this.transfer?.snapshot()
    const report = { fps:+stats.fps.toFixed(1), p50:+stats.p50.toFixed(1), p95:+stats.p95.toFixed(1),
      dropped:+stats.droppedRatio.toFixed(3), longTasks:stats.longTasks, cameraFps:+(this.camera.fps || 0).toFixed(1),
      phase:transfer?.phase, resolution:transfer?.resolution, asset:this.view.asset?.kind, splats:this.view.activeSplats,
      sorts:this.view.sortRequests, renderer:this.view.splatRenderer, webgpu:this.view.webGpuState, dpr:this.view.dpr,
      scene:this.scene?.id, screen:[this.view.width, this.view.height], device:navigator.userAgent.slice(0, 160) }
    void fetch('/api/performance', { method:'POST', headers:{ 'Content-Type':'application/json' }, body:JSON.stringify(report),
      keepalive:true }).catch(() => { /* Reporting is best effort. */ })
  }

  private sampleGpu() {
    const gl = this.view.gl
    const pixel = new Uint8Array(4)
    const fractions = [.21,.34,.5,.66,.79]
    for (const y of fractions) {
      for (const x of fractions) {
        gl.readPixels(Math.floor(gl.drawingBufferWidth*x), Math.floor(gl.drawingBufferHeight*y),
          1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixel)
        if (pixel[3] > 8) {
          this.gpuSample = true
          this.needsGpuSample = false
          return
        }
      }
    }
    // Stop synchronous readback after a bounded sample; AR may be outside the frustum.
    this.needsGpuSample = false
  }

  private refresh(now: number) {
    this.lastDisplay = now
    if (this.state === 'ar') {
      const state = this.tracking.getTrackingState()
      const status = el('tracking-status')
      status.textContent = state === 'LOST' && this.tracking.mode === 'natural' ? '寻找参考图' : labels[state]
      status.dataset.state = state
      const interaction = this.states.state
      const message = !this.capturedCamera || !this.video.videoWidth ? '等待摄像头画面'
        : state === 'LOST' ? this.tracking.mode === 'natural' ? '对准参考图的平面原件' : '对准定位卡，保持完整黑框可见'
        : state === 'LIMITED' ? this.tracking.mode === 'natural' ? '缓慢移动，让参考图回到画面中' : '缓慢移动，让定位卡回到画面中'
        : interaction === 'GRABBING' || interaction === 'DRAGGING' ? '移动手部，松开后放置'
        : this.interaction.isExpanded ? '伸出手掌，或轻触模型扰动粒子'
        : this.touchTool === 'move' ? '拖动画面移动微缩模型，松开以放置'
        : '捏合抓取微缩模型 · 松手展开';
      if (this.photoMode) {
        const locked=!!this.transfer?.photoLocked
        status.dataset.state=locked ? 'TRACKING' : 'LOST'
        status.textContent=locked ? '照片已识别' : '寻找展示照片'
        const transfer=this.transfer
        if (transfer?.shot.phase === 'placed') {
          status.dataset.state=transfer.roomTracking ? 'TRACKING' : 'LIMITED'
          status.textContent=transfer.roomTracking ? '实景追踪' : '移动追踪受限'
        }
      }
      if (!this.contextError && !this.glError && (this.photoMode || !this.view.loading)) {
        this.message(this.photoMode ? this.photoHint() : message)
      }
      const button = el<HTMLButtonElement>('ar-expand')
      button.textContent = this.interaction.isExpanded ? '收回' : '放置并展开'
      button.disabled = state === 'LOST' || state === 'RELOCALIZING' || interaction === 'COLLAPSING'
    }
    if (this.endurance && !this.endurance.finished) {
      const stats = this.quality.stats
      this.endurance.checksum += stats.fps
      this.endurance.minFps = Math.min(this.endurance.minFps, stats.fps || Infinity)
      this.endurance.maxP95 = Math.max(this.endurance.maxP95, stats.p95)
      this.endurance.steps++
      this.endurance.limited += Number(this.tracking.getTrackingState() !== 'TRACKING')
      const seconds = Math.floor((now - this.endurance.start) / 1000)
      el('endurance').textContent = `测试进行中 ${Math.min(600,seconds)}/600 秒`
      if (seconds >= 600) this.finishEndurance()
    }
    if (!el('debug').hidden) {
      const stats = this.snapshot()
      el('debug-stats').textContent = JSON.stringify(stats, null, 2)
    }
  }

  private photoHint() {
    if (this.photoError) return this.photoError
    if (!this.video.videoWidth) return '等待摄像头画面'
    if (!this.photoReady) return '正在准备参考照片'
    const transfer=this.transfer
    if (!transfer || (transfer.shot.phase === 'ready' && !transfer.photoLocked)) {
      return this.tracking.naturalError || '在另一部手机的相册打开原图，再对准整张照片'
    }
    switch (transfer.shot.phase) {
      case 'ready': return '已锁定，展示手机可以移开。捏合拇指和食指，或轻点画面'
      case 'gathering': return '照片粒子正在聚到指尖'
      case 'held': return '松开手指展开 3D 场景，也可轻点画面'
      case 'launching': return '3D 场景正在展开'
      case 'placed': return transfer.roomTracking ? '移动拍摄手机，在实景中查看 3D 场景' : '让有纹理的地面或墙面进入镜头'
    }
  }

  private recordReport() { this.lastReport = this.snapshot() }
  snapshot(): Record<string, unknown> {
    const stats = this.quality.stats
    const k = this.tracking.calibration
    const pose = this.tracking.getCameraPose()
    const asset = this.view.asset
    const endurance = this.endurance && {
      elapsed: Math.round(((this.endurance.finished ?? performance.now())-this.endurance.start)/1000),
      frames: stats.frameCount - this.endurance.frames,
      contextLosses: stats.contextLosses - this.endurance.losses,
      minFps: Number.isFinite(this.endurance.minFps) ? this.endurance.minFps : null,
      averageFps: this.endurance.checksum / Math.max(1,this.endurance.steps),
      maxP95: this.endurance.maxP95,
      limitedFraction: this.endurance.limited / Math.max(1,this.endurance.steps),
      finished: !!this.endurance.finished, interrupted: this.endurance.interrupted ?? null,
    }
    return {
      device: capacity(), mode: this.state, photoTransfer: this.transfer?.snapshot(), camera: {
        active: this.capturedCamera, last: this.cameraMode, width: this.cameraResolution?.width ?? 'unavailable',
        height: this.cameraResolution?.height ?? 'unavailable', facing: this.cameraResolution?.facing ?? 'unavailable',
        fps: this.camera.fps || 'unavailable',
      },
      webgl: this.view.gl.getParameter(this.view.gl.VERSION), webglLive: !this.contextError,
      tracking: {
        mode: this.tracking.mode === 'photo' ? 'Photo transfer' : this.tracking.mode === 'natural' ? 'ORB planar (experimental)' : 'ARUCO_MIP_36h12', execution: this.tracking.execution,
        naturalFeature: 'experimental', naturalInliers: this.tracking.inliers ?? 'unavailable', naturalError: this.tracking.naturalError,
        state: this.tracking.getTrackingState(),
        confidence: this.tracking.getConfidence(), frames: this.markerFrames,
        errorPx: this.tracking.reprojectionError ?? 'unavailable', markerSize: this.tracking.markerSize,
        intrinsics: k, imu: this.tracking.imu.active, angularRate: this.tracking.imu.angularRate ?? 'unavailable', position: pose?.position.toArray() ?? 'unavailable',
        quaternion: pose?.orientation.toArray() ?? 'unavailable',
      },
      hand: { status: this.hands.status === 'idle' ? this.handStatus : this.hands.status,
        execution: this.hands.mode, hz: this.hands.hz || 'unavailable', inferenceMs: this.hands.runtimeMs || 'unavailable',
        maxLandmarks: this.maxLandmarks, confidence: this.hands.hand?.confidence ?? 'unavailable',
        handedness: this.hands.hand?.handedness ?? 'unavailable', gesture: this.hands.hand?.gesture ?? 'NONE',
        durationMs: this.hands.hand?.duration ?? 0, palmNormal: this.hands.hand?.normal.toArray() ?? 'unavailable',
      },
      state: this.states.state, interactionHistory: this.states.history,
      viewport: [this.view.width,this.view.height], pixelRatio: this.view.dpr, quality: this.quality.current.name,
      rendering: { ...stats, longTasks: PerformanceObserver.supportedEntryTypes?.includes('longtask') ? stats.longTasks : 'unavailable',
        activeSplats: Number.isFinite(this.view.activeSplats) ? this.view.activeSplats : 0,
        sourceSplats: asset?.splats ?? 0, assetBytes: asset?.bytes ?? 0, asset: asset?.kind ?? 'unavailable',
        lodEnabled: this.view.lodEnabled, depthSortRequests:this.view.sortRequests, splatRenderer:this.view.splatRenderer, webgpu:this.view.webGpuState,
        firstFrame: this.view.firstRender, shaderError: this.glError, sampledNonTransparent: this.gpuSample,
        diameter: this.interaction.diameter, reveal: this.interaction.reveal, fieldStrength: this.view.effects.fieldStrength, position: this.interaction.position.toArray(),
        splatRotation: this.interaction.rotation.toArray(), contextLost: this.view.lost,
      },
      endurance: endurance ?? 'not-started',
      errors: this.errors,
    }
  }

  private finishEndurance(interrupted?: string) {
    if (!this.endurance || this.endurance.finished) return
    this.endurance.finished = performance.now()
    this.endurance.interrupted = interrupted
    el('endurance').textContent = interrupted ? '重新开始耐久测试' : '耐久测试完成'
    el<HTMLButtonElement>('endurance').disabled = false
    this.recordReport()
  }

  private bind() {
    el('close-studio').addEventListener('click', () => this.exit())
    el('open-ar').addEventListener('click', () => { void this.openAR() })
    el('preview-reset').addEventListener('click', () => this.resetPreview())
    el('camera-back').addEventListener('click', () => this.exit())
    el('camera-retry').addEventListener('click', () => {
      this.camera.stop()
      el('camera-error').hidden = true
      void this.camera.start().catch(error => this.showCameraError(CameraManager.error(error)))
    })
    el('debug-toggle').addEventListener('click', () => { el('debug').hidden = !el('debug').hidden })
    el('ar-reset').addEventListener('click', () => this.resetAnchor())
    // The system back gesture leaves photo AR, since its screen shows only the scene.
    window.addEventListener('popstate', () => { if (this.state === 'ar' && this.photoMode) this.exit() })
    el('ar-expand').addEventListener('click', () => this.interaction.toggle())
    el('ar-tool').addEventListener('click', () => {
      this.touchTool = this.touchTool === 'rotate' ? 'move' : 'rotate'
      const button = el('ar-tool')
      button.textContent = this.touchTool === 'rotate' ? '移动' : '旋转'
      button.setAttribute('aria-pressed', String(this.touchTool === 'move'))
    })
    el('debug-export').addEventListener('click', this.exportReport)
    for (const [id,min,max,apply] of [
      ['marker-size',2,100,(value: number) => {
        this.tracking.markerSize = value/100
        if (this.photoMode) { this.tracking.reset(); this.transfer?.reset() }
        this.interaction.reset()
      }],
      ['camera-fov',40,95,(value: number) => { this.tracking.fov = value }],
      ['position-tau',25,380,(value: number) => { this.tracking.positionTau = value/1000 }],
      ['rotation-tau',25,380,(value: number) => { this.tracking.rotationTau = value/1000 }],
      ['pinch-in',.12,.48,(value: number) => { this.hands.gestures.pinch.contact = Math.min(value,this.hands.gestures.pinch.release-.05) }],
      ['pinch-out',.25,.75,(value: number) => { this.hands.gestures.pinch.release = Math.max(value,this.hands.gestures.pinch.contact+.05) }],
    ] as const) {
      const field = el<HTMLInputElement>(id)
      field.addEventListener('change', () => {
        const lower=id === 'marker-size' && this.photoMode ? 2 : min
        const value = cap(Number(field.value) || lower,lower,max)
        field.value = String(value)
        apply(value)
      })
    }
    el('calibrate').addEventListener('click', () => {
      const value = el<HTMLInputElement>('calibration-distance').valueAsNumber
      if (!Number.isFinite(value) || value < 15 || value > 250) { el('debug-message').textContent = '请输入 15–250 cm 的实测距离。'; return }
      try {
        el<HTMLInputElement>('camera-fov').value = String(this.tracking.calibrateAt(value/100))
        el('debug-message').textContent = '标定完成，保持卡片可见以重新锁定。'
      } catch (error) { el('debug-message').textContent = (error as Error).message }
    })
    el('imu').addEventListener('click', () => {
      if (this.state !== 'ar') { el('debug-message').textContent = '请先开启 AR。'; return }
      void this.tracking.imu.enable().then(() => {
        el('debug-message').textContent = this.photoMode ? '已启用方向跟随。' : '已启用短时方向预测，位置仍由定位卡解算。'
      },error => { el('debug-message').textContent = (error as Error).message })
    })
    const referenceInput = el<HTMLInputElement>('natural-file')
    el('natural-select').addEventListener('click', () => {
      if (this.state !== 'ar') { el('debug-message').textContent = '请先开启 AR。'; return }
      referenceInput.click()
    })
    referenceInput.addEventListener('change', () => {
      const file = referenceInput.files?.[0]
      referenceInput.value = ''
      if (!file) return
      el('debug-message').textContent = '正在提取参考图特征…'
      void this.tracking.setNaturalReference(file).then(count => {
        this.interaction.reset()
        el('natural-clear').hidden = false
        el('debug-message').textContent = `实验模式 · 已提取 ${count} 个特征。将边长设置为参考图的实际外宽。`
      },error => { el('debug-message').textContent = (error as Error).message })
    })
    el('natural-clear').addEventListener('click', () => {
      this.tracking.useMarker()
      this.interaction.reset()
      el('natural-clear').hidden = true
      el('debug-message').textContent = '已切回 ArUco 定位卡。请确认黑色方框的实际边长。'
    })
    el('endurance').addEventListener('click', () => {
      if (this.state !== 'ar') { el('debug-message').textContent = '请先开启 AR。'; return }
      this.endurance = { start: performance.now(), frames: this.quality.stats.frameCount,
        losses: this.quality.stats.contextLosses, checksum: 0, steps: 0, minFps: Infinity, maxP95: 0, limited: 0 }
      el<HTMLButtonElement>('endurance').disabled = true
    })
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) return
      this.finishEndurance('页面转入后台')
    })
    window.addEventListener('pagehide', () => this.finishEndurance('页面退出'))
    this.canvas.addEventListener('pointerdown', this.pointerDown)
    this.canvas.addEventListener('pointermove', this.pointerMove)
    this.canvas.addEventListener('pointerup', this.pointerUp)
    this.canvas.addEventListener('pointercancel', this.pointerUp)
    this.canvas.addEventListener('wheel', event => {
      if (this.state !== 'preview') return
      event.preventDefault()
      this.zoom = cap(this.zoom * Math.exp(-event.deltaY*.0015),.7,1.95)
    }, { passive: false })
  }

  private point(event: PointerEvent) {
    const rect = this.canvas.getBoundingClientRect()
    return { x: (event.clientX-rect.left)/rect.width, y: (event.clientY-rect.top)/rect.height }
  }
  private spread() {
    const [a,b] = this.activePointers.values()
    return a && b ? Math.hypot((a.x-b.x)*this.view.width,(a.y-b.y)*this.view.height) : 0
  }
  private pointerDown = (event: PointerEvent) => {
    if (event.button !== 0 || !this.view.mesh) return
    this.canvas.setPointerCapture(event.pointerId)
    const point = this.point(event)
    this.activePointers.set(event.pointerId, point)
    if (this.activePointers.size === 1) {
      this.pointerTravel = 0
      this.pointerStart = performance.now()
      if (this.state === 'ar' && !this.photoMode && this.touchTool === 'move' && this.tracking.getTrackingState() === 'TRACKING')
        this.interaction.beginTouch(point,performance.now())
    }
    if (this.activePointers.size === 2) this.pinchDistance = this.spread()
  }
  private pointerMove = (event: PointerEvent) => {
    const previous = this.activePointers.get(event.pointerId)
    if (!previous) return
    const point = this.point(event)
    this.activePointers.set(event.pointerId, point)
    const dx = point.x-previous.x, dy = point.y-previous.y
    this.pointerTravel += Math.hypot(dx,dy)
    if (this.photoMode) return
    if (this.activePointers.size >= 2) {
      const spread = this.spread()
      const ratio = this.pinchDistance > 8 ? spread/this.pinchDistance : 1
      this.pinchDistance = spread
      if (this.state === 'preview') this.zoom = cap(this.zoom*ratio,.7,1.95)
      else this.interaction.setScale(this.interaction.scale*ratio)
    } else if (this.state === 'preview') {
      if (hasRoomPreview(this.scene)) {
        this.previewYaw = (this.previewYaw + 4*dx) % (2*Math.PI)
        this.previewPitch = cap(this.previewPitch - 3*dy,-1.45,1.45)
      } else {
        this.previewYaw = cap(this.previewYaw + 1.2*dx,-.155,.155)
        this.previewPitch = cap(this.previewPitch - dy,-.095,.095)
      }
    } else if (this.touchTool === 'move') {
      this.interaction.moveTouch(point,performance.now())
    } else {
      this.interaction.rotate(dx*3.2)
    }
  }
  private pointerUp = (event: PointerEvent) => {
    if (!this.activePointers.delete(event.pointerId) || this.activePointers.size) return
    if (this.photoMode) {
      if (this.pointerTravel >= .026 || event.type === 'pointercancel') return
      // The photo AR screen has no controls: a long press finds the photo again, a tap stands in for the pinch.
      if (performance.now() - this.pointerStart > LONG_PRESS_MS) this.resetAnchor()
      else this.transfer?.tap(this.point(event),performance.now())
      return
    }
    if (this.state === 'ar' && this.tracking.getTrackingState() === 'TRACKING') {
      const now = performance.now()
      if (this.touchTool === 'move') this.interaction.endTouch(now)
      if (this.pointerTravel < .018 && event.type !== 'pointercancel') this.interaction.touchRipple(this.point(event),now)
    }
  }

}
