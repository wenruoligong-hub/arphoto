import type { Point } from './geometry'
import type { Gesture } from './gestures'

export type ThrowHand = { time: number; point: Point; gesture: Gesture; identity: string }
export type ThrowPhase = 'ready' | 'gathering' | 'held' | 'launching' | 'placed'
export const GATHER_MS = 560
export const LAUNCH_MS = 1320

export class PhotoThrow {
  phase: ThrowPhase = 'ready'
  tip: Point = { x:.5,y:.5 }
  started = 0
  private lastHand = -Infinity
  private lastTime = -Infinity
  private identity = ''
  private touch = false
  private released = false

  reset() {
    this.phase='ready'
    this.lastHand=this.lastTime=-Infinity
    this.touch=this.released=false
  }

  progress(now: number) {
    const duration=this.phase === 'gathering' ? GATHER_MS : LAUNCH_MS
    return Math.max(0,Math.min(1,(now-this.started)/duration))
  }

  grab(point: Point, now: number, identity: string, touch=false) {
    if (this.phase !== 'ready') return false
    this.tip={...point}
    this.identity=identity
    this.lastHand=this.lastTime=this.started=now
    this.touch=touch
    this.phase='gathering'
    return true
  }

  launch(now: number) {
    if (this.phase !== 'held') return
    this.phase='launching'
    this.started=now
  }

  update(now: number, anchored: boolean, hand?: ThrowHand) {
    if (this.phase === 'launching' && this.progress(now) === 1) this.phase='placed'
    if (this.phase === 'launching' || this.phase === 'placed') return
    if (this.phase === 'ready') {
      if (anchored && hand && (hand.gesture === 'PINCH' || hand.gesture === 'PINCH_HOLD'))
        this.grab(hand.point,now,hand.identity)
      return
    }
    if (hand && !this.touch && !this.released && hand.identity === this.identity && hand.time > this.lastTime) {
      this.tip={...hand.point}
      this.lastHand=now
      this.lastTime=hand.time
      this.released=hand.gesture === 'RELEASE'
    }
    if (!this.touch && !this.released && now-this.lastHand > 680) { this.reset(); return }
    if (this.phase === 'gathering' && this.progress(now) === 1) this.phase='held'
    if (this.released && this.phase === 'held') this.launch(now)
  }
}
