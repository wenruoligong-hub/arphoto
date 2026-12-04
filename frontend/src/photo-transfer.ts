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
  private readonly particles: PhotoParticles
  private quad?: Quad
  private thrown=false
  private gestureReady=false
  private diameter=.32
  private visibility=0

  constructor(private readonly view: SplatSceneManager, photo: HTMLImageElement) {
    this.particles=new PhotoParticles(photo)
    view.stage.add(this.particles.screenMask,this.particles.points)
  }

  get photoLocked() { return !!this.quad && this.gestureReady }

  reset() {
    this.shot.reset()
    this.thrown=false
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
      const distance=Math.max(.2,camera.position.length())
      // Hold the screen interaction plane at the photo depth, slightly toward the filming phone.
      this.photoCenter.copy(this.cameraDirection).multiplyScalar(-Math.min(.045,distance*.12))
      const plane=this.projector.through(this.photoCenter,camera)
      const from=this.projector.fromScreen(shot.tip,camera).intersectPlane(plane,this.start)
      const to=this.projector.fromScreen(shot.destination,camera).intersectPlane(plane,this.end)
      if (!from || !to) { this.reset(); return }
      this.up.set(0,1,0).applyQuaternion(camera.quaternion)
      this.facing.lookAt(camera.position,this.end,this.up)
      view.object.quaternion.setFromRotationMatrix(this.facing)
      const depth=-this.cameraSpace.copy(this.end).applyMatrix4(camera.matrixWorldInverse).z
      const x=shot.destination.x, y=shot.destination.y
      const xRoom=Math.min(.54,2*Math.min(x,1-x)-.10)
      const yRoom=Math.min(.60,2*Math.min(y,1-y)-.08)
      const projection=camera.projectionMatrix.elements
      this.diameter=Math.min(.75,Math.max(.025,2*depth*Math.min(xRoom/projection[0],yRoom/projection[5])))
      this.thrown=true
    }

    this.particles.update(this.quad,shot,now,aspect,view.dpr)
    const active=this.thrown && (shot.phase === 'launching' || shot.phase === 'placed')
    this.visibility+=(Number(active && tracked)-this.visibility)*(1-Math.exp(-dt*12))
    view.object.visible=active && this.visibility>.015
    view.shadow.visible=false
    if (!active) return
    const t=shot.phase === 'launching' ? shot.progress(now) : 1
    view.object.position.lerpVectors(this.start,this.end,ease(Math.min(1,t*1.8)))
    view.object.scale.setScalar(this.diameter*(.17+.83*ease(t))/view.extent)
    const reveal=ease(Math.min(1,t*1.25))
    if (view.effects.update(view.focus,view.localHand,1,0,reveal,
      this.visibility*ease(Math.min(1,t*2.2)),now,view.extent,.018)) view.mesh?.updateVersion()
  }

  snapshot() {
    return { phase:this.shot.phase, photoLocked:this.photoLocked,
      tip:this.shot.tip, destination:this.shot.destination, particles:this.particles.points.visible ? this.particles.points.geometry.getAttribute('position').count : 0 }
  }

  dispose() {
    this.reset()
    this.particles.dispose()
  }
}
