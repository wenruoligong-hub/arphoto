import { expect, test, type Page } from '@playwright/test'
import { readFileSync, writeFileSync, existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const root = new URL('../../',import.meta.url)
const code = readFileSync(new URL('data/tls/pairing.txt', root),'utf8').trim()
const diagnostics = (page: Page) => page.evaluate(() => (window as any).spatialDiagnostics())
const output = (path: string) => fileURLToPath(new URL(`logs/${path}`, root))

test.afterEach(async ({ page }, testInfo) => {
  if (testInfo.status === testInfo.expectedStatus || page.isClosed()) return
  const data = await diagnostics(page).catch(() => null)
  if (data) await testInfo.attach('diagnostics.json', { body:JSON.stringify(data,null,2), contentType:'application/json' })
})

async function paired(page: Page, path = '/') {
  await page.goto(`${path}#pair=${code}`)
  await expect(page.locator('#connection')).toHaveAttribute('data-link-state','online')
  await expect.poll(async () => {
    const response = await page.request.get('/api/scenes')
    return (await response.json()).some((scene: { demo: boolean }) => scene.demo)
  }, { timeout: 70_000 }).toBe(true)
}

async function demo(page: Page) {
  await page.getByRole('button', { name: '三维预览', exact: true }).click()
  await expect.poll(async () => (await diagnostics(page)).rendering?.sampledNonTransparent,
    { timeout: 50_000 }).toBe(true)
}

test('pair, responsive home, real compressed PLY, drag parallax, marker and diagnostics', async ({ page }, testInfo) => {
  const errors: string[] = []
  page.on('pageerror', error => errors.push(error.message))
  await paired(page)
  await expect(page.getByRole('heading',{ name:'创建空间照片' })).toBeVisible()
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBeTruthy()
  await page.screenshot({ path: output(`${testInfo.project.name}-home.png`),fullPage:true })
  await demo(page)
  await page.waitForTimeout(1600)
  const before = await page.locator('#gl').screenshot()
  const rect = (await page.locator('#gl').boundingBox())!
  await page.mouse.move(rect.width*.42,rect.height*.52)
  await page.mouse.down()
  await page.mouse.move(rect.width*.51,rect.height*.56,{ steps:5 })
  await page.mouse.up()
  await page.waitForTimeout(800)
  const after = await page.locator('#gl').screenshot()
  expect(after.equals(before)).toBe(false)
  const data = await diagnostics(page)
  expect(data.rendering.shaderError).toBe(false)
  expect(data.rendering.sourceSplats).toBe(1179648)
  expect(data.rendering.asset).toBe('detail')
  expect(data.rendering.lodEnabled).toBe(false)
  expect(data.rendering.activeSplats).toBeGreaterThan(1100000)
  expect(data.webgl).toContain('WebGL 2')
  writeFileSync(output(`${testInfo.project.name}-preview.json`),JSON.stringify(data,null,2))
  await page.screenshot({ path: output(`${testInfo.project.name}-preview.png`) })
  await page.getByRole('button',{ name:'退出预览' }).click()
  await expect(page.getByRole('link',{ name:'定位卡',exact:true })).toHaveCount(0)
  await page.getByRole('link',{ name:'诊断',exact:true }).click()
  await expect(page.getByRole('heading',{ name:'设备诊断' })).toBeVisible()
  const [download] = await Promise.all([page.waitForEvent('download'), page.getByRole('button',{ name:'导出 JSON',exact:true }).first().click()])
  expect(download.suggestedFilename()).toMatch(/\.json$/)
  expect(errors).toEqual([])
})

test('denied camera permission keeps the real 3D preview usable', async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator.mediaDevices,'getUserMedia',{ value: async () => {
      throw new DOMException('Camera permission denied for this test','NotAllowedError')
    } })
  })
  await paired(page)
  await demo(page)
  await page.getByRole('button',{ name:'开启 AR',exact:true }).click()
  await expect(page.locator('#camera-error-text')).toContainText('摄像头权限被拒绝')
  await page.getByRole('button',{ name:'返回预览' }).click()
  await expect(page.getByRole('button',{ name:'开启 AR',exact:true })).toBeEnabled()
})

