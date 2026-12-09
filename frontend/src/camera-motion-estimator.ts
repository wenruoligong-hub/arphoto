import jsfeat from 'jsfeat'
import { Quaternion, Vector3 } from 'three'
import type { Intrinsics, Point } from './geometry'

export type Flow = { from: Point; to: Point }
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
  const n=observations.length
  let bestCount=0, bestX=0, bestY=0, bestZ=0
  // Each pair gives lateral shift and one common radial term. Widely spaced pairs constrain zoom.
  for (let i=0;i<n && bestCount<n*.93;i+=3) {
    const a=observations[i]
    for (let j=i+1;j<n;j+=7) {
      const b=observations[j]
      const dx=b.x-a.x,dy=b.y-a.y,spread=dx*dx+dy*dy
      if (spread<.028) continue
      const z=(dx*(b.dx-a.dx)+dy*(b.dy-a.dy))/spread
      if (Math.abs(z)>.32) continue
      const x=a.dx-a.x*z,y=a.dy-a.y*z
      let count=0
      for (let m=0;m<n;m++) {
        const p=observations[m]
        const ex=p.dx-x-p.x*z, ey=p.dy-y-p.y*z
        if (ex*ex+ey*ey<error) count++
      }
      if (count>bestCount) { bestCount=count; bestX=x; bestY=y; bestZ=z }
    }
  }
  if (bestCount<Math.max(minInliers,n*.55)) return
  let xMean=0, yMean=0, dxMean=0, dyMean=0
  for (let m=0;m<n;m++) {
    const p=observations[m]
    const ex=p.dx-bestX-p.x*bestZ, ey=p.dy-bestY-p.y*bestZ
    if (ex*ex+ey*ey<error) { xMean+=p.x; yMean+=p.y; dxMean+=p.dx; dyMean+=p.dy }
  }
  xMean/=bestCount; yMean/=bestCount; dxMean/=bestCount; dyMean/=bestCount
  let covariance=0, variance=0
  for (let m=0;m<n;m++) {
    const p=observations[m]
    const ex=p.dx-bestX-p.x*bestZ, ey=p.dy-bestY-p.y*bestZ
    if (ex*ex+ey*ey<error) {
      covariance+=(p.x-xMean)*(p.dx-dxMean)+(p.y-yMean)*(p.dy-dyMean)
      variance+=(p.x-xMean)**2+(p.y-yMean)**2
    }
  }
  if (variance/bestCount<.012) return
  const z=covariance/variance
  return { move:new Vector3(dxMean-xMean*z,dyMean-yMean*z,z),inliers:bestCount }
}

export type MotionFrame = {
  image: ImageData; now: number; k: Intrinsics; rotation: [number,number,number,number];
  hands?: readonly (readonly Point[])[]
}
export type MotionResult = { inliers: number; step: [number,number,number]; interval: number }

export class CameraMotionEstimator {
  private before=new jsfeat.pyramid_t(3)
  private after=new jsfeat.pyramid_t(3)
  private readonly from=new Float32Array(limit*2)
  private readonly nextFrom=new Float32Array(limit*2)
  private readonly to=new Float32Array(limit*2)
  private readonly back=new Float32Array(limit*2)
  private readonly forwardStatus=new Uint8Array(limit)
  private readonly backStatus=new Uint8Array(limit)
  private readonly bins=new Uint8Array(8*6)
  private readonly corners: InstanceType<typeof jsfeat.keypoint_t>[]=[]
  private readonly orientation=new Quaternion()
  private readonly rotation=new Quaternion()
  private readonly currentOrientation=new Quaternion()
  private previousTime=-Infinity
  private count=0
  private framesSinceDetect=0

  process({image,now,k,rotation,hands}: MotionFrame) {
    const w=image.width,h=image.height
    const orientation=this.currentOrientation.fromArray(rotation)
    if (this.before.data[0]?.cols!==w || this.before.data[0]?.rows!==h) {
      this.before.allocate(w,h,jsfeat.U8C1_t)
      this.after.allocate(w,h,jsfeat.U8C1_t)
      while (this.corners.length<w*h) this.corners.push(new jsfeat.keypoint_t(0,0,0,0,0))
      this.count=0
      this.framesSinceDetect=0
    }
    jsfeat.imgproc.grayscale(image.data,w,h,this.after.data[0])
    this.after.build(this.after.data[0],true)
    const handBounds=hands?.map(points=>({
      left:Math.min(...points.map(p=>p.x))*w-9,right:Math.max(...points.map(p=>p.x))*w+9,
      top:Math.min(...points.map(p=>p.y))*h-9,bottom:Math.max(...points.map(p=>p.y))*h+9,
    }))
    const onHand=(x:number,y:number)=>handBounds?.some(b=>x>=b.left && x<=b.right && y>=b.top && y<=b.bottom)

    let result: MotionResult | undefined
    this.bins.fill(0)
    let kept=0
    if (this.count>=minInliers && now-this.previousTime<290 && this.orientation.angleTo(orientation)<.19) {
      jsfeat.optical_flow_lk.track(this.before,this.after,this.from,this.to,this.count,15,18,this.forwardStatus,.015,.001)
      jsfeat.optical_flow_lk.track(this.after,this.before,this.to,this.back,this.count,15,18,this.backStatus,.015,.001)
      const flow: Flow[]=[]
      for (let i=0;i<this.count;i++) {
        const x=this.from[i*2],y=this.from[i*2+1],tx=this.to[i*2],ty=this.to[i*2+1]
        if (this.forwardStatus[i] && this.backStatus[i] && !onHand(tx,ty) &&
          Math.hypot(x-this.back[i*2],y-this.back[i*2+1])<1.15) {
          flow.push({from:{x,y},to:{x:tx,y:ty}})
          if (tx>=15 && tx<w-15 && ty>=15 && ty<h-15 && kept<limit) {
            const cell=Math.floor(ty*6/h)*8+Math.floor(tx*8/w)
            if (this.bins[cell]<4) {
              this.bins[cell]++
              this.nextFrom[kept*2]=tx
              this.nextFrom[kept*2+1]=ty
              kept++
            }
          }
        }
      }
      this.rotation.copy(orientation).invert().multiply(this.orientation)
      const motion=estimateCameraStep(flow,k,this.rotation,2.3)
      if (motion && motion.move.length()<.24) result={
        inliers:motion.inliers, step:motion.move.applyQuaternion(orientation).toArray(), interval:now-this.previousTime,
      }
    }

    // Carry surviving tracks forward to avoid sub-pixel re-detection jitter and skip FAST detection on most frames.
    this.framesSinceDetect++
    if (kept>=88 && this.framesSinceDetect<20) {
      this.from.set(this.nextFrom.subarray(0,kept*2))
      this.count=kept
    } else {
      this.framesSinceDetect=0
      if (kept>0) this.from.set(this.nextFrom.subarray(0,kept*2))
      this.count=kept
      jsfeat.fast_corners.set_threshold(18)
      const count=jsfeat.fast_corners.detect(this.after.data[0],this.corners,15)
      for (const p of this.corners.slice(0,count).sort((a,b)=>b.score-a.score)) {
        const cell=Math.floor(p.y*6/h)*8+Math.floor(p.x*8/w)
        if (this.bins[cell]>=4 || onHand(p.x,p.y)) continue
        this.bins[cell]++
        this.from[this.count*2]=p.x
        this.from[this.count*2+1]=p.y
        if (++this.count>=limit) break
      }
    }
    ;[this.before,this.after]=[this.after,this.before]
    this.orientation.copy(orientation)
    this.previousTime=now
    return result
  }
}
