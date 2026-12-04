import type { Point } from './geometry'
import type { Gesture } from './gestures'

export type ThrowHand = { time: number; point: Point; gesture: Gesture; identity: string }
export type ThrowPhase = 'ready' | 'gathering' | 'held' | 'launching' | 'placed'
export const GATHER_MS = 560
export const LAUNCH_MS = 1320

export class PhotoThrow {
  phase: ThrowPhase = 'ready'
  tip: Point = { x:.5,y:.5 }
  destination: Point = this.tip
  started = 0
  private startPoint: Point = this.tip
  private previous: Point = this.tip
  private lastHand = -Infinity
  private lastTime = -Infinity
  private identity = ''
  private touch = false
  private pendingThrow = false

  reset() {
    this.phase='ready'
    this.lastHand=this.lastTime=-Infinity
    this.touch=this.pendingThrow=false
  }

  progress(now: number) {
    const duration=this.phase === 'gathering' ? GATHER_MS : LAUNCH_MS
    return Math.max(0,Math.min(1,(now-this.started)/duration))
  }

  grab(point: Point, now: number, identity: string, touch=false) {
    if (this.phase !== 'ready') return false
    this.tip=this.startPoint=this.previous={...point}
    this.identity=identity
    this.lastHand=this.lastTime=this.started=now
    this.touch=touch
    this.phase='gathering'
    return true
  }

  launch(point: Point, now: number) {
    if (this.phase !== 'held') return
    const dx=point.x-this.startPoint.x, dy=point.y-this.startPoint.y
    this.destination={ x:Math.max(.17,Math.min(.83,point.x+dx*.30)),
      y:Math.max(.17,Math.min(.83,point.y+dy*.30)) }
    this.phase='launching'
    this.started=now
  }

  update(now: number, anchored: boolean, hand: ThrowHand | undefined, aspect: number) {
    if (this.phase === 'launching' && this.progress(now) === 1) this.phase='placed'
    if (this.phase === 'launching' || this.phase === 'placed') return
    if (this.phase === 'ready') {
      if (anchored && hand && (hand.gesture === 'PINCH' || hand.gesture === 'PINCH_HOLD'))
        this.grab(hand.point,now,hand.identity)
      return
    }
    if (hand && !this.touch && hand.identity === this.identity && hand.time > this.lastTime) {
      const distance=Math.hypot((hand.point.x-this.startPoint.x)*aspect,hand.point.y-this.startPoint.y)
      const previousDistance=Math.hypot((this.previous.x-this.startPoint.x)*aspect,this.previous.y-this.startPoint.y)
      const dt=Math.max(.018,(hand.time-this.lastTime)/1000)
      const speed=(distance-previousDistance)/dt
      this.tip={...hand.point}
      this.lastHand=now
      this.lastTime=hand.time
      this.previous=this.tip
      if (distance>.055 && (speed>.27 || (hand.gesture === 'RELEASE' && distance>.075))) this.pendingThrow=true
    }
    if (!this.touch && now-this.lastHand > 680) { this.reset(); return }
    if (this.phase === 'gathering' && this.progress(now) === 1) this.phase='held'
    if (this.pendingThrow && this.phase === 'held') this.launch(this.tip,now)
  }
}