test('uncompressed original PLY and restoring a lost WebGL context', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== 'chrome-mac', 'WebKit cannot reliably force restore through the developer extension')
  await paired(page)
  await demo(page)
  await page.getByRole('button',{name:'调试面板'}).click()
  await page.getByRole('button',{ name:'加载原始 PLY' }).click()
  await expect.poll(async () => (await diagnostics(page)).rendering?.sampledNonTransparent, { timeout:65_000 }).toBe(true)
  expect((await diagnostics(page)).rendering.sourceSplats).toBe(1179648)
  expect((await diagnostics(page)).rendering.asset).toBe('original')
  const extension = await page.evaluate(() => {
    const canvas = document.getElementById('gl') as HTMLCanvasElement
    const ext = canvas.getContext('webgl2')?.getExtension('WEBGL_lose_context')
    if (!ext) return false
    ext.loseContext()
    setTimeout(() => ext.restoreContext(),900)
    return true
  })
  expect(extension).toBe(true)
  await expect.poll(async () => (await diagnostics(page)).rendering?.contextLost).toBe(true)
  await expect.poll(async () => {
    const { rendering } = await diagnostics(page)
    return rendering?.contextLosses === 1 && rendering?.firstFrame && !rendering?.contextLost
  },{ timeout:65_000 }).toBe(true)
})

test('real upload, queue stages, generated asset, cache, and scene deletion', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== 'chrome-mac', 'The same Mac reconstruction queue is covered once')
  await paired(page)
  const source = readFileSync(new URL('data/cache/demo.jpg',root))
  // JPEG metadata appended past EOI produces a distinct content hash with the same public photo.
  const bytes = Buffer.concat([source,Buffer.from(`Spatial Photo browser integration fixture ${Date.now()}\n`)])
  const payload = { name:'Spatial integration fixture.jpg', mimeType:'image/jpeg', buffer:bytes }
  const reply = page.waitForResponse(response => response.url().endsWith('/api/jobs') && response.request().method()==='POST')
  await page.locator('#photo-input').setInputFiles(payload)
  const job = await (await reply).json()
  expect(job.stage).toBe('queued')
  const stage = page.locator('#job-stage')
  await expect(stage).toContainText(/等待 Mac|校正照片|加载 Apple SHARP|正在推理|正在导出|正在生成/)
  await expect(page.getByRole('button',{ name:'查看三维结果' })).toBeVisible({ timeout:90_000 })
  await expect(stage).toContainText('高斯')
  await page.getByRole('button',{ name:'查看三维结果' }).click()
  await expect.poll(async () => (await diagnostics(page)).rendering?.sampledNonTransparent, { timeout:50_000 }).toBe(true)
  await page.getByRole('button',{name:'退出预览'}).click()
  const cached = page.waitForResponse(response => response.url().endsWith('/api/jobs') && response.request().method()==='POST')
  await page.locator('#photo-input').setInputFiles(payload)
  const copy = await (await cached).json()
  expect(copy.cached).toBe(true)
  expect(copy.id).toBe(job.id)
  const removed = await page.request.delete(`/api/scenes/${job.id}`)
  expect(removed.status()).toBe(204)
  expect((await page.request.get(`/api/scenes/${job.id}/asset/original.ply`)).status()).toBe(404)
})

