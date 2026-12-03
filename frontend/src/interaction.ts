import { Camera, Matrix4, Plane, Quaternion, Raycaster, Vector2, Vector3 } from 'three'
import { cover, videoToNdc, type Intrinsics, type Point } from './geometry'
import type { HandSample } from './gestures'
import type { SplatSceneManager } from './rendering'

import { InteractionStateMachine } from './state-machine'
export { InteractionStateMachine } from './state-machine'

export class HandProjector {
  readonly ray = new Raycaster()
  readonly plane = new Plane()
  readonly vector = new Vector2()
  private readonly normal = new Vector3()
  private readonly sample = new Vector3()

  fromVideo(point: Point, camera: Camera, k: Intrinsics, width: number, height: number) {
    videoToNdc(point, k, cover(k.width, k.height, width, height), this.vector)
    this.ray.setFromCamera(this.vector, camera)
    return this.ray.ray
  }

  fromScreen(point: Point, camera: Camera) {
    this.ray.setFromCamera(this.vector.set(point.x*2-1, 1-point.y*2), camera)
    return this.ray.ray
  }

  through(center: Vector3, camera: Camera, relativeDepth = 1) {
    camera.getWorldDirection(this.normal)
    this.sample.copy(center)
    if (relativeDepth !== 1)
      this.sample.sub(camera.position).multiplyScalar(relativeDepth).add(camera.position)
    this.plane.setFromNormalAndCoplanarPoint(this.normal, this.sample)
    return this.plane
  }
}

const ease = (t: number) => t*t*(3-2*t)
const home = new Vector3(0, .018, .105)

export class SpatialInteraction {
  readonly projector = new HandProjector()
  readonly position = home.clone()
  readonly target = home.clone()
  readonly rotation = new Quaternion()
  readonly localHand = new Vector3()
  readonly forcePoint = new Vector3()
  private readonly temporary = new Vector3()
  private readonly point = new Vector3()
  private readonly hit = new Vector3()
  private readonly gripOffset = new Vector3()
  private readonly grabCenter = new Vector3()
  private readonly axis = new Vector3(0, 0, 1)
  private readonly up = new Vector3()
  private readonly orientation = new Matrix4()
  private readonly deltaRotation = new Quaternion()
  private aligned = false
  private expanded = false
  private visibility = 0
  private animationStart = 0
  private startDiameter = .20
  private startReveal = 1
  private palmReference = 0
  private twoHandReference?: number
  private twoHandScale = 1
  private interactedAt = -Infinity
  private pointerUntil = -Infinity
  private touchDragging = false
  private lastHandTime = -Infinity
  private force = 0
  private desiredForce = 0
  private sizeFactor = 1
  reveal = 1
  diameter = .20

  constructor(readonly states: InteractionStateMachine, private readonly view: SplatSceneManager) {}

  reset(now = performance.now()) {
    this.position.copy(home)
    this.target.copy(home)
    this.rotation.identity()
    this.aligned = this.expanded = this.touchDragging = false
    this.visibility = this.force = this.desiredForce = 0
    this.pointerUntil = this.lastHandTime = -Infinity
    this.twoHandReference = undefined
    this.diameter = .20
    this.sizeFactor = this.reveal = 1
    this.states.to('PREVIEW', now)
  }

  align() {
    if (this.aligned) return
    const camera = this.view.camera
    this.up.set(0,1,0).applyQuaternion(camera.quaternion)
    this.orientation.lookAt(camera.position, this.position, this.up)
    this.rotation.setFromRotationMatrix(this.orientation)
    this.aligned = true
  }

