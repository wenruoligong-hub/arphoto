import { BufferAttribute, BufferGeometry, Mesh, PlaneGeometry, Points, ShaderMaterial, Texture, Vector2, Vector3 } from 'three'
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
`

export class PhotoParticles {
  private readonly texture: Texture
  private readonly uniforms = {
    uCol:{value:new Vector3()}, vCol:{value:new Vector3()}, base:{value:new Vector3()},
    gather:{value:0}, burst:{value:0}, seconds:{value:0}, density:{value:1},
    tip:{value:new Vector2()}, target:{value:new Vector2()}, aspect:{value:1}, mask:{value:0},
  }
  readonly screenMask: Mesh<PlaneGeometry,ShaderMaterial>
  readonly points: Points<BufferGeometry,ShaderMaterial>

  constructor(photo: HTMLImageElement) {
    this.texture=new Texture(photo)
    this.texture.flipY=false
    this.texture.needsUpdate=true
    this.screenMask=new Mesh(new PlaneGeometry(2,2),new ShaderMaterial({
      uniforms:this.uniforms, transparent:true, depthTest:false, depthWrite:false,
      vertexShader:`${project}
        varying vec2 sourceUV;
        void main() {
          vec2 photoUv=vec2(uv.x,1.0-uv.y);
          sourceUV=photoUv;
          gl_Position=vec4(screen(photoUv)*vec2(2.0,-2.0)+vec2(-1.0,1.0),0.0,1.0);
        }`,
      fragmentShader:`${project}
        varying vec2 sourceUV;
        uniform float mask, gather;
        void main() {
          float holes=rand(floor(sourceUV*vec2(94.0,78.0)));
          float fade=smoothstep(holes*0.84,holes*0.84+0.16,gather);
          gl_FragColor=vec4(0.02,0.023,0.028,mask*fade);
        }`,
    }))
    this.screenMask.frustumCulled=false
    this.screenMask.renderOrder=-10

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
        uniform vec2 tip, target;
        uniform float gather, burst, seconds, density, aspect;
        varying vec3 particleColor;
        varying float particleAlpha;
        void main() {
          vec2 uv=sourceSample;
          float seed=rand(uv*100.0);
          float angle=rand(uv.yx*380.0)*6.2831853+seconds*2.4;
          vec2 orbit=vec2(cos(angle)/aspect,sin(angle));
          float radius=0.001+0.023*pow(seed,1.6);
          vec2 start=screen(uv);
          float t=smoothstep(seed*0.46,0.98,gather);
          vec2 to=tip+orbit*radius;
          vec2 path=mix(start,to,t)+orbit*sin(t*3.14159)*(0.035+seed*0.03);
          float flight=smoothstep(0.0,0.74,burst);
          vec2 fan=orbit*(0.024+seed*0.24)*sin(flight*1.57);
          path=mix(path,target,flight)+fan;
          particleColor=mix(texture2D(photo,uv).rgb,vec3(0.83,0.90,1.0),0.11+seed*0.18);
          particleAlpha=smoothstep(0.0,0.12,gather)*(1.0-smoothstep(0.25,0.83,burst));
          gl_Position=vec4(path*vec2(2.0,-2.0)+vec2(-1.0,1.0),0.0,1.0);
          gl_PointSize=(1.2+seed*2.5+t*0.7)*density;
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
    this.points.visible=this.screenMask.visible=false
  }

  update(quad: Quad | undefined, shot: PhotoThrow, now: number, aspect: number, dpr: number) {
    const transform=quad && photoHomography(quad)
    if (transform) {
      this.uniforms.uCol.value.set(...transform.u)
      this.uniforms.vCol.value.set(...transform.v)
      this.uniforms.base.value.set(...transform.origin)
    }
    const visible=shot.phase !== 'ready'
    this.screenMask.visible=visible && !!transform
    this.points.visible=(visible && !!transform && shot.phase !== 'placed') || shot.phase === 'launching'
    this.uniforms.aspect.value=aspect
    this.uniforms.density.value=dpr
    this.uniforms.tip.value.set(shot.tip.x,shot.tip.y)
    this.uniforms.target.value.set(shot.destination.x,shot.destination.y)
    this.uniforms.gather.value=shot.phase === 'gathering' ? shot.progress(now) : Number(visible)
    this.uniforms.burst.value=shot.phase === 'launching' ? shot.progress(now) : Number(shot.phase === 'placed')
    this.uniforms.mask.value=.96
    this.uniforms.seconds.value=now/1000
  }

  dispose() {
    this.screenMask.removeFromParent()
    this.screenMask.geometry.dispose()
    this.screenMask.material.dispose()
    this.points.removeFromParent()
    this.points.geometry.dispose()
    this.points.material.dispose()
    this.texture.dispose()
  }
}
