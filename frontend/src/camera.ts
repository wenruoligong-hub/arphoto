const sizes = { low:[960,540], standard:[1280,720], high:[1920,1080] } as const
type CameraResolution = keyof typeof sizes

export class CameraManager {
  private stream?: MediaStream
  private pending?: Promise<void>
  private generation = 0
  private wanted = false
  private needsTap = false
  private resolution: CameraResolution = 'standard'
  private track?: MediaStreamTrack
  private frameId?: number
  private samples = 0
  private sampleStart = 0
  private lastFrame = 0
  videoFrame?: number
  fps = 0

  constructor(readonly video: HTMLVideoElement, private report: (error: string) => void) {
    video.muted = video.autoplay = video.playsInline = true
    document.addEventListener('visibilitychange', this.visibility)
    window.addEventListener('pagehide', this.release)
    window.addEventListener('pageshow', this.visibility)
  }

  async start() {
    this.wanted = true
    this.needsTap = false
    if (this.pending) await this.pending
    if (this.wanted) await this.acquire()
  }

  private acquire() {
    if (this.pending) return this.pending
    if (this.stream?.getVideoTracks().some(track => track.readyState === 'live')) {
      return this.video.play()
    }
    const generation = ++this.generation
    this.pending = this.open(generation).finally(() => { this.pending = undefined })
    return this.pending
  }

  private async open(generation: number) {
    if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia) {
      throw new Error('摄像头需要已受信任的 HTTPS。请先安装并信任本机证书。')
    }
    const constraints = {
      facingMode: { ideal: 'environment' },
      ...this.captureConstraints(),
    }
    let stream: MediaStream
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: constraints })
    } catch (error) {
      if (error instanceof DOMException && error.name === 'OverconstrainedError') {
        stream = await navigator.mediaDevices.getUserMedia({
          audio: false, video: { facingMode: { ideal: 'environment' } },
        })
      } else {
        throw error
      }
    }
    if (generation !== this.generation || !this.wanted || document.hidden) {
      stream.getTracks().forEach(track => track.stop())
      return
    }
    this.stream = stream
    this.track = stream.getVideoTracks()[0]
    this.track.addEventListener('ended', this.ended)
    this.video.srcObject = stream
    try {
      await this.video.play()
    } catch (error) {
      this.release()
      throw error
    }
    if (generation !== this.generation) return
    this.sampleStart = performance.now()
    this.lastFrame = this.sampleStart
    this.fps = this.samples = 0
    const count = (now: number) => {
      this.lastFrame = now
      this.videoFrame=(this.videoFrame ?? 0)+1
      this.samples++
      if (now - this.sampleStart >= 1000) {
        this.fps = this.samples * 1000 / (now - this.sampleStart)
        this.samples = 0
        this.sampleStart = now
      }
      this.frameId = this.video.requestVideoFrameCallback(count)
    }
    if (this.video.requestVideoFrameCallback) this.frameId = this.video.requestVideoFrameCallback(count)
  }

  private captureConstraints() {
    const [width,height]=sizes[this.resolution]
    return { width:{ideal:width}, height:{ideal:height}, frameRate:{ideal:30,max:30} }
  }

  setResolution(resolution: CameraResolution) {
    if (resolution === this.resolution) return
    this.resolution = resolution
    if (!this.track) return
    void this.track.applyConstraints(this.captureConstraints()).catch(() => { /* The negotiated camera resolution remains active. */ })
  }

  private ended = () => {
    this.release()
    this.needsTap = true
    this.report('摄像头连接已结束，轻点画面重新开启。')
  }

  get settings() { return this.track?.getSettings() }

  get isStalled() {
    return this.lastFrame > 0 && performance.now() - this.lastFrame > 2400 && !!this.video.requestVideoFrameCallback
  }

  private release = () => {
    this.generation++
    if (this.frameId !== undefined) this.video.cancelVideoFrameCallback?.(this.frameId)
    this.frameId = undefined
    this.track?.removeEventListener('ended', this.ended)
    this.stream?.getTracks().forEach(track => track.stop())
    this.stream = this.track = undefined
    this.video.srcObject = null
    this.videoFrame=undefined
    this.fps = this.lastFrame = 0
  }

  private visibility = () => {
    if (document.hidden) {
      this.release()
    } else if (this.wanted && !this.needsTap) {
      const pending = this.pending
      const resume = () => {
        if (!this.wanted || document.hidden) return
        void this.acquire().catch(() => {
          this.needsTap = true
          this.report('轻点画面恢复摄像头。')
        })
      }
      if (pending) void pending.then(resume, resume)
      else resume()
    }
  }

  stop() {
    this.wanted = false
    this.release()
  }

  dispose() {
    this.stop()
    document.removeEventListener('visibilitychange', this.visibility)
    window.removeEventListener('pagehide', this.release)
    window.removeEventListener('pageshow', this.visibility)
  }

  static error(error: unknown) {
    const name = (error as Error)?.name
    if (name === 'NotAllowedError' || name === 'SecurityError') return '摄像头权限被拒绝。请在 Safari 网站设置中允许访问。'
    if (name === 'NotFoundError' || name === 'NotReadableError') return '摄像头不可用。请关闭占用摄像头的应用后再试。'
    return error instanceof Error ? error.message : '无法开启摄像头。'
  }
}
