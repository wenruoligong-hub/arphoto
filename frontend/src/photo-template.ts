import type { Quad } from './photo-geometry'

type Window = { x: number; y: number; width: number; height: number; score: number }

const columns = 9, rows = 12, cells = columns * rows

function luminanceGrid(image: ImageData, width: number, height: number) {
  const stride = width + 1
  const values = new Float32Array(stride * (height + 1))
  for (let y = 0; y < height; y++) {
    let line = 0
    const top = Math.floor(y * image.height / height)
    const bottom = Math.floor((y + 1) * image.height / height)
    for (let x = 0; x < width; x++) {
      const left = Math.floor(x * image.width / width)
      const right = Math.floor((x + 1) * image.width / width)
      let sum = 0
      for (let sy = top; sy < bottom; sy++) {
        for (let sx = left; sx < right; sx++) {
          const i = 4 * (sy * image.width + sx)
          sum += .299 * image.data[i] + .587 * image.data[i + 1] + .114 * image.data[i + 2]
        }
      }
      line += sum / ((right - left) * (bottom - top))
      values[(y + 1) * stride + x + 1] = values[y * stride + x + 1] + line
    }
  }
  return { values, stride }
}

function rectangle(x: number, y: number, w: number, h: number): Quad {
  return [{ x,y },{ x:x+w,y },{ x:x+w,y:y+h },{ x,y:y+h }]
}

/** Coarse luminance matching for photos too soft or small for reliable keypoints. */
export class PhotoTemplate {
  private readonly reference: Float32Array
  private readonly variance: number
  private readonly aspect: number

  constructor(image: ImageData) {
    this.aspect = image.width / image.height
    const {values,stride} = luminanceGrid(image,columns,rows)
    const mean = values[values.length - 1] / cells
    this.reference = new Float32Array(cells)
    for (let i = 0; i < cells; i++) {
      const index = Math.floor(i / columns) * stride + i % columns
      this.reference[i] = values[index + stride + 1] - values[index + stride] - values[index + 1] + values[index] - mean
    }
    this.variance = this.reference.reduce((sum,value) => sum + value * value,0)
  }

  get supported() { return this.variance >= cells * 11 ** 2 }

  detect(image: ImageData) {
    if (!this.supported) return
    const scale = Math.min(1,192 / Math.max(image.width,image.height))
    const width = Math.round(image.width * scale), height = Math.round(image.height * scale)
    const {values,stride} = luminanceGrid(image,width,height)
    const candidates: Window[] = []
    const sampleWindow = (w: number, h: number, step: number, left: number, top: number, right: number, bottom: number) => {
      const xs = Array.from({length:columns + 1},(_,c) => Math.round(c * w / columns))
      const ys = Array.from({length:rows + 1},(_,r) => Math.round(r * h / rows))
      const weights = this.reference
      const areas = weights.map((_,i) => {
        const r = Math.floor(i / columns), c = i % columns
        return 1 / ((xs[c+1] - xs[c]) * (ys[r+1] - ys[r]))
      })
      const offsets = ys.map(y => y * stride)
      for (let y = Math.max(0,top); y <= Math.min(height-h,bottom); y += step) {
        for (let x = Math.max(0,left); x <= Math.min(width-w,right); x += step) {
          let sum = 0, squared = 0, product = 0, i = 0
          const start = y * stride + x
          for (let r = 0; r < rows; r++) {
            const a = start + offsets[r], b = start + offsets[r+1]
            for (let c = 0; c < columns; c++, i++) {
              const value = (values[b+xs[c+1]]-values[b+xs[c]]-values[a+xs[c+1]]+values[a+xs[c]]) * areas[i]
              sum += value
              squared += value * value
              product += value * weights[i]
            }
          }
          const variance = squared - sum * sum / cells
          if (variance < cells * 10 ** 2 || product <= 0) continue
          const score = product / Math.sqrt(variance * this.variance)
          if (score >= .82) candidates.push({ x,y,width:w,height:h,score })
        }
      }
    }
    const minimum = Math.max(21, Math.ceil(rows * this.aspect))
    const maximum = Math.min(width,height * this.aspect)
    for (let w = minimum; w <= maximum; w = Math.ceil(w * 1.17)) {
      const h = Math.round(w / this.aspect)
      sampleWindow(w,h,Math.max(2,Math.round(w / 19)),0,0,width,height)
    }
    candidates.sort((a,b) => b.score - a.score)
    const coarse = candidates[0]
    if (!coarse) return
    const other = candidates.find(candidate =>
      Math.abs(candidate.x + candidate.width/2 - coarse.x - coarse.width/2) > coarse.width*.42 ||
      Math.abs(candidate.y + candidate.height/2 - coarse.y - coarse.height/2) > coarse.height*.42)
    candidates.length = 0
    for (let w = Math.max(minimum,coarse.width - 4); w <= Math.min(maximum,coarse.width + 4); w++) {
      const h = Math.round(w / this.aspect)
      const x = coarse.x + Math.round((coarse.width - w) / 2), y = coarse.y + Math.round((coarse.height - h) / 2)
      sampleWindow(w,h,1,x - 3,y - 3,x + 3,y + 3)
    }
    const best = candidates.reduce((match,candidate) => candidate.score > match.score ? candidate : match,coarse)
    if (best.score < .89 || best.score - (other?.score ?? 0) < .035) return

    const sx = image.width / width, sy = image.height / height
    const x = best.x * sx, y = best.y * sy, w = best.width * sx, h = best.height * sy
    const side = Math.min(w,h)
    return { photo:rectangle(x,y,w,h), corners:rectangle(x + (w-side)/2,y + (h-side)/2,side,side),
      quality:best.score, inliers:undefined }
  }
}
