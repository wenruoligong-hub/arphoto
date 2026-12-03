import { cover } from './geometry'

import { recordingCapability } from './ui'

export class ARRecorder {
  private recorder?: MediaRecorder
  private stream?: MediaStream
  private canvas?: HTMLCanvasElement
  private ctx?: CanvasRenderingContext2D
  private chunks: Blob[] = []
  private last = -Infinity
  private pending?: Promise<File>
  private started = 0
  public capturedFrames = 0
  public lastBytes = 0
  public lastMime?: string
  public lastSeconds?: number

  get active() { return this.recorder?.state === 'recording' }
  get stopping() { return !!this.recorder && this.recorder.state === 'inactive' }
  get elapsed() { return this.started ? (performance.now() - this.started)/1000 : 0 }

  start(portrait: boolean) {
    if (this.active || this.stopping) throw new Error('录制正在进行。')
    const capability = recordingCapability()
    if (!capability.capture || !capability.recorder || capability.mime === 'unavailable') {
      throw new Error('当前浏览器无法合成录屏。可使用 iPhone 控制中心的屏幕录制。')
    }
    this.canvas = document.createElement('canvas')
    this.canvas.width = portrait ? 720 : 1280
    this.canvas.height = portrait ? 1280 : 720
    this.ctx = this.canvas.getContext('2d', { alpha: false })!
    this.capturedFrames = 0
    this.chunks = []
    try {
      this.stream = this.canvas.captureStream(30)
      const recorder = this.recorder = new MediaRecorder(this.stream, {
        mimeType: capability.mime, videoBitsPerSecond: 5_000_000,
      })
      this.pending = new Promise<File>((resolve,reject) => {
        recorder.ondataavailable = event => { if (event.data.size) this.chunks.push(event.data) }
        recorder.onerror = () => { this.dispose(); reject(new Error('录制中断。可尝试 iPhone 系统录屏。')) }
        recorder.onstop = () => {
          const mime = recorder.mimeType || capability.mime
          const extension = mime.startsWith('video/mp4') ? 'mp4' : 'webm'
          const file = new File(this.chunks, `Spatial-Photo-${Date.now()}.${extension}`, { type: mime })
          this.lastMime = mime
          this.lastBytes = file.size
          this.lastSeconds = this.elapsed
          this.dispose()
          if (this.capturedFrames < 2 || !file.size) reject(new Error('未录到有效画面，请重试。'))
          else resolve(file)
        }
      })
      // Handle asynchronous encoder failure even when the user hasn't pressed stop.
      void this.pending.catch(() => {})
      recorder.start(500)
      this.started = performance.now()
      this.last = -Infinity
    } catch (error) {
      this.dispose()
      throw error
    }
  }

  frame(now: number, video: HTMLVideoElement, gl: HTMLCanvasElement, viewportWidth: number, viewportHeight: number) {
    if (!this.active || !this.canvas || !this.ctx || !video.videoWidth || video.readyState < 2 || now - this.last < 29) return
    const { width, height } = this.canvas
    const camera = cover(video.videoWidth, video.videoHeight, viewportWidth, viewportHeight)
    const target = cover(viewportWidth, viewportHeight, width, height)
    const ctx = this.ctx
    ctx.fillStyle = '#101418'
    ctx.fillRect(0, 0, width, height)
    ctx.drawImage(video, camera.x*target.scale+target.x, camera.y*target.scale+target.y,
      video.videoWidth*camera.scale*target.scale, video.videoHeight*camera.scale*target.scale)
    ctx.drawImage(gl, target.x, target.y, viewportWidth*target.scale, viewportHeight*target.scale)
    this.last = now
    this.capturedFrames++
  }

  async stop() {
    const current = this.pending
    if (!current || !this.recorder) throw new Error('没有进行中的录制。')
    if (this.active) this.recorder.stop()
    return current
  }

  private dispose() {
    this.stream?.getTracks().forEach(track => track.stop())
    this.recorder = this.pending = this.stream = this.ctx = this.canvas = undefined
    this.started = 0
    this.chunks = []
  }
}
