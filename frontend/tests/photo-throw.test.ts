import { describe, expect, it } from 'vitest'
import { photoHomography, type Quad } from '../src/photo-geometry'
import { GATHER_MS, HAND_LOST_MS, LAUNCH_MS, PhotoThrow, type ThrowHand } from '../src/photo-throw'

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

  it('waits for an anchor, then carries the particles through a flick until the fingers open',()=>{
    const shot=new PhotoThrow()
    shot.update(100,false,hand(100,.85,.24,'PINCH'))
    expect(shot.phase).toBe('ready')
    shot.update(200,true,hand(200,.85,.24,'PINCH_HOLD'))
    expect(shot.phase).toBe('gathering')
    shot.update(390,true,hand(390,.74,.44,'PINCH_HOLD','Left'))
    expect(shot.tip.x).toBeCloseTo(.85)
    shot.update(640,true,hand(640,.85,.24,'PINCH_HOLD'))
    shot.update(200+GATHER_MS,true,hand(760,.86,.24,'PINCH_HOLD'))
    expect(shot.phase).toBe('held')
    shot.update(810,true,hand(810,.83,.25,'PINCH_HOLD'))
    expect(shot.phase).toBe('held')
    shot.update(875,true,hand(875,.69,.25,'PINCH_HOLD'))
    expect(shot.phase).toBe('held')
    shot.update(890,true,hand(890,.69,.25,'RELEASE'))
    expect(shot.phase).toBe('launching')
    shot.update(890+LAUNCH_MS,true)
    expect(shot.phase).toBe('placed')
  })

  it('resets a lost hand before throwing',()=>{
    const shot=new PhotoThrow()
    shot.update(100,true,hand(100,.61,.44,'PINCH'))
    shot.update(100+HAND_LOST_MS-50,true)
    expect(shot.phase).toBe('gathering')
    shot.update(100+HAND_LOST_MS+50,true)
    expect(shot.phase).toBe('ready')
  })

  it('completes the gathering before opening the scene after an early release',()=>{
    const shot=new PhotoThrow()
    shot.update(180,true,hand(180,.61,.44,'PINCH'))
    expect(shot.phase).toBe('gathering')
    shot.update(240,true,hand(240,.61,.44,'RELEASE'))
    expect(shot.phase).toBe('gathering')
    shot.update(180+GATHER_MS,true)
    expect(shot.phase).toBe('launching')
  })
})

it('derives the pinch and release from stationary hand landmarks',async ()=>{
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
    shot.update(time,true,{time,point:hand.pinch,gesture:hand.gesture,identity:hand.handedness})
  }
  sample(100,.61,false)
  const held=250+GATHER_MS
  for (let t=150;t<=held;t+=50) sample(t,.61,true)
  expect(shot.phase).toBe('held')
  for (let t=held+50;t<=held+200;t+=50) sample(t,.61,false)
  expect(estimator.pinch.held).toBe(false)
  expect(shot.phase).toBe('launching')
})
