import jsfeat from 'jsfeat'
import type { Quad } from './photo-geometry'
import { PhotoTemplate } from './photo-template'

type Point = { x: number; y: number }
type Keypoint = Point & { score: number; angle: number }
type Features = { points: Point[]; words: Uint32Array }
type Gray = InstanceType<typeof jsfeat.matrix_t>
type Match = { from: Point; to: Point; distance: number; index: number; refIndex: number }

const radius = 14
const circularRows = Array.from({ length: radius*2+1 }, (_,i) =>
  Math.floor(Math.sqrt(radius*radius-(i-radius)**2)))

function orient(data: Uint8Array, width: number, corner: Keypoint) {
  let xMoment = 0, yMoment = 0
  const center = corner.y*width + corner.x
  for (let y=-radius;y<=radius;y++) {
    const span = circularRows[y+radius]
    const row = center + y*width
    for (let x=-span;x<=span;x++) {
      const intensity = data[row+x]
      xMoment += x * intensity
      yMoment += y * intensity
    }
  }
  corner.angle = Math.atan2(yMoment,xMoment)
}

function bitCount(x: number) {
  x -= (x >>> 1) & 0x55555555
  x = (x & 0x33333333) + ((x >>> 2) & 0x33333333)
  return (((x + (x >>> 4)) & 0x0f0f0f0f) * 0x01010101) >>> 24
}

const gray = (image: ImageData) => {
  const output = new jsfeat.matrix_t(image.width,image.height,jsfeat.U8C1_t)
  jsfeat.imgproc.grayscale(image.data,image.width,image.height,output)
  return output
}

export class NaturalFeatureTracker {
  private pool: Keypoint[] = []
  private reference?: { width: number; height: number; features: Features }
  private template?: PhotoTemplate
  private readonly homography = new jsfeat.motion_model.homography2d()
  private readonly matrix = new jsfeat.matrix_t(3,3,jsfeat.F32C1_t)

  private extract(original: Gray, scales: number[], budget: number): Features {
    const points: Point[] = []
    const allWords = new Uint32Array(scales.length * budget * 8)
    jsfeat.fast_corners.set_threshold(15)
    for (const factor of scales) {
      const width = Math.round(original.cols*factor), height = Math.round(original.rows*factor)
      if (Math.min(width,height) < 44) continue
      const scaled = factor === 1 ? original : new jsfeat.matrix_t(width,height,jsfeat.U8C1_t)
      if (factor !== 1) jsfeat.imgproc.resample(original,scaled,width,height)
      const blurred = new jsfeat.matrix_t(width,height,jsfeat.U8C1_t)
      jsfeat.imgproc.gaussian_blur(scaled,blurred,3,0)
      // FAST yields at most one candidate per pixel. jsfeat writes into caller-owned keypoints.
      while (this.pool.length < width*height) this.pool.push(new jsfeat.keypoint_t(0,0,0,0,0))
      const count = jsfeat.fast_corners.detect(scaled,this.pool,21)
      const ranked = this.pool.slice(0,count).sort((a,b) => b.score-a.score)
      const buckets = new Uint8Array(12*12)
      const picked: Keypoint[] = []
      for (const corner of ranked) {
        const cell = Math.floor(corner.y*12/height)*12 + Math.floor(corner.x*12/width)
        if (buckets[cell] >= 6) continue
        buckets[cell]++
        orient(blurred.data as Uint8Array,width,corner)
        picked.push(corner)
        if (picked.length >= budget) break
      }
      if (!picked.length) continue
      const descriptors = new jsfeat.matrix_t(32,picked.length,jsfeat.U8C1_t)
      jsfeat.orb.describe(blurred,picked,picked.length,descriptors)
      allWords.set(new Uint32Array(descriptors.data.buffer,descriptors.data.byteOffset,8*picked.length),8*points.length)
      for (const corner of picked) points.push({ x:corner.x*original.cols/width, y:corner.y*original.rows/height })
    }
    return { points, words:allWords.subarray(0,points.length*8) }
  }