  update(now: number, dt: number, tracking: boolean, hand?: HandSample, k?: Intrinsics) {
    if (!tracking) {
      this.visibility *= Math.exp(-dt / .20)
      this.desiredForce = 0
      this.touchDragging = false
      this.states.to('TRACKING_LOST', now)
    } else {
      this.visibility += (1 - this.visibility) * (1 - Math.exp(-dt/.15))
      this.align()
      if (this.states.state === 'TRACKING_LOST' || this.states.state === 'AR_INITIALIZING') {
        this.states.to(this.expanded ? 'WORLD_ANCHORED' : 'PREVIEW', now)
        this.diameter = (this.expanded ? .94 : .20) * this.sizeFactor
        this.reveal = 1
      }
      if (hand && k && !this.touchDragging && hand.time !== this.lastHandTime) {
        this.lastHandTime = hand.time
        this.handleHand(hand, k, now)
      }
      if (now - this.lastHandTime > 320 && !this.touchDragging) {
        if (this.holding) this.states.to(this.expanded ? 'WORLD_ANCHORED' : 'PREVIEW', now)
        if (this.states.state === 'HOVER') this.states.to('PREVIEW', now)
      }
      if (now > Math.max(this.interactedAt + 100, this.pointerUntil)) this.desiredForce = 0
      this.animate(now)
      this.position.lerp(this.target, 1 - Math.exp(-dt / (this.holding ? .052 : .095)))
    }
    this.force += (this.desiredForce - this.force) * (1 - Math.exp(-dt / (this.desiredForce ? .078 : .31)))
    if (this.force < .0001) this.force = 0
    const object = this.view.object
    object.position.copy(this.position)
    const resting = this.states.state === 'PREVIEW' || this.states.state === 'HOVER'
    if (resting) object.position.z += .006 * Math.sin(now * .0028)
    object.quaternion.copy(this.rotation)
    object.scale.setScalar(this.diameter / this.view.extent)
    object.visible = this.visibility > .015 && this.aligned
    object.updateMatrixWorld(true)
    const mesh = this.view.mesh
    const inverseScale = this.view.extent / this.diameter
    if (mesh && this.force > 0) mesh.worldToLocal(this.localHand.copy(this.forcePoint))
    const effectsChanged = this.view.effects.update(this.view.focus, this.localHand,
      Math.max(.09,this.diameter*.25)*inverseScale, this.force*inverseScale, this.reveal, this.visibility, now, this.view.extent)
    if (effectsChanged) mesh?.updateVersion()
    this.view.proxy.center.copy(this.position)
    this.view.proxy.radius = Math.max(.078, this.diameter * .45)
    this.view.shadow.visible = object.visible
    this.view.shadow.position.set(this.position.x, this.position.y, .002)
    this.view.shadow.scale.setScalar(this.diameter * 1.04)
    this.view.shadow.material.uniforms.opacity.value = this.visibility * .28
  }

  private get holding() { return this.states.state === 'GRABBING' || this.states.state === 'DRAGGING' }

  private handleHand(hand: HandSample, k: Intrinsics, now: number) {
    const camera = this.view.camera
    const ray = this.projector.fromVideo(hand.pinch,camera,k,this.view.width,this.view.height)
    const hit = ray.intersectSphere(this.view.proxy, this.hit)
    const horizon = this.projector.through(this.holding ? this.grabCenter : this.position, camera,
      this.holding ? Math.max(.72, Math.min(1.34, this.palmReference / Math.max(.008, hand.palmSize))) : 1)
    const point = ray.intersectPlane(horizon, this.point)
    if (!this.expanded && !this.holding && ['PREVIEW','HOVER'].includes(this.states.state)) this.states.to(hit ? 'HOVER' : 'PREVIEW', now)
    if (hand.gesture === 'PINCH' && point && hit && !this.holding) {
      this.palmReference = hand.palmSize
      this.beginGrab(point, now)
    } else if (hand.gesture === 'PINCH_HOLD' && this.holding && point) {
      if (hand.twoHandDistance) {
        if (this.twoHandReference === undefined) {
          this.twoHandReference = hand.twoHandDistance
          this.twoHandScale = this.sizeFactor
        }
        this.setScale(this.twoHandScale * hand.twoHandDistance / this.twoHandReference)
      } else {
        this.twoHandReference = undefined
        this.drag(point, now)
      }
    } else if (hand.gesture === 'RELEASE' && this.holding) {
      this.release(now)
    }
    if (hand.gesture === 'FIST' && this.expanded) this.toggle(now)
    if (this.expanded && !this.holding && (hand.gesture === 'OPEN_PALM' || hand.gesture === 'SWIPE')) {
      const palm = this.projector.fromVideo(hand.palm,camera,k,this.view.width,this.view.height)
      if (palm.intersectSphere(this.view.proxy, this.hit)) {
        this.disturb(this.hit, Math.min(.09, .025 + Math.hypot(hand.vx,hand.vy)*.03), now)
        if (hand.gesture === 'SWIPE') this.rotate(Math.sign(hand.vx)*.18)
      }
    }
  }

