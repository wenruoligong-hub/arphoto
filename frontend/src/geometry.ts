import { Matrix4, Quaternion, Vector3 } from 'three'
import { POS } from 'js-aruco2/src/posit1.js'

export type Intrinsics = { width: number; height: number; fx: number; fy: number; cx: number; cy: number }
export type Cover = { scale: number; x: number; y: number; width: number; height: number }
export type Point = { x: number; y: number }

export function intrinsics(width: number, height: number, longSideDegrees = 68): Intrinsics {
  const focal = Math.max(width, height) * 0.5 / Math.tan(longSideDegrees * Math.PI / 360)
  return { width, height, fx: focal, fy: focal, cx: width * 0.5, cy: height * 0.5 }
}

export function cover(inputWidth: number, inputHeight: number, width: number, height: number): Cover {
  const scale = Math.max(width / inputWidth, height / inputHeight)
  return { scale, width, height, x: (width - inputWidth * scale) / 2, y: (height - inputHeight * scale) / 2 }
}

export function videoToNdc(point: Point, k: Intrinsics, crop: Cover, out: Point) {
  out.x = 2 * (point.x * k.width * crop.scale + crop.x) / crop.width - 1
  out.y = 1 - 2 * (point.y * k.height * crop.scale + crop.y) / crop.height
  return out
}

export function projection(k: Intrinsics, crop: Cover, target = new Matrix4(), near = 0.02, far = 40) {
  const cx = k.cx * crop.scale + crop.x, cy = k.cy * crop.scale + crop.y
  return target.set(
    2*k.fx*crop.scale/crop.width, 0, 1-2*cx/crop.width, 0,
    0, 2*k.fy*crop.scale/crop.height, 2*cy/crop.height-1, 0,
    0, 0, -(far+near)/(far-near), -2*far*near/(far-near),
    0, 0, -1, 0,
  )
}

export type Pose = { position: Vector3; orientation: Quaternion; error: number }
const zFlip = new Matrix4().makeScale(1, 1, -1)
const localCorners = [[-1, 1], [1, 1], [1, -1], [-1, -1]]

export function makePoseEstimator(size: number, k: Intrinsics) {
  const estimator = new POS.Posit(size, k.fx)
  return (corners: Point[], previous?: Pose): Pose | undefined => {
    const input = corners.map(point => ({ x: point.x - k.cx, y: (k.cy - point.y) * k.fx / k.fy }))
    const poses = estimator.pose(input)
    const project = (r: number[][], t: number[]): Pose | undefined => {
      if (r.length !== 3 || t.length !== 3 || ![...r.flat(), ...t].every(Number.isFinite) || t[2] <= 0) return
      const view = new Matrix4().set(
        r[0][0], r[0][1], r[0][2], t[0],
        r[1][0], r[1][1], r[1][2], t[1],
        r[2][0], r[2][1], r[2][2], t[2],
        0, 0, 0, 1,
      ).premultiply(zFlip).multiply(zFlip)
      const inverse = view.clone().invert()
      const position = new Vector3(), orientation = new Quaternion(), scale = new Vector3()
      inverse.decompose(position, orientation, scale)
      if (position.z < .005 || position.length() > 8 || t[2] < size * .35) return
      const error = Math.sqrt(localCorners.reduce((sum, [x,y], index) => {
        const p = new Vector3(x * size / 2, y * size / 2, 0).applyMatrix4(view)
        if (p.z >= -.01) return Infinity
        const dx = p.x * k.fx / -p.z + k.cx - corners[index].x
        const dy = k.cy - p.y * k.fy / -p.z - corners[index].y
        return sum + dx*dx + dy*dy
      }, 0) / 4)
      if (!Number.isFinite(error)) return
      return { position, orientation: orientation.normalize(), error }
    }
    const candidates = [project(poses.bestRotation, poses.bestTranslation),
      project(poses.alternativeRotation, poses.alternativeTranslation)].filter((p): p is Pose => !!p)
    const score = (pose: Pose) => pose.error + (previous
      ? 1.7 * pose.orientation.angleTo(previous.orientation) + 2 * pose.position.distanceTo(previous.position)
      : 0)
    return candidates.sort((a,b) => score(a) - score(b))[0]
  }
}
