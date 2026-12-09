import { Euler, Matrix4, Quaternion, Vector3 } from 'three'
import { describe, expect, it, vi } from 'vitest'
import { cover, intrinsics, makePoseEstimator, photoPlacement, projection, videoToNdc } from '../src/geometry'
import { OrientationAssist, trackingState } from '../src/tracking'

describe('full perspective pose and camera cover', () => {
  it('matches pixel projection with landscape video covered by portrait canvas', () => {
    const k = { ...intrinsics(1280, 720), cx: 627, cy: 351 }
    const crop = cover(k.width,k.height,390,844)
    const cameraPoint = new Vector3(.18,-.10,-1.2)
    const ndc = cameraPoint.clone().applyMatrix4(projection(k,crop))
    const u = k.cx + cameraPoint.x * k.fx / -cameraPoint.z
    const v = k.cy - cameraPoint.y * k.fy / -cameraPoint.z
    const videoProjection = videoToNdc({ x:u/k.width,y:v/k.height },k,crop,{x:0,y:0})
    expect(ndc.x).toBeCloseTo(videoProjection.x,8)
    expect(ndc.y).toBeCloseTo(videoProjection.y,8)
  })

  it('keeps the landing ray at the selected screen position and levels the scene without a large tilt', () => {
    const k = intrinsics(1280,720)
    const crop = cover(k.width,k.height,440,956)
    const camera = new Vector3(1,2,3)
    const orientation = new Quaternion().setFromEuler(new Euler(-.22,.34,.29))
    const point = { x:.54,y:.47 }, up = new Vector3(0,1,0)
    const pose = photoPlacement(point,k,crop,2.1,camera,orientation,up)
    const screen = pose.position.clone().sub(camera).applyQuaternion(orientation.clone().invert())
      .applyMatrix4(projection(k,crop))
    expect(screen.x).toBeCloseTo(2*point.x-1)
    expect(screen.y).toBeCloseTo(1-2*point.y)
    const bearing = pose.position.clone().sub(camera).normalize()
    const forward = new Vector3(0,0,-1).applyQuaternion(pose.orientation)
    const right = new Vector3(1,0,0).applyQuaternion(pose.orientation)
    expect(forward.angleTo(bearing)).toBeLessThan(.075)
    expect(Math.abs(forward.dot(up))).toBeLessThan(Math.abs(bearing.dot(up)))
    expect(right.dot(up)).toBeCloseTo(0,8)
  })

  it.each([
    [0,0,.55,0,0,0],
    [.09,-.16,.84,.22,.14,-.17],
    [-.32,.28,.79,-.28,-.31,.11],
  ])('recovers three-dimensional marker pose', (x,y,z,rx,ry,rz) => {
    const k = { ...intrinsics(1280,720), fx: 940, fy: 918, cx: 620, cy: 355 }
    const width = .15
    const worldCamera = new Matrix4().compose(
      new Vector3(x,y,z), new Quaternion().setFromEuler(new Euler(rx,ry,rz)), new Vector3(1,1,1),
    )
    const worldToCamera = worldCamera.clone().invert()
    const corners = [[-1,1],[1,1],[1,-1],[-1,-1]].map(([x,y]) => {
      const p = new Vector3(x*width/2,y*width/2,0).applyMatrix4(worldToCamera)
      return { x: k.cx + p.x*k.fx/-p.z, y: k.cy-p.y*k.fy/-p.z }
    })
    const pose = makePoseEstimator(width,k)(corners)
    expect(pose).toBeDefined()
    expect(pose!.position.distanceTo(new Vector3(x,y,z))).toBeLessThan(.045)
    expect(pose!.orientation.angleTo(new Quaternion().setFromEuler(new Euler(rx,ry,rz)))).toBeLessThan(.05)
    expect(pose!.error).toBeLessThan(1.5)
  })

  it('limits, loses, and reacquires tracking with explicit states', () => {
    expect(trackingState(60,false)).toBe('TRACKING')
    expect(trackingState(170,false)).toBe('LIMITED')
    expect(trackingState(490,false)).toBe('LOST')
    expect(trackingState(5,true)).toBe('RELOCALIZING')
    expect(trackingState(5,false)).toBe('TRACKING')
  })

  it('reports gravity up in render coordinates for a phone pitched down at release', async () => {
    const browser = Object.assign(new EventTarget(), { DeviceOrientationEvent: Event, screen: { orientation: { angle: 0 } } })
    const sensor = new OrientationAssist()
    vi.stubGlobal('window',browser)
    try {
      await sensor.enable(false)
      sensor.smoothing = 0
      // beta 90 holds the phone upright facing the horizon; 50 tilts the camera 40 degrees toward the floor.
      browser.dispatchEvent(Object.assign(new Event('deviceorientation'), { alpha: 30, beta: 50, gamma: 0 }))
      sensor.anchor()
      const up = sensor.worldUp(new Vector3(), new Quaternion())!
      expect(up.angleTo(new Vector3(0,1,0))).toBeCloseTo(40*Math.PI/180,4)
      // Gravity leans toward the camera's back, because the view looks down.
      expect(up.z).toBeGreaterThan(.6)
      expect(Math.abs(up.x)).toBeLessThan(1e-6)
    } finally {
      sensor.stop()
      vi.unstubAllGlobals()
    }
  })

  it('supports a full camera turn after locking a photo anchor', async () => {
    const browser = Object.assign(new EventTarget(), { DeviceOrientationEvent: Event, screen: { orientation: { angle: 0 } } })
    const sensor = new OrientationAssist()
    const start = new Quaternion()
    const out = new Quaternion()
    const turn = (alpha: number) => browser.dispatchEvent(Object.assign(new Event('deviceorientation'), { alpha, beta: 0, gamma: 0 }))
    vi.stubGlobal('window',browser)
    try {
      await sensor.enable()
      sensor.smoothing = 0
      turn(20)
      // Permission may be granted after the photo is locked. The first reading sets the basis.
      expect(sensor.predict(out,start,Infinity).angleTo(start)).toBeCloseTo(0)
      turn(65)
      expect(sensor.predict(out,start,Infinity).angleTo(start)).toBeCloseTo(Math.PI/4)
      expect(sensor.predict(out,start).angleTo(start)).toBeCloseTo(.20)
      // Smoothed readings ease toward a turn instead of jumping on the next frame.
      sensor.smoothing = .06
      let now = 1000
      vi.spyOn(performance,'now').mockImplementation(() => now)
      sensor.predict(out,start,Infinity)
      turn(20)
      now += 60
      const eased = sensor.predict(out,start,Infinity).angleTo(start)
      expect(eased).toBeGreaterThan(.1)
      expect(eased).toBeLessThan(Math.PI/4-.1)
      now += 600
      expect(sensor.predict(out,start,Infinity).angleTo(start)).toBeCloseTo(0,3)
    } finally {
      vi.restoreAllMocks()
      sensor.stop()
      vi.unstubAllGlobals()
    }
  })
})

