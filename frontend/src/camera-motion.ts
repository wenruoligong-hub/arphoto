import { Quaternion, Vector3 } from 'three'
import type { CameraMotionEstimator, MotionFrame, MotionResult } from './camera-motion-estimator'
import type { Intrinsics, Point } from './geometry'

// Short extrapolation and a slower follow keep tracking noise from shaking the placed scene.
const PREDICT_SECONDS=.03
const FOLLOW_SECONDS=.09
// Small steps are pooled; noise cancels out while steady motion builds up past this distance.
const COMMIT_DISTANCE=.008
const POOL_DECAY=.6

export class CameraMotion {
  private readonly canvas=document.createElement('canvas')
  private readonly context=this.canvas.getContext('2d',{willReadFrequently:true})!
  private worker?: Worker
  private attempted=false
  private bitmapFallback=typeof createImageBitmap !== 'function' || typeof OffscreenCanvas === 'undefined'
  private fallback?: CameraMotionEstimator
  private sent=-Infinity
  private lastFrame=-Infinity
  private videoTime=-1
  private acceptedTime=-Infinity
  private now=0
  private generation=0
  private readonly target=new Vector3()
  private readonly velocity=new Vector3()
  private readonly predicted=new Vector3()
  private readonly step=new Vector3()
  private readonly pool=new Vector3()
  readonly offset=new Vector3()
  inliers=0
  frames=0

  get tracking() { return this.now-this.acceptedTime<450 }
  get execution() { return this.worker ? 'worker' : this.fallback ? 'main' : 'idle' }

  reset() {
    this.worker?.terminate()
    this.worker=this.fallback=undefined
    this.attempted=false
    this.generation++
    this.lastFrame=this.sent=this.acceptedTime=-Infinity
    this.videoTime=-1
    this.frames=this.inliers=0
    this.target.set(0,0,0)
    this.pool.set(0,0,0)
    this.velocity.set(0,0,0)
    this.offset.set(0,0,0)
  }

  private useMain() {
    this.worker?.terminate()
    this.worker=undefined
    this.sent=-Infinity
    const generation=this.generation
    void import('./camera-motion-estimator').then(({CameraMotionEstimator})=>{
      if (generation === this.generation) this.fallback=new CameraMotionEstimator()
    }).catch(()=>{ /* Rotation and the last accepted position remain available. */ })
  }

  private start() {
    this.attempted=true
    try {
      const worker=this.worker=new Worker(new URL('./camera-motion.worker.ts',import.meta.url),{type:'module'})
      worker.onmessage=({data}:MessageEvent<{ now:number; result?:MotionResult }>)=>{
        if (this.worker !== worker) return
        this.sent=-Infinity
        this.accept(data.now,data.result)
      }
      worker.onerror=()=>{ if (this.worker === worker) this.useMain() }
    } catch {
      this.useMain()
    }
  }

  private accept(timestamp: number,result?: MotionResult) {
    this.inliers=result?.inliers ?? 0
    if (!result) { this.velocity.set(0,0,0); return }
    this.frames++
    this.acceptedTime=timestamp
    this.step.fromArray(result.step)
    this.pool.multiplyScalar(POOL_DECAY).add(this.step)
    if (this.pool.length()<COMMIT_DISTANCE) { this.velocity.multiplyScalar(.5); return }
    this.target.add(this.pool)
    this.velocity.lerp(this.step.multiplyScalar(1000/result.interval),.68)
    this.pool.set(0,0,0)
  }

  update(video: HTMLVideoElement, now: number, dt: number, k: Intrinsics, orientation: Quaternion,
    hands: readonly (readonly Point[])[] | undefined) {
    this.now=now
    this.predicted.copy(this.target)
    const age=now-this.acceptedTime
    // Extrapolate across one full sampling interval so the ~18 Hz steps join instead of forming a staircase.
    if (age<130) this.predicted.addScaledVector(this.velocity,Math.min(PREDICT_SECONDS,age/1000))
    this.offset.lerp(this.predicted,1-Math.exp(-dt/FOLLOW_SECONDS))
    if (!this.attempted) this.start()
    if (now-this.sent>680 && Number.isFinite(this.sent)) this.useMain()
    if (video.readyState<2 || video.videoWidth!==k.width || video.videoHeight!==k.height || Number.isFinite(this.sent)
      || now-this.lastFrame<(this.worker ? 55 : 90) || this.videoTime===video.currentTime
      || (!this.worker && !this.fallback)) return
    this.lastFrame=now
    this.videoTime=video.currentTime
    const scale=Math.min(1,320/Math.max(k.width,k.height))
    const w=Math.max(4,Math.round(k.width*scale/4)*4),h=Math.max(4,Math.round(k.height*scale/4)*4)
    const sx=w/k.width,sy=h/k.height
    const scaledK={width:w,height:h,fx:k.fx*sx,fy:k.fy*sy,cx:k.cx*sx,cy:k.cy*sy}
    const rotation=orientation.toArray()
    if (this.worker && !this.bitmapFallback) {
      const worker=this.worker, generation=this.generation
      this.sent=now
      void createImageBitmap(video,{resizeWidth:w,resizeHeight:h}).then(bitmap=>{
        if (this.worker !== worker || this.generation !== generation) { bitmap.close(); return }
        worker.postMessage({bitmap,now,k:scaledK,rotation,hands},[bitmap])
      },()=>{
        if (this.worker !== worker || this.generation !== generation) return
        this.bitmapFallback=true
        this.sent=-Infinity
      })
      return
    }
    if (w!==this.canvas.width) this.canvas.width=w
    if (h!==this.canvas.height) this.canvas.height=h
    this.context.drawImage(video,0,0,w,h)
    const image=this.context.getImageData(0,0,w,h)
    const frame:MotionFrame={ image,now,k:scaledK,rotation,hands }
    if (this.worker) {
      this.sent=now
      this.worker.postMessage(frame,[image.data.buffer])
    } else this.accept(now,this.fallback?.process(frame))
  }
}
