import { expect, test } from '@playwright/test'
import { readFileSync } from 'node:fs'

const root=new URL('../../',import.meta.url)
const code=readFileSync(new URL('data/tls/pairing.txt',root),'utf8').trim()

test('the optional display page shows the original without camera or AR controls',async ({page})=>{
  await page.goto(`/display#pair=${code}`)
  await expect(page.locator('#display-photo')).toBeVisible()
  await expect(page.locator('#display-content img')).toHaveCount(1)
  await expect(page.locator('#camera')).toBeHidden()
  await expect(page.getByRole('button',{name:'开启 AR',exact:true})).toHaveCount(0)
})

for (const useWorker of [true,false]) {
test(`camera-only photo AR renders over an ordinary photo without recording or hand matting (${useWorker ? 'worker' : 'main'})`,async ({page},testInfo)=>{
  test.skip(testInfo.project.name !== 'chrome-mac','The simulated canvas capture input is available in desktop Chrome.')
  if (useWorker) await page.setViewportSize({width:440,height:956})
  const photoSample=useWorker ? {x:438,y:170} : {x:390,y:135}
  const errors:string[]=[]
  page.on('pageerror',error=>errors.push(error.message))
  await page.addInitScript(({ useWorker })=>{
    const handOutline=[
      [480,224],[452,202],[438,176],[427,162],[415,158],
      [457,162],[449,135],[445,117],[443,104],
      [475,153],[474,121],[473,102],[472,88],
      [494,155],[498,130],[500,115],[503,101],
      [514,168],[524,147],[532,133],[537,120],
    ].map(([x,y])=>[x,y+55])
    Object.defineProperty(DeviceOrientationEvent,'requestPermission',{value:async ()=>{
      ;(window as any).orientationRequests=((window as any).orientationRequests ?? 0)+1
      return useWorker ? 'granted' : 'denied'
    }})
    const NativeWorker = window.Worker
    window.Worker = class extends NativeWorker {
      constructor(url: string | URL, options?: WorkerOptions) {
        if (!useWorker && /(?:marker|camera-motion)\.worker/.test(String(url))) throw new DOMException('Test disables the vision Worker','SecurityError')
        super(url,options)
        if (useWorker && String(url).includes('hand.worker')) {
          // Use stationary landmarks to exercise the real pinch detector and subsequent rendering.
          this.postMessage=({time}:{time:number})=>{
            const x=.56,y=.37
            const landmarks=Array.from({length:21},()=>({x,y,z:0,visibility:1}))
            landmarks[0].y+=.08
            landmarks[5].x-=.036
            landmarks[17].x+=.036
            const offset=(window as any).fingersPinched ? .002 : .046
            landmarks[4].x-=offset
            landmarks[8].x+=offset
            const foreground=(window as any).foregroundHand
            const poses=foreground ? [handOutline.map(([x,y])=>({x:x/960,y:y/540,z:0,visibility:1}))]
              : (window as any).removeHand ? [] : [landmarks]
            const handedness=poses.map(()=>[{categoryName:'Right',displayName:'Right',score:1,index:0}])
            queueMicrotask(()=>this.dispatchEvent(new MessageEvent('message',{data:{
              type:'result',time,elapsed:1,result:{landmarks:poses,handedness},
            }})))
          }
        }
      }
    }
    Object.defineProperty(navigator.mediaDevices,'getUserMedia',{value:async (constraints: MediaStreamConstraints)=>{
      ;(window as any).cameraConstraints=constraints.video
      const photo=(window as any).photoFeed
      const canvas=document.createElement('canvas')
      canvas.width=960; canvas.height=540
      const ctx=canvas.getContext('2d')!
      const img=new Image()
      img.src=photo
      await img.decode()
      const wall=document.createElement('canvas')
      wall.width=960; wall.height=540
      const wallContext=wall.getContext('2d')!
      wallContext.fillStyle='#5f687d'; wallContext.fillRect(0,0,960,540)
      for (let y=14;y<525;y+=34) {
        for (let x=14;x<945;x+=39) {
          wallContext.fillStyle=`hsl(${(x*17+y*11)%360} 22% ${24+(x*y)%37}%)`
          wallContext.fillRect(x+(y*11)%19,y+(x*7)%16,12+x%9,11+y%7)
        }
      }
      const w=useWorker ? 205 : 322, h=w*img.naturalHeight/img.naturalWidth
      const x=useWorker ? 380 : 240, y=useWorker ? 132 : 74
      const draw=()=>{
        const progress=(window as any).moveAt === undefined ? 0 : Math.min(1,(performance.now()-(window as any).moveAt)/1200)
        const zoom=1+.115*progress
        ctx.fillStyle='#5f687d'; ctx.fillRect(0,0,960,540)
        ctx.drawImage(wall,480*(1-zoom)-35*progress,270*(1-zoom),960*zoom,540*zoom)
        if (!(window as any).sourcePhotoHidden) {
          ctx.fillStyle='#1c2229'; ctx.fillRect(x-21,y-19,w+42,h+218)
          ctx.drawImage(img,x,y,w,h)
        }
        ctx.fillStyle='#384354'; ctx.fillRect(815,90,80,380)
        if ((window as any).foregroundHand) {
          ctx.fillStyle=ctx.strokeStyle='#ed9d71'
          ctx.lineWidth=18
          ctx.lineCap='round'
          for (const start of [1,5,9,13,17]) {
            ctx.beginPath()
            ctx.moveTo(...handOutline[start] as [number,number])
            for (const joint of handOutline.slice(start+1,start+4)) ctx.lineTo(...joint as [number,number])
            ctx.stroke()
          }
          ctx.beginPath()
          ctx.ellipse(483,247,33,34,-.25,0,2*Math.PI)
          ctx.fill()
        }
      }
      draw()
      const stream=canvas.captureStream(30)
      const timer=setInterval(draw,33)
      const track=stream.getVideoTracks()[0],stop=track.stop.bind(track)
      track.stop=()=>{ clearInterval(timer); stop() }
      return stream
    }})
  },{ useWorker })
  // SPATIAL_WEBGPU=1 runs the same checks on the opt-in WebGPU renderer, SPATIAL_WEBGPU=gpu-sort with GPU sorting.
  const webgpu=process.env.SPATIAL_WEBGPU
  await page.goto(`/${webgpu ? webgpu === 'gpu-sort' ? '?webgpu=gpu-sort' : '?webgpu' : ''}#pair=${code}`)
  await expect(page.locator('#connection')).toHaveAttribute('data-link-state','online')
  const scene=(await (await page.request.get('/api/scenes')).json()).find((item:{demo:boolean})=>item.demo)
  expect(scene.metadata.roam_gaussians).toBeGreaterThan(1000)
  await page.evaluate(photo=>{
    ;(window as any).photoFeed=photo
  },scene.assets['photo.jpg'])
  await page.getByRole('button',{name:'三维预览',exact:true}).click()
  await expect(page.locator('#open-ar')).toBeEnabled({timeout:50_000})
  await expect(page.getByRole('button',{name:'开启 AR',exact:true})).toHaveCount(1)
  await page.getByRole('button',{name:'开启 AR',exact:true}).click()
  await expect(page.getByRole('button',{name:'放置并展开',exact:true})).toHaveCount(0)
  await expect(page.locator('#preview-matte')).toBeHidden()

  const diagnostics=()=>page.evaluate(()=>(window as any).spatialDiagnostics())
  await expect.poll(async ()=>(await diagnostics()).photoTransfer?.photoLocked,{timeout:30_000}).toBe(true)
  const tracking=(await diagnostics()).tracking
  expect(tracking.mode).toBe('Photo transfer')
  expect(tracking.execution).toBe(useWorker ? 'worker' : 'main')
  // The camera is first requested before photo mode applies its 720p setting.
  await expect.poll(()=>page.evaluate(()=>(window as any).cameraConstraints.width.ideal)).toBe(1280)
  expect(await page.evaluate(()=>(window as any).orientationRequests)).toBe(1)
  const rotate=(alpha: number, beta: number)=>page.evaluate(({alpha,beta})=>{
    window.dispatchEvent(new DeviceOrientationEvent('deviceorientation',{alpha,beta,gamma:0}))
  },{alpha,beta})
  if (useWorker) await rotate(15,82)

  const rawCamera=(point: {x:number;y:number})=>page.locator('#camera').evaluate((video,sample)=>{
    const canvas=document.createElement('canvas')
    canvas.width=canvas.height=1
    const ctx=canvas.getContext('2d')!
    ctx.drawImage(video as HTMLVideoElement,sample.x,sample.y,1,1,0,0,1,1)
    return Array.from(ctx.getImageData(0,0,1,1).data)
  },point)
  const rawPhoto=()=>rawCamera(photoSample)
  const original=await rawPhoto()
  await expect(page.getByRole('button',{name:'开始录制'})).toHaveCount(0)
  // Photo AR shows only the camera and the scene: no title, status, hints, buttons or debug toggle.
  for (const selector of ['.studio-head','.studio-status','#ar-controls','#tracking-status','#stage-message','#debug-toggle','#close-studio'])
    await expect(page.locator(selector)).toBeHidden()
  const region=(await page.locator('#gl').boundingBox())!
  const scale=Math.max(region.width/960,region.height/540)
  const checkPhoto=()=>page.screenshot({clip:{
    x:Math.round(region.x+(region.width-960*scale)/2+photoSample.x*scale),
    y:Math.round(region.y+(region.height-540*scale)/2+photoSample.y*scale),width:5,height:5,
  }})
  const displayedOriginal=await checkPhoto()
  const removeSource=async ()=>{
    await page.evaluate(()=>{ (window as any).sourcePhotoHidden=true })
    await expect.poll(rawPhoto).not.toEqual(original)
    // Exceed the old photo tracking timeout before triggering the next interaction.
    await page.waitForTimeout(1100)
    expect((await diagnostics()).photoTransfer.photoLocked).toBe(true)
  }
  if (!useWorker) await removeSource()
  // SPATIAL_CAPTURE_ANIMATION=1 saves frames of the smoke gather and the splat-in for visual review.
  const capture=useWorker && process.env.SPATIAL_CAPTURE_ANIMATION === '1'
  const frames=async (prefix: string, times: number[])=>{
    const started=Date.now()
    for (const time of times) {
      await page.waitForTimeout(Math.max(0,time-(Date.now()-started)))
      await page.screenshot({path:new URL(`logs/${prefix}-${time}.png`,root).pathname})
    }
  }
  if (useWorker) await page.evaluate(()=>{ (window as any).fingersPinched=true })
  else await page.mouse.click(region.width*.85,region.height*.35)
  if (capture) await frames('anim-gather',[350,800,1250,1700])
  await expect.poll(async ()=>(await diagnostics()).photoTransfer?.phase).toBe('held')
  expect((await diagnostics()).photoTransfer.particles).toBe(19872)
  if (useWorker) {
    expect(await rawPhoto()).toEqual(original)
    // The photo stays uncovered once its particles have left; before the pinch it carried a faint shimmer.
    const average=(png: Buffer)=>page.evaluate(async bytes=>{
      const img=new Image(); img.src='data:image/png;base64,'+bytes; await img.decode()
      const ctx=document.createElement('canvas').getContext('2d')!; ctx.canvas.width=img.width; ctx.canvas.height=img.height
      ctx.drawImage(img,0,0)
      const data=ctx.getImageData(0,0,img.width,img.height).data, sum=[0,0,0]
      for (let i=0;i<data.length;i+=4) for (let c=0;c<3;c++) sum[c]+=data[i+c]
      return sum.map(value=>value/(data.length/4))
    },png.toString('base64'))
    const [held,before]=[await average(await checkPhoto()),await average(displayedOriginal)]
    expect(held.reduce((sum,value,i)=>sum+Math.abs(value-before[i]),0)).toBeLessThan(30)
    await page.screenshot({path: new URL('logs/photo-transfer-held.png',root).pathname})
    await removeSource()
  }
  const clip=(fractionTop: number,fractionHeight: number)=>page.screenshot({clip:{
    x:Math.round(region.x+region.width*.03),y:Math.round(region.y+region.height*fractionTop),
    width:Math.round(region.width*.9),height:Math.round(region.height*fractionHeight),
  }})
  const beforeModel=await clip(.25,.48)
  const roomCorner=()=>page.screenshot({clip:{x:Math.round(region.x+region.width*.025),
    y:Math.round(region.y+region.height*.87),width:9,height:9}})
  const roomBefore=await roomCorner()
  if (useWorker) await page.evaluate(()=>{ (window as any).fingersPinched=false })
  else await page.mouse.click(region.width*.73,region.height*.52)
  if (capture) await frames('anim-splat',[400,1200,1900,2600,3300])
  await expect.poll(async ()=>(await diagnostics()).photoTransfer?.phase).toBe('placed')
  await expect.poll(async ()=>(await diagnostics()).rendering.asset,{timeout:60_000}).toBe('original')
  await expect.poll(async ()=>(await diagnostics()).rendering.activeSplats,{timeout:30_000}).toBeGreaterThanOrEqual(1179648)
  // Desktop Chrome has WebGPU; with it opted in, PlayCanvas draws the splats and Spark's sorter is idle.
  const gpuSort=!!webgpu
  await expect.poll(async ()=>(await diagnostics()).rendering.splatRenderer,{timeout:30_000})
    .toBe(!webgpu ? 'webgl' : webgpu === 'gpu-sort' ? 'webgpu-gpu-sort' : 'webgpu-cpu-sort')
  if (useWorker) {
    await page.evaluate(()=>{ (window as any).removeHand=true })
    await expect.poll(async ()=>(await diagnostics()).hand.handedness).toBe('unavailable')
  }
  const data=await diagnostics()
  await expect.poll(async ()=>(await diagnostics()).photoTransfer.roamSupport.ready).toBe(true)
  // The support layer is drawn from placement, under the scene, so stepping in does not stall on its first draw.
  expect((await diagnostics()).photoTransfer.roamSupport.active).toBe(true)
  expect(data.rendering.shaderError).toBe(false)
  expect(data.rendering.lodEnabled).toBe(false)
  expect((await diagnostics()).photoTransfer.solid).toBe(true)
  // The governor picks a resolution level for this machine; moving is never sharper than holding still.
  expect(data.photoTransfer.resolution.still).toBeGreaterThanOrEqual(.5)
  expect(data.photoTransfer.resolution.moving).toBeLessThanOrEqual(data.photoTransfer.resolution.still)
  const anchor=data.photoTransfer.position
  expect(anchor).toHaveLength(3)
  const sceneOpened=await clip(.25,.48)
  const covered=await page.evaluate(async ({before,after})=>{
    const canvas=document.createElement('canvas')
    const context=canvas.getContext('2d')!
    const rgba=async (src:string)=>{
      const img=new Image()
      img.src='data:image/png;base64,'+src
      await img.decode()
      canvas.width=img.width; canvas.height=img.height
      context.drawImage(img,0,0)
      return context.getImageData(0,0,img.width,img.height).data
    }
    const first=await rgba(before),second=await rgba(after)
    let changed=0
    for (let i=0;i<first.length;i+=4) {
      if (Math.abs(first[i]-second[i])+Math.abs(first[i+1]-second[i+1])+Math.abs(first[i+2]-second[i+2])>20) changed++
    }
    return changed/(first.length/4)
  },{before:beforeModel.toString('base64'),after:sceneOpened.toString('base64')})
  expect(covered).toBeGreaterThan(.19)
  expect(await roomCorner()).toEqual(roomBefore)
  expect(errors).toEqual([])
  if (useWorker) {
    await page.screenshot({path: new URL('logs/photo-roam-placed.png',root).pathname})
    await rotate(22,78)
    await expect.poll(async ()=>(await diagnostics()).tracking.quaternion).not.toEqual(data.tracking.quaternion)
    if (!gpuSort) await expect.poll(async ()=>(await diagnostics()).rendering.depthSortRequests).toBeGreaterThan(data.rendering.depthSortRequests)
    expect(await clip(.25,.48)).not.toEqual(sceneOpened)
    expect((await diagnostics()).photoTransfer.position).toEqual(anchor)
    // A large turn is followed in full: the scene stays fixed in the room instead of turning with the phone.
    await rotate(135,82)
    await expect.poll(async ()=>(await diagnostics()).photoTransfer.viewLock.angle).toBeGreaterThan(1.9)
    expect((await diagnostics()).photoTransfer.viewLock.clamped).toBe(false)
    expect((await diagnostics()).photoTransfer.position).toEqual(anchor)
    await rotate(15,82)
  }
  await expect.poll(async ()=>(await diagnostics()).photoTransfer.motionFrames).toBeGreaterThan(1)
  expect((await diagnostics()).photoTransfer.motionExecution).toBe(useWorker ? 'worker' : 'main')
  await page.waitForTimeout(240)
  const sortsBeforeMove=(await diagnostics()).rendering.depthSortRequests
  await page.evaluate(()=>{ (window as any).moveAt=performance.now() })
  await expect.poll(async ()=>Math.hypot(...(await diagnostics()).photoTransfer.cameraOffset)).toBeGreaterThan(.095)
  // Approaching the wall walks the rendered camera into the scene.
  await expect.poll(async ()=>(await diagnostics()).photoTransfer.viewLock.progress).toBeGreaterThan(.05)
  expect((await diagnostics()).photoTransfer.position).toEqual(anchor)
  await expect.poll(async ()=>(await diagnostics()).photoTransfer.roamSupport.active).toBe(true)
  await expect.poll(async ()=>(await diagnostics()).rendering.activeSplats).toBe(1179648+scene.metadata.roam_gaussians)
  if (!gpuSort) expect((await diagnostics()).rendering.depthSortRequests).toBeLessThanOrEqual(sortsBeforeMove+1)
  await page.waitForFunction(()=>performance.now()-(window as any).moveAt>1450)
  expect(await clip(.25,.48)).not.toEqual(sceneOpened)
  // Full resolution returns once the view holds still.
  const palm={x:480,y:245}
  const cameraPoint=(point: {x:number;y:number})=>({
    x:region.x+(region.width-960*scale)/2+point.x*scale,
    y:region.y+(region.height-540*scale)/2+point.y*scale,
  })
  if (useWorker) {
    const compositePixel=async (point: {x:number;y:number})=>{
      const position=cameraPoint(point)
      const png=await page.screenshot({clip:{x:Math.round(position.x),y:Math.round(position.y),width:1,height:1}})
      return page.evaluate(async bytes=>{
        const img=new Image()
        img.src='data:image/png;base64,'+bytes
        await img.decode()
        const ctx=document.createElement('canvas').getContext('2d')!
        ctx.drawImage(img,0,0)
        return Array.from(ctx.getImageData(0,0,1,1).data)
      },png.toString('base64'))
    }
    const unobstructed=await rawCamera(palm)
    expect(await compositePixel(palm)).not.toEqual(unobstructed)
    await page.evaluate(()=>{ (window as any).foregroundHand=true })
    await expect.poll(()=>rawCamera(palm)).not.toEqual(unobstructed)
    // Once placed, hand detection pauses and the scene is drawn over the filmed hand, without matting.
    await page.waitForTimeout(600)
    expect((await diagnostics()).hand.handedness).toBe('unavailable')
    const near=(a: number[], b: number[])=>a.slice(0,3).reduce((sum,value,i)=>sum+Math.abs(value-b[i]),0)<36
    expect(near(await compositePixel(palm),await rawCamera(palm))).toBe(false)
    await page.evaluate(()=>{
      ;(window as any).foregroundHand=false
      ;(window as any).removeHand=true
    })
  }
  // A long press finds the photo again.
  const middle=(await page.locator('#gl').boundingBox())!
  await page.mouse.move(middle.x+middle.width*.5,middle.y+middle.height*.6)
  await page.mouse.down()
  await page.waitForTimeout(800)
  await page.mouse.up()
  await expect.poll(async ()=>(await diagnostics()).photoTransfer?.phase).toBe('ready')
  expect((await diagnostics()).photoTransfer.roamSupport.active).toBe(false)
  if (useWorker) {
    // After the reset the pinch is possible again, so hand detection resumes.
    await page.evaluate(()=>{ (window as any).removeHand=false })
    await expect.poll(async ()=>(await diagnostics()).hand.handedness).toBe('Right')
  }
  await expect(page.locator('#tracking-status')).toHaveText('寻找展示照片')
  await page.evaluate(()=>{ (window as any).sourcePhotoHidden=false })
  await expect(page.locator('#tracking-status')).toHaveText('照片已识别')
  // The system back gesture leaves AR for the 3D preview.
  await page.goBack()
  await expect(page.getByRole('button',{name:'开启 AR',exact:true})).toBeVisible()
})
}
