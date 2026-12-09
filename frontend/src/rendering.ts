import * as THREE from 'three'
import { SparkRenderer, SplatMesh } from '@sparkjsdev/spark'
import { hasRoomPreview, sceneAsset, type Scene, type SceneAsset } from './api'
import { CAMERA_BLEND, SplatEffects } from './effects'
import type { GpuSortMode, GpuSplatLayer, SplatEffectState } from './webgpu-splats'
import { cover, photoPlacement, projection, type Intrinsics, type Point, type Pose } from './geometry'

const SORT_DIRECTION_COS=Math.cos(3*Math.PI/180)
const FUSED_PADDING=.32
const SYNTHETIC_SUPPORT_INSET=.14
// Each re-sort runs a full extra GPU pass over every splat. While the phone turns fast the order is
// refreshed less often, since a few degrees of stale order is invisible in motion; at rest it is precise.
const MOVING_SORT_COS=Math.cos(8*Math.PI/180), MOVING_SORT_MS=250
// The backing disocclusion layer only shows behind gaps, so it tolerates wider angle changes before re-sorting.
const BACKING_SORT_COS=Math.cos(8*Math.PI/180), BACKING_MOVING_SORT_COS=Math.cos(14*Math.PI/180), BACKING_SORT_MS=400

// While the phone moves, the scene is rendered at this fraction of the screen resolution and upscaled;
// motion hides the difference. It returns to full resolution once the view holds still.
// Render scales of the AR layer against the drawing buffer (3x pixel ratio). The governor picks the
// highest one that still keeps up with the camera, separately while still and while moving.
const RENDER_SCALES=[1,.9,.8,.7,.6,.5]
// Start where the phone was smooth (about 2.4x still, 2.1x moving) and climb only if it keeps up.
const START_STILL=2, START_MOVING=3
// Each level is judged by the mean frame interval over the last WINDOW frames. iPhone data showed that
// full resolution can run steadily at 27 fps instead of 30 without a single long frame, so counting
// long frames alone never noticed it. A level is too heavy when it runs over SLOWER slower than a
// recently measured lower level (or than the camera interval when none is known). A level that failed
// is retried only after a back-off that doubles with each failure, so the scale does not oscillate.
const WINDOW=45, SLOWER=1.06, DOWN_AFTER_MS=800, UP_AFTER_MS=3500, BACKOFF_MAX=5, FRESH_MS=10_000, FORGIVE_MS=30_000
// Frames over this many camera intervals are stalls; this share of them steps down regardless.
const LATE_INTERVAL=1.9, LATE_DOWN=.08, LATE_UP=.02
// After a model is swapped in its upload and first sorts take a while; those frames are not judged.
const SWAP_SETTLE_MS=1500
const MOVING_ANGULAR=.35, MOVING_LINEAR=.25, STILL_AFTER_MS=280

/** Whether the camera is turning or moving fast enough that full detail and exact order are not visible. */
class ViewMotion {
  private readonly lastPosition=new THREE.Vector3()
  private readonly lastOrientation=new THREE.Quaternion()
  private lastTime=0
  private movedAt=-Infinity
  moving=false

  track(camera: THREE.Camera) {
    const now=performance.now(), dt=Math.max(.001,(now-this.lastTime)/1000)
    const angular=this.lastOrientation.angleTo(camera.quaternion)/dt
    const linear=this.lastPosition.distanceTo(camera.position)/dt
    if (this.lastTime && (angular>MOVING_ANGULAR || linear>MOVING_LINEAR)) this.movedAt=now
    this.moving=now-this.movedAt<STILL_AFTER_MS
    this.lastTime=now
    this.lastPosition.copy(camera.position)
    this.lastOrientation.copy(camera.quaternion)
  }
}

type MotionState = 'still' | 'moving'
/**
 * Dynamic resolution for photo AR: compares the frame rate each render scale achieves and moves one
 * step at a time, with separate levels for holding still and for moving.
 */
export class ResolutionGovernor {
  readonly level={ still:START_STILL, moving:START_MOVING }
  private readonly intervals={ still:[] as number[], moving:[] as number[] }
  private readonly changed={ still:0, moving:0 }
  // Recent mean interval per state and level, the time it was measured, failures and retry times per level.
  private readonly records={ still:new Map<number,{ mean:number, at:number }>(), moving:new Map<number,{ mean:number, at:number }>() }
  private readonly failures={ still:new Map<number,number>(), moving:new Map<number,number>() }
  private readonly blocked={ still:new Map<number,number>(), moving:new Map<number,number>() }
  private last=0
  /** Frames judged since the last reset, how many stalled, how many found the GPU still busy, and their mean interval. */
  readonly counts={ frames:0, late:0, behind:0, total:0 }

