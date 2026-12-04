import { describe, expect, it } from 'vitest'
import { PhotoTemplate } from '../src/photo-template'

function pixels(width: number, height: number, color: (x: number, y: number) => number[]) {
  const data = new Uint8ClampedArray(width * height * 4)
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) data.set([...color(x,y),255],4 * (y * width + x))
  }
  return {width,height,data} as ImageData
}

function scene(u: number, v: number) {
  const sunset = Math.exp(-((v - .47) ** 2) / .016)
  const ridge = .63 - Math.sin(u * 8) * .1 - Math.cos(u * 17) * .055
  const snow = 1 / (1 + Math.exp((ridge - v) * 32))
  return [14 + 219 * sunset + 47 * snow,26 + 142 * sunset + 60 * snow,75 + 65 * sunset + 82 * snow]
}

const template = new PhotoTemplate(pixels(360,480,(x,y) => scene(x/360,y/480)))

function photographed(positions: number[]) {
  return pixels(240,432,(x,y) => {
    const v = (y - 112) / 88
    for (const position of positions) {
      const u = (x - position - 2 * v) / 66
      if (u >= 0 && u < 1 && v >= 0 && v < 1) {
        const [r,g,b] = scene(u,v)
        return [r*.88 + 11,g*.86 + 9,b*.93 + 36]
      }
    }
    return [55 + 18 * Math.sin(x / 7),50 + 26 * Math.cos(y / 31),61]
  })
}

describe('photo recognition without sharp edges', () => {
  it('finds a small, soft portrait photo despite screen tint and tilt', () => {
    const match = template.detect(photographed([53]))
    expect(match).toBeDefined()
    const [topLeft,,bottomRight] = match!.photo
    expect(Math.abs(topLeft.x - 53)).toBeLessThan(8)
    expect(Math.abs(topLeft.y - 112)).toBeLessThan(8)
    expect(Math.abs(bottomRight.x - 120)).toBeLessThan(8)
    expect(Math.abs(bottomRight.y - 200)).toBeLessThan(8)
  })

  it('rejects unrelated scenery and ambiguous duplicate photos', () => {
    expect(template.detect(photographed([]))).toBeUndefined()
    expect(template.detect(photographed([25,146]))).toBeUndefined()
  })
})
