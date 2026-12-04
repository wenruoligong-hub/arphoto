import jsfeat from 'jsfeat'
import { Quaternion, Vector3 } from 'three'
import type { Intrinsics, Point } from './geometry'

type Flow = { from: Point; to: Point }
type Observation = { x: number; y: number; dx: number; dy: number }
const minInliers=14
const limit=128

/** Fit translation after undoing the sensor's measured rotation, on a locally approximate scene plane. */
export function estimateCameraStep(flow: Flow[], k: Intrinsics, rotation: Quaternion, depth: number) {
  const ray=new Vector3()
  const observations: Observation[]=[]
  for (const {from,to} of flow) {
    ray.set((from.x-k.cx)/k.fx,(k.cy-from.y)/k.fy,-1).applyQuaternion(rotation)
    if (ray.z>-.65) continue
    const x=(to.x-k.cx)/k.fx, y=(k.cy-to.y)/k.fy
    observations.push({x,y,dx:depth*(ray.x+x*ray.z),dy:depth*(ray.y+y*ray.z)})
  }
  if (observations.length<minInliers) return

  const error=(depth*1.7/Math.min(k.fx,k.fy))**2
  let best: Observation[]=[]
  // Each pair gives lateral shift and one common radial term. Widely spaced pairs constrain zoom.
  for (let i=0;i<observations.length && best.length<observations.length*.93;i+=3) {
    const a=observations[i]
    for (let j=i+1;j<observations.length;j+=7) {
      const b=observations[j]
      const dx=b.x-a.x,dy=b.y-a.y,spread=dx*dx+dy*dy
      if (spread<.028) continue
      const z=(dx*(b.dx-a.dx)+dy*(b.dy-a.dy))/spread
      if (Math.abs(z)>.32) continue
      const x=a.dx-a.x*z,y=a.dy-a.y*z
      const consistent=observations.filter(p=>(p.dx-x-p.x*z)**2+(p.dy-y-p.y*z)**2<error)
      if (consistent.length>best.length) best=consistent
    }
  }
  if (best.length<Math.max(minInliers,observations.length*.55)) return
  const xMean=best.reduce((sum,p)=>sum+p.x,0)/best.length
  const yMean=best.reduce((sum,p)=>sum+p.y,0)/best.length
  const dxMean=best.reduce((sum,p)=>sum+p.dx,0)/best.length
  const dyMean=best.reduce((sum,p)=>sum+p.dy,0)/best.length
  let covariance=0, variance=0
  for (const p of best) {
    covariance+=(p.x-xMean)*(p.dx-dxMean)+(p.y-yMean)*(p.dy-dyMean)
    variance+=(p.x-xMean)**2+(p.y-yMean)**2
  }
  if (variance/best.length<.012) return
  const z=covariance/variance
  return { move:new Vector3(dxMean-xMean*z,dyMean-yMean*z,z),inliers:best.length }
}

export class CameraMotion {
  private readonly canvas=document.createElement('canvas')
  private readonly context=this.canvas.getContext('2d',{willReadFrequently:true})!
  private before=new jsfeat.pyramid_t(3)
  private after=new jsfeat.pyramid_t(3)
  private readonly from=new Float32Array(limit*2)
  private readonly to=new Float32Array(limit*2)
  private readonly back=new Float32Array(limit*2)
  private readonly forwardStatus=new Uint8Array(limit)
  private readonly backStatus=new Uint8Array(limit)
  private readonly corners: InstanceType<typeof jsfeat.keypoint_t>[]=[]
  private readonly orientation=new Quaternion()
  private readonly rotation=new Quaternion()
  private readonly target=new Vector3()
  readonly offset=new Vector3()
  private previousTime=-Infinity
  private acceptedTime=-Infinity
  private videoTime=-1
  private count=0
  inliers=0
  frames=0

  get tracking() { return this.previousTime-this.acceptedTime<450 }

  reset() {
    this.previousTime=-Infinity
    this.acceptedTime=-Infinity
    this.videoTime=-1
    this.count=this.frames=this.inliers=0
    this.target.set(0,0,0)
    this.offset.set(0,0,0)
  }

