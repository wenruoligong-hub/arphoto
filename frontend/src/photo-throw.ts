import type { Point } from './geometry'
import type { Gesture } from './gestures'
import type { Quad } from './photo-geometry'

export type ThrowHand = { time: number; point: Point; gesture: Gesture; identity: string }
export type ThrowPhase = 'ready' | 'gathering' | 'held' | 'launching' | 'placed'
export const GATHER_MS = 560
export const LAUNCH_MS = 1320

export class PhotoThrow {
  phase: ThrowPhase = 'ready'
  tip: Point = { x:.5,y:.5 }
  destination: Point = this.tip
  started = 0
  private origin: Point = this.tip
  private startOffset: Point = this.tip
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

  private center(quad: Quad): Point {
    return { x:quad.reduce((sum,p)=>sum+p.x,0)/4, y:quad.reduce((sum,p)=>sum+p.y,0)/4 }
  }

  grab(point: Point, quad: Quad, now: number, aspect: number, identity: string, touch=false) {
    if (this.phase !== 'ready') return false
    const left=Math.min(...quad.map(p=>p.x)), right=Math.max(...quad.map(p=>p.x))
    const top=Math.min(...quad.map(p=>p.y)), bottom=Math.max(...quad.map(p=>p.y))
    const dx=Math.max(left-point.x,0,point.x-right)*aspect
    const dy=Math.max(top-point.y,0,point.y-bottom)
    if (Math.hypot(dx,dy) > .17) return false
    this.origin=this.center(quad)
    this.tip={...point}
    this.startOffset={ x:point.x-this.origin.x,y:point.y-this.origin.y }
    this.previous=this.startOffset
    this.identity=identity
    this.lastHand=this.lastTime=this.started=now
    this.touch=touch
    this.phase='gathering'
    return true
  }

  launch(point: Point, now: number) {
    if (this.phase !== 'held') return
    const dx=point.x-this.origin.x, dy=point.y-this.origin.y
    this.destination={ x:Math.max(.23,Math.min(.77,point.x+dx*.30)),
      y:Math.max(.24,Math.min(.76,point.y+dy*.30)) }
    this.phase='launching'
    this.started=now
  }

  update(now: number, quad: Quad | undefined, hand: ThrowHand | undefined, aspect: number) {
    if (this.phase === 'launching' && this.progress(now) === 1) this.phase='placed'
    if (this.phase === 'launching' || this.phase === 'placed') return
    if (!quad) {
      if (this.phase !== 'ready' && now-this.lastHand>740) this.reset()
      return
    }
    if (this.phase === 'ready') {
      if (hand?.gesture === 'PINCH') this.grab(hand.point,quad,now,aspect,hand.identity)
      if (hand) this.lastTime=hand.time
      return
    }
    if (hand && !this.touch && hand.identity === this.identity && hand.time > this.lastTime) {
      const center=this.center(quad)
      const offset={ x:hand.point.x-center.x,y:hand.point.y-center.y }
      const dx=(offset.x-this.startOffset.x)*aspect, dy=offset.y-this.startOffset.y
      const radius=Math.hypot(offset.x*aspect,offset.y)
      const outward=radius-Math.hypot(this.startOffset.x*aspect,this.startOffset.y)
      const dt=Math.max(.018,(hand.time-this.lastTime)/1000)
      const speed=(radius-Math.hypot(this.previous.x*aspect,this.previous.y))/dt
      this.tip={...hand.point}
      this.origin=center
      this.lastHand=now
      this.lastTime=hand.time
      this.previous=offset
      const release=hand.gesture === 'RELEASE'
      const carrying=hand.gesture === 'PINCH_HOLD' || hand.gesture === 'SWIPE' || release
      if (carrying && Math.hypot(dx,dy)>.055 && outward>.045 &&
          (speed>.27 || (release && outward>.075))) this.pendingThrow=true
    }
    if (!this.touch && now-this.lastHand > 680) { this.reset(); return }
    if (this.phase === 'gathering' && this.progress(now) === 1) this.phase='held'
    if (this.pendingThrow && this.phase === 'held') this.launch(this.tip,now)
  }
}
