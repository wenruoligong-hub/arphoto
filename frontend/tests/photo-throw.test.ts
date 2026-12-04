import { describe, expect, it } from 'vitest'
import { photoHomography, type Quad } from '../src/photo-geometry'
import { GATHER_MS, LAUNCH_MS, PhotoThrow, type ThrowHand } from '../src/photo-throw'

const quad: Quad=[{x:.24,y:.27},{x:.57,y:.27},{x:.57,y:.63},{x:.24,y:.63}]
const hand=(time: number,x: number,y: number,gesture: ThrowHand['gesture'],identity='Right') =>
  ({time,point:{x,y},gesture,identity})

describe('two-phone photographs',()=>{
  it('projects the photo texture onto all four photographed corners',()=>{
    const photo: Quad=[{x:103,y:73},{x:345,y:91},{x:336,y:228},{x:117,y:213}]
    const projection=photoHomography(photo)!
    for (const [i,[u,v]] of [[0,0],[1,0],[1,1],[0,1]].entries()) {
      const w=1+projection.u[2]*u+projection.v[2]*v
      expect((projection.origin[0]+u*projection.u[0]+v*projection.v[0])/w).toBeCloseTo(photo[i].x,6)
      expect((projection.origin[1]+u*projection.u[1]+v*projection.v[1])/w).toBeCloseTo(photo[i].y,6)
    }
  })

  it('ignores a remote pinch and launches a close pinch only after an outward flick',()=>{
    const shot=new PhotoThrow()
    shot.update(100,quad,hand(100,.95,.05,'PINCH'),1)
    expect(shot.phase).toBe('ready')
    shot.update(200,quad,hand(200,.61,.44,'PINCH'),1)
    expect(shot.phase).toBe('gathering')
    shot.update(390,quad,hand(390,.74,.44,'PINCH_HOLD','Left'),1)
    expect(shot.tip.x).toBeCloseTo(.61)
    shot.update(640,quad,hand(640,.61,.44,'PINCH_HOLD'),1)
    shot.update(200+GATHER_MS,quad,hand(760,.62,.44,'PINCH_HOLD'),1)
    expect(shot.phase).toBe('held')
    shot.update(810,quad,hand(810,.59,.45,'PINCH_HOLD'),1)
    expect(shot.phase).toBe('held')
    shot.update(875,quad,hand(875,.75,.43,'PINCH_HOLD'),1)
    expect(shot.phase).toBe('launching')
    expect(shot.destination.x).toBeGreaterThan(.75)
    shot.update(875+LAUNCH_MS,quad,undefined,1)
    expect(shot.phase).toBe('placed')
  })

  it('resets a lost hand before throwing',()=>{
    const shot=new PhotoThrow()
    shot.update(100,quad,hand(100,.61,.44,'PINCH'),1)
    shot.update(1000,quad,undefined,1)
    expect(shot.phase).toBe('ready')
  })

  it('accepts a pinch made during detection and carries through brief photo occlusion',()=>{
    const shot=new PhotoThrow()
    shot.update(100,undefined,hand(100,.61,.44,'PINCH'),1)
    shot.update(180,quad,hand(180,.61,.44,'PINCH_HOLD'),1)
    expect(shot.phase).toBe('gathering')
    shot.update(180+GATHER_MS,undefined,hand(740,.61,.44,'PINCH_HOLD'),1)
    expect(shot.phase).toBe('held')
    shot.update(790,undefined,hand(790,.63,.44,'RELEASE'),1)
    expect(shot.phase).toBe('held')
    shot.update(870,undefined,hand(870,.79,.43,'OPEN_PALM'),1)
    expect(shot.phase).toBe('launching')
  })
})

it('derives the pinch from landmarks and holds it through a throw without opening the fingers',async ()=>{
  const { HandGestures }=await import('../src/gestures')
  const estimator=new HandGestures(), shot=new PhotoThrow()
  const sample=(time: number,x: number,closed: boolean)=>{
    const landmarks=Array.from({length:21},()=>({x,y:.47,z:0,visibility:1}))
    landmarks[0]={...landmarks[0],x:x-.006,y:.53}
    landmarks[5]={...landmarks[5],x:x-.03,y:.47}
    landmarks[9]={...landmarks[9],x,y:.46}
    landmarks[17]={...landmarks[17],x:x+.04,y:.49}
    const offset=closed ? .003 : .047
    landmarks[4]={...landmarks[4],x:x-offset,y:.44}
    landmarks[8]={...landmarks[8],x:x+offset,y:.44}
    const hand=estimator.update({landmarks:[landmarks],worldLandmarks:[],
      handedness:[[{categoryName:'Right',displayName:'Right',score:1,index:0}]],
      handednesses:[]},time,1)!
    shot.update(time,quad,{time,point:hand.pinch,gesture:hand.gesture,identity:hand.handedness},1)
  }
  sample(100,.61,false)
  for (let t=150;t<=1000;t+=50) sample(t,.61,true)
  expect(shot.phase).toBe('held')
  sample(1050,.74,true)
  sample(1100,.79,true)
  expect(estimator.pinch.held).toBe(true)
  expect(shot.phase).toBe('launching')
})
