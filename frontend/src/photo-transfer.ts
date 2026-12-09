import { MathUtils, Vector2, type Vector3 } from 'three'
import { CameraMotion } from './camera-motion'
import { cover, videoToNdc, type Intrinsics, type Point } from './geometry'
import type { HandSample } from './gestures'
import { usablePhoto, type Quad } from './photo-geometry'
import { PhotoParticles } from './photo-particles'
import { PhotoThrow } from './photo-throw'
import type { SplatSceneManager } from './rendering'
import { ViewLock, type ViewLimits } from './view-lock'

// Once placed the scene is fixed in the room: the rendered camera moves exactly as the phone does.
const WALK_GAIN=1
// Share of the launch spent on the particle flight, and how far the splat-in wave travels in scene extents.
const SPLAT_FROM=.24, SPLAT_SPREAD=.9
// Show the inferred background once the rendered view leaves the original pose.
const NOVEL_ANGLE=.06, NOVEL_DISTANCE=.03
// Frames this long after the splat-in finishes still carry its one-off work and are not judged.
const SETTLE_MS=600

// Once placed, the scene stays fixed in the room: turning and moving are never limited, so the
// scene never travels with the phone.
function placedLimits(view: SplatSceneManager): ViewLimits {
  return { yaw:Infinity, pitch:Infinity, lateral:Infinity, forward:Infinity, backward:Infinity,
    forwardGain:WALK_GAIN, depth:view.placementDepth, reach:view.placedTravel.reach }
}

export class PhotoTransfer {
  readonly shot=new PhotoThrow()
  private readonly ndc=new Vector2()
  private readonly motion=new CameraMotion()
  private readonly framing=new Vector2()
  private readonly particles: PhotoParticles
  private anchorLocked=false
  private landing: Point={x:.5,y:.42}
  private placed=false
  private readonly lock=new ViewLock()
  private novelView=false
  private revealedAt=-Infinity
  /** Benchmarks set the camera offset directly, so every run sees the same views. */
  benchOffset?: Vector3

  constructor(private readonly view: SplatSceneManager, photo: HTMLImageElement) {
    this.particles=new PhotoParticles(photo)
    view.stage.add(this.particles.points)
  }

  get photoLocked() { return this.anchorLocked }
  get roomTracking() { return this.motion.tracking }

  reset() {
    this.shot.reset()
    this.anchorLocked=false
    this.landing={x:.5,y:.42}
    this.placed=false
    this.lock.reset()
    this.view.solidOverCamera=false
    this.view.settling=false
    this.view.resetWalk()
    this.revealedAt=-Infinity
    this.novelView=false
    this.view.showRoamSupport(false)
    this.motion.reset()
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

  update(now: number, dt: number, video: HTMLVideoElement, videoQuad: Quad | undefined, k: Intrinsics, hand?: HandSample, up?: Vector3) {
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
      if (this.anchorLocked) {
        const centre=quad.reduce((sum,point)=>({x:sum.x+point.x/4,y:sum.y+point.y/4}),{x:0,y:0})
        this.landing={ x:MathUtils.clamp(MathUtils.lerp(.5,centre.x,.34),.43,.57), y:MathUtils.clamp(MathUtils.lerp(.42,centre.y,.34),.36,.5) }
      }
    }
    shot.update(now,this.photoLocked,hand && {
      time:hand.time, point:toScreen(hand.pinch), identity:hand.handedness, gesture:hand.gesture,
    })

    this.particles.update(shot,now,aspect,view.dpr)
    const t=shot.phase === 'launching' ? shot.progress(now) : Number(shot.phase === 'placed')
    // Particles fly to the landing point first; Gaussians then appear one by one, spreading outward.
    const reveal=Math.min(1,Math.max(0,(t-SPLAT_FROM)/(1-SPLAT_FROM)))
    const visible=t>SPLAT_FROM && !!view.mesh
    // The splat-in rebuilds every Gaussian each frame; its cost says nothing about the steady view.
    if (reveal<1) this.revealedAt=now
    view.settling=visible && now-this.revealedAt<SETTLE_MS
    view.object.visible=visible
    view.solidOverCamera=visible
    view.shadow.visible=false
    if (shot.phase !== 'launching' && shot.phase !== 'placed') return
    this.motion.update(video,now,dt,k,view.camera.quaternion,hand?.visibleHands)
    view.camera.position.add(this.benchOffset ?? this.motion.offset)
    if (!this.placed && view.mesh) {
      view.camera.updateMatrixWorld(true)
      view.placeInView(this.landing,k,up)
      this.lock.anchor(view.camera.position,view.camera.quaternion,placedLimits(view))
      this.placed=true
    }
    // Motion estimation above used the true phone rotation; only the rendered view is limited.
    this.lock.apply(view.camera.position,view.camera.quaternion)
    if (this.placed) view.limitWalk()
    view.camera.updateMatrixWorld(true)
    if (!visible || !view.current) return
    if (!this.novelView && shot.phase === 'placed' && (this.lock.distance>NOVEL_DISTANCE || this.lock.angle>NOVEL_ANGLE)) {
      this.novelView=true
    }
    // Shown from placement, so its first draw does not stall the first step into the scene.
    view.showRoamSupport(shot.phase === 'placed')
    const {image_size:[width,height],focal_px:focal}=view.current.metadata
    const generatedSpace = view.current.generation && view.current.generation.engine !== 'sharp'
    this.framing.set(focal/width,focal/height)
    if (generatedSpace && this.novelView) this.framing.set(0,0)
    if (view.effects.update(view.focus,view.localHand,1,0,reveal,
      1,now,0,.22,this.framing,0,view.extent*SPLAT_SPREAD)) view.mesh?.updateVersion()
  }

  snapshot() {
    return { phase:this.shot.phase, photoLocked:this.photoLocked,
      tip:this.shot.tip, position:this.placed ? this.view.object.position.toArray() : undefined,
      cameraOffset:this.motion.offset.toArray(), motionFrames:this.motion.frames, motionInliers:this.motion.inliers, motionExecution:this.motion.execution,
      walk:{ depth:+this.view.walkDepth.toFixed(3), fill:+this.view.walkFill.toFixed(2), placed:+this.view.placedEyeDepth.toFixed(3), metres:+this.view.object.scale.x.toFixed(3), magnification:+this.view.walkMagnification.toFixed(3) },
      roamSupport:this.view.roamSupport,
      solid:this.view.solidOverCamera, reducedWhileMoving:this.view.reducedWhileMoving, resolution:this.view.arResolution,
      viewLock:this.lock.active ? { angle:this.lock.angle, distance:this.lock.distance, progress:this.lock.progress,
        clamped:this.lock.clamped, limits:this.lock.bounds } : undefined,
      particles:this.particles.points.visible ? this.particles.points.geometry.getAttribute('position').count : 0 }
  }

  dispose() {
    this.reset()
    this.particles.dispose()
  }
}
