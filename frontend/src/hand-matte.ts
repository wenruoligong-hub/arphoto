import { CanvasTexture, CustomBlending, Mesh, OneMinusSrcAlphaFactor, PlaneGeometry, ShaderMaterial, Vector4, ZeroFactor } from 'three'
import { cover, type Point } from './geometry'

const fingers = [
  { joints: [1,2,3,4], radii: [.18,.145,.12,.10] },
  { joints: [5,6,7,8], radii: [.145,.12,.095,.085] },
  { joints: [9,10,11,12], radii: [.15,.125,.10,.087] },
  { joints: [13,14,15,16], radii: [.136,.111,.092,.079] },
  { joints: [17,18,19,20], radii: [.112,.090,.076,.063] },
]

function outline(ctx: CanvasRenderingContext2D, points: Point[]) {
  ctx.beginPath()
  ctx.moveTo(points[0].x,points[0].y)
  for (const point of points.slice(1)) ctx.lineTo(point.x,point.y)
  ctx.closePath()
  ctx.fill()
}

function bone(ctx: CanvasRenderingContext2D, from: Point, to: Point, start: number, end: number) {
  const dx=to.x-from.x, dy=to.y-from.y
  const length=Math.hypot(dx,dy)
  if (length>.1) {
    const x=-dy/length, y=dx/length
    outline(ctx,[{x:from.x-x*start,y:from.y-y*start},{x:from.x+x*start,y:from.y+y*start},
      {x:to.x+x*end,y:to.y+y*end},{x:to.x-x*end,y:to.y-y*end}])
  }
  ctx.beginPath()
  ctx.arc(from.x,from.y,start,0,2*Math.PI)
  ctx.fill()
  ctx.beginPath()
  ctx.arc(to.x,to.y,end,0,2*Math.PI)
  ctx.fill()
}

function paintHand(ctx: CanvasRenderingContext2D, hand: Point[], width: number, height: number, bounds: Vector4) {
  if (hand.length !== 21 || hand.some(point=>!Number.isFinite(point.x) || !Number.isFinite(point.y))) return false
  const wrist=hand[0], middle=hand[9]
  const palmLength=Math.hypot(middle.x-wrist.x,middle.y-wrist.y)
  const palmWidth=Math.max(Math.hypot(hand[5].x-hand[17].x,hand[5].y-hand[17].y),palmLength*.70)
  if (palmWidth<2) return false
  const pad=palmWidth*.40+palmLength*.34+2
  const x=hand.map(point=>point.x),y=hand.map(point=>point.y)
  const left=Math.max(0,(Math.min(...x)-pad)/width),right=Math.min(1,(Math.max(...x)+pad)/width)
  const bottom=Math.max(0,1-(Math.max(...y)+pad)/height),top=Math.min(1,1-(Math.min(...y)-pad)/height)
  if (left>=right || bottom>=top) return false
  bounds.set(Math.min(bounds.x,left),Math.min(bounds.y,bottom),Math.max(bounds.z,right),Math.max(bounds.w,top))

  const wristEnd={x:wrist.x-(middle.x-wrist.x)*.32,y:wrist.y-(middle.y-wrist.y)*.32}
  bone(ctx,wristEnd,wrist,palmWidth*.31,palmWidth*.33)
  const sideX=hand[17].x-hand[5].x, sideY=hand[17].y-hand[5].y
  const sideLength=Math.hypot(sideX,sideY) || 1
  const dx=sideX/sideLength*palmWidth*.28,dy=sideY/sideLength*palmWidth*.28
  outline(ctx,[{x:wrist.x-dx,y:wrist.y-dy},hand[1],hand[5],middle,hand[13],hand[17],{x:wrist.x+dx,y:wrist.y+dy}])
  ctx.lineJoin='round'
  ctx.lineWidth=palmWidth*.15
  ctx.stroke()
  for (const {joints,radii} of fingers) {
    for (let i=1;i<joints.length;i++) bone(ctx,hand[joints[i-1]],hand[joints[i]],palmWidth*radii[i-1],palmWidth*radii[i])
  }
  return true
}

export class HandMatte {
  private readonly canvas=document.createElement('canvas')
  private readonly context=this.canvas.getContext('2d')!
  private readonly texture=new CanvasTexture(this.canvas)
  private readonly bounds=new Vector4()
  private lastHands?: readonly (readonly Point[])[]
  private width=0
  private height=0
  private inputWidth=0
  private inputHeight=0
  count=0

  readonly mesh=new Mesh(new PlaneGeometry(2,2),new ShaderMaterial({
    uniforms:{ handMask:{value:this.texture}, bounds:{value:this.bounds} },
    transparent:true, depthTest:false, depthWrite:false,
    // Remove only RGBA in the hand area, revealing the same camera frame under the splat layer.
    blending:CustomBlending, blendSrc:ZeroFactor, blendDst:OneMinusSrcAlphaFactor,
    blendSrcAlpha:ZeroFactor, blendDstAlpha:OneMinusSrcAlphaFactor,
    vertexShader:`
      uniform vec4 bounds;
      varying vec2 maskUV;
      void main() {
        maskUV=mix(bounds.xy,bounds.zw,uv);
        gl_Position=vec4(maskUV*2.0-1.0,0.0,1.0);
      }`,
    fragmentShader:`
      uniform sampler2D handMask;
      varying vec2 maskUV;
      void main() {
        gl_FragColor=vec4(0.0,0.0,0.0,texture2D(handMask,maskUV).a);
      }`,
  }))

  constructor() {
    this.mesh.visible=false
    this.mesh.frustumCulled=false
    this.mesh.renderOrder=100
  }

  update(hands: readonly (readonly Point[])[] | undefined, inputWidth: number, inputHeight: number, width: number, height: number) {
    if (!hands?.length) {
      this.reset()
      return
    }
    if (hands === this.lastHands && this.inputWidth === inputWidth && this.inputHeight === inputHeight
      && this.width === width && this.height === height) return
    this.lastHands=hands
    this.inputWidth=inputWidth
    this.inputHeight=inputHeight
    this.width=width
    this.height=height

    const scale=Math.min(1,640/Math.max(width,height))
    const w=Math.round(width*scale),h=Math.round(height*scale)
    if (this.canvas.width !== w) this.canvas.width=w
    if (this.canvas.height !== h) this.canvas.height=h
    const ctx=this.context
    ctx.clearRect(0,0,w,h)
    ctx.fillStyle=ctx.strokeStyle='#fff'
    const crop=cover(inputWidth,inputHeight,w,h)
    const project=(point: Point)=>({x:crop.x+point.x*inputWidth*crop.scale,y:crop.y+point.y*inputHeight*crop.scale})
    this.count=0
    this.bounds.set(1,1,0,0)
    for (const hand of hands) if (paintHand(ctx,hand.map(project),w,h,this.bounds)) this.count++
    this.mesh.visible=this.count>0
    if (this.mesh.visible) this.texture.needsUpdate=true
  }

  reset() {
    this.lastHands=undefined
    this.count=0
    this.mesh.visible=false
  }

  dispose() {
    this.mesh.removeFromParent()
    this.mesh.geometry.dispose()
    this.mesh.material.dispose()
    this.texture.dispose()
  }
}
