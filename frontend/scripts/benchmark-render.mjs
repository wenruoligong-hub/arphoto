import { createReadStream, readFileSync, statSync, writeFileSync } from 'node:fs'
import { basename, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from '@playwright/test'
import { createServer } from 'vite'

const args = process.argv.slice(2)
if (!args.length) {
  console.error('Usage: node frontend/scripts/benchmark-render.mjs ASSET_DIRECTORY [...]')
  process.exit(2)
}
const directories = args.map(value => resolve(value))
const formats = ['original.ply', 'original.spz', 'detail.compressed.ply', 'mobile.compressed.ply', 'preview.compressed.ply']
const backing = 'roam-v1.compressed.ply'
const variants = [...formats, backing]
const moduleBody = `
import * as THREE from 'three'
import { SparkRenderer, SplatMesh } from '@sparkjsdev/spark'
window.makeBenchmark = async (url, meta, lod, supportUrl) => {
  const canvas = document.querySelector('canvas')
  const renderer = new THREE.WebGLRenderer({ canvas, alpha:true, preserveDrawingBuffer:true, powerPreference:'high-performance' })
  renderer.setSize(canvas.width, canvas.height, false)
  renderer.setClearColor(0, 0)
  const scene = new THREE.Scene()
  const [width,height] = meta.image_size
  const camera = new THREE.PerspectiveCamera(2*Math.atan(height/(2*meta.focal_px))*180/Math.PI, width/height, .02, 200)
  const spark = new SparkRenderer({ renderer, autoUpdate:true, enableLod:!!lod, enableDriveLod:!!lod,
    lodSplatCount:lod || undefined, clipXY:1.4, lodRenderScale:.94, blurAmount:.15, sortRadial:false })
  const splat = new SplatMesh({ url, extSplats:true, lod:!!lod, nonLod:true, enableLod:!!lod, raycastable:false })
  scene.add(spark, splat)
  await splat.initialized
  splat.quaternion.set(1, 0, 0, 0)
  const backingScene = new THREE.Scene()
  const backingRenderer = supportUrl && new SparkRenderer({ renderer, enableLod:false, blurAmount:.15, sortRadial:false })
  const backingSplat = supportUrl && new SplatMesh({ url:supportUrl, extSplats:true, lod:false, raycastable:false })
  if (backingSplat) {
    backingScene.add(backingRenderer, backingSplat)
    await backingSplat.initialized
    backingSplat.quaternion.set(1,0,0,0)
  }
  const gl = renderer.getContext()
  const draw = () => {
    renderer.autoClear = true
    if (backingSplat) {
      renderer.render(backingScene,camera)
      renderer.autoClear = false
    }
    renderer.render(scene,camera)
  }
  const next = () => new Promise(resolve => requestAnimationFrame(resolve))
  return {
    async snapshot(translation, yaw) {
      camera.position.set(...translation)
      camera.rotation.set(0,yaw,0)
      for (let i=0;i<90;i++) {
        draw()
        await next()
        if (i>=15 && spark.geometry.instanceCount>0 && !spark.sorting &&
            (!backingRenderer || (backingRenderer.geometry.instanceCount>0 && !backingRenderer.sorting))) break
      }
      if (spark.geometry.instanceCount===0) throw new Error('No Gaussian instances became ready')
      draw()
      gl.finish()
      return canvas.toDataURL('image/png').split(',')[1]
    },
    async measure() {
      const times=[]
      let prior=await next()
      for (let i=0;i<64;i++) {
        camera.position.set(.16*Math.sin(i/9), .04*Math.sin(i/14), -.10*(i/64))
        camera.rotation.set(0,.14*Math.sin(i/15),0)
        draw()
        const now=await next()
        if (i>=4) times.push(now-prior)
        prior=now
      }
      times.sort((a,b)=>a-b)
      return { fps: 1000/(times.reduce((sum,t)=>sum+t,0)/times.length),
        p95_ms: times[Math.floor(.95*times.length)], gpu:gl.getParameter(gl.RENDERER) }
    },
    dispose() { if (backingSplat) { backingSplat.dispose(); backingRenderer.dispose() } splat.dispose(); spark.dispose(); renderer.dispose(); renderer.forceContextLoss() }
  }
}
`
const server = await createServer({
  configFile: false, root: fileURLToPath(new URL('../', import.meta.url)),
  server: {host:'127.0.0.1',port:0,hmr:false},
  plugins: [{
    name:'spatial-local-benchmark',
    resolveId(id) { if (id === '/__spatial_bench.js') return id },
    load(id) { if (id === '/__spatial_bench.js') return moduleBody },
    configureServer(vite) {
      vite.middlewares.use((req, res, next) => {
        if (req.url === '/__spatial_bench') {
          res.setHeader('Content-Type','text/html')
          return res.end('<canvas></canvas><script type="module" src="/__spatial_bench.js"></script>')
        }
        const match = req.url?.match(/^\/bench-assets\/(\d+)\/(.+)$/)
        if (!match || !directories[Number(match[1])] || !variants.includes(match[2])) return next()
        const path = resolve(directories[Number(match[1])], match[2])
        const length = statSync(path, {throwIfNoEntry:false})?.size
        if (!length) { res.statusCode=404; return res.end() }
        res.setHeader('Content-Length', length)
        createReadStream(path).pipe(res)
      })
    },
  }],
})
await server.listen()
const base = `http://127.0.0.1:${server.httpServer.address().port}`
let browser
try {
  browser = await chromium.launch({channel:'chrome'})
  for (const [index, directory] of directories.entries()) {
    const meta = JSON.parse(readFileSync(resolve(directory,'metadata.json'),'utf8'))
    const [w,h] = meta.image_size
    const cases = {
      reference: [[0,0,0],0], right: [[.24,0,0],.08],
      forward: [[.08,.04,-.45],.12], roam: [[.48,.05,-.90],.30],
      retreat: [[.48,.05,.90],.30],
    }
    const report = {}
    for (const asset of [...formats, "with-backing"]) {
      const file = asset === "with-backing" ? backing : asset
      if (!statSync(resolve(directory,file),{throwIfNoEntry:false})) continue
      const page = await browser.newPage({viewport:{width:960,height:800}})
      try {
        await page.goto(`${base}/__spatial_bench`)
        await page.waitForFunction(() => window.makeBenchmark)
        const stats = await page.evaluate(async ({url,meta,cases,asset,supportUrl}) => {
          const canvas = document.querySelector('canvas')
          canvas.width = 720
          canvas.height = Math.round(720 * meta.image_size[1]/meta.image_size[0])
          const lod = asset === 'preview.compressed.ply' ? 160_000 : asset === 'mobile.compressed.ply' ? 420_000 : 0
          const bench = await window.makeBenchmark(url, meta, lod, supportUrl)
          const images = {}
          for (const [name,[translation,yaw]] of Object.entries(cases)) {
            if (asset === 'original.ply' || asset === 'with-backing' || name === 'reference') images[name] = await bench.snapshot(translation,yaw)
          }
          const metrics = await bench.measure()
          bench.dispose()
          return {images,metrics}
        }, {url:`/bench-assets/${index}/${asset === 'with-backing' ? 'original.ply' : asset}`,meta,cases,asset,
          supportUrl: asset === 'with-backing' ? `/bench-assets/${index}/${backing}` : undefined})
        for (const [name,image] of Object.entries(stats.images)) {
          writeFileSync(resolve(directory,`bench-${asset}-${name}.png`),Buffer.from(image,'base64'))
        }
        report[asset] = stats.metrics
        console.log(basename(directory), asset, stats.metrics)
      } finally {
        await page.close()
      }
    }
    writeFileSync(resolve(directory,'render-benchmark.json'), JSON.stringify({
      width:720,height:Math.round(720*h/w), cases, report,
    },null,2)+'\n')
  }
} finally {
  await browser?.close()
  await server.close()
}
