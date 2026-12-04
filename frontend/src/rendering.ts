import * as THREE from 'three'
import { SparkRenderer, SplatMesh } from '@sparkjsdev/spark'
import { sceneAsset, type Scene, type SceneAsset } from './api'
import { SplatEffects } from './effects'
import { cover, projection, type Intrinsics, type Point, type Pose } from './geometry'

class DepthOrder {
  readonly camera=new THREE.PerspectiveCamera()
  readonly direction=new THREE.Vector3()
  mesh?: SplatMesh
  version=-1
  busy?: SparkRenderer
}

export class SplatSceneManager {
  readonly camera = new THREE.PerspectiveCamera(50, 1, .02, 100)
  readonly stage = new THREE.Scene()
  readonly object = new THREE.Group()
  readonly effects = new SplatEffects()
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
  private readonly primaryOrder=new DepthOrder()
  private readonly backingOrder=new DepthOrder()
  sortRequests=0
  private lodRenderScale = .76
  private previewTravel = .155
  private pending?: SplatMesh
  private support?: SplatMesh
  private supportSpark?: SparkRenderer
  private readonly supportStage=new THREE.Scene()
  private readonly supportObject=new THREE.Group()
  private pendingSupport?: SplatMesh
  private wantSupport=false
  private dprCap = 2.4
  private lod = 800_000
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
      minSortIntervalMs: 22, maxStdDev: Math.sqrt(7), blurAmount:this.rasterBlur, sortRadial: false })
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

  setQuality(dpr: number, lod: number, lodRenderScale: number, useLod: boolean, sharp = false) {
    this.dprCap = dpr
    this.lod = lod
    this.lodRenderScale = lodRenderScale
    this.spark.lodSplatCount = lod
    this.spark.lodRenderScale = lodRenderScale
    this.spark.blurAmount=this.rasterBlur=sharp ? .15 : .30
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
      lod: asset.kind !== 'original' || this.useLod, lodAbove: 25_000, nonLod: true, enableLod: this.useLod,
      extSplats: asset.kind !== 'mobile', raycastable: false,
      objectModifier: this.effects.modifier,
      onProgress: event => progress?.(event.total > 0 ? event.loaded / event.total : undefined),
    })
    this.pending = mesh
    try {
      await mesh.initialized
      if (loadIndex !== this.loadIndex || this.lost) { mesh.dispose(); return }
      if (this.mesh) { this.object.remove(this.mesh); this.mesh.dispose() }
      this.mesh = mesh
      this.desiredAsset = asset.kind
      this.loadedAsset = asset
      mesh.quaternion.set(1, 0, 0, 0)
      mesh.position.set(-this.focus.x, this.focus.y, this.focus.z)
      this.object.add(mesh)
      this.bounds = new THREE.Box3(new THREE.Vector3().fromArray(meta.bounds[0]), new THREE.Vector3().fromArray(meta.bounds[1]))
      this.previewHome.set(-this.focus.x, this.focus.y, this.focus.z).divideScalar(this.extent)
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
    const effects=new SplatEffects()
    const {image_size:[width,height],focal_px:focal}=scene.metadata
    effects.update(this.focus,this.localHand,1,0,1,1,0,0,.60,new THREE.Vector2(focal/width,focal/height),.075)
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

  showRoamSupport(visible: boolean) {
    if (!visible && this.wantSupport) this.backingOrder.mesh=undefined
    this.wantSupport=visible
    if (this.support) this.support.visible=visible
  }

  get roamSupport() { return { ready:!!this.support, active:!!this.support?.visible } }

  preview(yaw: number, pitch: number, zoom: number) {
    if (!this.current || !this.mesh) return
    const { image_size: [width, height], focal_px: focal } = this.current.metadata
    const fit = Math.min(this.width / width,this.height / height)
    const k = { width, height, fx: focal * zoom, fy: focal * zoom, cx: width / 2, cy: height / 2 }
    projection(k, { scale: fit, x: (this.width-width*fit)/2, y: (this.height-height*fit)/2,
      width: this.width, height: this.height }, this.camera.projectionMatrix, .005, 80)
    this.camera.projectionMatrixInverse.copy(this.camera.projectionMatrix).invert()
    this.object.position.set(0, 0, 0)
    this.object.quaternion.identity()
    this.object.scale.setScalar(1/this.extent)
    this.object.visible = true
    this.shadow.visible = false
    this.previewOffset.set(yaw, pitch, 0).multiplyScalar(this.previewTravel / .155)
    this.camera.position.copy(this.previewHome).add(this.previewOffset)
    this.previewTarget.copy(this.previewHome)
    this.previewTarget.z -= Math.max(this.previewHome.z, .8)
    this.previewTarget.addScaledVector(this.previewOffset, .24)
    this.camera.up.set(0, 1, 0)
    this.camera.lookAt(this.previewTarget)
    this.camera.updateMatrixWorld(true)
  }

  tracked(pose: Pose, k: Intrinsics) {
    const crop = cover(k.width, k.height, this.width, this.height)
    projection(k, crop, this.camera.projectionMatrix)
    this.camera.projectionMatrixInverse.copy(this.camera.projectionMatrix).invert()
    this.camera.position.copy(pose.position)
    this.camera.quaternion.copy(pose.orientation)
    this.camera.updateMatrixWorld(true)
  }

  placeInView(point: Point, k: Intrinsics) {
    if (!this.current || !this.mesh) return
    const {image_size:[width,height],focal_px:focal}=this.current.metadata
    const fit=Math.min(this.width*.87/width,this.height*.78/height)
    const crop=cover(k.width,k.height,this.width,this.height)
    const depth=2.1
    const scale=depth*focal*fit/(k.fx*crop.scale*Math.max(.05,this.focus.z))
    const u=(point.x*this.width-crop.x)/crop.scale, v=(point.y*this.height-crop.y)/crop.scale
    this.object.position.set(
      depth*(u-k.cx)/k.fx+this.focus.x*scale,
      depth*(k.cy-v)/k.fy-this.focus.y*scale,
      -depth,
    ).applyQuaternion(this.camera.quaternion).add(this.camera.position)
    this.object.quaternion.copy(this.camera.quaternion)
    this.object.scale.setScalar(scale)
  }

  draw() {
    if (this.lost) return
    if (this.staticDepthSort) this.updateDepthOrder(this.spark,this.stage,this.object.visible ? this.mesh : undefined,this.primaryOrder)
    const support=this.object.visible && this.support?.visible ? this.support : undefined
    const autoClear=this.renderer.autoClear
    if (support) {
      if (!this.supportSpark) {
        this.supportSpark=new SparkRenderer({renderer:this.renderer,autoUpdate:false,enableLod:false,enableDriveLod:false,
          minSortIntervalMs:22,maxStdDev:Math.sqrt(7),blurAmount:.15,sortRadial:false})
        this.supportStage.add(this.supportSpark)
      }
      this.object.updateMatrix()
      this.supportObject.matrix.copy(this.object.matrix)
      this.supportObject.matrixWorldNeedsUpdate=true
      this.updateDepthOrder(this.supportSpark,this.supportStage,support,this.backingOrder)
    }
    try {
      if (support) {
        // Put the inferred background below the original scene, so it only appears through gaps.
        this.renderer.render(this.supportStage,this.camera)
        this.renderer.autoClear=false
      }
      this.renderer.render(this.stage, this.camera)
    } finally { this.renderer.autoClear=autoClear }
    if (this.mesh && this.object.visible && (this.spark.geometry as THREE.InstancedBufferGeometry).instanceCount > 0) this.firstRender = true
  }

  private updateDepthOrder(spark: SparkRenderer, stage: THREE.Scene, mesh: SplatMesh | undefined, order: DepthOrder) {
    spark.visible=!!mesh
    if (!mesh) { order.mesh=undefined; return }
    if (order.busy === spark || spark.sorting) return
    this.camera.getWorldDirection(this.sortDirection)
    // With view-depth sorting, camera translation adds the same constant to every depth.
    // Project the live camera every frame while reusing its order until the direction or geometry changes.
    if (order.mesh === mesh && order.version === mesh.version && order.direction.dot(this.sortDirection)>.99975) return
    order.camera.copy(this.camera,false)
    order.camera.updateMatrixWorld(true)
    stage.updateMatrixWorld(true)
    order.busy=spark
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

  get gl() { return this.renderer.getContext() }
  get activeSplats() {
    const primary=(this.spark.geometry as THREE.InstancedBufferGeometry).instanceCount
    const support=this.object.visible && this.support?.visible ? this.supportSpark?.activeSplats ?? 0 : 0
    return primary+support
  }
  get asset() { return this.loadedAsset }
  get lodEnabled() { return this.useLod }
  get loading() { return !!this.pending }

  dispose() {
    this.unload()
    this.resizeObserver.disconnect()
    this.canvas.removeEventListener('webglcontextlost', this.onLost)
    this.canvas.removeEventListener('webglcontextrestored', this.onRestored)
    this.shadow.geometry.dispose()
    this.shadow.material.dispose()
    this.spark.dispose()
    this.renderer.dispose()
  }
}
