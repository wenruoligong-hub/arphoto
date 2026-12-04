import type { Point } from './geometry'

export type Quad = [Point, Point, Point, Point]
export type PhotoHomography = { u: [number, number, number]; v: [number, number, number]; origin: [number, number, number] }

export const PHOTO_TAG_ID = 61
export const PHOTO_TAG_WIDTH = .5
export const PHOTO_TAG_GAP = .04

export function photoHomography([a,b,c,d]: Quad): PhotoHomography | undefined {
  const dx1=b.x-c.x, dx2=d.x-c.x, dx3=a.x-b.x+c.x-d.x
  const dy1=b.y-c.y, dy2=d.y-c.y, dy3=a.y-b.y+c.y-d.y
  const det=dx1*dy2-dx2*dy1
  if (!Number.isFinite(det) || Math.abs(det)<1e-9) return
  const g=(dx3*dy2-dx2*dy3)/det, h=(dx1*dy3-dx3*dy1)/det
  return { u:[b.x-a.x+g*b.x,b.y-a.y+g*b.y,g],
    v:[d.x-a.x+h*d.x,d.y-a.y+h*d.y,h], origin:[a.x,a.y,1] }
}

export function photoPoint(transform: PhotoHomography, u: number, v: number): Point {
  const w=1+u*transform.u[2]+v*transform.v[2]
  return { x:(transform.origin[0]+u*transform.u[0]+v*transform.v[0])/w,
    y:(transform.origin[1]+u*transform.u[1]+v*transform.v[1])/w }
}

// The printed black square spans 8/10 of the SVG. All sizes are relative to the displayed image width.
export function photoFromHelper(corners: Quad, heightOverWidth: number) {
  const transform=photoHomography(corners)
  if (!transform) return
  const edge=PHOTO_TAG_WIDTH*.8
  const top=heightOverWidth+PHOTO_TAG_GAP+PHOTO_TAG_WIDTH*.1
  const at=(x: number,y: number) => photoPoint(transform,(x-.5)/edge+.5,(y-top)/edge)
  const half=Math.min(1,heightOverWidth)*.5
  const middle=heightOverWidth*.5
  const photo: Quad=[at(0,0),at(1,0),at(1,heightOverWidth),at(0,heightOverWidth)]
  const square: Quad=[at(.5-half,middle-half),at(.5+half,middle-half),
    at(.5+half,middle+half),at(.5-half,middle+half)]
  return { photo, square }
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
