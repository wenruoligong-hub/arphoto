import { expect, test } from '@playwright/test'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
// Photo AR benchmark on one generated scene: place it, hold still, push in and turn, and record GPU time,
// resolution levels and screenshots. Run with SPATIAL_BENCH_SCENE=<title or id>; skipped otherwise.
const root=new URL('../../',import.meta.url)
const code=readFileSync(new URL('data/tls/pairing.txt',root),'utf8').trim()
const wanted=process.env.SPATIAL_BENCH_SCENE
const tag=process.env.SPATIAL_BENCH_TAG ?? 'run'

test('photo AR benchmark: still, push in and turn',async ({page},testInfo)=>{
  test.skip(!wanted || testInfo.project.name !== 'chrome-mac','Set SPATIAL_BENCH_SCENE; runs in desktop Chrome.')
  test.setTimeout(240_000)
  // The iPhone's Chrome viewport in photo AR, as reported by the phone itself.
  await page.setViewportSize({width:440,height:762})
  const errors:string[]=[]
  page.on('pageerror',error=>errors.push(error.message))
  await page.addInitScript(()=>{
    Object.defineProperty(DeviceOrientationEvent,'requestPermission',{value:async ()=>'granted'})
    const NativeWorker=window.Worker
    window.Worker=class extends NativeWorker {
      constructor(url: string | URL, options?: WorkerOptions) {
        super(url,options)
        if (String(url).includes('hand.worker')) {
          this.postMessage=({time}:{time:number})=>{
            const x=.5,y=.48
            const landmarks=Array.from({length:21},()=>({x,y,z:0,visibility:1}))
            landmarks[0].y+=.08; landmarks[5].x-=.036; landmarks[17].x+=.036
            const offset=(window as any).fingersPinched ? .002 : .046
            landmarks[4].x-=offset; landmarks[8].x+=offset
            const poses=(window as any).removeHand ? [] : [landmarks]
            const handedness=poses.map(()=>[{categoryName:'Right',displayName:'Right',score:1,index:0}])
            queueMicrotask(()=>this.dispatchEvent(new MessageEvent('message',{data:{type:'result',time,elapsed:1,result:{landmarks:poses,handedness}}})))
          }
        }
      }
    }
    Object.defineProperty(navigator.mediaDevices,'getUserMedia',{value:async ()=>{
      const canvas=document.createElement('canvas')
      // An iPhone in portrait films portrait frames.
      const W=540,H=960
      canvas.width=W; canvas.height=H
      const ctx=canvas.getContext('2d')!
      const img=new Image(); img.src=(window as any).photoFeed; await img.decode()
      const wall=document.createElement('canvas'); wall.width=W; wall.height=H
      const w2=wall.getContext('2d')!
      w2.fillStyle='#5f687d'; w2.fillRect(0,0,W,H)
      for (let y=14;y<H-15;y+=34) for (let x=14;x<W-15;x+=39) {
        w2.fillStyle=`hsl(${(x*17+y*11)%360} 22% ${24+(x*y)%37}%)`
        w2.fillRect(x+(y*11)%19,y+(x*7)%16,12+x%9,11+y%7)
      }
      const w=330,h=w*img.naturalHeight/img.naturalWidth,x=(W-w)/2,y=H*.48-h/2
      const draw=()=>{
        // `push` zooms the filmed room like walking towards the wall; `pan` slides it like turning.
        const zoom=1+((window as any).push ?? 0), pan=(window as any).pan ?? 0
        ctx.fillStyle='#5f687d'; ctx.fillRect(0,0,W,H)
        ctx.drawImage(wall,W/2*(1-zoom)+pan,H/2*(1-zoom),W*zoom,H*zoom)
        if (!(window as any).sourcePhotoHidden) {
          ctx.fillStyle='#1c2229'; ctx.fillRect(x-14,y-60,w+28,h+120)
          ctx.drawImage(img,x,y,w,h)
        }
      }
      draw()
      const stream=canvas.captureStream(30)
      const timer=setInterval(draw,33)
      const track=stream.getVideoTracks()[0],stop=track.stop.bind(track)
      track.stop=()=>{ clearInterval(timer); stop() }
      return stream
    }})
  })
  // SPATIAL_BENCH_WEBGPU=1 (or gpu-sort) measures the opt-in WebGPU renderer.
  const webgpu=process.env.SPATIAL_BENCH_WEBGPU
  await page.goto(`/?bench${webgpu ? webgpu === 'gpu-sort' ? '&webgpu=gpu-sort' : '&webgpu' : ''}#pair=${code}`)
  await expect(page.locator('#connection')).toHaveAttribute('data-link-state','online')
  const scenes=await (await page.request.get('/api/scenes')).json() as {id:string,title:string,demo:boolean,assets:Record<string,string>,metadata:Record<string,number>}[]
  const scene=scenes.find(item=>item.id === wanted || item.title.toLowerCase().includes(wanted!.toLowerCase()))!
  expect(scene).toBeTruthy()
  await page.evaluate(photo=>{ (window as any).photoFeed=photo },scene.assets['photo.jpg'])
  if (scene.demo) await page.getByRole('button',{name:'三维预览',exact:true}).click()
  else await page.locator('.scene-card',{hasText:scene.title}).first().click()
  await expect(page.locator('#open-ar')).toBeEnabled({timeout:90_000})
  await page.getByRole('button',{name:'开启 AR',exact:true}).click()
  const diagnostics=()=>page.evaluate(()=>(window as any).spatialDiagnostics())
  const rotate=(alpha: number, beta=82)=>page.evaluate(({alpha,beta})=>{
    window.dispatchEvent(new DeviceOrientationEvent('deviceorientation',{alpha,beta,gamma:0}))
  },{alpha,beta})
  await rotate(15)
  await expect.poll(async ()=>(await diagnostics()).photoTransfer?.photoLocked,{timeout:60_000}).toBe(true)
  await page.evaluate(()=>{ (window as any).fingersPinched=true })
  await expect.poll(async ()=>(await diagnostics()).photoTransfer?.phase,{timeout:20_000}).toBe('held')
  await page.evaluate(()=>{ (window as any).sourcePhotoHidden=true })
  await page.waitForTimeout(400)
  await page.evaluate(()=>{ (window as any).fingersPinched=false })
  // SPATIAL_BENCH_FRAMES=1 saves the splat-in and the floor rolling out.
  if (process.env.SPATIAL_BENCH_FRAMES) {
    const started=Date.now()
    for (const at of (process.env.SPATIAL_BENCH_FRAMES === "dense" ? [3400,3800,4200,4600,5000] : [1400,2200,3000,3800,4600])) {
      await page.waitForTimeout(Math.max(0,at-(Date.now()-started)))
      await page.screenshot({path:new URL(`logs/bench/${tag}-roll-${at}.png`,root).pathname})
    }
  }
  await expect.poll(async ()=>(await diagnostics()).photoTransfer?.phase,{timeout:20_000}).toBe('placed')
  await page.evaluate(()=>{ (window as any).removeHand=true })
  await expect.poll(async ()=>(await diagnostics()).rendering.asset,{timeout:90_000}).toBe(scene.metadata.ar_gaussians ? 'ar' : 'original')
  const out=new URL('logs/bench/',root).pathname
  mkdirSync(out,{recursive:true})
  const gpu=()=>page.evaluate(()=>(window as any).spatialBench.gpuMs() as number[])
  const stats=(values: number[])=>{
    const sorted=[...values].sort((a,b)=>a-b), at=(q: number)=>sorted[Math.min(sorted.length-1,Math.floor(q*(sorted.length-1)))] ?? 0
    return { frames:values.length, mean:+(values.reduce((a,b)=>a+b,0)/Math.max(1,values.length)).toFixed(2), p50:+at(.5).toFixed(2), p95:+at(.95).toFixed(2) }
  }
  const pinned=process.env.SPATIAL_BENCH_SCALE ? Number(process.env.SPATIAL_BENCH_SCALE) : undefined
  if (pinned) await page.evaluate(value=>(window as any).spatialBench.scale(value),pinned)
  if (process.env.SPATIAL_BENCH_NO_SUPPORT) await page.evaluate(()=>(window as any).spatialBench.noSupport())
  const report: Record<string, unknown>={ scene:scene.title, splats:(await diagnostics()).rendering.activeSplats }
  // Hold still past the splat-in and let the resolution settle.
  await page.waitForTimeout(3000)
  await gpu()
  await page.waitForTimeout(2500)
  // Back-to-back draws disturb the resolution governor; SPATIAL_BENCH_NO_LOOP=1 leaves it alone.
  const loop=async ()=>{
    if (process.env.SPATIAL_BENCH_NO_LOOP) return undefined
    const runs: number[]=[]
    for (let i=0;i<5;i++) runs.push(await page.evaluate(()=>(window as any).spatialBench.drawLoop(20) as number))
    return +Math.min(...runs).toFixed(2)
  }
  report.stillLoopMs=await loop()
  if (!process.env.SPATIAL_BENCH_NO_LOOP) report.regenerateLoopMs=+(await page.evaluate(()=>(window as any).spatialBench.drawLoop(10,true) as number)).toFixed(2)
  report.still={ gpu:stats(await gpu()), resolution:(await diagnostics()).photoTransfer.resolution }
  await page.screenshot({path:`${out}${tag}-placed.png`})
  // Push in over three seconds, the way stepping towards the scene does.
  await page.evaluate(()=>(window as any).spatialBench.offset(0,0,0))
  await gpu()
  const pushStart=Date.now()
  while (Date.now()-pushStart<3000) {
    await page.evaluate(value=>(window as any).spatialBench.offset(0,0,-value),Number(process.env.SPATIAL_BENCH_PUSH ?? .45)*Math.min(1,(Date.now()-pushStart)/2800))
    await page.waitForTimeout(50)
  }
  report.push={ gpu:stats(await gpu()), resolution:(await diagnostics()).photoTransfer.resolution,
    distance:(await diagnostics()).photoTransfer.viewLock?.distance, walk:(await diagnostics()).photoTransfer.walk }
  await page.screenshot({path:`${out}${tag}-pushed.png`})
  report.pushLoopMs=await loop()
  // Turn left and right while standing in.
  await gpu()
  const turnStart=Date.now()
  while (Date.now()-turnStart<4000) {
    const phase=(Date.now()-turnStart)/4000
    const alpha=15+28*Math.sin(phase*2*Math.PI)
    await rotate(alpha)
    await page.waitForTimeout(40)
  }
  report.turn={ gpu:stats(await gpu()), resolution:(await diagnostics()).photoTransfer.resolution }
  await rotate(33)
  await page.waitForTimeout(700)
  await page.screenshot({path:`${out}${tag}-turned.png`})
  report.turnLoopMs=await loop()
  report.sorts=(await diagnostics()).rendering.depthSortRequests
  report.renderer=(await diagnostics()).rendering.splatRenderer
  report.webgpu=(await diagnostics()).rendering.webgpu
  writeFileSync(`${out}${tag}.json`,JSON.stringify(report,null,2))
  console.log(JSON.stringify(report))
  expect(errors).toEqual([])
})
