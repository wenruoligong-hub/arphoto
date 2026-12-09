import * as pc from 'playcanvas'
import type * as THREE from 'three'
import { CAMERA_BLEND, PHOTO_EDGE } from './effects'

/**
 * Photo AR renderer on WebGPU (PlayCanvas). Sorting is done like the WebGL path by default: in a Worker,
 * only when the view changed, with the last order drawn meanwhile. PlayCanvas's GPU sort ('gpu') projects
 * and sorts every splat in compute shaders on every frame, which on a phone costs more than it saves.
 * The scene is drawn into an offscreen layer at the resolution the dynamic-resolution governor picks and
 * scaled up by the composite, like the WebGL path.
 *
 * The layer has its own canvas between the camera video and the Three.js canvas, which keeps drawing
 * the particles. Scene placement, camera pose and projection come from the Three.js scene, so both
 * canvases line up. Effects that change the splats (the grain-by-grain reveal and the photo border
 * fade) run when splats are copied to the work buffer, which only happens while they change.
 */

export type SplatEffectState = {
  reveal: number; grain: number; focus: THREE.Vector3; framing: THREE.Vector2; borderPadding: number; visibility: number
}

/** Copy-time modifier in the splat's own photo (RDF) coordinates, matching effects.ts. */
const modifier = /* wgsl */`
uniform uLocal: mat4x4f;
uniform uFocus: vec3f;
uniform uReveal: f32;
uniform uGrain: f32;
uniform uFraming: vec2f;
uniform uPadding: f32;
uniform uVisibility: f32;
var<private> grow: f32;
var<private> density: f32;
var<private> keep: f32;
var<private> sourceDepth: f32;

fn effectHash(p: vec3f) -> f32 {
  var q = fract(p * vec3f(.1031, .1030, .0973) * 917.0);
  q += dot(q, q.yxz + 33.33);
  return fract((q.x + q.y) * q.z);
}

fn modifySplatCenter(center: ptr<function, vec3f>) {
  let local = (uniform.uLocal * vec4f(*center, 1.0)).xyz;
  let seed = effectHash(local);
  grow = 1.0;
  if (uniform.uReveal < 0.9999 && uniform.uGrain > 0.0) {
    // A ragged wave spreads out from the landing point; each splat pops from a speck to full size.
    let wave = smoothstep(0.0, 1.0, length(local - uniform.uFocus) / uniform.uGrain);
    let appear = 0.82 * (0.58 * wave + 0.42 * seed);
    let t = clamp((uniform.uReveal - appear) / 0.12, 0.0, 1.0);
    grow = 1.0 - pow(1.0 - t, 3.0);
  }
  density = 1.0;
  keep = 1.0;
  sourceDepth = max(0.001, local.z);
  if (uniform.uFraming.x > 0.0) {
    let uv = local.xy * uniform.uFraming / sourceDepth;
    let border = abs(uv);
    let rect = max(border.x, border.y);
    let pad = uniform.uPadding;
    let corners = 0.25 + length(max(border - vec2f(0.25), vec2f(0.0))) * 0.80;
    let irregularity = 0.012 + 0.009 * sin(42.0 * uv.x + 13.0 * uv.y) * sin(37.0 * uv.y - 9.0 * uv.x);
    density = 1.0 - smoothstep(${PHOTO_EDGE.start}+pad, ${PHOTO_EDGE.end}+pad, max(rect,corners)+irregularity);
    let inside = local.z > 0.0 && rect < ${PHOTO_EDGE.end}+pad;
    keep = select(0.0, 1.0, inside && effectHash(local + vec3f(3.1, 7.7, 1.3)) < density*density);
  }
}

fn modifySplatRotationScale(originalCenter: vec3f, modifiedCenter: vec3f, rotation: ptr<function, vec4f>, scale: ptr<function, vec3f>) {
  var axes = *scale * mix(0.12, 1.0, grow);
  if (uniform.uFraming.x > 0.0) {
    let largest = max(axes.x, max(axes.y, axes.z));
    let smallest = min(axes.x, min(axes.y, axes.z));
    let middle = max(1e-6, axes.x + axes.y + axes.z - largest - smallest);
    axes = min(axes, vec3f(min(sourceDepth * 0.012, 2.5 * middle)));
    let speck = min(middle, sourceDepth * ${PHOTO_EDGE.grainSize});
    axes = mix(axes, vec3f(speck), 1.0-smoothstep(0.22,0.97,density));
  }
  *scale = select(vec3f(0.0), axes, grow * keep * uniform.uVisibility > 0.0);
}

fn modifySplatColor(center: vec3f, color: ptr<function, vec4f>) {
  *color = vec4f((*color).rgb, (*color).a * grow * keep * uniform.uVisibility);
}
`

