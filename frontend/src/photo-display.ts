import type { Scene } from './api'
import { el } from './ui'

let screenLock: WakeLockSentinel | undefined
let requesting = false

async function keepVisible() {
  if (!navigator.wakeLock || document.hidden || screenLock || requesting) return
  requesting=true
  try {
    screenLock=await navigator.wakeLock.request('screen')
    screenLock.addEventListener('release',()=>{ screenLock=undefined },{ once:true })
  } catch {
    // The photo remains usable when the browser declines a screen wake lock.
  } finally {
    requesting=false
  }
}

export async function showPhotoDisplay(scene: Scene) {
  const content=el('display-content')
  const image=el<HTMLImageElement>('display-photo')
  const status=el('display-status')
  el('display-pair').hidden=true
  image.src=scene.assets['photo.jpg']
  image.alt=scene.title
  try {
    await image.decode()
  } catch {
    status.textContent='照片加载失败。请返回场景库重新打开。'
    return
  }
  content.style.setProperty('--display-ratio',String(image.naturalHeight/image.naturalWidth))
  content.hidden=false
  status.hidden=true
  document.addEventListener('visibilitychange',keepVisible)
  window.addEventListener('pagehide',()=> { void screenLock?.release().catch(()=>{}) },{ once:true })
  await keepVisible()
}
