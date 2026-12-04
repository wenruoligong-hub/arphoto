import { Euler, Quaternion, Vector3 } from 'three'
import { describe, expect, it } from 'vitest'
import { estimateCameraStep } from '../src/camera-motion-estimator'
import { intrinsics } from '../src/geometry'

const k=intrinsics(320,180)
const depth=2.3
const project=(p: Vector3)=>({x:k.cx+k.fx*p.x/-p.z,y:k.cy-k.fy*p.y/-p.z})

function correspondences(rotation: Quaternion,step: Vector3) {
  return Array.from({length:48},(_,i)=>{
    const world=new Vector3(((i%8)-3.5)*.24,(Math.floor(i/8)-2.5)*.19,-depth)
    return {from:project(world),to:project(world.clone().applyQuaternion(rotation).sub(step))}
  })
}

describe('local camera movement estimation',()=>{
  it('recovers approaching and lateral movement while rejecting inconsistent foreground tracks',()=>{
    const rotation=new Quaternion().setFromEuler(new Euler(.05,-.07,.02))
    const expected=new Vector3(.071,-.016,-.12)
    const flow=correspondences(rotation,expected)
    for (let i=0;i<flow.length;i+=4) flow[i].to={x:flow[i].to.x+14,y:flow[i].to.y-7}
    const step=estimateCameraStep(flow,k,rotation,depth)
    expect(step?.inliers).toBe(36)
    expect(step?.move.distanceTo(expected)).toBeLessThan(.001)
  })

  it('avoids drifting during rotation and refuses a clustered set of features',()=>{
    const rotation=new Quaternion().setFromEuler(new Euler(.07,-.08,.025))
    const flow=correspondences(rotation,new Vector3())
    expect(estimateCameraStep(flow,k,rotation,depth)?.move.length()).toBeLessThan(.001)
    const clustered=Array.from({length:24},(_,i)=>({from:{x:150+i%5,y:80+i%7},to:{x:152+i%5,y:80+i%7}}))
    expect(estimateCameraStep(clustered,k,new Quaternion(),depth)).toBeUndefined()
  })
})
