import { Euler, Quaternion, Vector3 } from 'three'

/**
 * Rotation in radians and travel in world units, measured in the camera frame at placement.
 * `reach` holds the tangents of the scene's half extent seen from the placement pose at `depth`.
 */
export type ViewLimits = {
  yaw: number; pitch: number; lateral: number; forward: number; backward: number
  forwardGain: number; depth: number; reach: { x: number; y: number }
}

/** Identity inside the knee, then eases into the limit so the scene stays world-anchored until close to it. */
export function softLimit(value: number, limit: number, knee = .7) {
  if (!(limit > 0)) return 0
  const size=Math.abs(value), start=limit*knee
  if (size <= start) return value
  const room=limit-start
  return Math.sign(value)*(start+room*Math.tanh((size-start)/room))
}

// Most single-photo content lies behind the focus, so widen the view as if the scene sat this much farther away.
const REACH_PLANE=1.6

/**
 * Maps phone motion to the rendered camera for a single-photo scene placed in the room.
 * Pushing forward is amplified so a short step carries the viewer into the scene. Turning is limited to
 * what the photo covers, and that range widens as the viewer gets closer. Past the limits the scene
 * travels with the phone instead of exposing empty space.
 */
export class ViewLock {
  private readonly origin=new Vector3()
  private readonly orientation=new Quaternion()
  private readonly inverse=new Quaternion()
  private readonly relative=new Quaternion()
  private readonly euler=new Euler(0,0,0,'YXZ')
  private readonly offset=new Vector3()
  private limits: ViewLimits={ yaw:0, pitch:0, lateral:0, forward:0, backward:0, forwardGain:1, depth:1, reach:{x:0,y:0} }
  active=false
  /** Rendered deviation from the placement pose after limiting. */
  angle=0
  distance=0
  /** How far into the scene the rendered camera is, as a fraction of the placement depth. */
  progress=0
  /** Requested deviation that exceeded the limits on the last frame. */
  clamped=false

  anchor(position: Vector3, orientation: Quaternion, limits: ViewLimits) {
    this.origin.copy(position)
    this.orientation.copy(orientation).normalize()
    this.inverse.copy(this.orientation).invert()
    this.limits={ ...limits, reach:{ ...limits.reach } }
    this.active=true
    this.angle=this.distance=this.progress=0
    this.clamped=false
  }

  reset() {
    this.active=this.clamped=false
    this.angle=this.distance=this.progress=0
  }

  get bounds(): Readonly<ViewLimits> { return this.limits }

  apply(position: Vector3, orientation: Quaternion) {
    if (!this.active) return
    const { yaw, pitch, lateral, forward, backward, forwardGain, depth, reach }=this.limits

    // Camera looks down -Z, so negative z is pushing toward the scene.
    this.offset.copy(position).sub(this.origin).applyQuaternion(this.inverse)
    const { x:dx, y:dy }=this.offset
    const dz=this.offset.z < 0 ? this.offset.z*forwardGain : this.offset.z
    let clamped=Math.abs(dx) > lateral || Math.abs(dy) > lateral || -dz > forward || dz > backward
    const z=dz < 0 ? -softLimit(-dz,forward) : softLimit(dz,backward)
    this.offset.set(softLimit(dx,lateral),softLimit(dy,lateral),z)
    position.copy(this.offset).applyQuaternion(this.orientation).add(this.origin)

    // Closer to the scene, more of the photo surrounds the viewer, so allow a wider look around.
    const plane=depth*REACH_PLANE, near=Math.max(plane*.05,plane+Math.min(0,z))
    const yawLimit=yaw+Math.max(0,Math.atan(reach.x*plane/near)-Math.atan(reach.x))
    const pitchLimit=pitch+Math.max(0,Math.atan(reach.y*plane/near)-Math.atan(reach.y))
    // Yaw and pitch reveal content outside the photo; roll only spins the same view and stays free.
    this.relative.copy(this.inverse).multiply(orientation).normalize()
    this.euler.setFromQuaternion(this.relative,'YXZ')
    clamped ||= Math.abs(this.euler.x) > pitchLimit || Math.abs(this.euler.y) > yawLimit
    this.euler.set(softLimit(this.euler.x,pitchLimit),softLimit(this.euler.y,yawLimit),this.euler.z,'YXZ')
    this.relative.setFromEuler(this.euler)
    orientation.copy(this.orientation).multiply(this.relative)

    this.clamped=clamped
    this.angle=2*Math.acos(Math.min(1,Math.abs(this.relative.w)))
    this.distance=this.offset.length()
    this.progress=Math.max(0,-z)/depth
  }
}