  /** Benchmarks pin one scale so GPU times are comparable between runs. */
  fixed?: number
  scale(moving: boolean) { return this.fixed ?? RENDER_SCALES[this.level[moving ? 'moving' : 'still']] }
  /** Mean frame interval measured at the current level, for reports. */
  mean(moving: boolean) {
    const state=moving ? 'moving' : 'still'
    return this.records[state].get(this.level[state])?.mean
  }
  /** Record one drawn frame; `budgetMs` is the camera frame interval, `gpuBehind` whether the GPU lags. */
  frame(moving: boolean, budgetMs: number, gpuBehind=false) {
    const now=performance.now(), interval=now-this.last
    this.last=now
    // Pauses (tab switch, scene load) are not rendering cost.
    if (interval>300 || interval<=0) return
    const state: MotionState=moving ? 'moving' : 'still', samples=this.intervals[state]
    this.counts.frames++
    this.counts.total+=interval
    this.counts.late+=Number(interval>budgetMs*LATE_INTERVAL)
    this.counts.behind+=Number(gpuBehind)
    samples.push(interval)
    if (samples.length>WINDOW) samples.shift()
    if (samples.length<WINDOW/2) return
    const level=this.level[state], since=now-this.changed[state]
    const lateShare=samples.reduce((sum,value)=>sum+Number(value>budgetMs*LATE_INTERVAL),0)/samples.length
    const full=samples.length===WINDOW
    const mean=samples.reduce((sum,value)=>sum+value,0)/samples.length
    const records=this.records[state]
    if (full) records.set(level,{ mean, at:now })
    // The next higher level measured just now ran as fast: resolution is not what holds the frame rate
    // back (the camera itself slows down in low light). Forget the lower levels' times and its failure.
    const higher=records.get(level-1)
    const cameraBound=full && !!higher && now-higher.at<FRESH_MS && higher.mean<=mean*1.03
    if (cameraBound) {
      for (const index of [...records.keys()]) if (index>level) records.delete(index)
      this.failures[state].delete(level-1)
      this.blocked[state].delete(level-1)
    }
    // Fastest lower level measured; without one, the camera interval.
    let reference: number | undefined
    for (let index=level+1;index<RENDER_SCALES.length;index++) {
      const value=records.get(index)?.mean
      if (value !== undefined) reference=Math.min(reference ?? Infinity,value)
    }
    if (reference === undefined && !cameraBound && !records.has(level-1)) reference=budgetMs
    const slow=full && reference !== undefined && mean>reference*SLOWER
    let next=level
    if ((slow || lateShare>=LATE_DOWN) && since>DOWN_AFTER_MS) next=Math.min(RENDER_SCALES.length-1,level+1)
    else if (!slow && full && lateShare<=LATE_UP && level>0 && since>UP_AFTER_MS
      && now>=(this.blocked[state].get(level-1) ?? 0)) next=level-1
    // A level held this long without trouble is trusted again.
    if (next===level && since>FORGIVE_MS) this.failures[state].delete(level)
    // Moving never renders sharper than holding still.
    if (state==='moving') next=Math.max(next,this.level.still)
    if (next===level) return
    if (next>level) {
      const failures=(this.failures[state].get(level) ?? 0)+1
      this.failures[state].set(level,failures)
      this.blocked[state].set(level,now+UP_AFTER_MS*2**Math.min(failures,BACKOFF_MAX))
    }
    this.level[state]=next
    this.changed[state]=now
    samples.length=0
    if (state==='still' && this.level.moving<next) this.level.moving=next
  }
  /** Skip frames that are slow for a one-off reason, such as the splat-in or a model being swapped in. */
  hold() {
    this.intervals.still.length=this.intervals.moving.length=0
    this.last=0
  }
  reset() {
    this.level.still=START_STILL; this.level.moving=START_MOVING
    this.hold()
    this.changed.still=this.changed.moving=0
    for (const state of ['still','moving'] as const) {
      this.records[state].clear(); this.failures[state].clear(); this.blocked[state].clear()
    }
    this.counts.frames=this.counts.late=this.counts.behind=this.counts.total=0
  }
}
// Hole fill: mip levels searched in the half-res mip chain (levels 0..5 match full-res 1..6), and the
// coverage a level needs around a pixel before it fills it.
const HOLE_LEVELS=6, HOLE_DENSE=.45
// Gaps at the screen edge are searched this many progressive steps towards the middle (reaching ~0.42).
const EDGE_STEPS=8
class SolidComposite {
  // One layer per render scale, created on first use and then kept, so switching never reallocates.
  private readonly targets=new Map<number,THREE.WebGLRenderTarget>()
  private readonly full=SolidComposite.layer(THREE.NearestFilter)
  // Dedicated half-res mipmapped target built only when walking deep (holeFill > 0), saving 33% VRAM
  // on every scale target and cutting per-frame mipmap generation to 1/4 the pixels.
  private readonly holeTarget=SolidComposite.mipLayer()
  private readonly scene=new THREE.Scene()
  private readonly holeCopyScene=new THREE.Scene()
  private readonly camera=new THREE.OrthographicCamera(-1,1,1,-1,0,1)
  private readonly quadGeometry=new THREE.PlaneGeometry(2,2)
  private readonly holeCopyMaterial: THREE.ShaderMaterial
  private readonly size=new THREE.Vector2()
  private current?: THREE.WebGLRenderTarget
  readonly material: THREE.ShaderMaterial
  private static layer(filter: THREE.MagnificationTextureFilter) {
    const target=new THREE.WebGLRenderTarget(1,1,{ depthBuffer:false, magFilter:filter,
      minFilter:THREE.LinearFilter, generateMipmaps:false })
    // Treated like the canvas by three.js and Spark: sRGB-encoded values blended in the same space.
    target.texture.colorSpace=THREE.SRGBColorSpace
    ;(target as unknown as { isXRRenderTarget: boolean }).isXRRenderTarget=true
    return target
  }
  private static mipLayer() {
    const target=new THREE.WebGLRenderTarget(1,1,{ depthBuffer:false, magFilter:THREE.LinearFilter,
      minFilter:THREE.LinearMipmapLinearFilter, generateMipmaps:true })
    target.texture.colorSpace=THREE.SRGBColorSpace
    ;(target as unknown as { isXRRenderTarget: boolean }).isXRRenderTarget=true
    return target
  }

  constructor() {
    const quadVertex='varying vec2 vUv; void main(){ vUv=position.xy*.5+.5; gl_Position=vec4(position.xy,0.,1.); }'
    this.holeCopyMaterial=new THREE.ShaderMaterial({
      uniforms:{ layer:{ value:this.full.texture } },
      vertexShader:quadVertex,
      fragmentShader:'uniform sampler2D layer; varying vec2 vUv; void main(){ gl_FragColor=texture2D(layer,vUv); }',
      blending:THREE.NoBlending, depthTest:false, depthWrite:false,
    })
    const copyQuad=new THREE.Mesh(this.quadGeometry,this.holeCopyMaterial)
    copyQuad.frustumCulled=false
    this.holeCopyScene.add(copyQuad)
    this.material=new THREE.ShaderMaterial({
      uniforms:{ layer:{ value:this.full.texture }, holeLayer:{ value:this.holeTarget.texture }, holeFill:{ value:0 } },
      vertexShader:quadVertex,
      fragmentShader:`uniform sampler2D layer; uniform sampler2D holeLayer; uniform float holeFill; varying vec2 vUv;
        void main() {
          vec4 c=texture2D(layer,vUv);
          // Deep in the scene the photo never saw some surfaces; fill such gaps from the colours around them,
          // coarser mip levels reaching further (pull-push). A level only fills where it is mostly
          // covered, so a gap surrounded by the scene closes while the scene's outer edge stays as it is.
          if (holeFill>0.0 && c.a<0.995) {
            vec4 f=c;
            for (int level=0; level<${HOLE_LEVELS}; level++) {
              vec4 t=textureLod(holeLayer,vUv,float(level));
              float add=(1.0-f.a)*clamp((t.a-${HOLE_DENSE.toFixed(2)})*2.5,0.0,1.0);
              f+=vec4(t.rgb/max(t.a,1e-4),1.0)*add;
              if (f.a>0.995) break;
            }
            // A gap that reaches the screen's edge (the ground at the feet hidden behind a window sill, sky
            // hidden behind the ceiling) has the scene on one side only. Continue the nearest colour found
            // towards the middle of the screen, vertically or sideways.
            if (f.a<0.995) {
              vec2 toward=vec2(0.5)-vUv;
              vec2 vertical=vec2(0.0,toward.y<0.0 ? -1.0 : 1.0), across=vec2(toward.x<0.0 ? -1.0 : 1.0,0.0);
              vec4 g=vec4(0.0);
              for (int i=1; i<=${EDGE_STEPS}; i++) {
                float fi=float(i);
                float d=fi*(0.030+fi*0.0028);
                vec4 t=textureLod(holeLayer,vUv+vertical*d,2.0);
                if (t.a>0.7) { g=vec4(t.rgb/t.a,1.0); break; }
                t=textureLod(holeLayer,vUv+across*d,2.0);
                if (t.a>0.7) { g=vec4(t.rgb/t.a,1.0); break; }
              }
              f+=g*(1.0-f.a);
            }
            c=mix(c,f,holeFill);
          }
          float coverage=clamp(c.a,0.0,1.0);
          float a=smoothstep(${CAMERA_BLEND.floor},${CAMERA_BLEND.ramp},coverage)
            * mix(coverage,1.0,smoothstep(0.58,${CAMERA_BLEND.solid},coverage));
          gl_FragColor=vec4(c.rgb/max(c.a,1e-4)*a,a);
        }`,
      blending:THREE.NoBlending, depthTest:false, depthWrite:false,
    })
    const quad=new THREE.Mesh(this.quadGeometry,this.material)
    quad.frustumCulled=false
    this.scene.add(quad)
  }

