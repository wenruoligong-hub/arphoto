export const el = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id)! as T

export const number = new Intl.NumberFormat('zh-CN')
export const megabytes = (bytes: number) => `${(bytes/1024/1024).toFixed(1)} MB`
export const seconds = (value: number) => `${value.toFixed(1)} 秒`
let toastTimer: number | undefined

export function toast(message: string) {
  const target = el('toast')
  clearTimeout(toastTimer)
  target.textContent = message
  target.hidden = false
  toastTimer = window.setTimeout(() => { target.hidden = true }, 5000)
}

export function jsonDownload(value: unknown) {
  const target = document.createElement('a')
  const url = URL.createObjectURL(new Blob([JSON.stringify(value, null, 2)], { type: 'application/json' }))
  target.href = url
  target.download = `spatial-photo-${new Date().toISOString().slice(0,19).replaceAll(':','')}.json`
  target.click()
  window.setTimeout(() => URL.revokeObjectURL(url), 1000)
}

const paths: Record<string,string> = {
  upload: '<path d="M12 15V4m-4 4 4-4 4 4M5 15v4h14v-4"/>',
  camera: '<path d="M4 7h4l2-2h4l2 2h4v12H4z"/><circle cx="12" cy="13" r="3"/>',
  cube: '<path d="m12 3 8 4.5v9L12 21l-8-4.5v-9L12 3Zm0 9 8-4.5M12 12 4 7.5M12 12v9"/>',
  layers: '<path d="m12 4 8 4.5-8 4.5-8-4.5L12 4Zm8 8-8 4.5L4 12m16 4-8 4.5L4 16"/>',
  reset: '<path d="M6 8a7 7 0 1 1-.7 7M5 4v5h5"/>',
  close: '<path d="m6 6 12 12M18 6 6 18"/>',
  settings: '<path d="M4 7h16M4 12h16M4 17h16"/><circle cx="8" cy="7" r="2" fill="currentColor"/><circle cx="16" cy="12" r="2" fill="currentColor"/><circle cx="10" cy="17" r="2" fill="currentColor"/>',
  print: '<path d="M7 9V4h10v5m-10 8H4V9h16v8h-3m-10-3h10v6H7z"/>',
}
export function paintIcons() {
  for (const target of document.querySelectorAll<HTMLElement>('[data-icon]')) {
    const body = paths[target.dataset.icon ?? '']
    if (body) target.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`
  }
}

export function capacity() {
  return {
    secure: window.isSecureContext && location.protocol === 'https:',
    wasm: typeof WebAssembly !== 'undefined',
    cameraApi: !!navigator.mediaDevices?.getUserMedia,
    platform: navigator.platform || 'unavailable',
    userAgent: navigator.userAgent,
    hardwareConcurrency: navigator.hardwareConcurrency || 'unavailable',
    touchPoints: navigator.maxTouchPoints,
    systemMemory: 'unavailable',
    temperature: 'unavailable',
  }
}

const recordingTypes = ['video/mp4;codecs=avc1.424028', 'video/mp4', 'video/webm;codecs=vp8', 'video/webm']

export function recordingCapability() {
  const capture = typeof HTMLCanvasElement.prototype.captureStream === 'function'
  const recorder = typeof MediaRecorder !== 'undefined'
  const mime = recorder ? recordingTypes.find(type => MediaRecorder.isTypeSupported(type)) : undefined
  return { capture, recorder, mime: mime ?? 'unavailable' }
}