  update(video: HTMLVideoElement, now: number, dt: number, k: Intrinsics, orientation: Quaternion,
    hands: readonly (readonly Point[])[] | undefined) {
    this.offset.lerp(this.target,1-Math.exp(-dt*16))
    if (video.readyState<2 || video.videoWidth!==k.width || video.videoHeight!==k.height ||
      now-this.previousTime<72 || this.videoTime===video.currentTime) return
    this.videoTime=video.currentTime
    const scale=Math.min(1,320/Math.max(k.width,k.height))
    const w=Math.max(4,Math.round(k.width*scale/4)*4),h=Math.max(4,Math.round(k.height*scale/4)*4)
    if (w!==this.canvas.width || h!==this.canvas.height || !this.before.data[0]) {
      this.canvas.width=w
      this.canvas.height=h
      this.before.allocate(w,h,jsfeat.U8C1_t)
      this.after.allocate(w,h,jsfeat.U8C1_t)
      // FAST writes into preallocated slots and can return up to one candidate per pixel.
      while (this.corners.length<w*h) this.corners.push(new jsfeat.keypoint_t(0,0,0,0,0))
      this.count=0
    }
    const sx=w/k.width,sy=h/k.height
    const lk={width:w,height:h,fx:k.fx*sx,fy:k.fy*sy,cx:k.cx*sx,cy:k.cy*sy}
    this.context.drawImage(video,0,0,w,h)
    jsfeat.imgproc.grayscale(this.context.getImageData(0,0,w,h).data,w,h,this.after.data[0])
    this.after.build(this.after.data[0],true)
    const handBounds=hands?.map(points=>({
      left:Math.min(...points.map(p=>p.x))*w-9,right:Math.max(...points.map(p=>p.x))*w+9,
      top:Math.min(...points.map(p=>p.y))*h-9,bottom:Math.max(...points.map(p=>p.y))*h+9,
    }))
    const onHand=(x:number,y:number)=>handBounds?.some(b=>x>=b.left && x<=b.right && y>=b.top && y<=b.bottom)

    this.inliers=0
    if (this.count>=minInliers && now-this.previousTime<290 && this.orientation.angleTo(orientation)<.19) {
      jsfeat.optical_flow_lk.track(this.before,this.after,this.from,this.to,this.count,15,18,this.forwardStatus,.015,.001)
      jsfeat.optical_flow_lk.track(this.after,this.before,this.to,this.back,this.count,15,18,this.backStatus,.015,.001)
      const flow: Flow[]=[]
      for (let i=0;i<this.count;i++) {
        const x=this.from[i*2],y=this.from[i*2+1],tx=this.to[i*2],ty=this.to[i*2+1]
        if (this.forwardStatus[i] && this.backStatus[i] && !onHand(tx,ty) &&
          Math.hypot(x-this.back[i*2],y-this.back[i*2+1])<1.15)
          flow.push({from:{x,y},to:{x:tx,y:ty}})
      }
      this.rotation.copy(orientation).invert().multiply(this.orientation)
      const motion=estimateCameraStep(flow,lk,this.rotation,2.3)
      if (motion && motion.move.length()<.24) {
        this.inliers=motion.inliers
        this.frames++
        this.acceptedTime=now
        if (motion.move.length()>.003) this.target.add(motion.move.applyQuaternion(orientation))
      }
    }

    jsfeat.fast_corners.set_threshold(18)
    const count=jsfeat.fast_corners.detect(this.after.data[0],this.corners,15)
    const bins=new Uint8Array(8*6)
    this.count=0
    for (const p of this.corners.slice(0,count).sort((a,b)=>b.score-a.score)) {
      const cell=Math.floor(p.y*6/h)*8+Math.floor(p.x*8/w)
      if (bins[cell]>=4 || onHand(p.x,p.y)) continue
      bins[cell]++
      this.from[this.count*2]=p.x
      this.from[this.count*2+1]=p.y
      if (++this.count>=limit) break
    }
    ;[this.before,this.after]=[this.after,this.before]
    this.orientation.copy(orientation)
    this.previousTime=now
  }
}
