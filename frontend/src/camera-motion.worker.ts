import { CameraMotionEstimator, type MotionFrame } from './camera-motion-estimator'

type WorkerMotionFrame = Omit<MotionFrame, 'image'> & { image?: ImageData; bitmap?: ImageBitmap }

const estimator=new CameraMotionEstimator()
let canvas: OffscreenCanvas | undefined
let context: OffscreenCanvasRenderingContext2D | null = null

function bitmapToImageData(bitmap: ImageBitmap) {
  try {
    const w=bitmap.width, h=bitmap.height
    if (!canvas) {
      canvas=new OffscreenCanvas(w,h)
      context=canvas.getContext('2d',{willReadFrequently:true})
    } else if (canvas.width !== w || canvas.height !== h) {
      canvas.width=w
      canvas.height=h
    }
    context!.drawImage(bitmap,0,0,w,h)
    return context!.getImageData(0,0,w,h)
  } finally {
    bitmap.close()
  }
}

self.onmessage=({data}:MessageEvent<WorkerMotionFrame>)=>{
  const image=data.bitmap ? bitmapToImageData(data.bitmap) : data.image!
  self.postMessage({now:data.now,result:estimator.process({...data,image})})
}