  begin(renderer: THREE.WebGLRenderer, scale: number) {
    renderer.getDrawingBufferSize(this.size)
    const width=this.size.x, height=this.size.y
    if (this.full.width !== width || this.full.height !== height) {
      this.full.setSize(width,height)
      for (const [level,target] of this.targets) target.setSize(Math.round(width*level),Math.round(height*level))
    }
    let target=this.full
    if (scale<1) {
      target=this.targets.get(scale) ?? SolidComposite.layer(THREE.LinearFilter)
      if (!this.targets.has(scale)) {
        target.setSize(Math.round(width*scale),Math.round(height*scale))
        this.targets.set(scale,target)
      }
    }
    this.material.uniforms.layer.value=target.texture
    renderer.setRenderTarget(target)
    this.current=target
  }

  /** Composite the layer over the camera; `fill` (0 to 1) closes gaps in it, see the shader. */
  finish(renderer: THREE.WebGLRenderer, fill=0) {
    this.material.uniforms.holeFill.value=fill
    if (fill>0 && this.current) {
      const holeW=Math.max(32,this.current.width>>1), holeH=Math.max(32,this.current.height>>1)
      if (this.holeTarget.width !== holeW || this.holeTarget.height !== holeH) this.holeTarget.setSize(holeW,holeH)
      this.holeCopyMaterial.uniforms.layer.value=this.current.texture
      renderer.setRenderTarget(this.holeTarget)
      renderer.render(this.holeCopyScene,this.camera)
      this.material.uniforms.holeLayer.value=this.holeTarget.texture
    } else if (this.current) {
      this.material.uniforms.holeLayer.value=this.current.texture
    }
    renderer.setRenderTarget(null)
    renderer.render(this.scene,this.camera)
  }

  dispose() {
    this.full.dispose()
    this.holeTarget.dispose()
    for (const target of this.targets.values()) target.dispose()
    this.holeCopyMaterial.dispose()
    this.material.dispose()
    this.quadGeometry.dispose()
  }
}

/** Whether the GPU is still busy with the previous frame when the next one starts. */
class GpuFence {
  private sync?: WebGLSync | null
  behind(gl: WebGL2RenderingContext) {
    if (!this.sync) return false
    const busy=gl.clientWaitSync(this.sync,0,0) === gl.TIMEOUT_EXPIRED
    gl.deleteSync(this.sync)
    this.sync=undefined
    return busy
  }
  mark(gl: WebGL2RenderingContext) { this.sync=gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE,0) }
  clear(gl: WebGL2RenderingContext) { if (this.sync) gl.deleteSync(this.sync); this.sync=undefined }
}
/** GPU time per frame, measured only with `?bench` where the timer extension is available. */
class GpuTimer {
  private readonly queries: WebGLQuery[]=[]
  private active?: WebGLQuery
  readonly samples: number[]=[]
  constructor(private readonly ext: { TIME_ELAPSED_EXT: number, GPU_DISJOINT_EXT: number }) {}
  static create(gl: WebGL2RenderingContext) {
    const ext=gl.getExtension('EXT_disjoint_timer_query_webgl2')
    return ext ? new GpuTimer(ext) : undefined
  }
  begin(gl: WebGL2RenderingContext) {
    while (this.queries.length && gl.getQueryParameter(this.queries[0],gl.QUERY_RESULT_AVAILABLE)) {
      const query=this.queries.shift()!
      if (!gl.getParameter(this.ext.GPU_DISJOINT_EXT)) this.samples.push(gl.getQueryParameter(query,gl.QUERY_RESULT)/1e6)
      if (this.samples.length>240) this.samples.shift()
      gl.deleteQuery(query)
    }
    this.active=gl.createQuery()!
    gl.beginQuery(this.ext.TIME_ELAPSED_EXT,this.active)
  }
  end(gl: WebGL2RenderingContext) {
    if (!this.active) return
    gl.endQuery(this.ext.TIME_ELAPSED_EXT)
    this.queries.push(this.active)
    this.active=undefined
  }
  take() { const values=[...this.samples]; this.samples.length=0; return values }
}
class DepthOrder {
  readonly camera=new THREE.PerspectiveCamera()
  readonly direction=new THREE.Vector3()
  mesh?: SplatMesh
  version=-1
  sortedAt=-Infinity
  busy?: SparkRenderer
}

// The room's depth in a photo: its near depth times ROOM_DEPTH, or the focus depth if that is nearer.
// The focus lies 20% into the depth range, which in a photo with open sky or sea is far outside the
// room (冬日暖光下的圣诞湖畔阁楼: near 3.2, focus 37.7), so it cannot set the room's size or pace.
const ROOM_DEPTH=2
// At placement the phone stands this share of the room depth behind the photo's own camera. Standing
// further back shows the photo smaller, but shrinks the near room far more than the distant sky, so
// the scene no longer looks like the photo; at the photo's camera the proportions are the photo's own.
const PLACE_BACK=.22
// Seen from there a wide photo can be wider than the screen; it is then shown at most this many screen
// widths wide and this share of the screen high, standing further back as needed.
const PLACE_MAX_WIDTH=1.8, PLACE_MAX_HEIGHT=.64
// Real metres the phone walks from placement to the walk limit: this sets the scene's size in the room,
// and so how fast stepping in moves through it, the same in every photo.
const WALK_METRES=2.4
// Walking in, the rendered camera goes up to WALK_DEEP near depths along the photo's axis: through the
// room and out onto the ground beyond its window (the snow in both Christmas photos, 2.0-2.4 near
// depths). Up to `walk_depth` (see backend/app/walk.py) the photo itself covers the view; deeper, the
// camera uncovers what nearer things hid from the photo, such as sky behind the ceiling or the room
// behind a column, and those gaps are filled from their surroundings, fading in over WALK_FILL near
// depths. Unmeasured scenes count as covered up to WALK_TO near depths. The last WALK_SOFT near depths
// before the limit are walked ever slower, so the stop is not felt as a wall.
const WALK_DEEP=2.2, WALK_TO=1, WALK_FILL=.3, WALK_SOFT=.3, WALK_SIDE=.6, WALK_HEIGHT=.14
// Far clipping plane in photo AR (metres): placed near the photo's camera, a photo's sky and sea can lie
// hundreds of metres away and would otherwise be cut off, showing the room through them.
const AR_FAR=5000
// Walking in magnifies the photo's edge band until its thinned-out Gaussians read as holes. The band
// narrows in steps (each one regenerates the splats) to give up this share of its width when the focus
// plane is magnified WALK_TIGHT_AT times against placement.
const WALK_TIGHT=.6, WALK_TIGHT_AT=3, WALK_TIGHT_STEPS=4

