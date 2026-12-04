import { Matrix4, Vector2, Vector3 } from 'three'
import { cover, videoToNdc, type Intrinsics, type Point } from './geometry'
import type { HandSample } from './gestures'
import { HandProjector } from './interaction'
import { usablePhoto, type Quad } from './photo-geometry'
import { PhotoParticles } from './photo-particles'
import { PhotoThrow } from './photo-throw'
import type { SplatSceneManager } from './rendering'

const ease=(t: number)=>t*t*(3-2*t)

export class PhotoTransfer {
  readonly shot=new PhotoThrow()
  private readonly projector=new HandProjector()
  private readonly photoCenter=new Vector3()
  private readonly start=new Vector3()
  private readonly end=new Vector3()
  private readonly cameraDirection=new Vector3()
  private readonly cameraSpace=new Vector3()
  private readonly facing=new Matrix4()
  private readonly up=new Vector3()
  private readonly ndc=new Vector2()
  private readonly targetNdc=new Vector3()
  private readonly particles: PhotoParticles
  private quad?: Quad
  private thrown=false
  private gestureReady=false
  private diameter=.32
  private visibility=0
  private depth?: { photo: number; destination: number }

  constructor(private readonly view: SplatSceneManager, photo: HTMLImageElement) {
    this.particles=new PhotoParticles(photo)
    view.stage.add(this.particles.screenMask,this.particles.points)
  }

  get photoLocked() { return !!this.quad && this.gestureReady }

  reset() {
    this.shot.reset()
    this.thrown=false
    this.depth=undefined
    this.visibility=0
    this.view.object.visible=false
  }

  tap(point: Point, now: number) {
    if (!this.photoLocked || !this.quad) return
    if (this.shot.phase === 'ready') {
      this.shot.grab(point,this.quad,now,this.view.width/this.view.height,'touch',true)
    } else if (this.shot.phase === 'held') {
      this.shot.launch(point,now)
    }
  }

  update(now: number, dt: number, videoQuad: Quad | undefined, k: Intrinsics, tracked: boolean, hand?: HandSample) {
    const { view, shot }=this
    const aspect=view.width/view.height
    const crop=cover(k.width,k.height,view.width,view.height)
    const toScreen=(point: Point) => {
      const ndc=videoToNdc(point,k,crop,this.ndc)
      return { x:(ndc.x+1)/2,y:(1-ndc.y)/2 }
    }
    const quad=videoQuad?.map(toScreen) as Quad | undefined
    this.quad=quad && usablePhoto(quad,1,1,.12) ? quad : undefined
    this.gestureReady=tracked
    shot.update(now,this.photoLocked ? this.quad : undefined,hand && {
      time:hand.time, point:toScreen(hand.pinch), identity:hand.handedness, gesture:hand.gesture,
    },aspect)

    if (shot.phase === 'launching' && !this.thrown) {
      const camera=view.camera
      camera.getWorldDirection(this.cameraDirection)
      const photoDepth=Math.max(.12,-this.cameraSpace.set(0,0,0).applyMatrix4(camera.matrixWorldInverse).z)
      const destinationDepth=Math.max(photoDepth*2.65,photoDepth+.60)
      this.photoCenter.copy(camera.position).addScaledVector(this.cameraDirection,photoDepth)
      const sourcePlane=this.projector.through(this.photoCenter,camera,.88)
      const from=this.projector.fromScreen(shot.tip,camera).intersectPlane(sourcePlane,this.start)
      const farPlane=this.projector.through(this.photoCenter,camera,destinationDepth/photoDepth)
      const to=this.projector.fromScreen(shot.destination,camera).intersectPlane(farPlane,this.end)
      if (!from || !to) { this.reset(); return }
      this.depth={ photo:photoDepth,destination:destinationDepth }
      this.up.set(0,1,0).applyQuaternion(camera.quaternion)
      this.facing.lookAt(camera.position,this.end,this.up)
      view.object.quaternion.setFromRotationMatrix(this.facing)
      const x=shot.destination.x, y=shot.destination.y
      const xRoom=Math.min(.54,2*Math.min(x,1-x)-.10)
      const yRoom=Math.min(.60,2*Math.min(y,1-y)-.08)
      const projection=camera.projectionMatrix.elements
      this.diameter=Math.min(.95,Math.max(.025,1.6*destinationDepth*Math.min(xRoom/projection[0],yRoom/projection[5])))
      this.thrown=true
    }

    const active=this.thrown && (shot.phase === 'launching' || shot.phase === 'placed')
    const projected=active ? this.targetNdc.copy(this.end).project(view.camera) : undefined
    const target=projected && projected.z<1 ? {x:(projected.x+1)/2,y:(1-projected.y)/2} : shot.destination
    this.particles.update(this.quad,shot,now,aspect,view.dpr,target)
    const flight=shot.phase === 'launching'
    this.visibility+=(Number(active && (tracked || flight))-this.visibility)*(1-Math.exp(-dt*12))
    view.object.visible=active && this.visibility>.015
    view.shadow.visible=false
    if (!active) return
    const t=flight ? shot.progress(now) : 1
    view.object.position.lerpVectors(this.start,this.end,ease(Math.min(1,t/.74)))
    const reveal=ease(Math.max(0,(t-.42)/.58))
    view.object.scale.setScalar(this.diameter*(.17+.83*reveal)/view.extent)
    if (view.effects.update(view.focus,view.localHand,1,0,reveal,
      this.visibility*reveal,now,view.extent,.018)) view.mesh?.updateVersion()
  }

  snapshot() {
    return { phase:this.shot.phase, photoLocked:this.photoLocked,
      tip:this.shot.tip, destination:this.shot.destination, depth:this.depth,
      particles:this.particles.points.visible ? this.particles.points.geometry.getAttribute('position').count : 0 }
  }

  dispose() {
    this.reset()
    this.particles.dispose()
  }
}
