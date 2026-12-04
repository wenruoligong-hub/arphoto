import { Euler, MathUtils, Quaternion, Vector2, Vector3 } from 'three'
import { cover, videoToNdc, type Intrinsics, type Point } from './geometry'
import type { HandSample } from './gestures'
import { HandMatte } from './hand-matte'
import { usablePhoto, type Quad } from './photo-geometry'
import { PhotoParticles } from './photo-particles'
import { PhotoThrow } from './photo-throw'
import type { SplatSceneManager } from './rendering'

const ease=(t: number)=>t*t*(3-2*t)
const viewCenter: Point={x:.5,y:.25}

export class PhotoTransfer {
  readonly shot=new PhotoThrow()
  private readonly ndc=new Vector2()
  private readonly relative=new Quaternion()
  private readonly angles=new Euler(0,0,0,'YXZ')
  private readonly viewAngles=new Vector3()
  private readonly targetAngles=new Vector3()
  private readonly touchOffset=new Vector2()
  private readonly particles: PhotoParticles
  private readonly handMatte=new HandMatte()
  private anchorLocked=false
  private viewReference?: Quaternion
  upperHalf=false

  constructor(private readonly view: SplatSceneManager, photo: HTMLImageElement) {
    this.particles=new PhotoParticles(photo)
    view.stage.add(this.particles.points,this.handMatte.mesh)
  }

  get photoLocked() { return this.anchorLocked }

  reset() {
    this.shot.reset()
    this.anchorLocked=false
    this.viewReference=undefined
    this.upperHalf=false
    this.handMatte.reset()
    this.viewAngles.set(0,0,0)
    this.touchOffset.set(0,0)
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

  dragView(dx: number, dy: number) {
    this.touchOffset.x=MathUtils.clamp(this.touchOffset.x+dx*.45,-.155,.155)
    this.touchOffset.y=MathUtils.clamp(this.touchOffset.y-dy*.32,-.095,.095)
  }

  update(now: number, dt: number, videoQuad: Quad | undefined, k: Intrinsics, hand?: HandSample) {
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
    this.upperHalf=reveal>0
    this.handMatte.update(this.upperHalf ? hand?.visibleHands : undefined,k.width,k.height,view.width,view.height)
    view.object.visible=this.upperHalf
    view.shadow.visible=false
    if (shot.phase !== 'launching' && shot.phase !== 'placed') return

    // The filming camera pose is current here. The model view has its own perspective below.
    this.viewReference ??= view.camera.quaternion.clone().invert()
    this.angles.setFromQuaternion(this.relative.multiplyQuaternions(this.viewReference,view.camera.quaternion))
    this.targetAngles.set(
      MathUtils.clamp(this.touchOffset.x-this.angles.y*.45,-.155,.155),
      MathUtils.clamp(this.touchOffset.y+this.angles.x*.34,-.095,.095),
      MathUtils.clamp(this.angles.z*.5,-.12,.12),
    )
    this.viewAngles.lerp(this.targetAngles,1-Math.exp(-dt*14))
    if (!this.upperHalf) return
    view.preview(this.viewAngles.x,this.viewAngles.y,.88+.12*reveal,true,this.viewAngles.z)
    if (view.effects.update(view.focus,view.localHand,1,0,reveal,
      reveal,now,view.extent,.018)) view.mesh?.updateVersion()
  }

  snapshot() {
    return { phase:this.shot.phase, photoLocked:this.photoLocked,
      tip:this.shot.tip, upperHalf:this.upperHalf, viewAngles:this.viewAngles.toArray(), visibleHands:this.handMatte.count,
      particles:this.particles.points.visible ? this.particles.points.geometry.getAttribute('position').count : 0 }
  }

  dispose() {
    this.reset()
    this.particles.dispose()
    this.handMatte.dispose()
  }
}
