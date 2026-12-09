export type QualityChoice = 'auto' | 'low' | 'medium' | 'high'
const levels = [
  { name: 'low', dpr: 1, lod: 160_000, renderScale: 1.10, hands: 15, trackSize: 384, trackHz: 16 },
  { name: 'medium', dpr: 1.45, lod: 420_000, renderScale: .94, hands: 22, trackSize: 512, trackHz: 23 },
  { name: 'high', dpr: 1.85, lod: 800_000, renderScale: .76, hands: 28, trackSize: 640, trackHz: 28 },
] as const

export class AdaptiveQualityManager {
  private frameTimes = new Float64Array(240)
  private count = 0
  private index = 0
  private last = 0
  private evaluated = 0
  private changed = 0
  private bad = 0
  private good = 0
  private level = 2
  private choice: QualityChoice = 'auto'
  private observer?: PerformanceObserver
  stats = { fps: 0, p50: 0, p95: 0, droppedRatio: 0, longTasks: 0, frameCount: 0, contextLosses: 0 }

  constructor() {
    if (typeof PerformanceObserver !== 'undefined' && PerformanceObserver.supportedEntryTypes?.includes('longtask')) {
      this.observer = new PerformanceObserver(entries => { this.stats.longTasks += entries.getEntries().length })
      this.observer.observe({ entryTypes: ['longtask'] })
    }
  }

  get current() { return levels[this.level] }
  get selection() { return this.choice }

  select(choice: QualityChoice) {
    this.choice = choice
    this.level = choice === 'auto' ? 2 : levels.findIndex(level => level.name === choice)
    this.changed = performance.now()
    this.bad = this.good = 0
  }

  /** `pacedFps` is the frame rate rendering is deliberately held to, such as the camera rate in AR. */
  frame(now: number, visionMs: number, allowAdaptation: boolean, pacedFps?: number) {
    if (this.last && now - this.last < 1000) {
      this.frameTimes[this.index++ % this.frameTimes.length] = now - this.last
      this.count = Math.min(this.count + 1, this.frameTimes.length)
      this.stats.frameCount++
    }
    this.last = now
    if (now - this.evaluated < 1100 || this.count < 20) return false
    this.evaluated = now
    const samples = this.frameTimes.slice(0, this.count).sort()
    const pick = (quantile: number) => samples[Math.min(samples.length - 1, Math.floor(quantile * (samples.length - 1)))]
    const avg = samples.reduce((sum, value) => sum + value, 0) / samples.length
    this.stats.fps = 1000 / avg
    this.stats.p50 = pick(.5)
    this.stats.p95 = pick(.95)
    // Paced rendering only reaches its target rate, so judge it by missed frames rather than by 60 fps.
    const budget = pacedFps ? 1000 / pacedFps : undefined
    this.stats.droppedRatio = samples.reduce((sum,value) => sum + Number(value > (budget ? budget * 1.6 : 34)), 0) / samples.length
    if (this.choice !== 'auto' || !allowAdaptation) return false
    const slow = budget ? this.stats.fps < pacedFps! * .75 || this.stats.p95 > budget * 2.1 : this.stats.fps < 34 || this.stats.p95 > 42
    const smooth = budget ? this.stats.fps > pacedFps! * .93 && this.stats.p95 < budget * 1.55 : this.stats.fps > 52 && this.stats.p95 < 22
    if (slow || visionMs > 51) {
      this.bad++
      this.good = 0
    } else if (smooth && visionMs < 32) {
      this.good++
      this.bad = 0
    } else {
      this.bad = this.good = 0
    }
    let next = this.level
    if (this.bad >= 3 && now - this.changed > 5000) next = Math.max(0, this.level - 1)
    if (this.good >= 9 && now - this.changed > 14_000) next = Math.min(2, this.level + 1)
    if (next === this.level) return false
    this.level = next
    this.changed = now
    this.bad = this.good = 0
    return true
  }

  loss() {
    this.stats.contextLosses++
    if (this.choice === 'auto') this.level = 0
    this.changed = performance.now()
  }
  dispose() { this.observer?.disconnect() }
}
