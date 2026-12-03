import { defineConfig, mergeConfig } from 'vitest/config'
import vite from './vite.config.ts'

export default mergeConfig(vite, defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
    server: { deps: { inline: ['js-aruco2'] } },
  },
}))
