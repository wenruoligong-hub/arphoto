import { defineConfig, type Plugin } from 'vite'

// js-aruco2 2.0.0 ships classic-script/CommonJS dual entry points.
// Expose the original modules as ESM for Vite's client and worker builds.
function arucoModules(): Plugin {
  return {
    name: 'aruco-classic-to-esm',
    enforce: 'pre',
    transform(source, id) {
      if (!id.includes('/js-aruco2/src/')) return
      const filename = id.split('/').at(-1)
      if (!['aruco.js', 'cv.js', 'posit1.js', 'svd.js'].includes(filename ?? '')) return
      return source
        .replace(/^this\.(AR|CV|POS|SVD) = (AR|CV|POS|SVD);/m, 'export { $2 };')
        .replace(/^var (CV|SVD) = this\.\1 \|\| require\('\.\/(cv|svd)'\)\.\1;/m,
          'import { $1 } from "./$2.js";')
    },
  }
}

export default defineConfig({
  plugins: [arucoModules()],
  worker: { format: 'es', plugins: () => [arucoModules()] },
  optimizeDeps: { exclude: ['js-aruco2', 'js-aruco2/src/posit1.js'] },
  build: { target: 'safari16.4' },
})
