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
  private photoDepth?: number
  private thrown=false
  private diameter=.32
  private depth?: { photo: number; destination: number }

  constructor(private readonly view: SplatSceneManager, photo: HTMLImageElement) {
    this.particles=new PhotoParticles(photo)
    view.stage.add(this.particles.points)
  }

  get photoLocked() { return this.photoDepth !== undefined }

  reset() {
    this.shot.reset()
    this.photoDepth=undefined
    this.thrown=false
    this.depth=undefined
    this.view.object.visible=false
  }

  tap(point: Point, now: number) {
    if (!this.photoLocked) return
    if (this.shot.phase === 'ready') {
      this.shot.grab(point,now,'touch',true)
    } else if (this.shot.phase === 'held') {
      this.shot.launch(point,now)
    }
  }

  update(now: number, videoQuad: Quad | undefined, k: Intrinsics, hand?: HandSample) {
    const { view, shot }=this
    const aspect=view.width/view.height
    const crop=cover(k.width,k.height,view.width,view.height)
    const toScreen=(point: Point) => {
      const ndc=videoToNdc(point,k,crop,this.ndc)
      return { x:(ndc.x+1)/2,y:(1-ndc.y)/2 }
    }
    if (!this.photoLocked && videoQuad) {
      const quad=videoQuad.map(toScreen) as Quad
      if (usablePhoto(quad,1,1,.12) && this.particles.setSource(quad))
        this.photoDepth=Math.max(.12,-this.cameraSpace.set(0,0,0).applyMatrix4(view.camera.matrixWorldInverse).z)
    }
    shot.update(now,this.photoLocked,hand && {
      time:hand.time, point:toScreen(hand.pinch), identity:hand.handedness, gesture:hand.gesture,
    },aspect)

    if (shot.phase === 'launching' && !this.thrown && this.photoDepth !== undefined) {
      const camera=view.camera
      camera.getWorldDirection(this.cameraDirection)
      const photoDepth=this.photoDepth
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
    this.particles.update(shot,now,aspect,view.dpr,target)
    const flight=shot.phase === 'launching'
    view.object.visible=active
    view.shadow.visible=false
    if (!active) return
    const t=flight ? shot.progress(now) : 1
    view.object.position.lerpVectors(this.start,this.end,ease(Math.min(1,t/.74)))
    const reveal=ease(Math.max(0,(t-.42)/.58))
    view.object.scale.setScalar(this.diameter*(.17+.83*reveal)/view.extent)
    if (view.effects.update(view.focus,view.localHand,1,0,reveal,
      reveal,now,view.extent,.018)) view.mesh?.updateVersion()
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