const compositeVertex = /* wgsl */`
attribute vertex_position: vec3f;
varying vUv0: vec2f;
@vertex
fn vertexMain(input: VertexInput) -> VertexOutput {
  var output: VertexOutput;
  output.position = vec4f(input.vertex_position.xy, 0.5, 1.0);
  output.vUv0 = input.vertex_position.xy * 0.5 + vec2f(0.5);
  return output;
}
`

const compositeFragment = /* wgsl */`
varying vUv0: vec2f;
var layer: texture_2d<f32>;
var layerSampler: sampler;
uniform flipLayer: f32;
@fragment
fn fragmentMain(input: FragmentInput) -> FragmentOutput {
  var output: FragmentOutput;
  let uv = vec2f(vUv0.x, mix(vUv0.y, 1.0 - vUv0.y, uniform.flipLayer));
  let c = textureSampleLevel(layer, layerSampler, uv, 0.0);
  let coverage = clamp(c.a,0.0,1.0);
  let a = smoothstep(${CAMERA_BLEND.floor},${CAMERA_BLEND.ramp},coverage)
    * mix(coverage,1.0,smoothstep(0.58,${CAMERA_BLEND.solid},coverage));
  output.color = vec4f(c.rgb / max(c.a, 1e-4) * a, a);
  return output;
}
`

type Layer = { entity: pc.Entity; asset: pc.Asset; update: () => void }
/** Where splats are sorted: in a Worker when the view changed, or on the GPU every frame. */
export type GpuSortMode = 'cpu' | 'gpu'

export class GpuSplatLayer {
  private readonly camera = new pc.Entity('camera')
  private readonly composite = new pc.Entity('composite')
  private readonly compositeCamera = new pc.Entity('composite-camera')
  private readonly compositeMaterial: pc.ShaderMaterial
  private readonly compositeLayer: pc.Layer
  // One offscreen layer per render scale, created on first use and then kept.
  private readonly targets = new Map<number, pc.RenderTarget>()
  private scaleInUse = 1
  private readonly layers = new Map<'main' | 'support', Layer>()
  private readonly projection = new pc.Mat4()
  private readonly local = new Float32Array(16)
  private readonly position = new pc.Vec3()
  private readonly rotation = new pc.Quat()
  private readonly scale = new pc.Vec3()
  private readonly matrix = new pc.Mat4()
  private width = 0
  private height = 0

  private constructor(readonly app: pc.AppBase, readonly canvas: HTMLCanvasElement, readonly sort: GpuSortMode) {
    const device = app.graphicsDevice
    app.scene.gsplat.renderer = sort === 'gpu' ? pc.GSPLAT_RENDERER_RASTER_GPU_SORT : pc.GSPLAT_RENDERER_RASTER_CPU_SORT
    this.camera.addComponent('camera', { clearColor:new pc.Color(0,0,0,0), nearClip:.02, farClip:5000,
      layers:[app.scene.layers.getLayerByName('World')!.id], priority:0 })
    // The custom projection reproduces the camera intrinsics and the video's object-fit crop.
    this.camera.camera!.calculateProjection = (out: pc.Mat4) => { out.copy(this.projection) }
    app.root.addChild(this.camera)

    this.compositeLayer = new pc.Layer({ name:'Composite' })
    app.scene.layers.push(this.compositeLayer)
    this.compositeMaterial = new pc.ShaderMaterial({ uniqueName:'SpatialSolidComposite',
      vertexWGSL:compositeVertex, fragmentWGSL:compositeFragment, attributes:{ vertex_position:pc.SEMANTIC_POSITION } })
    this.compositeMaterial.blendType = pc.BLEND_NONE
    this.compositeMaterial.depthTest = false
    this.compositeMaterial.depthWrite = false
    this.compositeMaterial.cull = pc.CULLFACE_NONE
    // Render targets are stored top row first on WebGPU, the opposite of the full-screen quad's UVs.
    this.compositeMaterial.setParameter('flipLayer', device.isWebGPU ? 1 : 0)
    const quad = new pc.Mesh(device)
    quad.setPositions([-1,-1,0, 1,-1,0, 1,1,0, -1,1,0])
    quad.setIndices([0,1,2, 0,2,3])
    quad.update()
    const instance = new pc.MeshInstance(quad, this.compositeMaterial)
    instance.cull = false
    this.composite.addComponent('render', { meshInstances:[instance], layers:[this.compositeLayer.id] })
    app.root.addChild(this.composite)
    this.compositeCamera.addComponent('camera', { clearColor:new pc.Color(0,0,0,0), layers:[this.compositeLayer.id],
      priority:1, projection:pc.PROJECTION_ORTHOGRAPHIC })
    app.root.addChild(this.compositeCamera)
    app.autoRender = false
    app.start()
  }