it('detects the printable card through the installed ArUco API', async () => {
  const { AR } = await import('js-aruco2')
  const { readFileSync } = await import('node:fs')
  const svg = readFileSync(new URL('../public/markers/aruco-42.svg',import.meta.url),'utf8')
  const markerSize = 180
  const width = 320, height = 240, cell = markerSize/10
  const rgba = new Uint8ClampedArray(width*height*4).fill(92)
  for (const rect of svg.matchAll(/<rect x="(\d+)" y="(\d+)" width="(\d+)" height="(\d+)" fill="(\w+)"\/>/g)) {
    const [,x,y,w,h,fill] = rect
    const left = 70 + Number(x)*cell, top = 30 + Number(y)*cell
    for (let i=top;i<top+Number(h)*cell;i++) for (let j=left;j<left+Number(w)*cell;j++) {
      const index = (i*width+j)*4
      rgba[index] = rgba[index+1] = rgba[index+2] = fill === 'black' ? 0 : 255
      rgba[index+3] = 255
    }
  }
  const detector = new AR.Detector({ dictionaryName:'ARUCO_MIP_36h12', maxHammingDistance:2 })
  const [marker] = detector.detect({width,height,data:rgba})
  expect(marker.id).toBe(42)
  expect(marker.corners).toHaveLength(4)
})
