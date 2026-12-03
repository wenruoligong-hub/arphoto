import { defineConfig, devices } from '@playwright/test'
import { readFileSync } from 'node:fs'

const settings = JSON.parse(readFileSync(new URL('../data/connect/server.json',import.meta.url),'utf8'))
export default defineConfig({
  testDir: './tests', testMatch: '**/*.spec.ts', timeout: 120_000,
  expect: { timeout: 12_000 }, workers: 1, reporter: 'list',
  use: { baseURL: settings.local, ignoreHTTPSErrors: true, acceptDownloads: true, trace: 'retain-on-failure' },
  projects: [
    { name: 'chrome-mac', use: { browserName: 'chromium', channel: 'chrome', viewport: { width: 1250, height: 900 } } },
    { name: 'webkit-mobile-layout', use: { ...devices['iPhone 15 Pro Max'], browserName: 'webkit', viewport: { width: 440, height: 956 }, screen: { width: 440, height: 956 } } },
  ],
})
