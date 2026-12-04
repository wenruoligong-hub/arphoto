import type { Point } from './geometry'

export type Quad = [Point, Point, Point, Point]
export type PhotoHomography = { u: [number, number, number]; v: [number, number, number]; origin: [number, number, number] }

export function photoHomography([a,b,c,d]: Quad): PhotoHomography | undefined {
  const dx1=b.x-c.x, dx2=d.x-c.x, dx3=a.x-b.x+c.x-d.x
  const dy1=b.y-c.y, dy2=d.y-c.y, dy3=a.y-b.y+c.y-d.y
  const det=dx1*dy2-dx2*dy1
  if (!Number.isFinite(det) || Math.abs(det)<1e-9) return
  const g=(dx3*dy2-dx2*dy3)/det, h=(dx1*dy3-dx3*dy1)/det
  return { u:[b.x-a.x+g*b.x,b.y-a.y+g*b.y,g],
    v:[d.x-a.x+h*d.x,d.y-a.y+h*d.y,h], origin:[a.x,a.y,1] }
}

export function usablePhoto(corners: readonly Point[], width: number, height: number, margin = .16) {
  return corners.length === 4 && corners.every((a,i) => {
    const b=corners[(i+1)%4], c=corners[(i+2)%4]
    return Number.isFinite(a.x) && Number.isFinite(a.y)
      && a.x > -width*margin && a.x < width*(1+margin)
      && a.y > -height*margin && a.y < height*(1+margin)
      && (b.x-a.x)*(c.y-b.y)-(b.y-a.y)*(c.x-b.x) > width*height*.003
  })
}