  /** A WebGPU layer, or undefined when the browser has no usable WebGPU; callers keep the WebGL path. */
  static async create(canvas: HTMLCanvasElement, sort: GpuSortMode = 'cpu') {
    if (!('gpu' in navigator) || !navigator.gpu) return undefined
    try {
      const device = await pc.createGraphicsDevice(canvas, { deviceTypes:[pc.DEVICETYPE_WEBGPU], alpha:true, antialias:false,
        powerPreference:'high-performance' })
      if (!device.isWebGPU) { device.destroy(); return undefined }
      device.maxPixelRatio = Math.min(3, window.devicePixelRatio || 1)
      const app = new pc.AppBase(canvas)
      const options = new pc.AppOptions()
      options.graphicsDevice = device
      options.componentSystems = [pc.CameraComponentSystem, pc.RenderComponentSystem, pc.GSplatComponentSystem]
      options.resourceHandlers = [pc.GSplatHandler]
      app.init(options)
      app.setCanvasFillMode(pc.FILLMODE_NONE)
      return new GpuSplatLayer(app, canvas, sort)
    } catch (error) {
      console.warn('WebGPU splat renderer unavailable', error)
      return undefined
    }
  }

  get gpuSorting() { return this.app.scene.gsplat.currentRenderer === pc.GSPLAT_RENDERER_RASTER_GPU_SORT }
  has(name: 'main' | 'support') { return this.layers.has(name) }

  /** Load a splat file once; returns false if it could not be decoded. */
  async load(name: 'main' | 'support', url: string) {
    this.unload(name)
    const asset = new pc.Asset(`spatial-${name}`, 'gsplat', { url })
    this.app.assets.add(asset)
    const loaded = await new Promise<boolean>(resolve => {
      asset.once('load', () => resolve(true))
      asset.once('error', () => resolve(false))
      this.app.assets.load(asset)
    })
    if (!loaded) { this.app.assets.remove(asset); return false }
    const entity = new pc.Entity(`splats-${name}`)
    entity.addComponent('gsplat', { asset })
    entity.gsplat!.setWorkBufferModifier({ wgsl:modifier })
    entity.enabled = false
    this.app.root.addChild(entity)
    let last = ''
    const layer: Layer = { entity, asset, update:() => {} }
    layer.update = () => {
      // Re-copy the work buffer only when an effect value changed; otherwise only projection and sorting run.
      const key = ['uReveal','uVisibility','uFraming','uPadding','uFocus','uGrain']
        .map(param => entity.gsplat!.getParameter(param)).join(':')
      if (key !== last) { entity.gsplat!.workBufferUpdate = pc.WORKBUFFER_UPDATE_ONCE; last = key }
    }
    this.layers.set(name, layer)
    return true
  }

  unload(name: 'main' | 'support') {
    const layer = this.layers.get(name)
    if (!layer) return
    layer.entity.destroy()
    this.app.assets.remove(layer.asset)
    layer.asset.unload()
    this.layers.delete(name)
  }

