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
test(`camera-only photo AR renders and records separately from an ordinary photo (${useWorker ? 'worker' : 'main'})`,async ({page},testInfo)=>{
  test.skip(testInfo.project.name !== 'chrome-mac','The simulated canvas capture input is available in desktop Chrome.')
  const errors:string[]=[]
  page.on('pageerror',error=>errors.push(error.message))
  await page.addInitScript(({ useWorker })=>{
    if (!useWorker) {
      const NativeWorker = window.Worker
      window.Worker = class extends NativeWorker {
        constructor(url: string | URL, options?: WorkerOptions) {
          if (String(url).includes('marker.worker')) throw new DOMException('Test disables the vision Worker','SecurityError')
          super(url,options)
        }
      }
    }
    Object.defineProperty(navigator.mediaDevices,'getUserMedia',{value:async ()=>{
      const photo=(window as any).photoFeed
      const canvas=document.createElement('canvas')
      canvas.width=960; canvas.height=540
      const ctx=canvas.getContext('2d')!
      const img=new Image()
      img.src=photo
      await img.decode()
      const w=322,h=w*img.naturalHeight/img.naturalWidth,x=240,y=74
      const draw=()=>{
        ctx.fillStyle='#5f687d'; ctx.fillRect(0,0,960,540)
        if (!(window as any).sourcePhotoHidden) {
          ctx.fillStyle='#1c2229'; ctx.fillRect(x-21,y-19,w+42,h+218)
          ctx.drawImage(img,x,y,w,h)
        }
        ctx.fillStyle='#384354'; ctx.fillRect(815,90,80,380)
      }
      draw()
      const stream=canvas.captureStream(30)
      const timer=setInterval(draw,33)
      const track=stream.getVideoTracks()[0],stop=track.stop.bind(track)
      track.stop=()=>{ clearInterval(timer); stop() }
      return stream
    }})
  },{ useWorker })
  await page.goto(`/#pair=${code}`)
  await expect(page.locator('#connection')).toHaveAttribute('data-link-state','online')
  const scene=(await (await page.request.get('/api/scenes')).json()).find((item:{demo:boolean})=>item.demo)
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

  const rawPhoto=()=>page.locator('#camera').evaluate(video=>{
    const canvas=document.createElement('canvas')
    canvas.width=canvas.height=1
    const ctx=canvas.getContext('2d')!
    ctx.drawImage(video as HTMLVideoElement,390,135,1,1,0,0,1,1)
    return Array.from(ctx.getImageData(0,0,1,1).data)
  })
  const original=await rawPhoto()
  await page.getByRole('button',{name:'开始录制'}).click()
  const region=(await page.locator('#gl').boundingBox())!
  const scale=Math.max(region.width/960,region.height/540)
  const checkPhoto=()=>page.screenshot({clip:{
    x:Math.round(region.x+(region.width-960*scale)/2+390*scale),
    y:Math.round(region.y+(region.height-540*scale)/2+135*scale),width:5,height:5,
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
  await page.mouse.click(region.width*(useWorker ? .52 : .85),region.height*.35)
  await expect.poll(async ()=>(await diagnostics()).photoTransfer?.phase).toBe('held')
  expect((await diagnostics()).photoTransfer.particles).toBe(19872)
  if (useWorker) {
    expect(await rawPhoto()).toEqual(original)
    expect(await checkPhoto()).toEqual(displayedOriginal)
    await page.screenshot({path: new URL('logs/photo-transfer-held.png',root).pathname})
    await removeSource()
  }
  await page.mouse.click(region.width*.73,region.height*.52)
  await expect.poll(async ()=>(await diagnostics()).photoTransfer?.phase).toBe('placed')
  await expect.poll(async ()=>(await diagnostics()).rendering.activeSplats).toBeGreaterThan(1000)
  const data=await diagnostics()
  expect(data.rendering.shaderError).toBe(false)
  expect(data.photoTransfer.depth.destination).toBeGreaterThan(data.photoTransfer.depth.photo*2.6)
  expect(errors).toEqual([])
  if (useWorker) await page.screenshot({path: new URL('logs/photo-transfer-placed.png',root).pathname})
  await page.getByRole('button',{name:'停止录制'}).click()
  await expect(page.getByRole('heading',{name:'录制完成'})).toBeVisible()
  const [download]=await Promise.all([
    page.waitForEvent('download'), page.getByRole('link',{name:'下载',exact:true}).click(),
  ])
  const ext=download.suggestedFilename().split('.').at(-1)
  if (useWorker) await download.saveAs(new URL(`logs/photo-transfer-record.${ext}`,root).pathname)
  expect((await diagnostics()).record.lastBytes).toBeGreaterThan(10000)
  await page.getByRole('button',{name:'关闭',exact:true}).click()
  await page.getByRole('button',{name:'重置锚点'}).click()
  await expect.poll(async ()=>(await diagnostics()).photoTransfer?.phase).toBe('ready')
  await expect(page.locator('#tracking-status')).toHaveText('寻找展示照片')
  await page.evaluate(()=>{ (window as any).sourcePhotoHidden=false })
  await expect(page.locator('#tracking-status')).toHaveText('照片已识别')
})
}