export class SplatSceneManager {
  readonly camera = new THREE.PerspectiveCamera(50, 1, .02, 100)
  readonly stage = new THREE.Scene()
  readonly object = new THREE.Group()
  readonly effects = new SplatEffects()
  /** Set while the scene is drawn over the live camera, so it is composited fully opaque. */
  solidOverCamera = false
  private readonly solid = new SolidComposite()
  private readonly motion = new ViewMotion()
  private readonly governor = new ResolutionGovernor()
  private readonly fence = new GpuFence()
  private timer?: GpuTimer
  /** Set while the scene is animating in; slow frames then are not a reason to lower the resolution. */
  settling = false
  /** Camera frame interval in ms, set by the frame loop; the governor aims to keep up with it. */
  frameBudgetMs = 1000/30
  // Photo AR on WebGPU: splats are drawn by PlayCanvas with per-frame GPU sorting; Three.js keeps the particles.
  private gpu?: GpuSplatLayer
  private gpuCanvas?: HTMLCanvasElement
  private gpuScene?: string
  private gpuPending?: Promise<boolean>
  private gpuUnavailable = false
  private gpuAr = false
  // Splats the WebGPU layer draws, and whether Spark's copy of the scene was let go to save memory.
  private gpuSplats = 0
  private sparkReleased = false
  // The Three.js canvas was cleared and is left alone while it has nothing to draw over WebGPU.
  private threeIdle = false
  private supportState?: SplatEffectState
  private supportEffects?: SplatEffects
  private placedEye?: THREE.Vector3
  private readonly walkPoint=new THREE.Vector3()
  /** Rendered camera depth along the photo's axis in scene units, after limiting. */
  walkDepth=0
  /** Magnification of the focus plane against the placement view, from travel and zoom together. */
  walkMagnification=1
  private placedDepth=0
  readonly focus = new THREE.Vector3()
  readonly localHand = new THREE.Vector3()
  readonly proxy = new THREE.Sphere()
  readonly shadow: THREE.Mesh<THREE.PlaneGeometry, THREE.ShaderMaterial>
  renderer: THREE.WebGLRenderer
  spark: SparkRenderer
  mesh?: SplatMesh
  current?: Scene
  width = 1
  height = 1
  dpr = 1
  extent = 1
  bounds?: THREE.Box3
  lost = false
  firstRender = false
  private loadIndex = 0
  private desiredAsset: SceneAsset = 'detail'
  private loadedAsset?: ReturnType<typeof sceneAsset>
  private useLod = false
  private rasterBlur=.30
  private staticDepthSort=false
  private sizedRenderer?: THREE.WebGLRenderer
  private readonly sortDirection=new THREE.Vector3()
  private readonly sortRotation=new THREE.Quaternion()
  private readonly primaryOrder=new DepthOrder()
  private readonly backingOrder=new DepthOrder()
  sortRequests=0
  private lodRenderScale = .76
  private previewTravel = .155
  readonly placementDepth = 2.1
  // The room's depth in scene units (see ROOM_DEPTH), set at placement.
  private roomDepth=1
  get placedEyeDepth() { return this.placedDepth }
  /** Deepest the rendered camera goes along the photo axis in photo AR (scene units). */
  get walkLimit() {
    const meta=this.current?.metadata
    return meta ? Math.max(this.walkCovered,Math.max(.05,meta.display_bounds[0][2])*WALK_DEEP) : 0
  }
  /** Deepest camera depth along the photo axis the photo covers without gaps (scene units). */
  private get walkCovered() {
    const meta=this.current?.metadata
    if (!meta) return 0
    const near=Math.max(.05,meta.display_bounds[0][2])
    return typeof meta.walk_depth === 'number' && meta.walk_depth>=0 ? meta.walk_depth : near*WALK_TO
  }
  /** How strongly gaps are filled in this frame (0 to 1), from how far past the covered depth the camera is. */
  private holeFill=0
  get walkFill() { return this.holeFill }
  private readonly placedReach = new THREE.Vector2()
  private pending?: SplatMesh
  private pendingKind?: SceneAsset
  private swappedAt = -Infinity
  private support?: SplatMesh
  private supportSpark?: SparkRenderer
  private readonly supportStage=new THREE.Scene()
  private readonly supportObject=new THREE.Group()
  private pendingSupport?: SplatMesh
  private wantSupport=false
  private dprCap = 2.4
  private lod = 800_000
  private minAlpha = .5 / 255
  private readonly resizeObserver: ResizeObserver
  private readonly previewOffset = new THREE.Vector3()
  private readonly previewTarget = new THREE.Vector3()
  private readonly previewHome = new THREE.Vector3()
  private readonly fit = new THREE.Vector3()