  set(image: ImageData, photoMode = false) {
    const features = this.extract(gray(image),[1,.78,.61,.47,.36,.28],200)
    this.template = photoMode ? new PhotoTemplate(image) : undefined
    if (features.points.length < 48 && !this.template?.supported) throw new Error('参考图纹理不足，请换一张纹理丰富的平面照片。')
    this.reference = features.points.length >= 48 ? { width:image.width,height:image.height,features } : undefined
    return features.points.length
  }

  detect(image: ImageData) {
    return this.matchFeatures(image) ?? this.template?.detect(image)
  }

  private matchFeatures(image: ImageData) {
    if (!this.reference) return
    const { width, height, features: ref } = this.reference
    const frame = this.extract(gray(image),[1,.78],250)
    const matches: Match[] = []
    for (let i=0;i<frame.points.length;i++) {
      let best = 256, second = 256, found = -1
      for (let j=0;j<ref.points.length;j++) {
        let distance = 0
        for (let k=0;k<8;k++) {
          distance += bitCount(ref.words[j*8+k] ^ frame.words[i*8+k])
          if (distance >= second) break
        }
        if (distance >= second) continue
        const old = ref.points[found]
        const candidate = ref.points[j]
        const same = old && Math.abs(old.x-candidate.x) < 8 && Math.abs(old.y-candidate.y) < 8
        if (distance < best) {
          if (!same) second = best
          best = distance
          found = j
        } else if (!same) {
          second = distance
        }
      }
      if (best < 68 && best < second*.83 && found >= 0)
        matches.push({ from:ref.points[found], to:frame.points[i], distance:best, index:i, refIndex:found })
    }
    matches.sort((a,b) => a.distance-b.distance)
    const selected = new Set<number>()
    const from: Point[] = [], to: Point[] = []
    for (const match of matches) {
      if (selected.has(match.refIndex) || from.some((p,i) =>
        (Math.abs(p.x-match.from.x)<5 && Math.abs(p.y-match.from.y)<5)
        || (Math.abs(to[i].x-match.to.x)<4 && Math.abs(to[i].y-match.to.y)<4))) continue
      from.push(match.from)
      to.push(match.to)
      selected.add(match.refIndex)
    }
    if (from.length < 15) return
    const mask = new jsfeat.matrix_t(from.length,1,jsfeat.U8C1_t)
    const params = new jsfeat.ransac_params_t(4,3.0,.55,.995)
    if (!jsfeat.motion_estimator.ransac(params,this.homography,from,to,from.length,this.matrix,mask,350)) return
    const inFrom = from.filter((_,i) => mask.data[i])
    const inTo = to.filter((_,i) => mask.data[i])
    const ratio = inFrom.length/from.length
    if (inFrom.length < 13 || ratio < .38) return
    const x = inFrom.map(p => p.x), y = inFrom.map(p => p.y)
    if (Math.max(...x)-Math.min(...x) < .25*width || Math.max(...y)-Math.min(...y) < .22*height) return
    if (this.homography.run(inFrom,inTo,this.matrix,inFrom.length) <= 0) return
    const m = this.matrix.data
    const half = Math.min(width,height)*.5
    const project = (x: number,y: number) => {
      const denominator = m[6]*x+m[7]*y+m[8]
      return { x:(m[0]*x+m[1]*y+m[2])/denominator, y:(m[3]*x+m[4]*y+m[5])/denominator }
    }
    const cx=width/2, cy=height/2
    const corners: Quad=[project(cx-half,cy-half),project(cx+half,cy-half),
      project(cx+half,cy+half),project(cx-half,cy+half)]
    const photo: Quad=[project(0,0),project(width,0),project(width,height),project(0,height)]
    const crossProducts = corners.map((a,i) => {
      const b = corners[(i+1)%4], c = corners[(i+2)%4]
      return (b.x-a.x)*(c.y-b.y) - (b.y-a.y)*(c.x-b.x)
    })
    if (!corners.every(p => Number.isFinite(p.x) && Number.isFinite(p.y)
      && p.x > -image.width*.1 && p.x < image.width*1.1 && p.y > -image.height*.1 && p.y < image.height*1.1)
      || crossProducts.some(value => value < 220)) return
    return { corners, photo, quality: Math.min(1,inFrom.length/35)*ratio, inliers:inFrom.length }
  }
}