  private beginGrab(point: Vector3, now: number) {
    if (!this.states.to('GRABBING', now)) return
    this.grabCenter.copy(this.position)
    this.gripOffset.copy(this.position).sub(point)
    this.twoHandReference = undefined
  }

  private drag(point: Vector3, now: number) {
    if (!this.states.to('DRAGGING', now)) return
    this.target.copy(point).add(this.gripOffset)
    this.target.x = Math.max(-1, Math.min(1, this.target.x))
    this.target.y = Math.max(-1, Math.min(1, this.target.y))
    this.target.z = Math.max(.07, Math.min(.9, this.target.z))
  }

  private release(now: number) {
    if (!this.states.to('RELEASING', now)) return
    this.target.z = this.expanded ? .16 : .13
    this.animationStart = now
  }

  private animate(now: number) {
    if (this.states.state === 'RELEASING' && now - this.animationStart > 60) {
      if (this.expanded) this.states.to('WORLD_ANCHORED', now)
      else this.startAnimation('EXPANDING', now)
    }
    if (this.states.state === 'EXPANDING' || this.states.state === 'COLLAPSING') {
      const expand = this.states.state === 'EXPANDING'
      const progress = Math.min(1, (now - this.animationStart) / (expand ? 1120 : 840))
      const endSize = (expand ? .94 : .20) * this.sizeFactor
      this.diameter = this.startDiameter + (endSize - this.startDiameter) * ease(progress)
      this.reveal = expand ? ease(progress) : this.startReveal + (.14 - this.startReveal) * ease(progress)
      if (progress === 1) {
        this.expanded = expand
        this.reveal = 1
        this.states.to(expand ? 'WORLD_ANCHORED' : 'PREVIEW', now)
      }
    }
    if (this.states.state === 'INTERACTING' && this.force < .002) this.states.to('WORLD_ANCHORED', now)
  }

  private startAnimation(state: 'EXPANDING' | 'COLLAPSING', now: number) {
    if (!this.states.to(state, now)) return
    this.animationStart = now
    this.startDiameter = this.diameter
    this.startReveal = this.reveal
    if (state === 'COLLAPSING') {
      this.target.z = home.z
      this.desiredForce = 0
    }
  }

  toggle(now = performance.now()) {
    if (['WORLD_ANCHORED','INTERACTING','EXPANDING'].includes(this.states.state)) this.startAnimation('COLLAPSING', now)
    else if (['PREVIEW','HOVER'].includes(this.states.state)) this.release(now)
  }

  private disturb(point: Vector3, magnitude: number, now: number) {
    this.forcePoint.copy(point)
    this.desiredForce = magnitude
    this.interactedAt = now
    this.states.to('INTERACTING', now)
  }

  rotate(delta: number) {
    this.rotation.premultiply(this.deltaRotation.setFromAxisAngle(this.axis, delta)).normalize()
  }

  get scale() { return this.sizeFactor }
  setScale(scale: number) {
    this.sizeFactor = Math.max(.64, Math.min(1.6, scale))
    if (!['EXPANDING','COLLAPSING'].includes(this.states.state)) this.diameter = (this.expanded ? .94 : .20)*this.sizeFactor
  }

  beginTouch(point: Point, now: number) {
    const ray = this.projector.fromScreen(point, this.view.camera)
    const target = ray.intersectPlane(this.projector.through(this.position, this.view.camera), this.point)
    if (!target) return
    this.beginGrab(target, now)
    this.touchDragging = this.holding
  }

  moveTouch(point: Point, now: number) {
    if (!this.touchDragging) return
    const ray = this.projector.fromScreen(point, this.view.camera)
    const hit = ray.intersectPlane(this.projector.through(this.grabCenter, this.view.camera), this.point)
    if (hit) this.drag(hit, now)
  }

  endTouch(now: number) {
    if (this.touchDragging) this.release(now)
    this.touchDragging = false
  }

  touchRipple(point: Point, now: number) {
    if (!this.expanded) return
    const ray = this.projector.fromScreen(point, this.view.camera)
    const hit = ray.intersectSphere(this.view.proxy, this.temporary)
    if (!hit) return
    this.pointerUntil = now + 280
    this.disturb(hit, .068, now)
  }

  get isExpanded() { return this.expanded || ['EXPANDING','INTERACTING'].includes(this.states.state) }
}
