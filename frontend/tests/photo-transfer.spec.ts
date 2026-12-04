import { expect, test } from '@playwright/test'
import { readFileSync } from 'node:fs'

const root=new URL('../../',import.meta.url)
const code=readFileSync(new URL('data/tls/pairing.txt',root),'utf8').trim()

test('a paired display phone shows the same photo and aligned optional tag',async ({page})=>{
  await page.goto(`/display#pair=${code}`)
  const photo=page.locator('#display-photo')
  await expect(photo).toBeVisible()
  const tag=page.locator('#display-tag')
  await expect(tag).toBeHidden()
  await page.getByRole('button',{name:'显示辅助标记'}).click()
  await expect(tag).toBeVisible()
  const p=(await photo.boundingBox())!, t=(await tag.boundingBox())!
  expect(t.width/p.width).toBeCloseTo(.5,2)
  expect((t.y-p.y-p.height)/p.width).toBeCloseTo(.04,2)
  expect((t.x+t.width*.5)-(p.x+p.width*.5)).toBeCloseTo(0,0)
})

test('live camera fixture lifts the projected photo and throws particles into an actual Gaussian scene',async ({page},testInfo)=>{
  test.skip(testInfo.project.name !== 'chrome-mac','The simulated canvas capture input is available in desktop Chrome.')
  const errors:string[]=[]
  page.on('pageerror',error=>errors.push(error.message))
  await page.addInitScript(()=>{
    Object.defineProperty(navigator.mediaDevices,'getUserMedia',{value:async ()=>{
      const { photo, tag, helper }=(window as any).photoFeed
      const canvas=document.createElement('canvas')
      canvas.width=960; canvas.height=540
      const ctx=canvas.getContext('2d')!
      const img=new Image(), marker=new Image()
      img.src=photo
      marker.src=tag
      await Promise.all([img.decode(),marker.decode()])
      const w=322,h=w*img.naturalHeight/img.naturalWidth,x=240,y=74
      const draw=()=>{
        ctx.fillStyle='#5f687d'; ctx.fillRect(0,0,960,540)
        ctx.fillStyle='#1c2229'; ctx.fillRect(x-21,y-19,w+42,h+218)
        ctx.drawImage(img,x,y,w,h)
        if ((window as any).photoFeed.helper)
          ctx.drawImage(marker,x+w*.25,y+h+w*.04,w*.5,w*.5)
        ctx.fillStyle=helper ? '#2d3540' : '#384354'; ctx.fillRect(815,90,80,380)
      }
      draw()
      const stream=canvas.captureStream(30)
      const timer=setInterval(draw,33)
      const track=stream.getVideoTracks()[0],stop=track.stop.bind(track)
      track.stop=()=>{ clearInterval(timer); stop() }
      return stream
    }})
  })
  await page.goto(`/#pair=${code}`)
  await expect(page.locator('#connection')).toHaveAttribute('data-link-state','online')
  const scene=(await (await page.request.get('/api/scenes')).json()).find((item:{demo:boolean})=>item.demo)
  await page.evaluate(photo=>{
    ;(window as any).photoFeed={photo,tag:'/markers/aruco-61.svg',helper:false}
  },scene.assets['photo.jpg'])
  await page.getByRole('button',{name:'三维预览',exact:true}).click()
  await expect(page.locator('#open-ar')).toBeEnabled({timeout:50_000})
  await page.getByRole('button',{name:'双机拍摄'}).click()
  await expect(page.getByRole('link',{name:'用本机展示'})).toHaveAttribute('href',new RegExp(`/display\\?scene=${scene.id}$`))
  await page.getByRole('button',{name:'用本机拍摄'}).click()

  const diagnostics=()=>page.evaluate(()=>(window as any).spatialDiagnostics())
  await expect.poll(async ()=>(await diagnostics()).photoTransfer?.photoLocked,{timeout:30_000}).toBe(true)
  expect((await diagnostics()).tracking.naturalInliers).toBeGreaterThanOrEqual(13)
  // The exact photo is identified with no auxiliary tag. Then verify the companion tag path.
  await page.evaluate(()=>{ (window as any).photoFeed.helper=true })
  await expect.poll(async ()=>(await diagnostics()).tracking.naturalInliers).toBe('unavailable')
  await expect.poll(async ()=>(await diagnostics()).photoTransfer?.photoLocked).toBe(true)

  await page.getByRole('button',{name:'开始录制'}).click()
  const region=(await page.locator('#gl').boundingBox())!
  await page.mouse.click(region.width*.52,region.height*.35)
  await expect.poll(async ()=>(await diagnostics()).photoTransfer?.phase).toBe('held')
  expect((await diagnostics()).photoTransfer.particles).toBe(19872)
  await page.screenshot({path: new URL('logs/photo-transfer-held.png',root).pathname})
  await page.mouse.click(region.width*.73,region.height*.52)
  await expect.poll(async ()=>(await diagnostics()).photoTransfer?.phase).toBe('placed')
  const data=await diagnostics()
  expect(data.rendering.activeSplats).toBeGreaterThan(1000)
  expect(data.rendering.shaderError).toBe(false)
  expect(errors).toEqual([])
  await page.screenshot({path: new URL('logs/photo-transfer-placed.png',root).pathname})
  await page.getByRole('button',{name:'停止录制'}).click()
  await expect(page.getByRole('heading',{name:'录制完成'})).toBeVisible()
  const [download]=await Promise.all([
    page.waitForEvent('download'), page.getByRole('link',{name:'下载',exact:true}).click(),
  ])
  const ext=download.suggestedFilename().split('.').at(-1)
  await download.saveAs(new URL(`logs/photo-transfer-record.${ext}`,root).pathname)
  expect((await diagnostics()).record.lastBytes).toBeGreaterThan(10000)
  await page.getByRole('button',{name:'关闭',exact:true}).click()
  await page.getByRole('button',{name:'重置锚点'}).click()
  await expect.poll(async ()=>(await diagnostics()).photoTransfer?.phase).toBe('ready')
})