test('test camera video drives real marker, MediaPipe, GPU interaction and composite recording', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name === 'webkit-mobile-layout', 'Playwright WebKit rejects the synthetic camera stream.')
  const longRun = process.env.SPATIAL_TEST_ENDURANCE === '1' && testInfo.project.name === 'chrome-mac'
  if (longRun) test.setTimeout(690_000)
  const prefix = testInfo.project.name === 'chrome-mac' ? 'chrome' : 'webkit'
  const handPath = new URL('data/cache/mediapipe-thumb-up.jpg',root)
  expect(existsSync(handPath)).toBe(true)
  const handURL = `data:image/jpeg;base64,${readFileSync(handPath).toString('base64')}`
  const targetPath = new URL('frontend/public/demo/lake.webp',root)
  const naturalURL = `data:image/webp;base64,${readFileSync(targetPath).toString('base64')}`
  await page.addInitScript(({ handURL, naturalURL }) => {
    const fixture = { marker: true, natural: false, x: 0, angle: 0, streams: 0, hand: true }
    Object.defineProperty(window,'spatialTestFeed',{ value: fixture })
    Object.defineProperty(navigator.mediaDevices,'getUserMedia',{ value: async () => {
      fixture.streams++
      const canvas = document.createElement('canvas')
      canvas.width = 960
      canvas.height = 540
      const context = canvas.getContext('2d')!
      const marker = new Image(), hand = new Image(), natural = new Image()
      marker.src = '/markers/aruco-42.svg'
      hand.src = handURL
      natural.src = naturalURL
      await Promise.all([marker.decode(),hand.decode(),natural.decode()])
      const render = () => {
        context.fillStyle = '#726a8b'
        context.fillRect(0,0,960,540)
        context.fillStyle = '#d76547'
        context.fillRect(0,0,185,540)
        if (fixture.hand) context.drawImage(hand, 50,125,270,286)
        if (fixture.natural) {
          context.save()
          context.translate(480+fixture.x,268)
          context.rotate(fixture.angle)
          context.drawImage(natural,-198,-132,396,264)
          context.restore()
        }
        if (fixture.marker) {
          context.save()
          context.translate(480+fixture.x,288)
          context.rotate(fixture.angle)
          context.drawImage(marker,-93,-93,186,186)
          context.restore()
        }
      }
      render()
      const timer = setInterval(render, 33)
      const stream = canvas.captureStream(30)
      const track = stream.getVideoTracks()[0]
      const stop = track.stop.bind(track)
      track.stop = () => { clearInterval(timer); stop() }
      return stream
    } })
  },{ handURL, naturalURL })
  await paired(page,'/diagnostics?anchor=card')
  await page.getByRole('button',{name:'开启 AR 联调'}).click()
  await expect(page.locator('#open-ar')).toBeEnabled({timeout:50_000})
  await page.getByRole('button',{name:'开启 AR',exact:true}).click()
  await expect(page.locator('#tracking-status')).toHaveAttribute('data-state','TRACKING',{ timeout:22_000 })
  await expect.poll(async () => (await diagnostics(page)).hand?.maxLandmarks,{ timeout:30_000 }).toBe(21)
  const start = await diagnostics(page)
  expect(start.hand.gesture).not.toBe('FIST')
  expect(start.rendering.lodEnabled).toBe(true)
  expect(start.rendering.asset).toBe('detail')
  await expect(page.locator('#debug')).toBeVisible()
  await page.locator('#quality').selectOption('high')
  await expect.poll(async () => {
    const { rendering } = await diagnostics(page)
    return !rendering.lodEnabled && rendering.activeSplats > 1100000
  }).toBe(true)
  await page.locator('#quality').selectOption('auto')
  await expect.poll(async () => (await diagnostics(page)).rendering.lodEnabled).toBe(true)
  await page.getByRole('button',{ name:'调试面板',exact:true }).click()
  expect(start.tracking.frames).toBeGreaterThan(0)
  expect(start.tracking.position[2]).toBeGreaterThan(.3)
  expect(start.tracking.errorPx).toBeLessThan(4)
  await page.evaluate(() => Object.assign((window as any).spatialTestFeed,{x:39,angle:.18}))
  await expect.poll(async () => (await diagnostics(page)).tracking.position[0]).toBeLessThan(start.tracking.position[0]-.025)

  await page.getByRole('button',{ name:'放置并展开',exact:true }).click()
  await expect.poll(async () => (await diagnostics(page)).state).toBe('EXPANDING')
  expect((await diagnostics(page)).rendering.reveal).toBeLessThan(1)
  await expect.poll(async () => (await diagnostics(page)).state).toBe('WORLD_ANCHORED')
  expect((await diagnostics(page)).rendering.diameter).toBeCloseTo(.94,2)
  const canvas = page.locator('#gl')
  const rect = (await canvas.boundingBox())!
  await page.mouse.click(rect.width*.53,rect.height*.52)
  await expect.poll(async () => (await diagnostics(page)).rendering.fieldStrength).toBeGreaterThan(.001)
  await expect.poll(async () => (await diagnostics(page)).rendering.fieldStrength).toBe(0)
  await page.waitForTimeout(2100)
  await page.screenshot({path:output(`${prefix}-ar-test-feed.png`)})

  await page.evaluate(() => { (window as any).spatialTestFeed.marker = false })
  await expect(page.locator('#tracking-status')).toHaveAttribute('data-state','LOST')
  await page.evaluate(() => { (window as any).spatialTestFeed.marker = true })
  await expect(page.locator('#tracking-status')).toHaveAttribute('data-state','TRACKING')
  await expect.poll(async () => (await diagnostics(page)).state).toBe('WORLD_ANCHORED')
  await page.getByRole('button',{name:'收回',exact:true}).click()
  await expect.poll(async () => (await diagnostics(page)).state).toBe('PREVIEW')

  await page.getByRole('button',{ name:'开始录制' }).click()
  await page.waitForTimeout(2200)
  await page.getByRole('button',{ name:'停止录制' }).click()
  await expect(page.getByRole('heading',{name:'录制完成'})).toBeVisible()
  const [download] = await Promise.all([page.waitForEvent('download'), page.getByRole('link',{ name:'下载',exact:true }).click()])
  await download.saveAs(output(`${prefix}-ar-test-feed.${download.suggestedFilename().split('.').at(-1)}`))
  const data = await diagnostics(page)
  expect(data.record.lastBytes).toBeGreaterThan(10000)
  expect(data.record.capturedFrames).toBeGreaterThan(9)
  expect(data.rendering.shaderError).toBe(false)
  expect(await page.evaluate(() => (window as any).spatialTestFeed.streams)).toBe(1)
  writeFileSync(output(`${prefix}-ar-test-feed.json`),JSON.stringify(data,null,2))
  await page.getByRole('button',{ name:'关闭',exact:true }).click()
  await page.getByRole('button',{ name:'调试面板',exact:true }).click()
  await page.evaluate(() => Object.assign((window as any).spatialTestFeed,{x:12,angle:.07,marker:false,natural:true}))
  await page.locator('#natural-file').setInputFiles(fileURLToPath(targetPath))
  await expect(page.locator('#debug-message')).toContainText('已提取',{ timeout:12_000 })
  await expect.poll(async () => (await diagnostics(page)).tracking?.mode).toContain('ORB planar')
  await expect(page.locator('#tracking-status')).toHaveAttribute('data-state','TRACKING',{ timeout:20_000 })
  await expect.poll(async () => Number((await diagnostics(page)).tracking.naturalInliers) || 0).toBeGreaterThanOrEqual(13)
  const natural = await diagnostics(page)
  writeFileSync(output(`${prefix}-orb-test-feed.json`),JSON.stringify(natural,null,2))
  await page.evaluate(() => Object.assign((window as any).spatialTestFeed,{marker:true,natural:false}))
  await page.getByRole('button',{ name:'切回定位卡' }).click()
  await expect(page.locator('#tracking-status')).toHaveAttribute('data-state','TRACKING')
  if (longRun) {
    await page.getByRole('button',{ name:'10 分钟测试' }).click()
    await page.getByRole('button',{ name:'调试面板',exact:true }).click()
    // Slow motion changes the real marker-relative camera pose during the soak.
    await page.evaluate(() => {
      const start = performance.now()
      setInterval(() => {
        const phase = (performance.now()-start)/4500
        Object.assign((window as any).spatialTestFeed,{ x:34*Math.sin(phase),angle:.14*Math.cos(phase) })
      },100)
    })
    await expect.poll(async () => (await diagnostics(page)).endurance?.finished,
      { timeout:613_000, intervals:[2500,5000,10000] }).toBe(true)
    const soak = await diagnostics(page)
    writeFileSync(output('chrome-ar-endurance.json'),JSON.stringify(soak,null,2))
    expect(soak.endurance.elapsed).toBeGreaterThanOrEqual(600)
    expect(soak.endurance.contextLosses).toBe(0)
    expect(soak.endurance.interrupted).toBeNull()
    expect(soak.endurance.frames).toBeGreaterThan(12000)
  }
})