  constructor(readonly canvas: HTMLCanvasElement, private report: (message: string) => void,
              private contextChange: (lost: boolean) => void) {
    const { renderer, spark } = this.createRenderer()
    this.renderer = renderer
    this.spark = spark
    this.stage.add(this.object, spark)
    this.supportObject.matrixAutoUpdate=false
    this.supportStage.add(this.supportObject)
    this.shadow = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), new THREE.ShaderMaterial({
      transparent: true, depthWrite: false,
      uniforms: { opacity: { value: 0 } },
      vertexShader: 'varying vec2 coord; void main(){ coord=uv; gl_Position=projectionMatrix*modelViewMatrix*vec4(position,1.0); }',
      fragmentShader: 'varying vec2 coord; uniform float opacity; void main(){ float a=1.0-smoothstep(0.0,0.5,length(coord-0.5)); gl_FragColor=vec4(0.03,0.06,0.08,a*a*opacity); }',
    }))
    this.shadow.visible = false
    this.stage.add(this.shadow)
    this.resizeObserver = new ResizeObserver(() => this.resize())
    this.resizeObserver.observe(canvas)
    canvas.addEventListener('webglcontextlost', this.onLost)
    canvas.addEventListener('webglcontextrestored', this.onRestored)
    this.resize()
  }

  private createRenderer() {
    const renderer = new THREE.WebGLRenderer({ canvas: this.canvas, alpha: true, antialias: false, powerPreference: 'high-performance' })
    renderer.setClearColor(0x000000, 0)
    const spark = new SparkRenderer({ renderer, autoUpdate:!this.staticDepthSort, enableLod:this.useLod,
      enableDriveLod:this.useLod, lodSplatCount: this.lod, lodRenderScale: this.lodRenderScale,
      clipXY: 1.25, minAlpha: this.minAlpha, minSortIntervalMs: 22, maxStdDev: Math.sqrt(7), blurAmount:this.rasterBlur, sortRadial: false })
    return { renderer, spark }
  }

  private onLost = (event: Event) => {
    event.preventDefault()
    this.lost = true
    this.contextChange(true)
  }

  private onRestored = () => {
    try {
      const scene = this.current
      this.stage.remove(this.spark)
      this.spark.dispose()
      this.renderer.dispose()
      this.unload(false)
      const { renderer, spark } = this.createRenderer()
      this.renderer = renderer
      this.spark = spark
      this.stage.add(spark)
      this.lost = false
      this.resize()
      if (scene) void this.load(scene, this.desiredAsset).then(() => this.contextChange(false),
        error => this.report(String(error)))
      else this.contextChange(false)
    } catch (error) {
      this.report(String(error))
    }
  }

  setQuality(dpr: number, lod: number, lodRenderScale: number, useLod: boolean, sharp = false, minAlpha?: number) {
    this.dprCap = dpr
    this.lod = lod
    this.lodRenderScale = lodRenderScale
    const photoAr = sharp && minAlpha !== undefined
    this.spark.minAlpha = this.minAlpha = minAlpha ?? (useLod && lod <= 420_000 ? 2 / 255 : .5 / 255)
    if (this.supportSpark) this.supportSpark.minAlpha = Math.max(4 / 255, this.minAlpha)
    this.spark.lodSplatCount = lod
    this.spark.lodRenderScale = lodRenderScale
    this.spark.blurAmount=this.rasterBlur=sharp ? .15 : .30
    // Trim invisible outer Gaussian tails (<5%) and offscreen/giant-overdraw quads in photo AR without softening detail.
    this.spark.maxStdDev = photoAr ? Math.sqrt(6) : Math.sqrt(7)
    this.spark.clipXY = photoAr ? 1.18 : 1.25
    this.spark.maxPixelRadius = photoAr ? 220 : 512
    this.spark.enableLod=this.spark.enableDriveLod=useLod
    if (this.staticDepthSort !== sharp) {
      this.staticDepthSort=sharp
      this.spark.autoUpdate=!sharp
      this.spark.visible=true
      this.primaryOrder.mesh=undefined
    }
    if (this.useLod !== useLod) {
      this.useLod = useLod
      if (this.mesh) this.mesh.enableLod = useLod
      if (this.pending) this.pending.enableLod = useLod
    }
    this.resize()
  }

  private resize() {
    if (this.lost) return
    const width = this.canvas.clientWidth, height = this.canvas.clientHeight
    if (!width || !height) return
    const dpr=Math.min(this.dprCap, window.devicePixelRatio || 1)
    if (this.sizedRenderer === this.renderer && this.width === width && this.height === height && this.dpr === dpr) return
    this.width = width
    this.height = height
    this.dpr = dpr
    this.sizedRenderer=this.renderer
    this.renderer.setDrawingBufferSize(width,height,dpr)
  }

  async load(scene: Scene, preference: SceneAsset = 'detail', progress?: (ratio?: number) => void) {
    const loadIndex = ++this.loadIndex
    this.current = scene
    const asset = sceneAsset(scene, preference)
    const meta = scene.metadata
    const [minimum, maximum] = meta.display_bounds
    this.focus.set(meta.center[0], meta.center[1], minimum[2] + .20*(maximum[2]-minimum[2]))
    this.fit.fromArray(maximum).sub(new THREE.Vector3().fromArray(minimum))
    this.extent = Math.max(this.fit.x, this.fit.y, this.fit.z*.68, .005)
    // Allow strong nearby foreground detail to set the safe novel-view baseline.
    this.previewTravel = Math.min(.155, Math.max(.05, minimum[2]) * .23 / this.extent)
    const mesh = new SplatMesh({
      url: asset.url,
      lod: (asset.kind !== 'original' && asset.kind !== 'ar') || this.useLod, lodAbove: 25_000, nonLod: true, enableLod: this.useLod,
      extSplats: asset.kind !== 'mobile' && asset.kind !== 'preview', raycastable: false,
      objectModifier: this.effects.modifier,
      onProgress: event => progress?.(event.total > 0 ? event.loaded / event.total : undefined),
    })
    this.pending = mesh
    this.pendingKind = asset.kind
    try {
      await mesh.initialized
      if (loadIndex !== this.loadIndex || this.lost) { mesh.dispose(); return }
      if (this.mesh) { this.object.remove(this.mesh); this.mesh.dispose() }
      this.mesh = mesh
      this.swappedAt = performance.now()
      this.desiredAsset = asset.kind
      this.loadedAsset = asset
      this.sparkReleased = false
      mesh.quaternion.set(1, 0, 0, 0)
      mesh.position.set(-this.focus.x, this.focus.y, this.focus.z)
      this.object.add(mesh)
      // A copy that finished downloading while WebGPU draws the scene is not needed either.
      if (this.gpuAr && this.gpu?.has('main')) this.releaseSparkCopy()
      this.bounds = new THREE.Box3(new THREE.Vector3().fromArray(meta.bounds[0]), new THREE.Vector3().fromArray(meta.bounds[1]))
      const [x,y,z] = meta.preview_origin ?? [0,0,0]
      this.previewHome.set(x-this.focus.x, this.focus.y-y, this.focus.z-z).divideScalar(this.extent)
      this.firstRender = false
      progress?.(1)
    } catch (error) {
      mesh.dispose()
      if (loadIndex === this.loadIndex) throw error
    } finally {
      if (this.pending === mesh) this.pending = undefined
    }
  }

  unload(clear = true) {
    this.loadIndex++
    this.gpu?.unload('main'); this.gpu?.unload('support')
    this.gpuScene=undefined
    this.gpuAr=false
    this.supportState=undefined
    if (this.mesh) {
      this.object.remove(this.mesh)
      this.mesh.dispose()
    }
    this.mesh = undefined
    if (this.support) { this.supportObject.remove(this.support); this.support.dispose() }
    if (this.supportSpark) { this.supportStage.remove(this.supportSpark); this.supportSpark.dispose() }
    this.supportSpark=undefined
    this.backingOrder.mesh=undefined
    this.support=this.pendingSupport=undefined
    if (clear) this.wantSupport=false
    this.loadedAsset = undefined
    this.pending = undefined
    this.bounds = undefined
    this.firstRender = false
    if (clear) this.current = undefined
  }

  async loadRoamSupport(scene: Scene) {
    const url=scene.assets['roam-v1.compressed.ply']
    if (!url || !scene.metadata.roam_gaussians || this.current?.id !== scene.id || this.support || this.pendingSupport) return
    const effects=this.supportEffects=new SplatEffects()
    effects.place(this.placedEye,this.focus.z)
    const {image_size:[width,height],focal_px:focal}=scene.metadata
    // The inferred layer fills inner disocclusions. Leave the outer band to the observed main splats.
    const fused=!!scene.metadata.fusion
    const framing=new THREE.Vector2(focal/width,focal/height)
    if (!fused) framing.multiply(new THREE.Vector2(1.08,1.22))
    effects.update(this.focus,this.localHand,1,0,1,fused ? 1 : .62,0,0,.60,
      framing, fused ? FUSED_PADDING : -SYNTHETIC_SUPPORT_INSET)
    this.supportState=effects.state
    const support=new SplatMesh({url,lod:false,enableLod:false,extSplats:true,raycastable:false,objectModifier:effects.modifier})
    this.pendingSupport=support
    try {
      await support.initialized
      if (this.pendingSupport !== support || this.lost) { support.dispose(); return }
      support.quaternion.set(1,0,0,0)
      support.position.set(-this.focus.x,this.focus.y,this.focus.z)
      support.visible=this.wantSupport
      this.supportObject.add(support)
      this.support=support
    } catch (error) {
      support.dispose()
      throw error
    } finally {
      if (this.pendingSupport === support) this.pendingSupport=undefined
    }
  }

  /** Benchmarks can hide the inferred support layer to see its cost and look. */
  benchNoSupport=false
  showRoamSupport(visible: boolean) {
    visible&&=!this.benchNoSupport
    if (!visible && this.wantSupport) this.backingOrder.mesh=undefined
    this.wantSupport=visible
    if (this.support) this.support.visible=visible
  }

  get roamSupport() { return { ready:!!this.support, active:!!this.support?.visible } }
  get reducedWhileMoving() { return this.solidOverCamera && this.motion.moving && this.governor.scale(true) > this.governor.scale(false) }
  get arResolution() {
    const { frames, late, behind, total }=this.governor.counts
    const round=(value?: number) => value === undefined ? undefined : +value.toFixed(1)
    return { still:this.governor.scale(false), moving:this.governor.scale(true),
      late:+(late/Math.max(1,frames)).toFixed(3), gpuBehind:+(behind/Math.max(1,frames)).toFixed(3),
      meanMs:round(frames ? total/frames : undefined), stillMs:round(this.governor.mean(false)), movingMs:round(this.governor.mean(true)) }
  }
  resetResolution() { this.governor.reset() }

  preview(yaw: number, pitch: number, zoom: number) {
    if (!this.current || !this.mesh) return
    const { image_size: [width, height], focal_px: focal } = this.current.metadata
    const fit = Math.min(this.width / width,this.height / height)
    const room = hasRoomPreview(this.current)
    const lens = this.current.generation?.projection === 'panorama' ? width * .50 : focal
    const previewFocal = room ? lens : lens * zoom
    const k = { width, height, fx: previewFocal, fy: previewFocal, cx: width / 2, cy: height / 2 }
    projection(k, { scale: fit, x: (this.width-width*fit)/2, y: (this.height-height*fit)/2,
      width: this.width, height: this.height }, this.camera.projectionMatrix, .005, 80)
    this.camera.projectionMatrixInverse.copy(this.camera.projectionMatrix).invert()
    this.object.position.set(0, 0, 0)
    this.object.quaternion.identity()
    this.object.scale.setScalar(1/this.extent)
    this.object.visible = true
    this.shadow.visible = false
    if (room) {
      this.previewOffset.set(Math.sin(yaw) * Math.cos(pitch), Math.sin(pitch), -Math.cos(yaw) * Math.cos(pitch))
      const move = (zoom - 1) * Math.min(.7, this.fit.z / this.extent * .42)
      this.camera.position.copy(this.previewHome).addScaledVector(this.previewOffset, move)
      this.previewTarget.copy(this.camera.position).add(this.previewOffset)
    } else {
      this.previewOffset.set(yaw, pitch, 0).multiplyScalar(this.previewTravel / .155)
      this.camera.position.copy(this.previewHome).add(this.previewOffset)
      this.previewTarget.copy(this.previewHome)
      this.previewTarget.z -= Math.max(this.previewHome.z, .8)
      this.previewTarget.addScaledVector(this.previewOffset, .24)
    }
    this.camera.up.set(0, 1, 0)
    this.camera.lookAt(this.previewTarget)
    this.camera.updateMatrixWorld(true)
  }

  tracked(pose: Pose, k: Intrinsics) {
    const crop = cover(k.width, k.height, this.width, this.height)
    projection(k, crop, this.camera.projectionMatrix, .02, AR_FAR)
    this.camera.projectionMatrixInverse.copy(this.camera.projectionMatrix).invert()
    this.camera.position.copy(pose.position)
    this.camera.quaternion.copy(pose.orientation)
    this.camera.updateMatrixWorld(true)
  }

  /** `up` is the room's gravity up in render coordinates; when known the scene is placed upright on it. */
  placeInView(point: Point, k: Intrinsics, up?: THREE.Vector3) {
    if (!this.current || !this.mesh) return
    const {image_size:[width,height],focal_px:focal,display_bounds:bounds}=this.current.metadata
    const crop=cover(k.width,k.height,this.width,this.height)
    const near=Math.max(.05,bounds[0][2]), focusDepth=Math.max(.05,this.focus.z)
    const room=this.roomDepth=Math.min(focusDepth,near*ROOM_DEPTH)
    // Screen pixels per photo pixel for the room, with the phone `back` behind the photo's camera; stand
    // further back if that is larger than the screen allows.
    const native=k.fx*crop.scale/focal
    const largest=Math.min(this.width*PLACE_MAX_WIDTH/width,this.height*PLACE_MAX_HEIGHT/height)
    const back=Math.max(room*PLACE_BACK,room*(native/largest-1))
    const fit=native*room/(room+back)
    // Metres per scene unit, so that walking from here to the walk limit takes WALK_METRES.
    const scale=WALK_METRES/(back+this.walkLimit)
    const depth=(focusDepth+back)*scale
    this.placedReach.set(width*fit/2/(k.fx*crop.scale),height*fit/2/(k.fy*crop.scale))
    const pose=photoPlacement(point,k,crop,depth,this.camera.position,this.camera.quaternion,up)
    this.object.quaternion.copy(pose.orientation)
    // Mesh coordinates are centred on the model focus. Transform that offset with the final orientation
    // so tilting the scene does not move the optical centre away from the intended landing point.
    this.object.position.set(this.focus.x,-this.focus.y,0).multiplyScalar(scale)
      .applyQuaternion(pose.orientation).add(pose.position)
    this.object.scale.setScalar(scale)
    this.object.updateMatrixWorld(true)
    // Clip both layers to the photo frame as the phone sees it from here, aligned at the room's depth so
    // distant sky does not show above the room's ceiling; see effects.ts.
    const eye=this.mesh.worldToLocal(this.camera.getWorldPosition(new THREE.Vector3()))
    const behind=this.placedEye=eye.z<-1e-4 ? eye : undefined
    this.placedDepth=eye.z
    if (this.effects.place(behind,this.focus.z)) this.mesh.updateVersion()
    if (this.supportEffects?.place(behind,this.focus.z)) this.support?.updateVersion()
  }

  /**
   * Keep the rendered camera from travelling deep into a single-photo scene: past the safe depth along
   * the photo axis each step moves it less, so it never reaches what the photo did not see.
   */
  limitWalk() {
    if (!this.mesh || !this.current) return
    this.object.updateMatrixWorld(true)
    const local=this.mesh.worldToLocal(this.walkPoint.copy(this.camera.position))
    const near=Math.max(.05,this.current.metadata.display_bounds[0][2])
    const limit=this.walkLimit, soft=Math.min(near*WALK_SOFT,limit*.5)
    const safe=limit-soft, side=near*WALK_SIDE, height=near*WALK_HEIGHT
    const limited=local.z>safe || Math.abs(local.x)>.5*side || Math.abs(local.y)>.5*height
    // Every step still moves the camera, so the scene never jumps; each one a little less, never past the limit.
    if (local.z>safe) local.z=safe+soft*(1-Math.exp(-(local.z-safe)/soft))
    local.x=side*Math.tanh(local.x/side)
    local.y=height*Math.tanh(local.y/height)
    this.walkDepth=local.z
    this.holeFill=THREE.MathUtils.smoothstep(local.z,this.walkCovered,this.walkCovered+near*WALK_FILL)
    if (limited) {
      this.camera.position.copy(this.mesh.localToWorld(local))
      this.camera.updateMatrixWorld(true)
    }
    // Magnification of the room against placement.
    const room=this.roomDepth
    this.walkMagnification=Math.max(1,(room-this.placedDepth)/Math.max(.05*room,room-this.walkDepth))
    const share=Math.min(1,Math.max(0,(this.walkMagnification-1)/(WALK_TIGHT_AT-1)))
    const tight=Math.round(share*WALK_TIGHT_STEPS)/WALK_TIGHT_STEPS*WALK_TIGHT
    if (this.effects.tighten(tight)) this.mesh.updateVersion()
    if (this.supportEffects?.tighten(tight)) this.support?.updateVersion()
  }
  /** Undo the walk-in adjustments when the scene is no longer placed. */
  resetWalk() {
    this.walkMagnification=1
    this.holeFill=0
    this.walkDepth=this.placedDepth=0
    if (this.effects.tighten(0)) this.mesh?.updateVersion()
    if (this.supportEffects?.tighten(0)) this.support?.updateVersion()
  }
  /**
   * Placement facts for the photo AR camera: the preview's safe sideways parallax in world units,
   * and the tangents of the photo's half width and height seen from the placement pose.
   */
  get placedTravel() {
    const scale=this.object.scale.x
    return { lateral:this.previewTravel*this.extent*scale, reach:{ x:this.placedReach.x, y:this.placedReach.y } }
  }

  draw() {
    if (this.lost) return
    this.motion.track(this.camera)
    if (this.gpuAr && this.gpu?.has('main')) { this.drawWebGpu(); return }
    if (this.staticDepthSort) {
      this.spark.minSortIntervalMs = this.settling ? 50 : 22
      this.updateDepthOrder(this.spark,this.stage,this.object.visible ? this.mesh : undefined,this.primaryOrder)
    }
    const support=this.object.visible && this.support?.visible ? this.support : undefined
    const autoClear=this.renderer.autoClear
    if (support) {
      if (!this.supportSpark) {
        this.supportSpark=new SparkRenderer({renderer:this.renderer,autoUpdate:false,enableLod:false,enableDriveLod:false,
          clipXY:1.15,minAlpha:Math.max(4/255,this.minAlpha),minSortIntervalMs:60,maxStdDev:Math.sqrt(5.5),maxPixelRadius:192,blurAmount:.15,sortRadial:false})
        this.supportStage.add(this.supportSpark)
      }
      this.object.updateMatrix()
      this.supportObject.matrix.copy(this.object.matrix)
      this.supportObject.matrixWorldNeedsUpdate=true
      // Never start both layers' sorts in one frame; the scene itself goes first.
      if (!this.primaryOrder.busy) this.updateDepthOrder(this.supportSpark,this.supportStage,support,this.backingOrder,true)
    }
    // Photo AR draws over the live camera; keep the scene opaque so the room does not show through it.
    const solid=this.solidOverCamera && this.object.visible
    const gl=this.gl
    this.timer?.begin(gl)
    try {
      if (solid) {
        const behind=this.fence.behind(gl)
        if (this.settling || this.pending || performance.now()-this.swappedAt<SWAP_SETTLE_MS) this.governor.hold()
        else this.governor.frame(this.motion.moving,this.frameBudgetMs,behind)
        this.solid.begin(this.renderer,this.governor.scale(this.motion.moving))
      } else this.fence.clear(gl)
      if (support) {
        // Put the inferred background below the original scene, so it only appears through gaps.
        this.renderer.render(this.supportStage,this.camera)
        this.renderer.autoClear=false
      }
      this.renderer.render(this.stage, this.camera)
      if (solid) {
        this.renderer.autoClear=true
        this.solid.finish(this.renderer,this.holeFill)
        this.fence.mark(gl)
      }
    } finally {
      this.timer?.end(gl)
      this.renderer.autoClear=autoClear
      if (solid) this.renderer.setRenderTarget(null)
    }
    if (this.mesh && this.object.visible && (this.spark.geometry as THREE.InstancedBufferGeometry).instanceCount > 0) this.firstRender = true
  }

  /** Enter photo AR on WebGPU when available; resolves false when the WebGL path stays in use. */
  async enableWebGpu(sort: GpuSortMode = 'cpu') {
    if (this.gpuUnavailable || !this.current) return false
    const scene=this.current
    // The same AR copy the WebGL path swaps to, whatever is loaded right now.
    const asset=sceneAsset(scene,'ar')
    this.gpuPending ??= (async () => {
      if (!this.gpu || this.gpu.sort !== sort) {
        this.gpu?.dispose()
        this.gpu=undefined
        this.gpuScene=undefined
        const { GpuSplatLayer }=await import('./webgpu-splats')
        const canvas=this.gpuCanvas ??= Object.assign(document.createElement('canvas'),{ id:'gpu' })
        canvas.style.visibility='hidden'
        canvas.setAttribute('aria-hidden','true')
        if (!canvas.isConnected) this.canvas.before(canvas)
        this.gpu=await GpuSplatLayer.create(canvas,sort)
        if (!this.gpu) { this.gpuUnavailable=true; canvas.remove(); return false }
      }
      if (this.gpuScene !== `${scene.id}:${asset.url}`) {
        this.gpu.unload('main'); this.gpu.unload('support')
        if (!await this.gpu.load('main',asset.url)) { this.gpuUnavailable=true; return false }
        const support=scene.assets['roam-v1.compressed.ply']
        if (support && scene.metadata.roam_gaussians) await this.gpu.load('support',support)
        this.gpuScene=`${scene.id}:${asset.url}`
        this.gpuSplats=asset.splats
      }
      return true
    })().finally(()=>{ this.gpuPending=undefined })
    const ready=await this.gpuPending
    this.gpuAr=ready && this.current === scene
    if (this.gpuAr) {
      this.resetResolution()
      this.releaseSparkCopy()
    }
    return this.gpuAr
  }

  disableWebGpu() {
    const wasActive=this.gpuAr
    this.gpuAr=false
    this.gpu?.hide()
    this.threeIdle=false
    if (wasActive) this.resetResolution()
    // Spark's copy was let go while WebGPU drew the scene; load it again for the WebGL views.
    if (this.sparkReleased && this.current && this.loadedAsset) {
      const scene=this.current, kind=this.loadedAsset.kind
      void this.load(scene,kind).catch(error => this.report(String(error)))
    }
  }

  /**
   * While WebGPU draws the scene, Spark's copy only serves as the scene's transform in the Three.js scene
   * (placement, walking limits, particles). Free its splats, so the phone holds the scene once.
   */
  private releaseSparkCopy() {
    if (!this.mesh || this.sparkReleased) return
    this.mesh.dispose()
    this.sparkReleased=true
    this.primaryOrder.mesh=undefined
  }

  /** WebGPU path state for diagnostics: layer scale, whether Spark's copy is freed, whether Three.js idles. */
  get webGpuState() {
    return this.gpuAr ? { scale:this.gpu?.renderScale ?? 1, sparkReleased:this.sparkReleased, threeIdle:this.threeIdle,
      splats:this.gpuSplats } : undefined
  }
  get splatRenderer() { return this.gpuAr && this.gpu?.has('main') ? (this.gpu.sort === 'gpu' ? 'webgpu-gpu-sort' : 'webgpu-cpu-sort') : 'webgl' }

  private drawWebGpu() {
    const visible=this.object.visible && !!this.mesh
    // Three.js draws only what is not a splat (the particles). With nothing of that visible, its canvas is
    // cleared once and then left as it is, so the browser only has the WebGPU canvas to update.
    this.spark.visible=false
    if (this.supportSpark) this.supportSpark.visible=false
    const overlay=this.stage.children.some(child => child.visible && child !== this.object && child !== this.spark && child !== this.shadow)
    if (overlay || !this.threeIdle) {
      this.renderer.render(this.stage,this.camera)
      this.threeIdle=!overlay
    }
    if (!visible) { this.gpu!.hide(); return }
    // The same dynamic resolution as the WebGL path; there is no GPU fence on this path.
    if (this.settling || this.pending || this.gpuPending || performance.now()-this.swappedAt<SWAP_SETTLE_MS) this.governor.hold()
    else this.governor.frame(this.motion.moving,this.frameBudgetMs,false)
    this.object.updateMatrixWorld(true)
    const world=this.mesh!.matrixWorld
    this.gpu!.draw(this,this.camera,{
      main:{ world, effects:this.effects.state },
      support:this.wantSupport && this.supportState ? { world, effects:this.supportState } : undefined,
    },this.solidOverCamera ? this.governor.scale(this.motion.moving) : 1)
    this.firstRender=true
  }

  private updateDepthOrder(spark: SparkRenderer, stage: THREE.Scene, mesh: SplatMesh | undefined, order: DepthOrder, backing = false) {
    spark.visible=!!mesh
    if (!mesh) { order.mesh=undefined; return }
    if (order.busy === spark || spark.sorting) return
    // Compare the view direction in the mesh frame so rotating the model also refreshes the order.
    this.camera.getWorldDirection(this.sortDirection).applyQuaternion(mesh.getWorldQuaternion(this.sortRotation).invert())
    // With view-depth sorting, camera translation adds the same constant to every depth.
    // Project the live camera every frame while reusing its order until the direction or geometry changes.
    const fresh=order.mesh === mesh && order.version === mesh.version
    const moving=this.solidOverCamera && this.motion.moving
    const cosLimit=backing
      ? (moving ? BACKING_MOVING_SORT_COS : BACKING_SORT_COS)
      : (moving ? MOVING_SORT_COS : SORT_DIRECTION_COS)
    if (fresh && order.direction.dot(this.sortDirection)>cosLimit) return
    if (fresh && moving && performance.now()-order.sortedAt<(backing ? BACKING_SORT_MS : MOVING_SORT_MS)) return
    order.camera.copy(this.camera,false)
    order.camera.updateMatrixWorld(true)
    stage.updateMatrixWorld(true)
    order.busy=spark
    order.sortedAt=performance.now()
    this.sortRequests++
    const update=spark.update({scene:stage,camera:order.camera})
    order.mesh=mesh
    order.version=mesh.version
    order.direction.copy(this.sortDirection)
    void update.catch(error=>{
      if ((this.spark === spark || this.supportSpark === spark) && !this.lost) this.report(String(error))
    }).finally(()=>{
      if (order.busy === spark) order.busy=undefined
    })
  }

  get gl() { return this.renderer.getContext() as WebGL2RenderingContext }
  /** GPU milliseconds of the frames drawn since the last call; only collected with `?bench`. */
  benchScale(scale?: number) { this.governor.fixed=scale }
  benchGpuMs() {
    if (!this.timer && new URLSearchParams(location.search).has('bench')) this.timer=GpuTimer.create(this.gl)
    return this.timer?.take() ?? []
  }
  get activeSplats() {
    if (this.gpuAr && this.gpu?.has('main')) {
      if (!this.object.visible) return 0
      return this.gpuSplats+(this.wantSupport && this.gpu.has('support') ? this.current?.metadata.roam_gaussians ?? 0 : 0)
    }
    const primary=(this.spark.geometry as THREE.InstancedBufferGeometry).instanceCount
    const support=this.object.visible && this.support?.visible ? this.supportSpark?.activeSplats ?? 0 : 0
    return primary+support
  }
  get asset() { return this.loadedAsset }
  /** Kind of the asset being downloaded to replace the current one, if any. */
  get pendingAsset() { return this.pending ? this.pendingKind : undefined }
  /** Drop a replacement download in progress, keeping the current asset. */
  cancelLoad() { if (!this.pending) return; this.loadIndex++; this.pending=undefined }
  get lodEnabled() { return this.useLod }
  get loading() { return !!this.pending }

  dispose() {
    this.unload()
    this.resizeObserver.disconnect()
    this.canvas.removeEventListener('webglcontextlost', this.onLost)
    this.canvas.removeEventListener('webglcontextrestored', this.onRestored)
    this.solid.dispose()
    this.gpu?.dispose()
    this.shadow.geometry.dispose()
    this.shadow.material.dispose()
    this.spark.dispose()
    this.renderer.dispose()
  }
}