  private resize(width: number, height: number, scale: number) {
    if (width !== this.width || height !== this.height) {
      this.width = width
      this.height = height
      // Sized explicitly at the device pixel ratio, so the layer is right even while the canvas is hidden.
      const ratio = Math.min(3, window.devicePixelRatio || 1)
      this.app.setCanvasResolution(pc.RESOLUTION_FIXED, Math.round(width * ratio), Math.round(height * ratio))
      for (const target of this.targets.values()) { target.colorBuffer?.destroy(); target.destroy() }
      this.targets.clear()
    }
    const device = this.app.graphicsDevice
    let target = this.targets.get(scale)
    if (!target) {
      // Full size is sampled pixel for pixel; smaller layers are scaled up smoothly.
      const filter = scale < 1 ? pc.FILTER_LINEAR : pc.FILTER_NEAREST
      const colorBuffer = new pc.Texture(device, { name:`SpatialSplatLayer${scale}`,
        width:Math.max(1, Math.round(device.width * scale)), height:Math.max(1, Math.round(device.height * scale)),
        format:pc.PIXELFORMAT_RGBA8, mipmaps:false, minFilter:filter, magFilter:filter,
        addressU:pc.ADDRESS_CLAMP_TO_EDGE, addressV:pc.ADDRESS_CLAMP_TO_EDGE })
      target = new pc.RenderTarget({ colorBuffer, depth:false })
      this.targets.set(scale, target)
    }
    if (this.camera.camera!.renderTarget !== target) {
      this.camera.camera!.renderTarget = target
      this.compositeMaterial.setParameter('layer', target.colorBuffer!)
    }
    this.scaleInUse = scale
  }

  /** Share of full resolution the layer was last drawn at. */
  get renderScale() { return this.scaleInUse }

  private place(entity: pc.Entity, world: THREE.Matrix4) {
    this.matrix.set(Array.from(world.elements))
    this.matrix.getTranslation(this.position)
    this.rotation.setFromMat4(this.matrix)
    this.matrix.getScale(this.scale)
    entity.setLocalPosition(this.position)
    entity.setLocalRotation(this.rotation)
    entity.setLocalScale(this.scale)
  }

  /**
   * Draw one frame. `world` holds each layer's Three.js world matrix (the splat mesh's, including the
   * photo-to-render axis flip), or undefined to hide it.
   */
  draw(css: { width: number; height: number }, camera: THREE.PerspectiveCamera,
    layers: { main?: { world: THREE.Matrix4; effects: SplatEffectState }; support?: { world: THREE.Matrix4; effects: SplatEffectState } },
    scale = 1) {
    this.resize(css.width, css.height, scale)
    this.projection.set(Array.from(camera.projectionMatrix.elements))
    this.place(this.camera, camera.matrixWorld)
    this.camera.setLocalScale(1, 1, 1)
    for (const name of ['main', 'support'] as const) {
      const layer = this.layers.get(name), input = layers[name]
      if (!layer) continue
      layer.entity.enabled = !!input
      if (!input) continue
      this.place(layer.entity, input.world)
      const { effects } = input
      const inverse = this.matrix.set(Array.from(input.world.elements)).invert()
      this.local.set(inverse.data)
      const gsplat = layer.entity.gsplat!
      gsplat.setParameter('uLocal', this.local)
      gsplat.setParameter('uFocus', [effects.focus.x, effects.focus.y, effects.focus.z])
      gsplat.setParameter('uReveal', effects.reveal)
      gsplat.setParameter('uGrain', effects.grain)
      gsplat.setParameter('uFraming', [effects.framing.x, effects.framing.y])
      gsplat.setParameter('uPadding', effects.borderPadding)
      gsplat.setParameter('uVisibility', effects.visibility)
      layer.update()
    }
    this.canvas.style.visibility = ''
    this.app.renderNextFrame = true
  }

  /** Clear the layer, for example while the scene is not placed. */
  hide() {
    for (const layer of this.layers.values()) layer.entity.enabled = false
    this.app.renderNextFrame = true
    this.canvas.style.visibility = 'hidden'
  }

  dispose() {
    for (const name of [...this.layers.keys()]) this.unload(name)
    for (const target of this.targets.values()) { target.colorBuffer?.destroy(); target.destroy() }
    this.targets.clear()
    this.app.destroy()
  }
}
