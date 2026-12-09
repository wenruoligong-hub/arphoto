import { BufferAttribute, BufferGeometry, Points, ShaderMaterial, Texture, Vector2, Vector3 } from 'three'
import { photoHomography, type Quad } from './photo-geometry'
import type { PhotoThrow } from './photo-throw'

const project = `
uniform vec3 uCol, vCol, base;
vec2 screen(vec2 uv) {
  vec3 p = base + uv.x*uCol + uv.y*vCol;
  return p.xy/p.z;
}
float rand(vec2 v) {
  return fract(sin(dot(v,vec2(127.1,311.7)))*43758.5453);
}
// Even, pattern-free hash; the sine hash above leaves rings when it drives the cloud and the dispersal.
float hash(vec2 p) {
  vec3 q=fract(vec3(p.xyx)*.1031);
  q+=dot(q,q.yzx+33.33);
  return fract((q.x+q.y)*q.z);
}
`

export class PhotoParticles {
  private readonly texture: Texture
  private readonly uniforms = {
    uCol:{value:new Vector3()}, vCol:{value:new Vector3()}, base:{value:new Vector3()},
    gather:{value:0}, burst:{value:0}, seconds:{value:0}, density:{value:1},
    tip:{value:new Vector2()}, aspect:{value:1},
  }
  readonly points: Points<BufferGeometry,ShaderMaterial>

