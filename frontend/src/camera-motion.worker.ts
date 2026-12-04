import { CameraMotionEstimator, type MotionFrame } from './camera-motion-estimator'

const estimator=new CameraMotionEstimator()
self.onmessage=({data}:MessageEvent<MotionFrame>)=>{
  self.postMessage({now:data.now,result:estimator.process(data)})
}
