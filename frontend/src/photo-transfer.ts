import { Quaternion, Vector2 } from 'three'
import { CameraMotion } from './camera-motion'
import { cover, videoToNdc, type Intrinsics, type Point } from './geometry'
import type { HandSample } from './gestures'
import { HandMatte } from './hand-matte'
import { usablePhoto, type Quad } from './photo-geometry'
import { PhotoParticles } from './photo-particles'
import { PhotoThrow } from './photo-throw'
import type { SplatSceneManager } from './rendering'

const ease=(t: number)=>t*t*(3-2*t)
const viewCenter: Point={x:.5,y:.48}

export class PhotoTransfer {
  readonly shot=new PhotoThrow()
  private readonly ndc=new Vector2()
  private readonly motion=new CameraMotion()
  private readonly framing=new Vector2()
  private readonly particles: PhotoParticles
  private readonly handMatte=new HandMatte()
  private anchorLocked=false
  private placed=false
  private readonly placedOrientation=new Quaternion()
  private novelView=false

  constructor(private readonly view: SplatSceneManager, photo: HTMLImageElement) {
    this.particles=new PhotoParticles(photo)
    view.stage.add(this.particles.points,this.handMatte.mesh)
  }

  get photoLocked() { return this.anchorLocked }
  get roomTracking() { return this.motion.tracking }

  reset() {
    this.shot.reset()
    this.anchorLocked=false
    this.placed=false
    this.novelView=false
    this.view.showRoamSupport(false)
    this.motion.reset()
    this.handMatte.reset()
    this.view.object.visible=false
  }

  tap(point: Point, now: number) {
    if (!this.photoLocked) return
    if (this.shot.phase === 'ready') {
      this.shot.grab(point,now,'touch',true)
    } else if (this.shot.phase === 'held') {
      this.shot.launch(now)
    }
  }

  update(now: number, dt: number, video: HTMLVideoElement, videoQuad: Quad | undefined, k: Intrinsics, hand?: HandSample) {
    const { view, shot }=this
    const aspect=view.width/view.height
    const crop=cover(k.width,k.height,view.width,view.height)
    const toScreen=(point: Point) => {
      const ndc=videoToNdc(point,k,crop,this.ndc)
      return { x:(ndc.x+1)/2,y:(1-ndc.y)/2 }
    }
    if (!this.photoLocked && videoQuad) {
      const quad=videoQuad.map(toScreen) as Quad
      this.anchorLocked=usablePhoto(quad,1,1,.12) && this.particles.setSource(quad)
    }
    shot.update(now,this.photoLocked,hand && {
      time:hand.time, point:toScreen(hand.pinch), identity:hand.handedness, gesture:hand.gesture,
    })

    this.particles.update(shot,now,aspect,view.dpr,viewCenter)
    const t=shot.phase === 'launching' ? shot.progress(now) : Number(shot.phase === 'placed')
    const reveal=ease(Math.max(0,(t-.52)/.48))
    const visible=reveal>0 && !!view.mesh
    this.handMatte.update(visible ? hand?.visibleHands : undefined,k.width,k.height,view.width,view.height)
    view.object.visible=visible
    view.shadow.visible=false
    if (shot.phase !== 'launching' && shot.phase !== 'placed') return
    this.motion.update(video,now,dt,k,view.camera.quaternion,hand?.visibleHands)
    view.camera.position.add(this.motion.offset)
    view.camera.updateMatrixWorld(true)
    if (!this.placed && view.mesh) {
      view.placeInView(viewCenter,k)
      this.placedOrientation.copy(view.camera.quaternion)
      this.placed=true
    }
    if (!visible || !view.current) return
    if (!this.novelView && shot.phase === 'placed' && (this.motion.offset.lengthSq()>.055**2 ||
      this.placedOrientation.angleTo(view.camera.quaternion)>.115)) {
      this.novelView=true
    }
    view.showRoamSupport(this.novelView)
    const {image_size:[width,height],focal_px:focal}=view.current.metadata
    this.framing.set(focal/width,focal/height)
    if (view.effects.update(view.focus,view.localHand,1,0,reveal,
      reveal,now,0,.22,this.framing)) view.mesh?.updateVersion()
  }

  snapshot() {
    return { phase:this.shot.phase, photoLocked:this.photoLocked,
      tip:this.shot.tip, visibleHands:this.handMatte.count, position:this.placed ? this.view.object.position.toArray() : undefined,
      cameraOffset:this.motion.offset.toArray(), motionFrames:this.motion.frames, motionInliers:this.motion.inliers, motionExecution:this.motion.execution,
      roamSupport:this.view.roamSupport,
      particles:this.particles.points.visible ? this.particles.points.geometry.getAttribute('position').count : 0 }
  }

  dispose() {
    this.reset()
    this.particles.dispose()
    this.handMatte.dispose()
  }
}
