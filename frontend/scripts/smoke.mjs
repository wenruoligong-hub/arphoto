import { readFileSync, writeFileSync } from 'node:fs'
import { chromium, webkit } from 'playwright'

const root = new URL('../../', import.meta.url)
const state = JSON.parse(readFileSync(new URL('data/connect/server.json', root), 'utf8'))
const pair = readFileSync(new URL('data/tls/pairing.txt', root), 'utf8').trim()
const kind = process.argv[2] ?? 'chrome'
const browser = kind === 'webkit' ? await webkit.launch() : await chromium.launch({ channel: 'chrome' })
try {
  const page = await browser.newPage({ ignoreHTTPSErrors: true, viewport: { width: 1250, height: 900 } })
  page.on('console', message => { if (message.type() === 'error') console.error(message.text().slice(0,1000)) })
  page.on('pageerror', error => console.error(error))
  page.on("response", response => { if (response.status() >= 400) console.error(response.status(), new URL(response.url()).pathname) })

  await page.goto(`${state.local}/#pair=${pair}`)
  await page.locator('[data-link-state=online]').waitFor()
  await page.waitForFunction(async () => (await (await fetch("/api/scenes")).json()).some(scene => scene.demo));

  await page.screenshot({ path: new URL(`logs/${kind}-home.png`, root).pathname })
  await page.getByRole('button',{name:'三维预览',exact:true}).click()
  await page.waitForFunction(() => globalThis.spatialDiagnostics()?.rendering?.firstFrame, undefined, { timeout: 45_000 })
  await page.waitForTimeout(1600)
  await page.screenshot({ path: new URL(`logs/${kind}-preview.png`, root).pathname })
  const data = await page.evaluate(() => globalThis.spatialDiagnostics())
  writeFileSync(new URL(`logs/${kind}-preview.json`, root), JSON.stringify(data,null,2))
  console.log(data.rendering)
} finally {
  await browser.close()
}