  constructor(photo: HTMLImageElement) {
    this.texture=new Texture(photo)
    this.texture.flipY=false
    this.texture.needsUpdate=true
    const columns=184, rows=108
    const position=new Float32Array(columns*rows*3)
    const samples=new Float32Array(columns*rows*2)
    for (let i=0;i<columns*rows;i++) {
      samples[i*2]=(i%columns+.5)/columns
      samples[i*2+1]=(Math.floor(i/columns)+.5)/rows
    }
    const geometry=new BufferGeometry()
    geometry.setAttribute('position',new BufferAttribute(position,3))
    geometry.setAttribute('sourceSample',new BufferAttribute(samples,2))
    this.points=new Points(geometry,new ShaderMaterial({
      uniforms:{...this.uniforms,photo:{value:this.texture}}, transparent:true, depthTest:false, depthWrite:false,
      vertexShader:`${project}
        attribute vec2 sourceSample;
        uniform sampler2D photo;
        uniform vec2 tip;
        uniform float gather, burst, seconds, density, aspect;
        varying vec3 particleColor;
        varying float particleAlpha;
        // Smooth pseudo-turbulence for the curling smoke.
        vec2 drift(vec2 p, float t) {
          return vec2(sin(p.y*9.0+t*1.7)+sin(p.y*23.0-t*2.3)*.5, cos(p.x*8.0-t*1.3)+cos(p.x*19.0+t*2.9)*.5);
        }
        void main() {
          vec2 uv=sourceSample;
          vec2 cell=floor(uv*vec2(184.0,108.0));
          float seed=hash(cell), seed2=hash(cell+vec2(71.3,19.7)), seed3=hash(cell+vec2(-37.1,113.9));
          vec2 start=screen(uv);
          vec2 toTip=(tip-start)*vec2(aspect,1.0);
          float far=clamp(length(toTip)/0.9,0.0,1.0);
          // The photo peels away from the side nearest the fingers, in a loose order, over most of the gather.
          float leave=0.62*(0.55*far+0.45*seed);
          float t=clamp((gather-leave)/0.38,0.0,1.0);
          float e=t*t*(3.0-2.0*t);
          float pull=e*e;
          // One shared curl, so the particles travel as a single wisp rather than a spray.
          vec2 side=normalize(vec2(-toTip.y,toTip.x)+1e-5)/vec2(aspect,1.0);
          vec2 bend=(start+tip)*0.5+side*length(toTip)*(0.32+0.18*seed2);
          vec2 path=mix(mix(start,bend,pull),mix(bend,tip,pull),pull);
          path+=drift(start*3.0+seed,seconds)*vec2(1.0/aspect,1.0)*0.012*sin(e*3.14159);
          // Spiral into the pinch, tightening as the particles arrive.
          float angle=seed*6.2831853+seconds*(3.0+seed*2.0)+e*9.0;
          float swirl=mix(0.05,0.004+0.012*seed,e)*smoothstep(0.55,1.0,e);
          path+=vec2(cos(angle)/aspect,sin(angle))*swirl;
          // Once held, a small cloud keeps circling between the thumb and finger.
          float held=step(0.9999,gather);
          vec2 cloud=tip+vec2(cos(angle)/aspect,sin(angle))*(0.003+0.014*seed)+drift(vec2(seed,seed2),seconds)*vec2(1.0/aspect,1.0)*0.003;
          path=mix(path,cloud,held);
          // When the fingers open, the cloud diffuses outward from them like smoke, rising slightly and thinning out.
          float spread=1.0-pow(1.0-clamp(burst/0.55,0.0,1.0),2.0);
          float heading=seed2*6.2831853;
          // Square-root radius fills the puff evenly instead of leaving a ring at its edge.
          vec2 outward=vec2(cos(heading)/aspect,sin(heading))*(0.03+0.36*sqrt(seed3))*spread;
          vec2 billow=drift(vec2(seed,seed3)*4.0+cell*0.01,seconds)*vec2(1.0/aspect,1.0)*0.04*spread;
          path+=outward+billow+vec2(0.0,-0.06*spread*spread);
          float smoke=sin(e*3.14159);
          particleColor=mix(texture2D(photo,uv).rgb,vec3(0.88,0.91,1.0),0.08+0.5*smoke+0.12*held+0.3*spread);
          // Light and translucent in flight; the photo itself only dissolves once the pinch begins.
          particleAlpha=smoothstep(0.0,0.06,gather)*(1.0-0.6*smoke)*(1.0-0.45*spread)*(1.0-smoothstep(0.08,0.55,burst));
          gl_Position=vec4(path*vec2(2.0,-2.0)+vec2(-1.0,1.0),0.0,1.0);
          // Puffs widen in flight, condense to fine points in the fingers and swell again as they disperse.
          gl_PointSize=(1.1+seed*2.2)*(1.0+1.3*smoke+2.2*spread)*mix(1.0,0.75,held*(1.0-spread))*density;
        }`,
      fragmentShader:`
        varying vec3 particleColor;
        varying float particleAlpha;
        void main() {
          float alpha=1.0-smoothstep(0.14,0.5,distance(gl_PointCoord,vec2(0.5)));
          gl_FragColor=vec4(particleColor,alpha*particleAlpha*0.84);
        }`,
    }))
    this.points.frustumCulled=false
    this.points.renderOrder=20
    this.points.visible=false
  }

  setSource(quad: Quad) {
    const transform=photoHomography(quad)
    if (!transform) return false
    this.uniforms.uCol.value.set(...transform.u)
    this.uniforms.vCol.value.set(...transform.v)
    this.uniforms.base.value.set(...transform.origin)
    return true
  }

  update(shot: PhotoThrow, now: number, aspect: number, dpr: number) {
    const visible=shot.phase !== 'ready'
    this.points.visible=visible && shot.phase !== 'placed'
    this.uniforms.aspect.value=aspect
    this.uniforms.density.value=dpr
    this.uniforms.tip.value.set(shot.tip.x,shot.tip.y)
    this.uniforms.gather.value=shot.phase === 'gathering' ? shot.progress(now) : Number(visible)
    this.uniforms.burst.value=shot.phase === 'launching' ? shot.progress(now) : Number(shot.phase === 'placed')
    this.uniforms.seconds.value=now/1000
  }

  dispose() {
    this.points.removeFromParent()
    this.points.geometry.dispose()
    this.points.material.dispose()
    this.texture.dispose()
  }
}
