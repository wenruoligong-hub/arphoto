import { expect, it } from 'vitest'
import { PerspectiveCamera, Vector3 } from 'three'
import { PinchDetector } from '../src/gestures'
import { HandProjector, InteractionStateMachine } from '../src/interaction'

it('closes on the first touching frame, holds through jitter, and confirms release', () => {
  const pinch = new PinchDetector()
  expect(pinch.update(.4,0)).toBe('NONE')
  expect(pinch.update(.33,40)).toBe('PINCH')
  expect(pinch.update(.45,80)).toBe('PINCH_HOLD')
  expect(pinch.duration(80)).toBe(40)
  // A single open frame is treated as jitter.
  expect(pinch.update(.53,120)).toBe('PINCH_HOLD')
  expect(pinch.update(.47,160)).toBe('PINCH_HOLD')
  expect(pinch.update(.52,200)).toBe('PINCH_HOLD')
  expect(pinch.update(.55,240)).toBe('RELEASE')
  expect(pinch.update(.40,280)).toBe('NONE')
})

it('requires explicit interaction transitions', () => {
  const states = new InteractionStateMachine()
  expect(states.to('WORLD_ANCHORED')).toBe(false)
  for (const next of ['PHOTO_SELECTED','GENERATING','SCENE_READY','AR_INITIALIZING','PREVIEW',
    'HOVER','GRABBING','DRAGGING','RELEASING','EXPANDING','WORLD_ANCHORED','INTERACTING',
    'COLLAPSING','PREVIEW','TRACKING_LOST','PREVIEW'] as const) {
    expect(states.to(next)).toBe(true)
    expect(states.state).toBe(next)
  }
})

it('maps CSS touch through a ray to a camera-facing world plane', () => {
  const camera = new PerspectiveCamera(52,1,.01,20)
  camera.position.set(.18,.25,.8)
  camera.lookAt(0,0,0)
  camera.updateMatrixWorld(true)
  const projector = new HandProjector()
  const plane = projector.through(new Vector3(),camera)
  const center = projector.fromScreen({x:.5,y:.5},camera).intersectPlane(plane,new Vector3())!
  expect(center.length()).toBeLessThan(1e-5)
  const right = projector.fromScreen({x:.65,y:.5},camera).intersectPlane(plane,new Vector3())!
  expect(right.distanceTo(center)).toBeGreaterThan(.05)
  expect(plane.distanceToPoint(right)).toBeCloseTo(0,6)
})

it('grabs without snapping, follows the 3D hand ray, releases and collapses', async () => {
  const { Box3, Group, Sphere } = await import('three')
  const { SpatialInteraction } = await import('../src/interaction')
  const { intrinsics, projection } = await import('../src/geometry')
  const states = new InteractionStateMachine()
  states.to('SCENE_READY'); states.to('AR_INITIALIZING')
  const camera = new PerspectiveCamera()
  camera.position.set(0,0,.80)
  camera.updateMatrixWorld(true)
  const k = intrinsics(960,540)
  projection(k,{ scale:1,x:0,y:0,width:960,height:540 },camera.projectionMatrix)
  camera.projectionMatrixInverse.copy(camera.projectionMatrix).invert()
  const view = {
    camera, object: new Group(), extent:1, width:960, height:540,
    proxy: new Sphere(), focus: new Vector3(), mesh: undefined, bounds:new Box3(),
    effects: { update: () => false },
    shadow: { position:new Vector3(), scale:new Vector3(), material:{ uniforms:{ opacity:{ value:0 } } } },
  } as unknown as ConstructorParameters<typeof SpatialInteraction>[1]
  const ar = new SpatialInteraction(states,view)
  ar.update(100,.017,true,undefined,k)
  const base = ar.position.clone()
  const hand = (gesture: 'PINCH'|'PINCH_HOLD'|'RELEASE', time: number, x: number) => ({
    gesture,time, pinch:{x,y:.476}, palm:{x,y:.48}, palmSize:.14, ratio:.2, handedness:'Right',
    confidence:1,vx:0,vy:0,duration:120,normal:new Vector3(),landmarks:[],
  })
  ar.update(150,.017,true,hand('PINCH',150,.50),k)
  expect(states.state).toBe('GRABBING')
  expect(ar.position.distanceTo(base)).toBeLessThan(.0001)
  ar.update(200,.05,true,hand('PINCH_HOLD',200,.60),k)
  expect(states.state).toBe('DRAGGING')
  expect(ar.position.x-base.x).toBeGreaterThan(.02)
  ar.update(230,.03,true,hand('RELEASE',230,.60),k)
  expect(states.state).toBe('RELEASING')
  ar.update(310,.08,true,undefined,k)
  expect(states.state).toBe('EXPANDING')
  ar.update(850,.08,true,undefined,k)
  expect(ar.diameter).toBeGreaterThan(.2)
  expect(ar.reveal).toBeLessThan(1)
  ar.update(1450,.08,true,undefined,k)
  expect(states.state).toBe('WORLD_ANCHORED')
  expect(ar.diameter).toBeCloseTo(.94,3)
  ar.toggle(1500)
  ar.update(2400,.08,true,undefined,k)
  expect(states.state).toBe('PREVIEW')
  expect(ar.diameter).toBeCloseTo(.2,3)
})
